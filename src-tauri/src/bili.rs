//! B 站在线歌单：API 客户端 + 数据层（设计见 docs/在线歌单-B站.md）
//! 接口链路 2026-11 实测：游客 Cookie（buvid3）+ 浏览器 UA 可过 -352 风控；
//! 音频流 CDN 必须带 Referer: https://www.bilibili.com/；未登录最高 192kbps AAC（30280 档）。
//! 全同步实现（reqwest::blocking）：tauri sync command 跑在专用线程可直接阻塞，
//! 音频线程（bili_audio）共用同一套 client 构造，避免 async/sync 双轨。

use rusqlite::Connection;
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;

/// 桌面 Chrome UA：B 站（含登录页）按 UA 判浏览器版本，WebView 默认
/// （Safari/605.x 无 Chrome 标识）会被判定「浏览器版本低」
pub const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const API: &str = "https://api.bilibili.com";
const REFERER: &str = "https://www.bilibili.com/";
/// 请求间隔（礼貌限流：146 首合集导入 ≈ 45s）
const REQ_GAP_MS: u64 = 300;

/// 游客 Cookie 进程内缓存（-352 风控时 force 刷新）
static GUEST_COOKIE: Mutex<Option<String>> = Mutex::new(None);

/// 登录态 SESSDATA（高音质解锁，设置页配置；空 = 未启用）。
/// 等同账号登录凭证，仅存本机 config.json，请求时随 Cookie 头发送
static SESSDATA: Mutex<String> = Mutex::new(String::new());

pub fn set_sessdata(v: &str) {
    *SESSDATA.lock().unwrap() = v.trim().to_string();
}

/// 当前配置的 SESSDATA（未配置返回 None）
pub fn sessdata_value() -> Option<String> {
    let v = SESSDATA.lock().unwrap().clone();
    if v.is_empty() { None } else { Some(v) }
}

pub fn sessdata_enabled() -> bool {
    !SESSDATA.lock().unwrap().is_empty()
}

fn fetch_guest_cookie() -> Result<String, String> {
    let cli = reqwest::blocking::Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?;
    let resp = cli
        .get("https://www.bilibili.com/")
        .send()
        .map_err(|e| format!("获取游客 Cookie 失败: {e}"))?;
    let mut parts: Vec<String> = Vec::new();
    for c in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        let s = c.to_str().unwrap_or("");
        if let Some(kv) = s.split(';').next() {
            let name = kv.split('=').next().unwrap_or("").trim();
            if name == "buvid3" || name == "b_nut" {
                parts.push(kv.trim().to_string());
            }
        }
    }
    if parts.is_empty() {
        return Err("B 站未下发游客 Cookie（buvid3）".into());
    }
    Ok(parts.join("; "))
}

fn guest_cookie() -> Result<String, String> {
    if let Some(c) = GUEST_COOKIE.lock().unwrap().clone() {
        return Ok(c);
    }
    let c = fetch_guest_cookie()?;
    *GUEST_COOKIE.lock().unwrap() = Some(c.clone());
    Ok(c)
}

/// 带 Referer 的 blocking client（音频流下载/流播共用）
/// 读超时 10s：慢 CDN 快速失败换源，避免音频链路长时间悬挂
pub fn cdn_client() -> Result<reqwest::blocking::Client, String> {
    let mut h = reqwest::header::HeaderMap::new();
    h.insert(reqwest::header::REFERER, REFERER.parse().unwrap());
    // 注意：**不能设总超时**。以前 `.timeout(10s)` 是整请求时限，
    // 缓存整首音频要数十秒到数分钟 → 必然在 10 秒处被掐断，
    // 报 "error decoding response body"（下载中断）。
    // 只保留连接超时：连接建立慢会失败，但连续传输时长不受限。
    reqwest::blocking::Client::builder()
        .user_agent(UA)
        .default_headers(h)
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))
}

pub struct BiliClient {
    http: reqwest::blocking::Client,
}

impl BiliClient {
    pub fn new() -> Result<Self, String> {
        let mut cookie = guest_cookie()?;
        // 登录态：SESSDATA 追加进 Cookie 头（解锁高音质档位）
        let sd = SESSDATA.lock().unwrap().clone();
        if !sd.is_empty() && !cookie.contains(&sd) {
            cookie.push_str("; SESSDATA=");
            cookie.push_str(&sd);
        }
        let mut h = reqwest::header::HeaderMap::new();
        h.insert(
            reqwest::header::COOKIE,
            cookie.parse().map_err(|_| "Cookie 解析失败".to_string())?,
        );
        h.insert(reqwest::header::REFERER, REFERER.parse().unwrap());
        let http = reqwest::blocking::Client::builder()
            .user_agent(UA)
            .default_headers(h)
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?;
        Ok(Self { http })
    }

    /// 风控刷新：重领游客 Cookie 重建 client（-352 重试用）
    fn refresh(&mut self) -> Result<(), String> {
        *GUEST_COOKIE.lock().unwrap() = None;
        *self = Self::new()?;
        Ok(())
    }

    fn get_json(&mut self, url: &str) -> Result<serde_json::Value, String> {
        // -352 风控：3 次尝试，重领 Cookie + 退避等待（连续 season 调用等密集场景）
        let mut backoff_ms = 500u64;
        for attempt in 0..3 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(backoff_ms));
                backoff_ms *= 3;
            }
            let resp = self
                .http
                .get(url)
                .send()
                .map_err(|e| format!("B 站请求失败: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("B 站返回 HTTP {}", resp.status()));
            }
            let v: serde_json::Value = resp
                .json()
                .map_err(|e| format!("响应解析失败: {e}"))?;
            match v["code"].as_i64().unwrap_or(-1) {
                0 => return Ok(v["data"].clone()),
                -352 | -412 if attempt < 2 => {
                    self.refresh()?;
                    continue;
                }
                c => {
                    let msg = v["message"].as_str().unwrap_or("").to_string();
                    return Err(format!("B 站接口错误 {c}{msg}"));
                }
            }
        }
        Err("B 站风控拦截（-352），重试后仍未通过".into())
    }

    /// 合集元数据（仅第一页，预览用——避免全量分页拉取的等待）
    pub fn season_meta_only(&mut self, mid: i64, sid: i64) -> Result<SeasonMeta, String> {
        let url = format!(
            "{API}/x/polymer/web-space/seasons_archives_list?season_id={sid}&mid={mid}&page_num=1&page_size=30"
        );
        let data = self.get_json(&url)?;
        let m = &data["meta"];
        Ok(SeasonMeta {
            name: m["name"].as_str().unwrap_or("未命名合集").to_string(),
            cover: m["cover"].as_str().map(https_url),
            total: m["total"].as_i64().unwrap_or(0),
            mid,
            season_id: sid,
        })
    }

    /// UP 主名（合集列表接口不含，仅有 mid）。
    /// card API（x/web-interface/card）已被 -352 风控（需 WBI 签名，后手），
    /// 改用首个视频的 view API 拿 owner.name——合集为 UP 主自建系列，默认同 UP 主
    pub fn upper_name_by_bvid(&mut self, bvid: &str) -> Result<String, String> {
        let v = self.video(bvid)?;
        Ok(v.upper.unwrap_or_else(|| "未知UP主".into()))
    }

    /// 合集元数据 + 全量分页拉取视频列表（填充 UP 主名）
    pub fn season(&mut self, mid: i64, sid: i64) -> Result<(SeasonMeta, Vec<Archive>), String> {
        let mut page = 1usize;
        let mut all: Vec<Archive> = Vec::new();
        let mut meta_out: Option<SeasonMeta> = None;
        loop {
            let url = format!(
                "{API}/x/polymer/web-space/seasons_archives_list?season_id={sid}&mid={mid}&page_num={page}&page_size=30"
            );
            let data = self.get_json(&url)?;
            if meta_out.is_none() {
                let m = &data["meta"];
                meta_out = Some(SeasonMeta {
                    name: m["name"].as_str().unwrap_or("未命名合集").to_string(),
                    cover: m["cover"].as_str().map(https_url),
                    total: m["total"].as_i64().unwrap_or(0),
                    mid,
                    season_id: sid,
                });
            }
            if let Some(arr) = data["archives"].as_array() {
                for a in arr {
                    if let Some(mut t) = archive_from_json(a) {
                        t.upper = Some(String::new()); // 占位，循环外统一填
                        all.push(t);
                    }
                }
            }
            let total = data["page"]["total"].as_i64().unwrap_or(0) as usize;
            if all.len() >= total || page > 50 {
                break;
            }
            page += 1;
            std::thread::sleep(Duration::from_millis(REQ_GAP_MS));
        }
        // 合集是 UP 主自建：用首个视频的 view 拿 UP 主名，填充全部曲目
        if let Some(first) = all.first() {
            let bvid = first.bvid.clone();
            if let Ok(name) = self.upper_name_by_bvid(&bvid) {
                for t in all.iter_mut() {
                    if t.upper.as_deref() == Some("") {
                        t.upper = Some(name.clone());
                    }
                }
            }
        }
        Ok((meta_out.ok_or("合集元数据缺失")?, all))
    }

    /// 单视频信息（view API：标题/时长/封面/UP 主/cid）。
    /// 多 P 时 title 取视频总标题、cid 为 P1——完整分 P 用 video_pages
    pub fn video(&mut self, bvid: &str) -> Result<Archive, String> {
        let data = self.get_json(&format!("{API}/x/web-interface/view?bvid={bvid}"))?;
        let mut a = archive_from_json(&data).ok_or("视频信息解析失败")?;
        a.cid = data["cid"].as_i64().unwrap_or(0);
        a.upper = data["owner"]["name"].as_str().map(|s| s.to_string());
        Ok(a)
    }

    /// 分 P 完整列表（每个 P 独立曲目：音乐 UP 常用分 P 发专辑）。
    /// 返回 (视频总标题, 各 P 列表)——预览用总标题，展开成曲用各 P 的 part 名。
    /// 单 P 视频返回 1 条：**标题用视频总标题**——B 站对单 P 也返回 pages 数组，
    /// 但 part 名可能是导出文件名（实测"画沙4K有字-muxed"），而非 UP 刻意命名
    pub fn video_pages(&mut self, bvid: &str) -> Result<(String, Vec<Archive>), String> {
        let data = self.get_json(&format!("{API}/x/web-interface/view?bvid={bvid}"))?;
        let base = archive_from_json(&data).ok_or("视频信息解析失败")?;
        let upper = data["owner"]["name"].as_str().map(|s| s.to_string());
        let pages = data["pages"].as_array().cloned().unwrap_or_default();
        if pages.len() <= 1 {
            let mut a = base.clone();
            let p0 = pages.first();
            a.cid = p0
                .and_then(|p| p["cid"].as_i64())
                .or_else(|| data["cid"].as_i64())
                .unwrap_or(0);
            a.duration = p0
                .and_then(|p| p["duration"].as_f64())
                .filter(|d| *d > 0.0)
                .unwrap_or(base.duration);
            a.upper = upper;
            return Ok((base.title, vec![a]));
        }
        let list = pages
            .iter()
            .map(|p| {
                let page = p["page"].as_i64().unwrap_or(1);
                Archive {
                    bvid: base.bvid.clone(),
                    title: sanitize_part_title(p["part"].as_str().unwrap_or(""), &base.title),
                    duration: p["duration"].as_f64().unwrap_or(base.duration),
                    cover: base.cover.clone(),
                    upper: upper.clone(),
                    cid: p["cid"].as_i64().unwrap_or(0),
                    pubdate: base.pubdate,
                    page,
                }
            })
            .collect();
        Ok((base.title, list))
    }

    /// playurl 拉取（resolve_audio / resolve_media / media_manifest 共用）
    fn playurl_dash(&mut self, bvid: &str, cid: i64) -> Result<serde_json::Value, String> {
        self.get_json(&format!(
            "{API}/x/player/playurl?bvid={bvid}&cid={cid}&fnval=16"
        ))
    }

    /// pagelist（cid=0 时补查）
    fn ensure_cid(&mut self, bvid: &str, cid: i64) -> Result<i64, String> {
        if cid > 0 {
            return Ok(cid);
        }
        let data = self.get_json(&format!("{API}/x/player/pagelist?bvid={bvid}"))?;
        data[0]["cid"]
            .as_i64()
            .ok_or_else(|| "获取 cid 失败（视频可能已失效）".to_string())
    }

    /// MSE 播放器：指定 kind（video/audio）+ 档位 id 的单轨解析。
    /// video 在同档位多编码中 avc1 优先（hev1 在非 macOS WebView 解码不稳）
    pub fn resolve_media(
        &mut self,
        bvid: &str,
        cid: i64,
        kind: &str,
        want_id: i64,
    ) -> Result<(i64, Vec<String>, String), String> {
        let cid = self.ensure_cid(bvid, cid)?;
        let data = self.playurl_dash(bvid, cid)?;
        let dash = &data["dash"];
        let pool: Vec<&serde_json::Value> = if kind == "video" {
            dash["video"].as_array().map(|a| a.iter().collect()).unwrap_or_default()
        } else {
            let mut v: Vec<&serde_json::Value> = Vec::new();
            for key in ["flac", "dolby"] {
                let node = &dash[key];
                if node.is_null() {
                    continue;
                }
                if let Some(arr) = node["audio"].as_array() {
                    v.extend(arr.iter());
                } else if node.get("baseUrl").is_some() {
                    v.push(node);
                }
            }
            if let Some(arr) = dash["audio"].as_array() {
                v.extend(arr.iter());
            }
            v.retain(|s| {
                s["codecs"]
                    .as_str()
                    .map(|c| !c.starts_with("ec-3"))
                    .unwrap_or(true)
            });
            v
        };
        // 选轨：want_id 匹配 > id 最大；同 id 时 avc1 优先
        let pick = pool
            .iter()
            .filter(|s| want_id == 0 || s["id"].as_i64() == Some(want_id))
            .max_by_key(|s| {
                let avc = s["codecs"].as_str().map(|c| c.starts_with("avc1")).unwrap_or(false);
                (avc, s["id"].as_i64().unwrap_or(0))
            })
            .or_else(|| {
                pool.iter().max_by_key(|s| {
                    let avc = s["codecs"].as_str().map(|c| c.starts_with("avc1")).unwrap_or(false);
                    (avc, s["id"].as_i64().unwrap_or(0))
                })
            });
        let a = pick.ok_or("无可用流（充电专属/付费/失效视频）")?;
        let mut urls = Vec::new();
        for u in std::iter::once(a["baseUrl"].as_str())
            .chain(
                a["backupUrl"]
                    .as_array()
                    .map(|v| v.iter().map(|x| x.as_str()))
                    .into_iter()
                    .flatten(),
            )
            .flatten()
        {
            if !urls.iter().any(|x: &String| x == u) {
                urls.push(u.to_string());
            }
        }
        if urls.is_empty() {
            return Err("流地址缺失".into());
        }
        let codecs = a["codecs"].as_str().unwrap_or("mp4a.40.2").to_string();
        let mime = if kind == "video" {
            format!("video/mp4; codecs=\"{codecs}\"")
        } else {
            "audio/mp4; codecs=\"mp4a.40.2\"".to_string()
        };
        Ok((cid, urls, mime))
    }

    /// MSE 清单：视频轨（清晰度降序，avc1 优先）+ 音频轨推荐 + codecs
    pub fn media_manifest(&mut self, bvid: &str, cid: i64) -> Result<serde_json::Value, String> {
        let cid = self.ensure_cid(bvid, cid)?;
        let data = self.playurl_dash(bvid, cid)?;
        let dash = &data["dash"];
        let mut videos: Vec<serde_json::Value> = Vec::new();
        if let Some(arr) = dash["video"].as_array() {
            // 同一清晰度只留 avc1（或首个）
            let mut seen = std::collections::HashSet::new();
            for v in arr {
                let id = v["id"].as_i64().unwrap_or(0);
                let avc = v["codecs"].as_str().map(|c| c.starts_with("avc1")).unwrap_or(false);
                if !seen.contains(&id) || avc {
                    if avc {
                        seen.insert(id);
                        videos.retain(|x| x["id"].as_i64() != Some(id));
                    } else if seen.contains(&id) {
                        continue;
                    } else {
                        seen.insert(id);
                    }
                    videos.push(serde_json::json!({
                        "id": id,
                        "quality": crate::bili_proxy::quality_name(id),
                        "codecs": v["codecs"].as_str().unwrap_or("avc1"),
                        "bandwidth": v["bandwidth"].as_u64().unwrap_or(0),
                    }));
                }
            }
        }
        videos.sort_by(|a, b| b["id"].as_i64().unwrap_or(0).cmp(&a["id"].as_i64().unwrap_or(0)));
        Ok(serde_json::json!({ "cid": cid, "videos": videos }))
    }

    /// 音频流解析：pagelist（cid=0 时）→ playurl(fnval=16)。
    /// 返回 (cid, 候选 URL 列表按档位降序, 文件大小)。
    /// 候选含全部档位（登录时 30251 FLAC > 30280 > 30232 > 30216），
    /// 排除 30250 杜比（ec-3 无解码器）——上层逐候选构造 Decoder，
    /// 高档位解码失败自然降级（symphonia 对 fMP4-FLAC 的支持不确定，
    /// 降级链保证任何账号状态都能出声）
    pub fn resolve_audio(&mut self, bvid: &str, cid: i64) -> Result<(i64, Vec<String>, u64), String> {
        let (cid, cands, size) = self.resolve_audio_tiered(bvid, cid)?;
        Ok((cid, cands.into_iter().map(|(_, u)| u).collect(), size))
    }

    /// 音频流解析（档位版）：返回 (cid, 候选 (音质档位 id, URL) 按档位降序, 文件大小)。
    /// 档位 id 映射见 bili_proxy::quality_name（30251 Hi-Res > 30280 192k > 30232 > 30216）；
    /// backupUrl 继承主 URL 的档位——缓存下载成功后据此记录实际音质
    pub fn resolve_audio_tiered(&mut self, bvid: &str, cid: i64) -> Result<(i64, Vec<(i64, String)>, u64), String> {
        let cid = if cid > 0 {
            cid
        } else {
            let data = self.get_json(&format!("{API}/x/player/pagelist?bvid={bvid}"))?;
            data[0]["cid"]
                .as_i64()
                .ok_or("获取 cid 失败（视频可能已失效）")?
        };
        let data = self.get_json(&format!(
            "{API}/x/player/playurl?bvid={bvid}&cid={cid}&fnval=16"
        ))?;
        let dash = &data["dash"];
        // FLAC/杜比在独立字段（dash.flac / dash.dolby，可为对象或含 audio 数组）
        let mut streams: Vec<&serde_json::Value> = Vec::new();
        for key in ["flac", "dolby"] {
            let node = &dash[key];
            if node.is_null() {
                continue;
            }
            if let Some(arr) = node["audio"].as_array() {
                streams.extend(arr.iter());
            } else if node.get("baseUrl").is_some() {
                streams.push(node);
            }
        }
        if let Some(arr) = dash["audio"].as_array() {
            streams.extend(arr.iter());
        }
        // 排除杜比（ec-3 symphonia 无解码器），按 id 降序
        streams.retain(|s| {
            s["codecs"]
                .as_str()
                .map(|c| !c.starts_with("ec-3"))
                .unwrap_or(true)
        });
        streams.sort_by(|a, b| {
            b["id"].as_i64().unwrap_or(0).cmp(&a["id"].as_i64().unwrap_or(0))
        });
        let mut cands: Vec<(i64, String)> = Vec::new();
        let mut size = 0u64;
        for a in streams.iter() {
            let qid = a["id"].as_i64().unwrap_or(0);
            for u in std::iter::once(a["baseUrl"].as_str())
                .chain(a["backupUrl"].as_array().map(|v| v.iter().map(|x| x.as_str())).into_iter().flatten())
                .flatten()
            {
                if !cands.iter().any(|(_, x)| x == u) {
                    cands.push((qid, u.to_string()));
                }
            }
            if size == 0 {
                size = a["size"].as_u64().unwrap_or(0);
            }
        }
        if cands.is_empty() {
            return Err("无可用音频流（充电专属/付费/失效视频）".into());
        }
        Ok((cid, cands, size))
    }

    /// 视频搜索（wbi/search/type，search_type=video）——本地曲 MV 绑定弹窗用。
    /// 需 WBI 签名（card API 同源风控的"后手"补齐）；标题含 <em> 高亮标签剥除；
    /// duration 为 "m:ss" 文本需折算秒
    pub fn search_videos(&mut self, keyword: &str) -> Result<Vec<VideoSearchItem>, String> {
        let mixin = wbi_key(self)?;
        let qs = wbi_signed_query(
            &[
                ("search_type".into(), "video".into()),
                ("keyword".into(), keyword.to_string()),
                ("page".into(), "1".into()),
            ],
            &mixin,
        );
        let data = match self.get_json(&format!("{API}/x/web-interface/wbi/search/type?{qs}")) {
            Ok(d) => d,
            Err(e) if e.contains("-101") => {
                // 搜索接口要求登录态（2024 起）——引导配置 SESSDATA
                return Err("B 站搜索需要登录态：设置 → 在线歌单 → 配置 SESSDATA 后重试".into());
            }
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        if let Some(arr) = data["result"].as_array() {
            for r in arr {
                let bvid = r["bvid"].as_str().unwrap_or("");
                if bvid.is_empty() {
                    continue;
                }
                out.push(VideoSearchItem {
                    bvid: bvid.to_string(),
                    title: strip_em(r["title"].as_str().unwrap_or("")),
                    upper: r["author"].as_str().unwrap_or("").to_string(),
                    duration: parse_hms(r["duration"].as_str().unwrap_or("")),
                    cover: r["pic"].as_str().map(https_url),
                    play: r["play"].as_i64().unwrap_or(0),
                    danmaku: r["danmaku"].as_i64().unwrap_or(0),
                    pubdate: r["pubdate"].as_i64(),
                });
            }
        }
        Ok(out)
    }
}

/// 图片地址归一：B 站接口经常返回 `http://i0.hdslb.com/...` 或协议相对 `//i0.hdslb.com/...`。
/// 发布版页面 origin 是 `tauri://localhost` / `https://tauri.localhost`，明文 http 子资源
/// 会被混合内容 / ATS 拦掉（封面直接不显示）；开发版页面在 http://localhost 下不触发，
/// 所以只在该路径上看不出问题。所有封面统一升级成 https 再入库。
pub fn https_url(s: &str) -> String {
    let t = s.trim();
    if let Some(rest) = t.strip_prefix("//") {
        format!("https://{rest}")
    } else if let Some(rest) = t.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        t.to_string()
    }
}

fn archive_from_json(a: &serde_json::Value) -> Option<Archive> {
    Some(Archive {
        bvid: a["bvid"].as_str()?.to_string(),
        title: a["title"].as_str().unwrap_or("").to_string(),
        duration: a["duration"].as_f64().unwrap_or(0.0),
        cover: a["pic"].as_str().map(https_url),
        upper: None,
        cid: 0,
        pubdate: a["pubdate"].as_i64(),
        page: 1,
    })
}

/// 分 P 名净化：UP 未填分 P 名时 B 站默认塞时间戳数字（实测 part="1675529497"）——
/// 空或全数字（≥6 位，时间戳特征）直接用视频总标题，否则原样
fn sanitize_part_title(part: &str, base_title: &str) -> String {
    let t = part.trim();
    if t.is_empty() || (t.len() >= 6 && t.chars().all(|ch| ch.is_ascii_digit())) {
        base_title.to_string()
    } else {
        t.to_string()
    }
}

// ================= WBI 签名 + 视频搜索辅助 =================

/// 搜索结果项（search/type 接口 video 类型，MV 绑定弹窗渲染用）
#[derive(Serialize, Clone, Debug)]
pub struct VideoSearchItem {
    pub bvid: String,
    pub title: String,
    pub upper: String,
    /// 秒
    pub duration: f64,
    pub cover: Option<String>,
    pub play: i64,
    /// 弹幕数（响应 danmaku 字段，video_review 为同值冗余；review=评论数）
    pub danmaku: i64,
    pub pubdate: Option<i64>,
}

/// WBI mixin key 进程内缓存（nav 接口取 img/sub key；有效期长不设过期）
static WBI_KEY: Mutex<Option<String>> = Mutex::new(None);

/// 64 位混淆重排表（bilibili-API-collect wbi 章节，前 32 位为 mixin key）
const WBI_TAB: [usize; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42,
    19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60,
    51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

/// img_key + sub_key 经重排表取前 32 字符 = 签名用 mixin key
pub fn wbi_mixin_key(img_key: &str, sub_key: &str) -> String {
    let raw: Vec<u8> = img_key.bytes().chain(sub_key.bytes()).collect();
    WBI_TAB
        .iter()
        .filter_map(|&i| raw.get(i))
        .map(|&b| b as char)
        .take(32)
        .collect()
}

/// 取 wbi key（缓存 → nav 接口）。签名错误的风控码返回时清缓存重取
fn wbi_key(cli: &mut BiliClient) -> Result<String, String> {
    if let Some(k) = WBI_KEY.lock().unwrap().clone() {
        return Ok(k);
    }
    let data = cli.get_json(&format!("{API}/x/web-interface/nav"))?;
    let img = url_key_part(data["wbi_img"]["img_url"].as_str().unwrap_or(""));
    let sub = url_key_part(data["wbi_img"]["sub_url"].as_str().unwrap_or(""));
    if img.is_empty() || sub.is_empty() {
        return Err("nav 未返回 wbi key".into());
    }
    let k = wbi_mixin_key(&img, &sub);
    *WBI_KEY.lock().unwrap() = Some(k.clone());
    Ok(k)
}

/// URL 末段文件名去扩展（wbi img/sub key 提取）
fn url_key_part(u: &str) -> String {
    u.rsplit('/')
        .next()
        .unwrap_or("")
        .split_once('.')
        .map(|(s, _)| s.to_string())
        .unwrap_or_default()
}

/// WBI 参数签名：+wts → key 排序 → 值过滤 !'()* → urlencode → md5(qs+mixin)。
/// 返回完整 query（含 w_rid/wts），直接拼 URL
fn wbi_signed_query(params: &[(String, String)], mixin: &str) -> String {
    use md5::{Digest, Md5};
    let wts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut ps: Vec<(String, String)> = params.to_vec();
    ps.push(("wts".into(), wts.to_string()));
    ps.sort_by(|a, b| a.0.cmp(&b.0));
    let clean = |v: &str| -> String {
        v.chars().filter(|c| !"!'()*".contains(*c)).collect()
    };
    let qs: String = ps
        .iter()
        .map(|(k, v)| format!("{}={}", urlencode(&clean(k)), urlencode(&clean(v))))
        .collect::<Vec<_>>()
        .join("&");
    let mut h = Md5::new();
    h.update(qs.as_bytes());
    h.update(mixin.as_bytes());
    let w_rid = format!("{:x}", h.finalize());
    format!("{qs}&w_rid={w_rid}")
}

/// percent-encode（RFC3986 非保留字符直通；搜索关键词与签名共用）
pub fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 剥除搜索接口标题里的 <em class="keyword"> 高亮标签
pub fn strip_em(s: &str) -> String {
    s.replace("<em class=\"keyword\">", "")
        .replace("</em>", "")
}

/// "m:ss" / "h:mm:ss" → 秒（搜索接口 duration 为文本格式）
pub fn parse_hms(s: &str) -> f64 {
    let parts: Vec<f64> = s.split(':').filter_map(|p| p.parse().ok()).collect();
    match parts.len() {
        2 => parts[0] * 60.0 + parts[1],
        3 => parts[0] * 3600.0 + parts[1] * 60.0 + parts[2],
        _ => 0.0,
    }
}

// ================= 输入解析 =================

#[derive(Debug)]
pub enum BiliRef {
    Season { mid: i64, season_id: i64 },
    Video { bvid: String },
}

/// 解析用户输入：合集 URL / 视频 URL / 裸 BV 号
pub fn parse_input(input: &str) -> Result<BiliRef, String> {
    let s = input.trim();
    // 合集：space.bilibili.com/{mid}/lists/{sid}?type=season
    if let Some((before, after)) = s.split_once("/lists/") {
        let mid: String = before
            .rsplit('/')
            .next()
            .unwrap_or("")
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        let sid: String = after
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if !mid.is_empty() && !sid.is_empty() {
            return Ok(BiliRef::Season {
                mid: mid.parse().unwrap_or(0),
                season_id: sid.parse().unwrap_or(0),
            });
        }
    }
    // 视频：任意包含 BV 号的文本（BV + 10 位字母数字）
    if let Some(pos) = s.find("BV") {
        let bvid: String = s[pos..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        if bvid.len() >= 12 {
            return Ok(BiliRef::Video { bvid: bvid[..12].to_string() });
        }
    }
    Err("无法识别的链接：支持 B 站合集（space.bilibili.com/…/lists/…）或视频（…/video/BV…）".into())
}

// ================= 数据层 =================

#[derive(Serialize, Clone, Debug)]
pub struct SeasonMeta {
    pub name: String,
    pub cover: Option<String>,
    pub total: i64,
    pub mid: i64,
    pub season_id: i64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Archive {
    pub bvid: String,
    pub title: String,
    pub duration: f64,
    pub cover: Option<String>,
    pub upper: Option<String>,
    pub cid: i64,
    pub pubdate: Option<i64>,
    /// 分 P 序号（1 起；单 P 视频恒 1）
    pub page: i64,
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")] // 前端约定驼形（seasonId）；否则 isSeason 判断永假，同步/订阅按钮不渲染
pub struct BiliPlaylist {
    pub id: i64,
    pub name: String,
    pub cover: Option<String>,
    pub season_id: Option<i64>,
    /// 分 P / 单视频来源的 bvid（无合集 season_id 时可订阅该视频的新增 P）
    pub src_bvid: Option<String>,
    pub subscribed: bool,
    /// 追更角标：订阅同步发现新视频置位，打开详情页清零
    pub has_new: bool,
    pub count: i64,
}

#[derive(Serialize, Clone, Debug)]
pub struct BiliTrack {
    pub id: i64,
    pub bvid: String,
    pub title: String,
    pub cover: Option<String>,
    pub duration: f64,
    pub upper: Option<String>,
    pub pubdate: Option<i64>,
    pub position: i64,
    /// 分 P 序号（视频模式 iframe 用 ?page=N）
    pub page: i64,
    pub cached: bool,
    /// 缓存音质名（"192kbps" / "Hi-Res"…；旧缓存未记录为 None）
    pub cache_quality: Option<String>,
}

/// 档位 id → 展示名（quality_name 的"自动"→None，旧数据/未知档不显示）
fn quality_label(qid: Option<i64>) -> Option<String> {
    qid.filter(|q| *q > 0)
        .map(|q| crate::bili_proxy::quality_name(q).to_string())
        .filter(|s| s != "自动")
}

pub fn list_playlists(conn: &Connection) -> Vec<BiliPlaylist> {
    // 功能总开关关闭时返回空（侧栏隐藏入口；数据不动）
    if !crate::bili_feature_on() {
        return Vec::new();
    }
    conn.prepare(
        "SELECT p.id, p.name, p.cover, p.season_id, p.src_bvid, p.subscribed, p.has_new, COUNT(t.id)
         FROM bili_playlists p
         LEFT JOIN bili_tracks t ON t.playlist_id=p.id AND t.hidden=0
         WHERE p.kind=0
         GROUP BY p.id ORDER BY p.created_at",
    )
    .and_then(|mut s| {
        s.query_map([], |r| {
            Ok(BiliPlaylist {
                id: r.get(0)?,
                name: r.get(1)?,
                cover: r.get(2)?,
                season_id: r.get(3)?,
                src_bvid: r.get(4)?,
                subscribed: r.get::<_, i64>(5)? != 0,
                has_new: r.get::<_, i64>(6)? != 0,
                count: r.get(7)?,
            })
        })
        .map(|rows| rows.filter_map(|x| x.ok()).collect())
    })
    .unwrap_or_default()
}

/// 打开详情页清追更角标
pub fn clear_new(conn: &Connection, pid: i64) {
    let _ = conn.execute("UPDATE bili_playlists SET has_new=0 WHERE id=?1", [pid]);
}

/// 歌单详情（hidden=0 的曲目；附带 hidden_count 供折叠入口）
pub fn playlist_detail(conn: &Connection, pid: i64) -> Option<serde_json::Value> {
    let p = conn
        .query_row(
            "SELECT id, name, cover, season_id, src_bvid, src_url, subscribed FROM bili_playlists WHERE id=?1",
            [pid],
            |r| {
                Ok(serde_json::json!({
                    "id": r.get::<_, i64>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "cover": r.get::<_, Option<String>>(2)?,
                    "seasonId": r.get::<_, Option<i64>>(3)?,
                    "srcBvid": r.get::<_, Option<String>>(4)?,
                    "srcUrl": r.get::<_, Option<String>>(5)?,
                    "subscribed": r.get::<_, i64>(6)? != 0,
                }))
            },
        )
        .ok()?;
    let tracks: Vec<BiliTrack> = conn
        .prepare(
            "SELECT id, bvid, title, cover, duration, upper, pubdate, position, page, cached, cache_quality
             FROM bili_tracks WHERE playlist_id=?1 AND hidden=0 ORDER BY position",
        )
        .and_then(|mut s| {
            s.query_map([pid], |r| {
                Ok(BiliTrack {
                    id: r.get(0)?,
                    bvid: r.get(1)?,
                    title: r.get(2)?,
                    cover: r.get(3)?,
                    duration: r.get(4)?,
                    upper: r.get(5)?,
                    pubdate: r.get(6)?,
                    position: r.get(7)?,
                    page: r.get(8)?,
                    cached: r.get::<_, i64>(9)? != 0,
                    cache_quality: quality_label(r.get(10)?),
                })
            })
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default();
    let hidden_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM bili_tracks WHERE playlist_id=?1 AND hidden=1",
            [pid],
            |r| r.get(0),
        )
        .unwrap_or(0);
    Some(serde_json::json!({ "playlist": p, "tracks": tracks, "hiddenCount": hidden_count }))
}

pub fn hidden_tracks(conn: &Connection, pid: i64) -> Vec<BiliTrack> {
    conn.prepare(
        "SELECT id, bvid, title, cover, duration, upper, pubdate, position, page, cached, cache_quality
         FROM bili_tracks WHERE playlist_id=?1 AND hidden=1 ORDER BY position",
    )
    .and_then(|mut s| {
        s.query_map([pid], |r| {
            Ok(BiliTrack {
                id: r.get(0)?,
                bvid: r.get(1)?,
                title: r.get(2)?,
                cover: r.get(3)?,
                duration: r.get(4)?,
                upper: r.get(5)?,
                pubdate: r.get(6)?,
                position: r.get(7)?,
                page: r.get(8)?,
                cached: r.get::<_, i64>(9)? != 0,
                cache_quality: quality_label(r.get(10)?),
            })
        })
        .map(|rows| rows.filter_map(|x| x.ok()).collect())
    })
    .unwrap_or_default()
}

pub fn create_playlist(conn: &Connection, name: &str) -> Result<i64, String> {
    conn.execute(
        "INSERT INTO bili_playlists(name, created_at, updated_at) VALUES(?1,?2,?2)",
        rusqlite::params![name, now()],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

pub fn rename_playlist(conn: &Connection, id: i64, name: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE bili_playlists SET name=?1, updated_at=?2 WHERE id=?3",
        rusqlite::params![name, now(), id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_playlist(conn: &Connection, id: i64) -> Result<(), String> {
    conn.execute("DELETE FROM bili_tracks WHERE playlist_id=?1", [id])
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM bili_playlists WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ================= 在线曲歌词（LRCLIB，用户手动搜索）=================


/// 保存在线曲歌词（LRC 或纯文本）
pub fn save_lyrics(conn: &Connection, tid: i64, lrc: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE bili_tracks SET lyrics=?1 WHERE id=?2",
        rusqlite::params![lrc, tid],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 读取在线曲歌词（无则空串）
pub fn get_lyrics(conn: &Connection, tid: i64) -> String {
    conn.query_row("SELECT COALESCE(lyrics,'') FROM bili_tracks WHERE id=?1", [tid], |r| r.get(0))
        .unwrap_or_default()
}

pub fn remove_track(conn: &Connection, tid: i64) -> Result<(), String> {
    conn.execute("DELETE FROM bili_tracks WHERE id=?1", [tid])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 局部隐藏/恢复（仅当前歌单生效：行级 hidden 列，同 bvid 其他歌单不受影响）
pub fn hide_track(conn: &Connection, tid: i64, hidden: bool) -> Result<(), String> {
    conn.execute(
        "UPDATE bili_tracks SET hidden=?1 WHERE id=?2",
        rusqlite::params![hidden as i64, tid],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 绑定合集来源（历史歌单补标记）：写 mid/season_id 并开启订阅
pub fn bind_season_source(conn: &Connection, pid: i64, mid: i64, season_id: i64, src_url: Option<&str>) -> Result<(), String> {
    conn.execute(
        "UPDATE bili_playlists SET mid=?1, season_id=?2, src_url=COALESCE(?3, src_url), subscribed=1, updated_at=?4 WHERE id=?5",
        rusqlite::params![mid, season_id, src_url, now(), pid],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 绑定视频来源（分P/单视频歌单补标记）：写 src_bvid 并开启订阅
pub fn bind_video_source(conn: &Connection, pid: i64, bvid: &str, src_url: Option<&str>) -> Result<(), String> {
    conn.execute(
        "UPDATE bili_playlists SET src_bvid=?1, src_url=COALESCE(?2, src_url), subscribed=1, updated_at=?3 WHERE id=?4",
        rusqlite::params![bvid, src_url, now(), pid],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn set_subscribed(conn: &Connection, pid: i64, on: bool) -> Result<(), String> {
    let n = conn
        .execute(
            "UPDATE bili_playlists SET subscribed=?1, updated_at=?2
             WHERE id=?3 AND (season_id IS NOT NULL OR (src_bvid IS NOT NULL AND src_bvid<>''))",
            rusqlite::params![on as i64, now(), pid],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("仅合集/视频来源的在线歌单支持订阅".into());
    }
    Ok(())
}

/// 追加一条视频到歌单尾部：已存在则刷新元数据（返回 false）。
/// 去重键 (playlist_id, bvid, cid)——分 P 视频每个 P 独立成曲；
/// 同步/重复导入借此补齐老数据（UP 主名、pubdate 等）
fn append_track(conn: &Connection, pid: i64, a: &Archive) -> Result<bool, String> {
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM bili_tracks WHERE playlist_id=?1 AND bvid=?2 AND cid=?3",
            rusqlite::params![pid, a.bvid, a.cid],
            |_| Ok(()),
        )
        .is_ok();
    if exists {
        conn.execute(
            "UPDATE bili_tracks SET title=?1, cover=?2, duration=?3,
                upper=COALESCE(?4, upper), pubdate=COALESCE(?5, pubdate), page=?8
             WHERE playlist_id=?6 AND bvid=?7 AND cid=?9",
            rusqlite::params![a.title, a.cover, a.duration, a.upper, a.pubdate, pid, a.bvid, a.page, a.cid],
        )
        .map_err(|e| e.to_string())?;
        return Ok(false);
    }
    let next: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(position),-1)+1 FROM bili_tracks WHERE playlist_id=?1",
            [pid],
            |r| r.get(0),
        )
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO bili_tracks(bvid,cid,title,cover,duration,upper,pubdate,playlist_id,position,page,added_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        rusqlite::params![a.bvid, a.cid, a.title, a.cover, a.duration, a.upper, a.pubdate, pid, next, a.page, now()],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 导入合集：target_pid=None 新建歌单（name 可覆盖默认合集名）；Some 合并加入已有歌单。
/// subscribe 置订阅位。返回 (pid, added, skipped)。进度经回调 emit。
pub fn import_season(
    conn: &Connection,
    client: &mut BiliClient,
    mid: i64,
    sid: i64,
    target_pid: Option<i64>,
    subscribe: bool,
    custom_name: Option<&str>,
    src_url: Option<&str>,
    progress: &dyn Fn(usize, usize, &str),
) -> Result<(i64, usize, usize), String> {
    let (meta, archives) = client.season(mid, sid)?;
    let pid = match target_pid {
        // 合并导入（详情页「＋添加」）：追加曲目，不登记来源——
        // 该歌单可能是用户拼多个来源的混合歌单；需要订阅时用详情页「绑定来源」
        Some(p) => p,
        None => {
            let name = custom_name
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(&meta.name);
            let pid = create_playlist(conn, name)?;
            let _ = conn.execute(
                "UPDATE bili_playlists SET cover=?1, mid=?2, season_id=?3, src_url=?4, subscribed=?5, updated_at=?6 WHERE id=?7",
                rusqlite::params![meta.cover, mid, sid, src_url, subscribe as i64, now(), pid],
            );
            pid
        }
    };
    let total = archives.len();
    let (mut added, mut skipped) = (0usize, 0usize);
    for (i, a) in archives.iter().enumerate() {
        progress(i + 1, total, &a.title);
        if append_track(conn, pid, a)? {
            added += 1;
        } else {
            skipped += 1;
        }
    }
    // 合并导入时刷新歌单封面（若原本无封面）
    if target_pid.is_some() {
        let _ = conn.execute(
            "UPDATE bili_playlists SET cover=COALESCE(cover,?1), updated_at=?2 WHERE id=?3",
            rusqlite::params![meta.cover, now(), pid],
        );
    }
    Ok((pid, added, skipped))
}

/// 添加单个视频：分 P 视频每个 P 独立成曲（音乐 UP 常用分 P 发专辑）。
/// 返回 (是否有新增, 首个新曲 tid)
pub fn add_video(conn: &Connection, client: &mut BiliClient, bvid: &str, pid: i64) -> Result<(bool, i64), String> {
    add_video_opts(conn, client, bvid, pid, false, None, false)
}

/// bind_source=true：该歌单是为这个视频新建的 → 登记来源（分P追更）；
/// 手动新建的「在线歌单」里拼不同视频时用 false（混合歌单，不登记不订阅）。
/// total_title=true：全部曲目标题用视频总标题（添加弹窗里用户按标题名选的）；
/// 否则用分 P 名（UP 未填名的时间戳数字自动净化为总标题）
pub fn add_video_opts(
    conn: &Connection,
    client: &mut BiliClient,
    bvid: &str,
    pid: i64,
    bind_source: bool,
    src_url: Option<&str>,
    total_title: bool,
) -> Result<(bool, i64), String> {
    let (base_title, mut pages) = client.video_pages(bvid)?;
    if total_title {
        for a in pages.iter_mut() {
            a.title = base_title.clone();
        }
    }
    if bind_source {
        let _ = conn.execute(
            "UPDATE bili_playlists SET src_bvid=?1, src_url=COALESCE(?2, src_url), subscribed=1, updated_at=?3
             WHERE id=?4 AND season_id IS NULL",
            rusqlite::params![bvid, src_url, now(), pid],
        );
    }
    // 歌单封面懒填充：歌单无封面时用视频封面（不覆盖合集导入/已有封面）
    if let Some(cover) = pages.first().and_then(|a| a.cover.as_ref()) {
        let _ = conn.execute(
            "UPDATE bili_playlists SET cover=?1, updated_at=?2 WHERE id=?3 AND (cover IS NULL OR cover='')",
            rusqlite::params![cover, now(), pid],
        );
    }
    let mut any = false;
    let mut first_tid = 0i64;
    for a in &pages {
        let inserted = append_track(conn, pid, a)?;
        if inserted {
            any = true;
            if first_tid == 0 {
                first_tid = conn.query_row(
                    "SELECT id FROM bili_tracks WHERE playlist_id=?1 AND bvid=?2 AND cid=?3",
                    rusqlite::params![pid, a.bvid, a.cid],
                    |r| r.get(0),
                ).unwrap_or(0);
            }
        }
    }
    Ok((any, first_tid))
}

/// 订阅同步：拉合集全集 diff，新增 bvid 追加尾部；源删除的保留不动。
/// 返回新增数。防抖由调用方控制（10 分钟内不重复）。
pub fn sync_playlist(
    conn: &Connection,
    client: &mut BiliClient,
    pid: i64,
    progress: &dyn Fn(usize, usize),
) -> Result<usize, String> {
    // 来源解析：合集（season_id）或分 P / 单视频（src_bvid）
    let (mid, sid, src_bvid): (Option<i64>, Option<i64>, Option<String>) = conn
        .query_row(
            "SELECT mid, season_id, src_bvid FROM bili_playlists WHERE id=?1",
            [pid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| "歌单不存在".to_string())?;
    let archives = if let Some(sid) = sid {
        let (_, a) = client.season(mid.unwrap_or(0), sid)?;
        a
    } else if let Some(bv) = src_bvid.filter(|s| !s.is_empty()) {
        // 视频来源：拉当前分 P 全集，与本地 diff（新增 P 续尾）
        let (_, a) = client.video_pages(&bv)?;
        a
    } else {
        return Err("仅合集/视频来源的在线歌单支持同步".into());
    };
    let total = archives.len();
    let mut added = 0usize;
    for (i, a) in archives.iter().enumerate() {
        progress(i + 1, total);
        if append_track(conn, pid, a)? {
            added += 1;
        }
    }
    let _ = conn.execute(
        "UPDATE bili_playlists SET last_synced_at=?1, updated_at=?1,
            has_new = CASE WHEN ?2 > 0 THEN 1 ELSE has_new END
         WHERE id=?3",
        rusqlite::params![now(), added as i64, pid],
    );
    Ok(added)
}

// ================= 缓存子系统 =================
// 目录 {app_data}/bili_cache/{bvid}.m4s。扩展名故意用 .m4s：scanner 扩展名白名单
// （mp3/flac/m4a/wav/ogg）不含它，即使用户把 app_data 加进扫描根也不会被收进本地图库
// ——与"不进 tracks 表"互为双保险。仅缓存音频（192k AAC 音轨），不含视频画面。

pub fn cache_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    use tauri::Manager;
    let d = app
        .path()
        .app_data_dir()
        .expect("no app data dir")
        .join("bili_cache");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn cache_path(app: &tauri::AppHandle, bvid: &str, cid: i64) -> std::path::PathBuf {
    // 分 P 同 bvid 不同 cid：多 P 用 {bvid}_{cid}.m4s；cid=0 的老数据保持 {bvid}.m4s
    if cid > 0 {
        cache_dir(app).join(format!("{bvid}_{cid}.m4s"))
    } else {
        cache_dir(app).join(format!("{bvid}.m4s"))
    }
}

pub fn cache_info(app: &tauri::AppHandle) -> serde_json::Value {
    let dir = cache_dir(app);
    let (mut bytes, mut files) = (0u64, 0u64);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                bytes += m.len();
                files += 1;
            }
        }
    }
    serde_json::json!({ "usedMb": bytes / 1024 / 1024, "files": files })
}

pub fn clear_cache(conn: &Connection, app: &tauri::AppHandle) -> serde_json::Value {
    let dir = cache_dir(app);
    let mut freed = 0u64;
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                freed += m.len();
            }
            let _ = std::fs::remove_file(e.path());
        }
    }
    let _ = conn.execute("UPDATE bili_tracks SET cached=0, cache_quality=NULL", []);
    serde_json::json!({ "freedMb": freed / 1024 / 1024 })
}

/// 下载单曲缓存：resolve → 流式写 .part → rename → cached=1 + cache_quality（实际音质档位）。
/// 已缓存（标记 + 文件都在）直接返回（档位 0=沿用库里已记录值）。
/// URL 依次尝试 baseUrl/backupUrl（各候选带档位 id，成功者即缓存音质）
pub fn download_track(
    app: &tauri::AppHandle,
    conn: &Connection,
    client: &mut BiliClient,
    tid: i64,
    progress: &dyn Fn(u64, u64),
) -> Result<i64, String> {
    let (bvid, cid, cached): (String, i64, i64) = conn
        .query_row(
            "SELECT bvid, cid, cached FROM bili_tracks WHERE id=?1",
            [tid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| format!("读取曲目失败: {e}"))?;
    let dst = cache_path(app, &bvid, cid);
    if cached != 0 && dst.is_file() {
        return Ok(0);
    }
    let (cid_new, cands, hint_size) = client.resolve_audio_tiered(&bvid, cid)?;
    if cid_new != cid {
        let _ = conn.execute(
            "UPDATE bili_tracks SET cid=?1 WHERE id=?2",
            rusqlite::params![cid_new, tid],
        );
    }
    let http = cdn_client()?;
    let part = dst.with_extension("m4s.part");
    let mut last_err = String::new();
    for (qid, url) in cands.iter() {
        let resp = match http.get(url).send() {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                last_err = format!("HTTP {}", r.status());
                continue;
            }
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };
        let total = resp.content_length().unwrap_or(hint_size);
        use std::io::{Read, Write};
        // 断点续传：中断后带 Range 从已下载位置继续（最多 3 次）。
        // 长音频（几十分钟）偶发断流常见，重下整个文件代价太大
        let mut received = 0u64;
        let mut attempt = 0u32;
        let mut complete = false;
        let mut first: Option<reqwest::blocking::Response> = Some(resp);
        loop {
            let mut file = if received == 0 {
                std::fs::File::create(&part)
            } else {
                std::fs::OpenOptions::new().append(true).open(&part)
            }
            .map_err(|e| format!("创建临时文件失败: {e}"))?;
            let mut reader: Box<dyn Read> = if let Some(r) = first.take() {
                Box::new(r)
            } else {
                match http
                    .get(url)
                    .header(reqwest::header::RANGE, format!("bytes={received}-"))
                    .send()
                {
                    Ok(r) if r.status().is_success() => Box::new(r),
                    Ok(r) => {
                        last_err = format!("续传 HTTP {}", r.status());
                        break;
                    }
                    Err(e) => {
                        last_err = e.to_string();
                        break;
                    }
                }
            };
            let mut buf = [0u8; 64 * 1024];
            let mut last_tick = received;
            let mut err_here: Option<String> = None;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => {
                        complete = true;
                        break;
                    }
                    Ok(n) => {
                        if let Err(e) = file.write_all(&buf[..n]) {
                            err_here = Some(format!("写盘失败: {e}"));
                            break;
                        }
                        received += n as u64;
                        // 进度节流：每 512KB 回调一次（避免事件风暴）
                        if received - last_tick >= 512 * 1024
                            || (total > 0 && received >= total)
                        {
                            last_tick = received;
                            progress(received, total);
                        }
                    }
                    Err(e) => {
                        err_here = Some(format!("下载中断: {e}"));
                        break;
                    }
                }
            }
            drop(file);
            if complete {
                break;
            }
            attempt += 1;
            last_err = err_here.unwrap_or_else(|| "未知错误".into());
            eprintln!(
                "[lyra-bili] 缓存中断（已下 {received} 字节，第 {attempt} 次续传）: {last_err}"
            );
            if attempt >= 3 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(800));
        }
        if !complete {
            let _ = std::fs::remove_file(&part);
            continue; // 换下一个候选 URL
        }
        std::fs::rename(&part, &dst).map_err(|e| {
            let _ = std::fs::remove_file(&part);
            format!("缓存落盘失败: {e}")
        })?;
        // 内容验证：防 CDN 节点错位（30280 URL 曾实际返回 avc1 视频轨）——
        // 解不出音频样本的文件作废，换下一个候选 URL 重下
        if !crate::bili_audio::probe_file_decodes(&dst) {
            eprintln!("[lyra-bili] 缓存内容校验失败（非音频轨），换源重试: {bvid}");
            let _ = std::fs::remove_file(&dst);
            continue;
        }
        // 成功候选的档位 id 即缓存音质（30251 Hi-Res / 30280 192kbps / …）
        let _ = conn.execute(
            "UPDATE bili_tracks SET cached=1, cache_quality=?2 WHERE id=?1",
            rusqlite::params![tid, qid],
        );
        return Ok(*qid);
    }
    let _ = std::fs::remove_file(&part);
    Err(format!("音频流下载失败: {last_err}"))
}

// ================= 测试 =================

#[cfg(test)]
mod tests {
    use super::*;

    /// 封面地址归一：明文 http 与协议相对地址都要升级成 https，https 保持不变
    #[test]
    fn cover_urls_upgrade_to_https() {
        assert_eq!(https_url("http://i0.hdslb.com/x.jpg"), "https://i0.hdslb.com/x.jpg");
        assert_eq!(https_url("//i1.hdslb.com/y.jpg"), "https://i1.hdslb.com/y.jpg");
        assert_eq!(https_url("https://i2.hdslb.com/z.jpg"), "https://i2.hdslb.com/z.jpg");
        assert_eq!(https_url("  http://a.example/b  "), "https://a.example/b");
    }

    /// WBI mixin key 派生（向量以真实 API 端到端验证为准——real_wbi_search
    /// 通过即签名正确；文档记忆向量末 4 位曾记错，勿再按 "...ba8" 改回）
    #[test]
    fn wbi_mixin_key_known_vector() {
        let k = wbi_mixin_key(
            "7cd084941338484aae1ad9425b84077c",
            "4932caff0ff746eab6f01bf08b70ac45",
        );
        assert_eq!(k, "ea1db124af3c7062474693fa704f4ff8");
    }

    /// 搜索接口辅助：标题高亮剥除 / 时长文本折算 / urlencode
    #[test]
    fn search_helpers() {
        assert_eq!(
            strip_em(r#"<em class="keyword">周杰伦</em> 晴天 MV"#),
            "周杰伦 晴天 MV"
        );
        assert_eq!(parse_hms("4:29"), 269.0);
        assert_eq!(parse_hms("1:02:03"), 3723.0);
        assert_eq!(parse_hms(""), 0.0);
        assert_eq!(urlencode("晴天 MV"), "%E6%99%B4%E5%A4%A9%20MV");
        // 签名过滤字符（!'()*）
        assert_eq!(
            urlencode(&"a!b'c".chars().filter(|c| !"!'()*".contains(*c)).collect::<String>()),
            "abc"
        );
    }

    /// 分 P 名净化：UP 未填名时 B 站塞时间戳数字 → 直接用视频总标题
    #[test]
    fn part_title_sanitize() {
        const BASE: &str = "跨时空合唱《倒带》";
        assert_eq!(sanitize_part_title("《倒带》", BASE), "《倒带》");
        assert_eq!(sanitize_part_title("1675529497", BASE), BASE);
        assert_eq!(sanitize_part_title("", BASE), BASE);
        assert_eq!(sanitize_part_title("  ", BASE), BASE);
        // 短数字是 UP 有意命名（如"01"），保留
        assert_eq!(sanitize_part_title("01", BASE), "01");
    }

    /// 真实 WBI 搜索端到端（验证签名表/算法；w_rid 错误会 -403；
    /// 搜索接口需登录态——从应用 config.json 加载 SESSDATA）
    /// cargo test real_wbi_search -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_wbi_search() {
        let cfg = std::path::PathBuf::from(env!("HOME"))
            .join("Library/Application Support/com.lyra.player/config.json");
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(&cfg).unwrap_or_default()) {
            if let Some(sd) = v["bili_sessdata"].as_str() {
                set_sessdata(sd);
            }
        }
        let mut c = BiliClient::new().unwrap();
        let r = c.search_videos("周杰伦 晴天 MV").unwrap();
        assert!(!r.is_empty(), "搜索结果为空");
        let i = &r[0];
        println!("首条: {} · {} · {}s · {} · {}播放 · {}弹幕", i.title, i.upper, i.duration, i.bvid, i.play, i.danmaku);
        assert!(i.danmaku > 0, "弹幕数应大于 0（响应 danmaku 字段）");
    }

    #[test]
    fn parses_season_url() {
        match parse_input("https://space.bilibili.com/690545051/lists/321306?type=season") {
            Ok(BiliRef::Season { mid, season_id }) => {
                assert_eq!(mid, 690545051);
                assert_eq!(season_id, 321306);
            }
            other => panic!("应解析为合集: {other:?}"),
        }
    }

    #[test]
    fn parses_video_url_and_bare_bvid() {
        match parse_input("https://www.bilibili.com/video/BV11XLv6mEKW/?p=1") {
            Ok(BiliRef::Video { bvid }) => assert_eq!(bvid, "BV11XLv6mEKW"),
            other => panic!("应解析为视频: {other:?}"),
        }
        match parse_input("BV1sJsHzjEtt") {
            Ok(BiliRef::Video { bvid }) => assert_eq!(bvid, "BV1sJsHzjEtt"),
            other => panic!("裸 BV 号应解析: {other:?}"),
        }
    }

    #[test]
    fn rejects_invalid_input() {
        assert!(parse_input("https://www.youtube.com/watch?v=x").is_err());
        assert!(parse_input("BV123").is_err()); // BV 号不足 12 位
        assert!(parse_input("").is_err());
    }

    /// 隐藏语义：仅当前歌单生效（同 bvid 跨歌单独立）
    #[test]
    fn hidden_is_playlist_scoped() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(db_test_schema()).unwrap();
        let pa = create_playlist(&conn, "A").unwrap();
        let pb = create_playlist(&conn, "B").unwrap();
        let a = Archive {
            bvid: "BV11XLv6mEKW".into(),
            title: "t".into(),
            duration: 100.0,
            cover: None,
            upper: None,
            cid: 1,
            pubdate: None,
            page: 1,
        };
        assert!(append_track(&conn, pa, &a).unwrap());
        assert!(append_track(&conn, pb, &a).unwrap());
        let (tida, tidb): (i64, i64) = conn
            .query_row(
                "SELECT (SELECT id FROM bili_tracks WHERE playlist_id=?1), (SELECT id FROM bili_tracks WHERE playlist_id=?2)",
                [pa, pb],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        hide_track(&conn, tida, true).unwrap();
        let d = playlist_detail(&conn, pa).unwrap();
        assert_eq!(d["tracks"].as_array().unwrap().len(), 0, "A 歌单应不显示");
        assert_eq!(d["hiddenCount"].as_i64().unwrap(), 1);
        let d = playlist_detail(&conn, pb).unwrap();
        assert_eq!(d["tracks"].as_array().unwrap().len(), 1, "B 歌单不受影响");
        assert_eq!(hidden_tracks(&conn, pa).len(), 1);
        hide_track(&conn, tida, false).unwrap();
        assert_eq!(playlist_detail(&conn, pa).unwrap()["tracks"].as_array().unwrap().len(), 1);
    }

    /// 合并导入/同步去重：UNIQUE(playlist_id, bvid) + INSERT OR IGNORE；position 续尾
    #[test]
    fn append_track_dedup_and_position() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(db_test_schema()).unwrap();
        let pid = create_playlist(&conn, "S").unwrap();
        for i in 0..3 {
            let a = Archive {
                bvid: format!("BV11XLv6mEK{i}"),
                title: format!("t{i}"),
                duration: 1.0,
                cover: None,
                upper: None,
                cid: 0,
                pubdate: None,
                page: 1,
            };
            assert!(append_track(&conn, pid, &a).unwrap());
        }
        let dup = Archive {
            bvid: "BV11XLv6mEK1".into(),
            title: "dup".into(),
            duration: 1.0,
            cover: None,
            upper: None,
            cid: 0,
            pubdate: None,
            page: 1,
        };
        assert!(!append_track(&conn, pid, &dup).unwrap(), "重复 bvid 应跳过新增");
        // 重复添加会刷新元数据（同步补齐老数据的通道）
        let title: String = conn
            .query_row(
                "SELECT title FROM bili_tracks WHERE playlist_id=?1 AND bvid=?2",
                rusqlite::params![pid, "BV11XLv6mEK1"],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "dup", "重复添加应刷新标题等元数据");
        let d = playlist_detail(&conn, pid).unwrap();
        assert_eq!(d["tracks"].as_array().unwrap().len(), 3);
        let next: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(position),-1)+1 FROM bili_tracks WHERE playlist_id=?1",
                [pid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(next, 3, "position 应续尾");
    }

    /// 真实网络确诊：sync 链路是否把 upper/pubdate 写进老数据行
    /// cargo test real_sync -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_sync_fills_upper_and_pubdate() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(db_test_schema()).unwrap();
        let pid = create_playlist(&conn, "t").unwrap();
        conn.execute(
            "UPDATE bili_playlists SET mid=690545051, season_id=321306 WHERE id=?1",
            [pid],
        )
        .unwrap();
        // 模拟 P1 导入的老数据行：upper/pubdate 均为 NULL
        conn.execute(
            "INSERT INTO bili_tracks(bvid,title,duration,playlist_id,position,added_at)
             VALUES('BV11XLv6mEKW','old',1,?1,0,1)",
            [pid],
        )
        .unwrap();
        let mut c = BiliClient::new().unwrap();
        let n = sync_playlist(&conn, &mut c, pid, &|_, _| {}).unwrap();
        println!("[db] sync done (page pull + view for upper)");
        let (upper, pubdate): (Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT upper, pubdate FROM bili_tracks WHERE bvid='BV11XLv6mEKW'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        println!("[db] after sync: upper={upper:?} pubdate={pubdate:?}");
        assert!(upper.is_some(), "UP 主应被补上");
        assert!(pubdate.is_some(), "发布日期应被补上");
    }

    /// 真实网络确诊：resolve_audio 返回的到底是什么轨
    /// cargo test real_resolve -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_resolve_returns_audio() {
        let mut c = BiliClient::new().unwrap();
        let (cid, urls, size) = c.resolve_audio("BV1rv411j7ad", 335503907).unwrap();
        println!("cid={cid} n_urls={} size={size}", urls.len());
        println!("url0={}", &urls[0][..100.min(urls[0].len())]);
        let http = cdn_client().unwrap();
        let resp = http
            .get(&urls[0])
            .header(reqwest::header::RANGE, "bytes=0-63")
            .send()
            .unwrap();
        println!("status={} content-range={:?}", resp.status(), resp.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok()));
        let b = resp.bytes().unwrap();
        println!("head_hex={:02x?}", &b[..32.min(b.len())]);
        println!("head_txt={}", String::from_utf8_lossy(&b));
    }

    /// 诊断：分 P 标题形态体检（单 P=总标题 / 多 P=part 名净化，两个真实样本）
    /// cargo test diag_title -- --ignored --nocapture
    #[test]
    #[ignore]
    fn diag_title() {
        let mut c = BiliClient::new().unwrap();
        for bvid in ["BV19t4y1X7LJ", "BV12u411k7Vk"] {
            let (title, pages) = c.video_pages(bvid).unwrap();
            println!("== {bvid} 总标题 = {title:?} P 数 = {}", pages.len());
            for p in pages.iter().take(8) {
                println!("  page={} cid={} title={:?}", p.page, p.cid, p.title);
            }
        }
    }

    fn db_test_schema() -> &'static str {
        // 与最新迁移（v11）一致的表结构（测试独立，不依赖 open()）。
        // 新增列必须同步这里——playlist_detail 的 SELECT 静默失败会表现为"曲目消失"
        "CREATE TABLE bili_playlists(
            id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, cover TEXT,
            mid INTEGER, season_id INTEGER, src_bvid TEXT, src_url TEXT, subscribed INTEGER NOT NULL DEFAULT 0,
            last_synced_at INTEGER NOT NULL DEFAULT 0, has_new INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
         CREATE TABLE bili_tracks(
            id INTEGER PRIMARY KEY AUTOINCREMENT, bvid TEXT NOT NULL,
            cid INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, cover TEXT,
            duration REAL NOT NULL DEFAULT 0, upper TEXT, pubdate INTEGER,
            playlist_id INTEGER NOT NULL REFERENCES bili_playlists(id) ON DELETE CASCADE,
            position INTEGER NOT NULL, page INTEGER NOT NULL DEFAULT 1,
            lyrics TEXT,
            hidden INTEGER NOT NULL DEFAULT 0,
            cached INTEGER NOT NULL DEFAULT 0, cache_quality INTEGER, added_at INTEGER NOT NULL,
            UNIQUE(playlist_id, bvid, cid));
         CREATE INDEX idx_bili_tracks_pl ON bili_tracks(playlist_id, position);"
    }

    /// 分 P：同 bvid 不同 cid 各自独立成曲，重复添加（同 P）幂等
    #[test]
    fn multi_page_tracks_independent() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(db_test_schema()).unwrap();
        let pid = create_playlist(&conn, "t").unwrap();
        let p1 = Archive { bvid: "BV1up4y1X7cj".into(), title: "P1".into(), duration: 180.0, cover: None, upper: None, cid: 111, pubdate: None, page: 1 };
        let p2 = Archive { bvid: "BV1up4y1X7cj".into(), title: "P2".into(), duration: 200.0, cover: None, upper: None, cid: 222, pubdate: None, page: 2 };
        assert!(append_track(&conn, pid, &p1).unwrap());
        assert!(append_track(&conn, pid, &p2).unwrap(), "同 bvid 不同 cid 应各自成曲");
        assert!(!append_track(&conn, pid, &p2).unwrap(), "同 P 重复添加幂等");
        let d = playlist_detail(&conn, pid).unwrap();
        assert_eq!(d["tracks"].as_array().unwrap().len(), 2);
        let page2: i64 = conn
            .query_row("SELECT page FROM bili_tracks WHERE cid=222", [], |r| r.get(0))
            .unwrap();
        assert_eq!(page2, 2, "page 列应写入");
    }
    /// 诊断：用户反馈解析不对的链接全链路
    #[test]
    #[ignore]
    fn diag_bv1bxw() {
        let url = "https://www.bilibili.com/video/BV1BxwXzAE7R/?spm_id_from=333.337.search-card.all.click&vd_source=9b1639868ceff6156f3f05ea2a4097af";
        let r = parse_input(url).unwrap();
        println!("parse = {r:?}");
        let bvid = match r { BiliRef::Video { bvid } => bvid, _ => panic!("非视频") };
        let mut c = BiliClient::new().unwrap();
        let (title, pages) = c.video_pages(&bvid).unwrap();
        println!("总标题 = {title}");
        println!("P 数 = {}", pages.len());
        for p in &pages {
            println!("  cid={} dur={} page={} upper={:?} cover={:?} title={}",
                p.cid, p.duration, p.page, p.upper,
                p.cover.as_ref().map(|s| &s[..40.min(s.len())]), p.title);
        }
        let (cid, urls, size) = c.resolve_audio(&bvid, pages[0].cid).unwrap();
        println!("resolve cid={cid} urls={} size={size}", urls.len());
        let rd = crate::bili_audio::HttpRangeReader::new(&urls[0]);
        println!("HttpRangeReader = {:?}", rd.map(|_| "ok").map_err(|e| e));
    }

}