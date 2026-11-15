//! B 站音乐模式独立音频管线（设计见 docs/在线歌单-B站.md §4.2/4.3）
//! 与本地 Hi-Fi 管线（audio.rs）物理隔离：自建第二个 OutputStream，零修改核心。
//! 简化链路：不做 rubato/交叉淡入（192k lossy 无 bit-perfect 意义）；
//! EQ 已接入——EqSrc 消费端滤波，与本地管线共用 EqProcessor/EqShared
//! （set_eq 命令双推送，独立 OutputStream 各自消费）。
//! rodio 内置线性转换直通；Source 内同步解码（互斥保证同时仅一路出声，
//! HttpRangeReader 4MB 大块预取使 next() 绝大多数走内存）。

use crate::audio::{EqProcessor, EqShared};
use rodio::{Decoder, OutputStream, Sink, Source};
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Read + Seek 抽象（File 与 HttpRangeReader 统一装箱）
pub trait ReadSeek: Read + Seek + Send + Sync {}
impl<T: Read + Seek + Send + Sync> ReadSeek for T {}

/// HTTP Range 流式读取器（Read + Seek 供 rodio Decoder 使用）：
/// - 大块预取（4MB ≈ 170s@192kbps），顺序播放基本一次网络往返
/// - Seek 即改偏移清缓冲（fMP4 的 sidx 索引使 seek 落点少且近）
/// - 必带 Referer（B 站 CDN 403 红线）；URL 过期由上层重新 resolve 后重建
pub struct HttpRangeReader {
    http: reqwest::blocking::Client,
    url: String,
    pos: u64,
    len: u64,
    buf: Vec<u8>,
    buf_start: u64,
}

impl HttpRangeReader {
    pub fn new(url: &str) -> Result<Self, String> {
        let http = crate::bili::cdn_client()?;
        // Range 0-31 探长度 + 验证文件头：Content-Range 带总长；头 32 字节
        // 检查 ftyp brand——CDN 节点错位时 30280（音频档）URL 会实际返回
        // avc1/hev1 视频轨，提前拒绝让上层换 backupUrl
        let resp = http
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-31")
            .send()
            .map_err(|e| format!("音频流连接失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("音频流返回 HTTP {}（URL 可能已过期）", resp.status()));
        }
        let len = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.rsplit('/').next())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let head: Vec<u8> = resp.bytes().map_err(|e| format!("读流头失败: {e}"))?.to_vec();
        if head.len() >= 12 && &head[4..8] == b"ftyp" {
            let brand = &head[8..12];
            for bad in [b"avc1", b"hev1", b"hvc1", b"av01"] {
                if brand == bad {
                    return Err("CDN 节点内容错位（返回视频轨）".into());
                }
            }
        }
        if len == 0 {
            return Err("音频流长度未知".into());
        }
        Ok(Self { http, url: url.to_string(), pos: 0, len, buf: Vec::new(), buf_start: 0 })
    }

    fn fetch(&mut self, want: u64) -> std::io::Result<()> {
        if self.pos >= self.len {
            return Ok(());
        }
        let start = self.pos;
        // 首块小拉取（256KB：ftyp+moov+sidx+首 moof 足够 probe 快速返回），
        // 顺序播放后的大块预取再上 4MB——sink 线程单次网络读的滞留时间可控
        let want = if self.buf.is_empty() && start < 256 * 1024 {
            want.min(256 * 1024)
        } else {
            want
        };
        let end = (start + want - 1).min(self.len - 1);
        let resp = self
            .http
            .get(&self.url)
            .header(reqwest::header::RANGE, format!("bytes={start}-{end}"))
            .send()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, format!("拉流失败: {e}")))?;
        if !resp.status().is_success() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("拉流 HTTP {}", resp.status()),
            ));
        }
        let bytes = resp
            .bytes()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, format!("读流失败: {e}")))?;
        self.buf = bytes.to_vec();
        self.buf_start = start;
        Ok(())
    }

}

impl Read for HttpRangeReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.pos >= self.len {
                return Ok(0);
            }
            let in_buf = self.pos >= self.buf_start
                && self.pos < self.buf_start + self.buf.len() as u64;
            if in_buf {
                let off = (self.pos - self.buf_start) as usize;
                let n = (self.buf.len() - off).min(out.len());
                out[..n].copy_from_slice(&self.buf[off..off + n]);
                self.pos += n as u64;
                return Ok(n);
            }
            self.fetch(4 * 1024 * 1024)?;
            if self.buf.is_empty() {
                return Ok(0); // 意外空响应按 EOF（上层会 ended）
            }
        }
    }
}

impl Seek for HttpRangeReader {
    fn seek(&mut self, p: SeekFrom) -> std::io::Result<u64> {
        self.pos = match p {
            SeekFrom::Start(n) => n,
            SeekFrom::End(n) => (self.len as i64 + n).max(0) as u64,
            SeekFrom::Current(n) => (self.pos as i64 + n).max(0) as u64,
        };
        Ok(self.pos)
    }
}

// ================= 播放管线 =================

pub enum BiliCmd {
    /// 携带**已构造**的 Decoder（构造含 probe 网络读，必须在命令/预取线程完成——
    /// 音频线程只做 sink 操作，任何同步 IO 都会阻塞 Pause/切歌命令的处理）
    /// start_ms：解码器已预先定位到的起点（seek 重建路径用；普通加载传 0）
    Play { dec: Decoder<Box<dyn ReadSeek>>, duration: f64, tid: i64, start_ms: u64 },
    Pause,
    Resume,
    Seek(u64 /*ms*/),
    Volume(f32),
    Stop,
}

/// 跨线程共享播放快照（全原子，天然 Send+Sync；模式同 audio.rs SharedState）
pub struct BiliShared {
    pub playing: AtomicBool,
    pub pos_base_ms: AtomicU64,
    pub last_resume: Mutex<Option<Instant>>,
    /// sink 耗尽自然播完（音频线程检测；ticker 据此推进队列）
    pub ended: AtomicBool,
    pub loaded: AtomicBool,
    pub cur_duration_ms: AtomicU64,
    pub cur_tid: AtomicI64,
    /// f32 bits
    pub volume: AtomicU32,
    /// 加载错误（resolve/解码失败；ticker 读取后清零）
    pub load_error: Mutex<Option<String>>,
    /// seek 触发解码器内部 panic 后的恢复请求：目标 ms（u64::MAX=无请求）。
    /// ticker 取走后重载当前曲并从该位置继续（解码器状态不可信时唯一可靠恢复）
    pub seek_reload_ms: AtomicU64,
    /// 本曲是否已尝试过重载恢复（同一曲只试一次，防"重载→seek→再 panic"死循环）
    pub seek_reload_tried: AtomicBool,
    /// seek 重建保护窗口（Unix ms）：窗口内 check_ended 不判播完——
    /// 重建解码器需 0.5-1.5s，期间旧 sink 位置可能逼近末尾被误判成"播完"切歌
    pub seek_guard_ms: AtomicU64,
}

impl BiliShared {
    fn new() -> Self {
        Self {
            playing: AtomicBool::new(false),
            pos_base_ms: AtomicU64::new(0),
            last_resume: Mutex::new(None),
            ended: AtomicBool::new(false),
            loaded: AtomicBool::new(false),
            cur_duration_ms: AtomicU64::new(0),
            cur_tid: AtomicI64::new(-1),
            volume: AtomicU32::new(f32::to_bits(0.8)),
            load_error: Mutex::new(None),
            seek_reload_ms: AtomicU64::new(u64::MAX),
            seek_reload_tried: AtomicBool::new(false),
            seek_guard_ms: AtomicU64::new(0),
        }
    }
}

pub struct BiliPlayer {
    pub tx: Sender<BiliCmd>,
    pub st: Arc<BiliShared>,
    /// 播放队列（bili_tracks.id）
    pub queue: Mutex<Vec<i64>>,
    pub cur_index: AtomicI64,
    /// 队列来源歌单（会话恢复后前端回填上下文用）
    pub cur_pid: AtomicI64,
    /// 会话恢复的起始位置（ms）：下次 load 完成后 seek 一次并清零
    pub pending_pos_ms: AtomicU64,
    /// 随机播放（跟随全局 shuffle 设置；顺序模式列表循环）
    pub shuffle: AtomicBool,
    /// 当前曲的音频流 URL（seek 重建解码器时复用，省一次 resolve 网络往返）
    pub cur_url: Mutex<Option<String>>,
    /// EQ 共享参数（独立管线独立实例；set_eq 命令同时推送本地与 B 站两侧，
    /// 音频线程消费端原子读取、下一样本即生效）
    pub eq: Arc<EqShared>,
}

impl BiliPlayer {
    pub fn new() -> Result<Self, String> {
        let (tx, rx) = std::sync::mpsc::channel::<BiliCmd>();
        let st = Arc::new(BiliShared::new());
        let st2 = st.clone();
        let eq = Arc::new(EqShared::new());
        let eq2 = eq.clone();
        std::thread::Builder::new()
            .name("lyra-bili-audio".into())
            .spawn(move || bili_audio_thread(rx, st2, eq2))
            .map_err(|e| format!("启动 B 站音频线程失败: {e}"))?;
        Ok(Self {
            tx,
            st,
            queue: Mutex::new(Vec::new()),
            cur_index: AtomicI64::new(-1),
            cur_pid: AtomicI64::new(-1),
            pending_pos_ms: AtomicU64::new(0),
            shuffle: AtomicBool::new(false),
            cur_url: Mutex::new(None),
            eq,
        })
    }

    pub fn stop(&self) {
        let _ = self.tx.send(BiliCmd::Stop);
        self.cur_index.store(-1, Ordering::Relaxed);
        self.st.cur_tid.store(-1, Ordering::Relaxed);
    }

    pub fn position_ms(&self) -> u64 {
        let base = self.st.pos_base_ms.load(Ordering::Relaxed);
        if let Some(t) = *self.st.last_resume.lock().unwrap() {
            if self.st.playing.load(Ordering::Relaxed) {
                return base + t.elapsed().as_millis() as u64;
            }
        }
        base
    }

    /// EQ 参数写入（音频线程消费端原子读取，下一样本即生效）——
    /// 与本地 Player::set_eq 同构，set_eq 命令两侧同时推送
    pub fn set_eq(&self, enabled: bool, gains: &[f32], tone_on: bool, bass: f32, treble: f32) {
        self.eq.enabled.store(enabled, Ordering::Relaxed);
        self.eq.set_gains(gains);
        self.eq.set_tone(tone_on, bass, treble);
    }
}

/// sink 实际消费的样本计数（诊断用：播放态但计数不涨 = 解码链断）
pub static SAMPLES_FED: AtomicU64 = AtomicU64::new(0);

/// 共享 Decoder 的 Source 包装（seek 需要在 Decoder 上调用 try_seek，
/// 而 decoder 已 move 进 Sink——与 audio.rs SharedDec 同一手法）
struct SharedDecSrc {
    dec: Arc<Mutex<Option<Decoder<Box<dyn ReadSeek>>>>>,
}

impl Iterator for SharedDecSrc {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        let mut g = self.dec.lock().unwrap_or_else(|p| p.into_inner());
        let s = g.as_mut()?.next();
        if s.is_some() {
            SAMPLES_FED.fetch_add(1, Ordering::Relaxed);
        }
        s
    }
}

impl Source for SharedDecSrc {
    fn current_frame_len(&self) -> Option<usize> {
        self.dec.lock().unwrap_or_else(|p| p.into_inner()).as_ref().and_then(|d| d.current_frame_len())
    }
    fn channels(&self) -> u16 {
        self.dec.lock().unwrap_or_else(|p| p.into_inner()).as_ref().map(|d| d.channels()).unwrap_or(2)
    }
    fn sample_rate(&self) -> u32 {
        self.dec.lock().unwrap_or_else(|p| p.into_inner()).as_ref().map(|d| d.sample_rate()).unwrap_or(44100)
    }
    fn total_duration(&self) -> Option<std::time::Duration> {
        self.dec.lock().unwrap_or_else(|p| p.into_inner()).as_ref().and_then(|d| d.total_duration())
    }
}

/// EQ 消费端滤波包装：SharedDecSrc 解出的样本先过 EQ 再喂 sink。
/// 与本地管线共用 EqProcessor（f64 系数、headroom 防削波、平坦段直通——
/// EQ/音调全关时零开销 bit-exact）；参数经 Arc<EqShared> 原子共享，
/// set_eq 推送后下一样本即用新系数。系数按**源采样率**计算：
/// 样本在 rodio 线性转换层之前仍处于源率，滤波必须在转换前完成才准确。
struct EqSrc {
    inner: SharedDecSrc,
    eqp: EqProcessor,
    eq: Arc<EqShared>,
    ch_i: usize,
    ch_n: usize,
}

impl Iterator for EqSrc {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        let s = self.inner.next()?;
        let enabled = self.eq.enabled.load(Ordering::Relaxed);
        let gains = self.eq.gains();
        let tone = self.eq.tone();
        let y = self.eqp.process(s, self.ch_i, &gains, enabled, tone);
        self.ch_i = (self.ch_i + 1) % self.ch_n;
        Some(y)
    }
}

impl Source for EqSrc {
    fn current_frame_len(&self) -> Option<usize> {
        self.inner.current_frame_len()
    }
    fn channels(&self) -> u16 {
        self.inner.channels()
    }
    fn sample_rate(&self) -> u32 {
        self.inner.sample_rate()
    }
    fn total_duration(&self) -> Option<std::time::Duration> {
        self.inner.total_duration()
    }
}

/// 专用音频线程：唯一持有 B 站侧 OutputStream / Sink / Decoder
fn bili_audio_thread(rx: Receiver<BiliCmd>, st: Arc<BiliShared>, eq: Arc<EqShared>) {
    let (_stream, handle): (OutputStream, _) = match OutputStream::try_default() {
        Ok(x) => x,
        Err(e) => {
            eprintln!("[lyra-bili] 打开输出设备失败: {e}");
            while rx.recv().is_ok() {}
            return;
        }
    };
    let _ = &_stream; // 持有 stream 保活
    let mut sink: Option<Sink> = None;
    let mut dec: Option<Arc<Mutex<Option<Decoder<Box<dyn ReadSeek>>>>>> = None;
    while let Ok(cmd) = rx.recv() {
        match cmd {
            BiliCmd::Play { dec: dec_in, duration, tid, start_ms } => {
                // 重建 sink（旧曲自然废弃）
                match Sink::try_new(&handle) {
                    Ok(s) => sink = Some(s),
                    Err(e) => {
                        eprintln!("[lyra-bili] Sink 创建失败: {e}");
                        *st.load_error.lock().unwrap() = Some(format!("创建音频输出失败: {e}"));
                        continue;
                    }
                }
                let d = Arc::new(Mutex::new(Some(dec_in)));
                dec = Some(d.clone());
                // EQ 按源率/声道建系数（元数据读取，无 IO）——样本在 rodio
                // 转换层之前仍是源采样率，滤波在转换前完成才准确
                let (ch, sr) = {
                    let g = d.lock().unwrap_or_else(|p| p.into_inner());
                    g.as_ref()
                        .map(|dd| (dd.channels() as usize, dd.sample_rate()))
                        .unwrap_or((2usize, 44100u32))
                };
                let vol = f32::from_bits(st.volume.load(Ordering::Relaxed));
                if let Some(s) = &sink {
                    s.set_volume(vol);
                    s.append(EqSrc {
                        inner: SharedDecSrc { dec: d },
                        eqp: EqProcessor::new(ch, sr),
                        eq: eq.clone(),
                        ch_i: 0,
                        ch_n: ch.max(1),
                    });
                }
                st.pos_base_ms.store(start_ms, Ordering::Relaxed);
                *st.last_resume.lock().unwrap() = Some(Instant::now());
                st.playing.store(true, Ordering::Relaxed);
                st.ended.store(false, Ordering::Relaxed);
                st.loaded.store(true, Ordering::Relaxed);
                st.cur_duration_ms.store((duration * 1000.0) as u64, Ordering::Relaxed);
                st.cur_tid.store(tid, Ordering::Relaxed);
                // 新解码器：允许本轮再走一次重载恢复
                st.seek_reload_tried.store(false, Ordering::Relaxed);
                st.seek_reload_ms.store(u64::MAX, Ordering::Relaxed);
            }
            BiliCmd::Pause => {
                if let Some(s) = &sink {
                    s.pause();
                }
                let base = st.pos_base_ms.load(Ordering::Relaxed);
                if let Some(t) = st.last_resume.lock().unwrap().take() {
                    st.pos_base_ms
                        .store(base + t.elapsed().as_millis() as u64, Ordering::Relaxed);
                }
                st.playing.store(false, Ordering::Relaxed);
            }
            BiliCmd::Resume => {
                if let Some(s) = &sink {
                    s.play();
                }
                *st.last_resume.lock().unwrap() = Some(Instant::now());
                st.playing.store(true, Ordering::Relaxed);
            }
            BiliCmd::Seek(ms) => {
                // 非法/越界时间长会让 symphonia 内部 Time::new panic（units.rs
                // "Invalid range for Time fractional part"）——seek 到流尾时尤其
                // 容易命中。三层处理：留尾保护距离 + catch_unwind 保线程 +
                // **失败不更新 pos_base**（否则时间轴跳了、音频没动，两者错位）
                let dur = st.cur_duration_ms.load(Ordering::Relaxed);
                let ms = if dur > 0 {
                    ms.min(dur.saturating_sub(300)) // 留 300ms 尾保护
                } else {
                    ms.min(600_000)
                };
                let mut seek_ok = false;
                let mut panicked = false;
                if let Some(d) = &dec {
                    if let Some(g) = d.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
                        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            g.try_seek(std::time::Duration::from_millis(ms))
                        }));
                        match r {
                            Ok(Ok(())) => seek_ok = true,
                            Ok(Err(_)) => { /* 流不支持 seek：坐标不动 */ }
                            Err(_) => panicked = true,
                        }
                    }
                }
                eprintln!("[lyra-bili] seek 处理：目标={ms}ms dur={dur}ms 结果={}",
                    if panicked { "panic" } else if seek_ok { "ok" } else { "err-unsupported" });
                if panicked {
                    // 解码器状态不可信但线程活着：请求 ticker 重载当前曲并从目标位置续。
                    // 同一曲只恢复一次——否则"重载 → seek 再次 panic → 再重载"无限循环
                    if st.seek_reload_tried.swap(true, Ordering::Relaxed) {
                        eprintln!("[lyra-bili] seek 异常（本曲已恢复过，放弃该次 seek，保持原位）");
                    } else {
                        st.seek_reload_ms.store(ms, Ordering::Relaxed);
                        eprintln!("[lyra-bili] seek 异常已拦截，标记重载恢复 @{ms}ms");
                    }
                } else if seek_ok {
                    st.pos_base_ms.store(ms, Ordering::Relaxed);
                    if st.playing.load(Ordering::Relaxed) {
                        *st.last_resume.lock().unwrap() = Some(Instant::now());
                    }
                }
                // seek 失败时基线与音频都停在原处——进度条随后由 ticker 回报纠偏
            }
            BiliCmd::Volume(v) => {
                st.volume.store(f32::to_bits(v), Ordering::Relaxed);
                if let Some(s) = &sink {
                    s.set_volume(v);
                }
            }
            BiliCmd::Stop => {
                if let Some(s) = sink.take() {
                    s.stop();
                }
                dec = None;
                st.playing.store(false, Ordering::Relaxed);
                st.ended.store(false, Ordering::Relaxed);
                st.loaded.store(false, Ordering::Relaxed);
                st.pos_base_ms.store(0, Ordering::Relaxed);
                *st.last_resume.lock().unwrap() = None;
                st.cur_tid.store(-1, Ordering::Relaxed);
            }
        }
    }
}

/// 音频线程辅助：检测自然播完（sink 空且已加载）——由 ticker 轮询调用侧检查，
/// 这里提供基于 SharedState 的判定（sink.is_empty 需音频线程内观测，
/// 简化：playing 且 loaded 且 cur_tid 有效时由 ticker 用 duration 逼近判定，
/// 或解码耗尽时 SharedDecSrc.next() 返回 None 导致 sink 排空——
/// 用 position >= duration 且 playing 判定 ended（500ms 粒度足够）
pub fn check_ended(st: &BiliShared, pos_ms: u64) -> bool {
    // seek 重建保护窗口内不判播完（重建 0.5-1.5s，期间旧 sink 位置可能逼近末尾）
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    if now_ms < st.seek_guard_ms.load(Ordering::Relaxed) {
        return false;
    }
    let dur = st.cur_duration_ms.load(Ordering::Relaxed);
    st.playing.load(Ordering::Relaxed)
        && st.loaded.load(Ordering::Relaxed)
        && dur > 0
        && pos_ms >= dur.saturating_sub(600)
}

/// 本地缓存文件可用性验证：能解码出足够样本即视为音频轨。
/// 防 CDN 节点内容错位——实测出现过 30280（音频档）URL 实际返回
/// avc1 视频轨的缓存（estgcos 节点），播放表现为无声
pub fn probe_file_decodes(p: &std::path::Path) -> bool {
    use std::io::BufReader;
    let Ok(f) = std::fs::File::open(p) else { return false };
    let Ok(mut dec) = Decoder::new(BufReader::new(f)) else { return false };
    let mut n = 0usize;
    for _ in dec.by_ref() {
        n += 1;
        if n >= 1024 {
            break; // ≈23ms，正常音频轻松超过；坏轨/视频轨解码失败或不足
        }
    }
    n >= 1024
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 端到端管线验证（真实音频设备 + 真实缓存文件）：
    /// Play 后 sink 是否真在消费样本。cargo test real_play -- --ignored --nocapture
    /// samples_fed>0 且 probe=true：链路通（无声则疑设备/双 stream 层）
    /// samples_fed=0：SharedDecSrc/Decoder 在 Box<dyn> 下迭代断链（代码 bug）
    #[test]
    #[ignore]
    fn real_play_pipeline_feeds_samples() {
        let p = std::path::PathBuf::from(env!("HOME"))
            .join("Library/Application Support/com.lyra.player/bili_cache/BV1rv411j7ad.m4s");
        println!("file exists = {}", p.is_file());
        println!("probe_decodes = {}", probe_file_decodes(&p));
        let bp = BiliPlayer::new().unwrap();
        let src: Box<dyn ReadSeek> = Box::new(std::io::BufReader::new(
            std::fs::File::open(&p).expect("打开缓存文件"),
        ));
        let dec = Decoder::new(src).expect("构造 Decoder");
        let _ = bp.tx.send(BiliCmd::Play { dec, duration: 241.0, tid: 1, start_ms: 0 });
        std::thread::sleep(std::time::Duration::from_millis(2500));
        let fed = SAMPLES_FED.load(Ordering::Relaxed);
        println!("samples_fed = {fed}");
        println!("st: playing={} loaded={} dur={}ms pos={}ms",
            bp.st.playing.load(Ordering::Relaxed),
            bp.st.loaded.load(Ordering::Relaxed),
            bp.st.cur_duration_ms.load(Ordering::Relaxed),
            bp.position_ms());
        bp.stop();
        assert!(fed > 0, "sink 未消费任何样本：解码链断（时间轴假走的根因）");
    }

    /// 诊断：symphonia 对 B 站 m4s 的 seek 落点。
    /// cargo test diag_seek -- --ignored --nocapture
    /// 期望 seek(60s) 后 actual_ts ≈ 60*tb；若 ≈0 则 seek 落回文件头
    /// （"点中间从头播"的根因），需自行按 sidx 定位或降级顺序解码
    #[test]
    #[ignore]
    fn diag_seek_landing() {
        use symphonia::core::formats::{SeekMode, SeekTo};
        use symphonia::core::io::MediaSourceStream;
        use symphonia::core::probe::Hint;
        use symphonia::core::units::Time;

        let dir = std::path::PathBuf::from(env!("HOME"))
            .join("Library/Application Support/com.lyra.player/bili_cache");
        let file = std::fs::read_dir(&dir)
            .ok()
            .and_then(|rd| {
                rd.flatten()
                    .map(|e| e.path())
                    .find(|p| p.extension().map(|x| x == "m4s").unwrap_or(false)
                        && probe_file_decodes(p))
            })
            .expect("缓存目录无可用 m4s（先播一首在线曲）");
        println!("file = {}", file.display());

        let f = std::fs::File::open(&file).unwrap();
        let mss = MediaSourceStream::new(Box::new(f), Default::default());
        let mut hint = Hint::new();
        hint.with_extension("m4s");
        let mut format = symphonia::default::get_probe()
            .format(&hint, mss, &Default::default(), &Default::default())
            .expect("probe")
            .format;
        for t in format.tracks() {
            println!("track id={:?} tb={:?} n_frames={:?} dur={:?}",
                t.id, t.codec_params.time_base, t.codec_params.n_frames,
                t.codec_params.time_base.map(|tb| tb.calc_time(t.codec_params.n_frames.unwrap_or(0))));
        }
        let pkt = format.next_packet().unwrap();
        println!("first packet ts={} dur={}", pkt.ts, pkt.dur);

        let tgt = Time::new(60, 0.0);
        match format.seek(SeekMode::Accurate, SeekTo::Time { time: tgt, track_id: None }) {
            Ok(s) => {
                println!("seeked required_ts={} actual_ts={}", s.required_ts, s.actual_ts);
                match format.next_packet() {
                    Ok(p) => println!("post-seek first packet ts={} (期望≈60s 对应 ts)", p.ts),
                    Err(e) => println!("post-seek next_packet err: {e}"),
                }
            }
            Err(e) => println!("seek err: {e}"),
        }
    }

    /// 测试专用：让 HttpRangeReader 可直接作为 symphonia MediaSource
    impl symphonia::core::io::MediaSource for HttpRangeReader {
        fn is_seekable(&self) -> bool {
            true
        }
        fn byte_len(&self) -> Option<u64> {
            Some(self.len)
        }
    }

    /// 决定性对照：同一音频，本地 File vs HttpRangeReader 的 symphonia seek 落点。
    /// cargo test diag_seek_http -- --ignored --nocapture
    /// 若 HTTP 版本 post-seek packet ts ≈ 0 而 File 版本正确 → 问题在 HttpRangeReader
    #[test]
    #[ignore]
    fn diag_seek_http() {
        use symphonia::core::formats::{SeekMode, SeekTo};
        use symphonia::core::io::MediaSourceStream;
        use symphonia::core::probe::Hint;
        use symphonia::core::units::Time;

        let mut client = crate::bili::BiliClient::new().unwrap();
        let (_, urls, _) = client.resolve_audio("BV1bW411n7fY", 0).unwrap();
        println!("url = {}", &urls[0][..80.min(urls[0].len())]);

        let reader = HttpRangeReader::new(&urls[0]).expect("HttpRangeReader");
        println!("len = {}", reader_len_probe(&urls[0]));
        let mss = MediaSourceStream::new(Box::new(reader), Default::default());
        let mut hint = Hint::new();
        hint.with_extension("m4s");
        let mut format = symphonia::default::get_probe()
            .format(&hint, mss, &Default::default(), &Default::default())
            .expect("probe")
            .format;
        let first = format.next_packet().unwrap();
        println!("[http] first packet ts={}", first.ts);
        // 模拟真实播放：先消费 5 秒左右的包（约 215 个 1024 样本包），再 seek
        let mut consumed = 0;
        while consumed < 215 {
            match format.next_packet() {
                Ok(_) => consumed += 1,
                Err(_) => break,
            }
        }
        println!("[http] 已消费 {consumed} 包后再 seek");
        let tgt = Time::new(60, 0.0);
        match format.seek(SeekMode::Accurate, SeekTo::Time { time: tgt, track_id: None }) {
            Ok(s) => {
                println!("[http] seeked required_ts={} actual_ts={}", s.required_ts, s.actual_ts);
                match format.next_packet() {
                    Ok(p) => println!("[http] post-seek packet ts={}（期望≈2646000）", p.ts),
                    Err(e) => println!("[http] post-seek err: {e}"),
                }
            }
            Err(e) => println!("[http] seek err: {e}"),
        }
    }

    fn reader_len_probe(url: &str) -> u64 {
        use std::io::Seek;
        let mut r = HttpRangeReader::new(url).unwrap();
        r.seek(std::io::SeekFrom::Start(0)).unwrap()
    }

    /// 重建式 seek 端到端：新 Decoder 上 seek 后 Play，样本应持续喂入且位置=目标
    /// cargo test real_seek_rebuild -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_seek_rebuild_feeds() {
        use rodio::Source;
        let mut client = crate::bili::BiliClient::new().unwrap();
        let (_, urls, _) = client.resolve_audio("BV1bW411n7fY", 0).unwrap();
        let r = HttpRangeReader::new(&urls[0]).unwrap();
        let mut dec: Decoder<Box<dyn ReadSeek>> =
            Decoder::new(Box::new(r) as Box<dyn ReadSeek>).unwrap();
        dec.try_seek(std::time::Duration::from_millis(60_000)).expect("新实例 seek");
        println!("新实例 seek 60s 成功");
        let bp = BiliPlayer::new().unwrap();
        let _ = bp.tx.send(BiliCmd::Play { dec, duration: 180.0, tid: 1, start_ms: 60_000 });
        std::thread::sleep(std::time::Duration::from_millis(2000));
        let fed = SAMPLES_FED.load(Ordering::Relaxed);
        let pos = bp.position_ms();
        println!("fed={fed} pos={pos}ms playing={}", bp.st.playing.load(Ordering::Relaxed));
        bp.stop();
        assert!(fed > 0, "seek 后解码链未喂样本");
        assert!(pos >= 60_000, "位置应 >= 60000，实际 {pos}");
    }

    /// 批量体检全部缓存文件：cargo test real_cache_check -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_cache_check() {
        let dir = std::path::PathBuf::from(env!("HOME"))
            .join("Library/Application Support/com.lyra.player/bili_cache");
        let mut n_ok = 0;
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                let ok = probe_file_decodes(&p);
                println!("{} = {}", p.file_name().unwrap().to_string_lossy(), if ok { "OK" } else { "BAD" });
                if ok { n_ok += 1; }
            }
        }
        println!("== {n_ok} 个正常 ==");
    }

    /// EQ 接入验证：手工 WAV（1kHz 正弦，IEEE float32）→ Decoder → EqSrc。
    /// - EQ/音调全关：必须 bit-exact 直通（EqProcessor 无生效段零开销）
    /// - 启用 +12dB@1kHz：样本被滤波（与原始不同）且不越界（headroom 防削波）
    /// cargo test eq_src_bypass
    #[test]
    fn eq_src_bypass_and_filter() {
        use std::io::Cursor;

        /// 0.2s 44.1kHz 立体声 1kHz 正弦（幅 0.5）f32 WAV
        fn wav_sine() -> Vec<u8> {
            const SR: u32 = 44100;
            const N: usize = SR as usize / 5;
            let mut data = Vec::with_capacity(N * 8);
            for i in 0..N {
                let v = (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / SR as f64).sin() as f32
                    * 0.5;
                data.extend_from_slice(&v.to_le_bytes());
                data.extend_from_slice(&v.to_le_bytes());
            }
            let mut h = Vec::with_capacity(44 + data.len());
            h.extend_from_slice(b"RIFF");
            h.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
            h.extend_from_slice(b"WAVEfmt ");
            h.extend_from_slice(&16u32.to_le_bytes()); // fmt 块长
            h.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
            h.extend_from_slice(&2u16.to_le_bytes()); // 立体声
            h.extend_from_slice(&SR.to_le_bytes());
            h.extend_from_slice(&(SR * 8).to_le_bytes()); // 字节率
            h.extend_from_slice(&8u16.to_le_bytes()); // 块对齐
            h.extend_from_slice(&32u16.to_le_bytes()); // 位深
            h.extend_from_slice(b"data");
            h.extend_from_slice(&(data.len() as u32).to_le_bytes());
            h.extend_from_slice(&data);
            h
        }

        let raw: Vec<f32> = {
            let dec =
                Decoder::new(Box::new(Cursor::new(wav_sine())) as Box<dyn ReadSeek>).unwrap();
            dec.collect()
        };
        assert!(raw.len() > 1000, "解码样本过少: {}", raw.len());

        let eq = Arc::new(EqShared::new());
        let collect = |eq: Arc<EqShared>| -> Vec<f32> {
            let dec =
                Decoder::new(Box::new(Cursor::new(wav_sine())) as Box<dyn ReadSeek>).unwrap();
            let d = Arc::new(Mutex::new(Some(dec)));
            let mut src = EqSrc {
                inner: SharedDecSrc { dec: d },
                eqp: EqProcessor::new(2, 44100),
                eq,
                ch_i: 0,
                ch_n: 2,
            };
            std::iter::from_fn(|| src.next()).collect()
        };

        // 关闭态：直通 bit-exact（与裸解码逐样本比对）
        let out = collect(eq.clone());
        assert_eq!(out.len(), raw.len());
        assert!(
            out.iter().zip(&raw).all(|(a, b)| a.to_bits() == b.to_bits()),
            "EQ 关闭时必须 bit-exact 直通"
        );

        // 启用 +12dB@1kHz（第 6 段）：样本变化且无越界
        eq.enabled.store(true, Ordering::Relaxed);
        eq.set_gains(&[0.0, 0.0, 0.0, 0.0, 0.0, 12.0, 0.0, 0.0, 0.0, 0.0]);
        let out = collect(eq);
        assert!(
            out.iter().zip(&raw).any(|(a, b)| a.to_bits() != b.to_bits()),
            "启用 EQ 后样本应被滤波"
        );
        assert!(out.iter().all(|s| s.abs() <= 1.0), "headroom 应防削波");
    }
}
