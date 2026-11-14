//! MSE 播放器本地代理（设计：docs/在线歌单-B站.md P3）
//! B 站 CDN 强制校验 Referer 且 WebView <video>/fetch 不能自定义请求头，
//! iframe 官方播放器又无登录态（360P 上限）——本机起 HTTP 代理中转：
//! WebView fetch http://127.0.0.1:{port}/bili/stream?tid=&kind=&id=
//!   → 查库拿 bvid/cid → playurl resolve（带 SESSDATA，视频清晰度随登录态）
//!   → 向 B 站 CDN 发 Range 请求（Referer + UA）→ 流式转发响应体
//! 前端用 MSE 双 SourceBuffer（video avc1 + audio mp4a）喂 <video>。

use rusqlite::Connection;
use std::io::Write;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::Duration;

static PROXY_PORT: AtomicU16 = AtomicU16::new(0);
/// resolve 结果缓存：key = "{bvid}:{cid}:{kind}:{id}" → (urls, content_type)
static RESOLVE_CACHE: Mutex<Vec<(String, Vec<String>, String)>> = Mutex::new(Vec::new());

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

pub fn proxy_port() -> u16 {
    PROXY_PORT.load(Ordering::Relaxed)
}

/// 启动代理（setup 时调用一次）。端口写入全局，前端经命令获取
pub fn start(db_path: std::path::PathBuf) {
    std::thread::Builder::new()
        .name("lyra-bili-proxy".into())
        .spawn(move || {
            let server = match tiny_http::Server::http("127.0.0.1:0") {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[lyra-bili-proxy] 启动失败: {e}");
                    return;
                }
            };
            let port = match server.server_addr() {
                tiny_http::ListenAddr::IP(a) => a.port(),
                _ => 0,
            };
            PROXY_PORT.store(port, Ordering::Relaxed);
            eprintln!("[lyra-bili-proxy] listening 127.0.0.1:{port}");
            for request in server.incoming_requests() {
                handle(request, &db_path);
            }
        })
        .ok();
}

/// 查询参数解析（极简：?a=b&c=d）
fn qp(url: &str, key: &str) -> Option<String> {
    let q = url.split_once('?')?.1;
    for kv in q.split('&') {
        let (k, v) = kv.split_once('=')?;
        if k == key {
            return Some(percent_decode(v));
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

fn handle(mut request: tiny_http::Request, db_path: &std::path::Path) {
    let url = request.url().to_string();
    // 只服务流端点（后续可扩展 /bili/resolve）
    if !url.starts_with("/bili/stream") {
        let _ = request.respond(tiny_http::Response::from_string("not found").with_status_code(404));
        return;
    }
    let (Some(tid), Some(kind), Some(id)) = (qp(&url, "tid"), qp(&url, "kind"), qp(&url, "id")) else {
        let _ = request.respond(tiny_http::Response::from_string("bad params").with_status_code(400));
        return;
    };
    let tid: i64 = match tid.parse() { Ok(v) => v, Err(_) => {
        let _ = request.respond(tiny_http::Response::from_string("bad tid").with_status_code(400));
        return;
    }};
    let range: Option<String> = request
        .headers()
        .iter()
        .find(|h| h.field.as_str().as_str() == "range")
        .map(|h| h.value.as_str().to_string());

    // resolve（带缓存；kind=video 时按清晰度 id 选轨，audio 用既有多档降级）
    let (urls, ctype) = match resolve(db_path, tid, &kind, &id) {
        Ok(v) => v,
        Err(e) => {
            let _ = request.respond(tiny_http::Response::from_string(format!("resolve: {e}")).with_status_code(502));
            return;
        }
    };

    // 逐候选拉流（带 Range 透传），成功即流式转发
    let http = match crate::bili::cdn_client() {
        Ok(c) => c,
        Err(e) => {
            let _ = request.respond(tiny_http::Response::from_string(e).with_status_code(500));
            return;
        }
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
        // 透传头（Content-Range/Content-Length/Accept-Ranges + 编码类型）
        let mut out = tiny_http::Response::empty(st.as_u16()).with_header(
            tiny_http::Header::from_bytes(&b"Content-Type"[..], ctype.as_bytes()).unwrap(),
        );
        for h in resp.headers() {
            let name = h.0.as_str().to_ascii_lowercase();
            if matches!(name.as_str(), "content-range" | "content-length" | "accept-ranges") {
                if let Ok(hd) = tiny_http::Header::from_bytes(h.0.as_str().as_bytes(), h.1.as_bytes()) {
                    out = out.with_header(hd);
                }
            }
        }
        // tiny_http Response::empty 接收 Read；reqwest blocking Response 实现 Read
        let _ = request.respond(out.with_data(resp, None));
        return;
    }
    let _ = request.respond(tiny_http::Response::from_string("upstream unavailable").with_status_code(502));
}

/// resolve：video=指定清晰度轨（avc1 优先，hev1 兜底）；audio=多档降级
fn resolve(
    db_path: &std::path::Path,
    tid: i64,
    kind: &str,
    id: &str,
) -> Result<(Vec<String>, String), String> {
    let cache_key = format!("{tid}:{kind}:{id}");
    {
        let c = RESOLVE_CACHE.lock().unwrap();
        if let Some((_, urls, ct)) = c.iter().find(|(k, _, _)| *k == cache_key) {
            return Ok((urls.clone(), ct.clone()));
        }
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    let (bvid, cid): (String, i64) = conn
        .query_row(
            "SELECT bvid, cid FROM bili_tracks WHERE id=?1",
            [tid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("曲目不存在: {e}"))?;
    let mut client = crate::bili::BiliClient::new()?;
    let want_id: i64 = id.parse().unwrap_or(0);
    let (cid, urls, ctype) = client.resolve_media(&bvid, cid, kind, want_id)?;
    if cid > 0 {
        let _ = conn.execute(
            "UPDATE bili_tracks SET cid=?1 WHERE id=?2 AND (cid=0 OR cid<>?1)",
            rusqlite::params![cid, tid],
        );
    }
    let mut c = RESOLVE_CACHE.lock().unwrap();
    if c.len() > 64 {
        c.clear(); // 简单容量控制
    }
    c.push((cache_key, urls.clone(), ctype.clone()));
    Ok((urls, ctype))
}

/// 播放器清单：视频轨（清晰度）+ 音频轨，前端 MSE 构造用
#[tauri::command]
pub fn bili_media_manifest(
    app: tauri::AppHandle,
    tid: i64,
) -> Result<serde_json::Value, String> {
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
    let manifest = client.media_manifest(&bvid, cid)?;
    Ok(manifest)
}

/// 代理端口（前端拼流地址用）
#[tauri::command]
pub fn bili_proxy_port() -> u16 {
    proxy_port()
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

#[allow(dead_code)]
fn unused(_: Duration) {}
