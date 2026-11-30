//! 在线封面本地缓存：B 站图床（hdslb / biliimg）的封面按 URL 哈希落盘，
//! 首次联网下载后渲染直接读本地文件（asset 协议），之后断网也能显示。
//!
//! 故意不放进 `covers/`：那是本地曲库的封面目录，有"清理未引用封面"逻辑，
//! 混放会被当成孤儿文件删掉。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// 单张封面上限（正常 20–200 KB；超过视为异常响应不落盘）
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// 目录文件数上限与清理后保留数（长时间订阅/换歌单的兜底，避免无限增长）
const MAX_FILES: usize = 400;
const KEEP_FILES: usize = 300;

fn cache_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .expect("no app data dir")
        .join("bili_covers");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn key(url: &str) -> String {
    use md5::{Digest, Md5};
    let mut h = Md5::new();
    h.update(url.as_bytes());
    format!("{:x}", h.finalize())
}

fn ext_for(content_type: &str) -> &'static str {
    if content_type.contains("png") {
        "png"
    } else if content_type.contains("webp") {
        "webp"
    } else if content_type.contains("gif") {
        "gif"
    } else if content_type.contains("avif") {
        "avif"
    } else {
        "jpg"
    }
}

fn find_existing(dir: &Path, url: &str) -> Option<PathBuf> {
    let k = key(url);
    ["jpg", "png", "webp", "gif", "avif"]
        .iter()
        .map(|e| dir.join(format!("{k}.{e}")))
        .find(|p| p.is_file())
}

/// 超过上限时按 mtime 删最旧的一批（封面对应曲目可能已不在任何歌单里）
fn evict(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().ends_with(".tmp"))
        .filter_map(|e| {
            let md = e.metadata().ok()?;
            if !md.is_file() {
                return None;
            }
            Some((md.modified().ok()?, e.path()))
        })
        .collect();
    if files.len() <= MAX_FILES {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let remove = files.len().saturating_sub(KEEP_FILES);
    for (_, p) in files.into_iter().take(remove) {
        let _ = std::fs::remove_file(p);
    }
}

/// 共用一个 blocking client：一个播放列表首屏可能几十张封面，避免反复建连接池
fn http() -> &'static reqwest::blocking::Client {
    static CLIENT: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new())
    })
}

fn cacheable(url: &str) -> bool {
    let u = url.trim();
    u.starts_with("https://") && u.len() <= 600
}

/// 确保单张封面已缓存，返回本地路径。只接受 https（库里已是 https），
/// 其它协议/空地址直接跳过；下载失败返回 None（前端继续用远程 URL）。
pub fn ensure(app: &AppHandle, url: &str) -> Option<PathBuf> {
    ensure_in(&cache_dir(app), url)
}

/// 目录内实现（与 AppHandle 解耦，便于测试）
fn ensure_in(dir: &Path, url: &str) -> Option<PathBuf> {
    let url = url.trim();
    if !cacheable(url) {
        return None;
    }
    if let Some(p) = find_existing(dir, url) {
        return Some(p);
    }
    let resp = http().get(url).send().ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();
    if !ct.starts_with("image/") {
        return None;
    }
    let bytes = resp.bytes().ok()?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return None;
    }
    let ext = ext_for(&ct);
    let dst = dir.join(format!("{}.{ext}", key(url)));
    let tmp = dir.join(format!("{}.{ext}.tmp", key(url)));
    // 先写临时文件再 rename：并发渲染/切换歌单时不会读到写了一半的图片
    if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &dst).is_ok() {
        evict(dir);
        Some(dst)
    } else {
        let _ = std::fs::remove_file(&tmp);
        None
    }
}

/// 批量缓存，返回 URL → 本地绝对路径（失败的 URL 不出现在结果里）
pub fn ensure_many(app: &AppHandle, urls: Vec<String>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for u in urls.into_iter().take(300) {
        if let Some(p) = ensure(app, &u) {
            if let Some(s) = p.to_str() {
                out.insert(u, s.to_string());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lyra-cover-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn existing_cache_hit_needs_no_network() {
        let d = tmp_dir("hit");
        let url = "https://i0.hdslb.com/bfs/archive/abc.jpg";
        let f = d.join(format!("{}.jpg", key(url)));
        std::fs::write(&f, b"x").unwrap();
        assert_eq!(find_existing(&d, url), Some(f.clone()));
        // 换一个扩展也命中（远端内容类型可能变过）
        std::fs::remove_file(&f).unwrap();
        let p = d.join(format!("{}.webp", key(url)));
        std::fs::write(&p, b"x").unwrap();
        assert_eq!(find_existing(&d, url), Some(p));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_https_is_cacheable() {
        assert!(cacheable("https://i0.hdslb.com/x.jpg"));
        assert!(!cacheable("http://i0.hdslb.com/x.jpg"));
        assert!(!cacheable("//i0.hdslb.com/x.jpg"));
        assert!(!cacheable("  "));
        assert!(!cacheable(&format!("https://x/{}", "a".repeat(600))));
    }

    #[test]
    fn content_type_maps_to_extension() {
        assert_eq!(ext_for("image/jpeg"), "jpg");
        assert_eq!(ext_for("image/png"), "png");
        assert_eq!(ext_for("image/webp; charset=binary"), "webp");
        assert_eq!(ext_for("image/gif"), "gif");
        assert_eq!(ext_for("image/avif"), "avif");
        assert_eq!(ext_for("text/html"), "jpg");
    }
}
