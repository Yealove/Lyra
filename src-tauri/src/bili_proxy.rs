//! MSE 播放器流协议（设计：docs/在线歌单-B站.md P3）
//! B 站 CDN 强制校验 Referer 且 WebView fetch 不能自定义请求头，iframe 官方
//! 播放器又无登录态（360P 上限）——注册 Tauri 自定义协议 `bs://`（WebView 中
//! 表现为 http://bs.localhost/stream?...）做流中转：
//!   → 查库拿 bvid/cid → playurl resolve（带 SESSDATA，画质随登录态）
//!   → 向 B 站 CDN 发 Range 请求（Referer + UA）→ 整段返回
//! 前端 MSE 双 SourceBuffer（video avc1 + audio mp4a）喂 <video>，
//! 分段 Range fetch（每段 2MB）控制内存。
//! （曾用 tiny_http 起本机端口——macOS WKWebView 无 Info.plist 时 ATS
//! 拦截明文 http://127.0.0.1，自定义协议无此问题）

use rusqlite::Connection;
use std::sync::Mutex;

/// resolve 结果缓存：key = "{bvid}:{cid}:{kind}:{id}" → (urls, mime)
static RESOLVE_CACHE: Mutex<Vec<(String, Vec<String>, String)>> = Mutex::new(Vec::new());

/// 协议处理器（main.rs register_uri_scheme_protocol("bs", ...) 挂载）
pub fn handle_protocol(
    app: &tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let url = request.uri().to_string();
    // 兼容两种形式与编码：bs://localhost/stream?x 或 http://bs.localhost/%2Fstream%3Fx
    let decoded = percent_decode(&url);
    let query = decoded.split_once('?').map(|(_, q)| q.to_string()).unwrap_or_default();
    let path = decoded
        .split_once("://")
        .map(|(_, r)| r)
        .unwrap_or(decoded.as_str())
        .split('?')
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();

    // 所有响应带 CORS 头：页面 origin（dev: 127.0.0.1:1430 / prod: tauri.localhost）
    // 与协议 origin 不同，无 ACAO 的响应（含 404）会被 WebView fetch 的 access control 拒绝
    let err = |code: u16, msg: String| {
        tauri::http::Response::builder()
            .status(code)
            .header("Access-Control-Allow-Origin", "*")
            .body(msg.into_bytes())
            .unwrap()
    };

    if path != "stream" {
        return err(404, "not found".into());
    }
    let (Some(tid), Some(kind), Some(id)) =
        (qp(&query, "tid"), qp(&query, "kind"), qp(&query, "id"))
    else {
        return err(400, "bad params".into());
    };
    let tid: i64 = match tid.parse() {
        Ok(v) => v,
        Err(_) => return err(400, "bad tid".into()),
    };
    let range: Option<String> = request
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let db_path = crate::db::db_path(app);
    let (urls, ctype) = match resolve(&db_path, tid, &kind, &id) {
        Ok(v) => v,
        Err(e) => return err(502, format!("resolve: {e}")),
    };

    let http = match crate::bili::cdn_client() {
        Ok(c) => c,
        Err(e) => return err(500, e),
    };
    for u in urls.iter() {
        let mut rb = http.get(u);
        if let Some(r) = &range {
            rb = rb.header("Range", r);
        }
        let resp = match rb.send() {
            Ok(r) => r,
            Err(_) => continue,
        };
        let st = resp.status();
        if !st.is_success() {
            continue;
        }
        let mut out = tauri::http::Response::builder()
            .status(st.as_u16())
            .header("Content-Type", &ctype)
            .header("Accept-Ranges", "bytes")
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Allow-Headers", "Range");
        for h in resp.headers() {
            if matches!(h.0.as_str(), "content-range" | "content-length") {
                out = out.header(h.0.clone(), h.1.clone());
            }
        }
        let bytes = match resp.bytes() {
            Ok(b) => b,
            Err(_) => continue,
        };
        return out.body(bytes.to_vec()).unwrap();
    }
    err(502, "upstream unavailable".into())
}

/// 查询参数解析（极简：a=b&c=d）
fn qp(query: &str, key: &str) -> Option<String> {
    for kv in query.split('&') {
        if let Some((k, v)) = kv.split_once('=') {
            if k == key {
                return Some(percent_decode(v));
            }
        }
    }
    None
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Some(hex) = std::str::from_utf8(&b[i + 1..i + 3]).ok() {
                    if let Ok(v) = u8::from_str_radix(hex, 16) {
                        out.push(v);
                        i += 3;
                        continue;
                    }
                }
                out.push(b[i]);
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// resolve：video=指定清晰度轨（avc1 优先）；audio=多档降级
fn resolve(db_path: &std::path::Path, tid: i64, kind: &str, id: &str) -> Result<(Vec<String>, String), String> {
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    let (bvid, cid): (String, i64) = conn
        .query_row(
            "SELECT bvid, cid FROM bili_tracks WHERE id=?1",
            [tid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("曲目不存在: {e}"))?;
    let cache_key = format!("{bvid}:{cid}:{kind}:{id}");
    {
        let c = RESOLVE_CACHE.lock().unwrap();
        if let Some((_, urls, mime)) = c.iter().find(|(k, _, _)| *k == cache_key) {
            return Ok((urls.clone(), mime.clone()));
        }
    }
    let mut client = crate::bili::BiliClient::new()?;
    let want_id: i64 = id.parse().unwrap_or(0);
    let (cid, urls, mime) = client.resolve_media(&bvid, cid, kind, want_id)?;
    if cid > 0 {
        let _ = conn.execute(
            "UPDATE bili_tracks SET cid=?1 WHERE id=?2 AND (cid=0 OR cid<>?1)",
            rusqlite::params![cid, tid],
        );
    }
    let mut c = RESOLVE_CACHE.lock().unwrap();
    if c.len() > 64 {
        c.clear();
    }
    c.push((cache_key, urls.clone(), mime.clone()));
    Ok((urls, mime))
}

/// 播放器清单：视频轨（清晰度）+ codecs，前端 MSE 构造用。
/// async + spawn_blocking：resolve 含网络，同步命令会阻塞主线程
#[tauri::command]
pub async fn bili_media_manifest(
    app: tauri::AppHandle,
    tid: i64,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db_path = crate::db::db_path(&app);
        let conn = Connection::open(&db_path).map_err(|e| e.to_string())?;
        let (bvid, cid): (String, i64) = conn
            .query_row(
                "SELECT bvid, cid FROM bili_tracks WHERE id=?1",
                [tid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| format!("曲目不存在: {e}"))?;
        let mut client = crate::bili::BiliClient::new()?;
        client.media_manifest(&bvid, cid)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 清晰度 id → 用户可读名
pub fn quality_name(id: i64) -> &'static str {
    match id {
        16 => "360P",
        32 => "480P",
        64 => "720P",
        74 => "720P60",
        80 => "1080P",
        112 => "1080P+",
        116 => "1080P60",
        120 => "4K",
        125 => "HDR",
        126 => "杜比视界",
        30216 => "64kbps",
        30232 => "132kbps",
        30280 => "192kbps",
        30250 => "杜比全景声",
        30251 => "Hi-Res",
        _ => "自动",
    }
}
