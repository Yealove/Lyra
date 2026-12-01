/* 好好听歌 前端：原型 UI × Tauri 真实数据 */
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

/* ================= 状态 ================= */
const L = { albums: [], tracks: [], playlists: [], biliPlaylists: [] };
let SMART_TRACKS = [];
const state = {
  hist: [],
  shuffleMode: 0,
  keys: {},
  artistImgs: {},
  view: 'albums', albumKey: null, artist: null, playlistId: null, tab: 'providers', folder: null, folderTab: 'tracks',
  tracksSort: { key: null, dir: 1 },   // 曲目视图排序：key=null 专辑序 | title 拼音 | dur 时长 | plays 播放次数 | added 添加时间；dir 1 升 | -1 降
  trackFilter: { genre: '', decade: '' },  // 曲目视图筛选：流派/年代（与搜索词 AND）
  version: '0.1.0',
  search: '',
  playing: false, curId: null, t: 0, dur: 0, volume: .8, shuffle: false,
  curTrack: null,      // 后端推送的当前曲（NowPlaying，队列变换后仍准确）
  queue: [],           // [{id,title,artist,album,cover,duration}]（队列面板用）
  queueIndex: -1,
  lyric: null,         // {source,synced,lines}
  // 在线歌单（B站）：独立播放管线，与本地互斥出声
  src: 'local',        // 'local' | 'bili'（当前活动音源，播放条事件按此分发）
  biliNow: null,       // {tid,title,cover,upper}（播放条展示）
  biliPid: null,       // bili-state 对应的歌单上下文（重绘行高亮用）
  biliSort: { key: null, dir: 1 }, // 在线歌单列表排序：null=合集原序 | title 拼音 | date 日期 | dur 时长
};
const trackById = id => L.tracks.find(t => t.id === id);
// 本地歌手图路径（"local:" 前缀）转 asset 协议
const artistImgSrc = u => u && u.startsWith('local:') ? convertFileSrc(u.slice(6)) : u;
const fmt = s => { s = Math.max(0, Math.round(s || 0)); return (s / 60 | 0) + ':' + String(s % 60).padStart(2, '0'); };
// Unix 秒 → YYYY-MM-DD（本地时区）
const fmtDate = ts => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hue = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const cstyle = t => `background:linear-gradient(135deg,hsl(${hue(t)} 46% 34%),hsl(${(hue(t) + 55) % 360} 52% 17%))`;
const SRC = { tag: ['本地标签', 'b-tag'], cleaned: ['已清洗', 'b-clean'], guessed: ['推断', 'b-guess'], online: ['补全', 'b-online'], manual: ['手动', 'b-clean'] };
const sbadge = s => { const [n, c] = SRC[s] || SRC.tag; return `<span class="badge ${c}">${n}</span>`; };

function cover(coverPath, title, size, radius) {
  const style = `width:${size}px;height:${size}px;${radius != null ? `border-radius:${radius}px;` : ''}`;
  if (coverPath) return `<div class="cover" style="${style}"><img src="${convertFileSrc(coverPath)}" loading="lazy"></div>`;
  return `<div class="cover flat" style="${style}${cstyle(title || 'Lyra')}"><span class="init" style="font-size:${Math.max(11, size * .3)}px">${(title || '?').slice(0, 2)}</span></div>`;
}

/* ================= 在线封面本地缓存 =================
   后端把 hdslb 封面按 URL 哈希落盘（<app data>/bili_covers/），这里把已缓存的
   img 就地换成本地 asset URL：首屏仍可先用远程地址，下载/命中后无缝切本地，
   断网时只要之前看过就能显示。 */
const BILI_COVER = new Map();         // 远程 URL → 本地 asset URL
const BILI_COVER_PENDING = new Set(); // 下载中的 URL，防重复请求
function biliCoverSwap() {
  if (!BILI_COVER.size) return;
  for (const img of document.images) {
    const raw = img.getAttribute('src');
    if (!raw) continue;
    const hit = BILI_COVER.get(raw);
    if (hit) img.setAttribute('src', hit);
  }
}
function warmBiliCovers(list) {
  const need = [...new Set((list || []).filter(u =>
    typeof u === 'string' && u.startsWith('https://') && !BILI_COVER.has(u) && !BILI_COVER_PENDING.has(u)))];
  if (!need.length) { biliCoverSwap(); return; }
  need.forEach(u => BILI_COVER_PENDING.add(u));
  invoke('cache_bili_covers', { urls: need }).then(map => {
    for (const [u, p] of Object.entries(map || {})) BILI_COVER.set(u, convertFileSrc(p));
  }).catch(() => {}).finally(() => {
    need.forEach(u => BILI_COVER_PENDING.delete(u));
    biliCoverSwap();
  });
}

/* ================= 数据刷新 ================= */
async function refresh() {
  rebuildArtistSet();
  const [albums, tracks, pls, bpls] = await Promise.all([
    invoke('albums', { t2s: t2sEnabled() }), invoke('all_tracks', { t2s: t2sEnabled() }), invoke('list_playlists'),
    invoke('bili_list_playlists').catch(() => []),
  ]);
  L.albums = albums; L.tracks = tracks; L.playlists = pls; L.biliPlaylists = bpls;
  warmBiliCovers(bpls.map(p => p.cover));
  render();
}

/* ================= 侧栏 ================= */
function renderSide() {
  cntA.textContent = L.albums.length;
  cntR.textContent = new Set(L.albums.map(a => a.artist)).size;
  cntT.textContent = L.tracks.length;
  const noLyric = L.tracks.filter(t => !t.has_lyrics).length;
  cntLF.textContent = noLyric || '';
  cntFav.textContent = L.tracks.filter(t => t.liked).length || '';
  // 侧栏不再列出歌单明细（改由「歌单」总览页展示）；这里只维护计数
  const cntPl = document.getElementById('cntPl');
  if (cntPl) {
    const total = L.playlists.length + L.biliPlaylists.length;
    cntPl.textContent = total || '';
    // 追更未读角标透传到入口（有订阅更新时高亮计数）
    const hasNew = L.biliPlaylists.some(p => p.hasNew);
    cntPl.style.color = hasNew ? 'var(--accent)' : '';
  }
  const totalSec = L.tracks.reduce((n, t) => n + t.duration, 0);
}
function renderCrumb() {
  const m = { albums: '音乐库 / 专辑', artists: '音乐库 / 艺术家', tracks: '音乐库 / 曲目', folders: '音乐库 / 文件夹', stats: '音乐库 / 统计', dups: '工具 / 重复检测', lyricsfetch: '工具 / 歌词补全', settings: '工具 / 设置' };
  if (state.view === 'smart') m.smart = `智能歌单 / <b>${(SMART_META[state.smartKind] || {}).title || ''}</b>`;
  let s = m[state.view] || '';
  if (state.view === 'album') { const a = L.albums.find(x => x.album_key === state.albumKey); s = `音乐库 / <b>${esc(a ? a.album : '')}</b>`; }
  if (state.view === 'artist') s = `音乐库 / 艺术家 / <b>${esc(state.artist)}</b>`;
  if (state.view === 'playlist') { const p = L.playlists.find(x => x.id === state.playlistId); s = `歌单 / <b>${esc(p ? p.name : '')}</b>`; }
  if (state.view === 'online') { const p = L.biliPlaylists.find(x => x.id === state.biliPid); s = `在线歌单 / <b>${esc(p ? p.name : '')}</b>`; }
  if (state.view === 'playlists') s = '歌单 / <b>全部</b>';
  crumb.innerHTML = s;
}
function go(v, id) {
  closeLyrics(); // 歌词页覆盖主视图：导航前先收起，否则目标页在底下切换、看起来"点了没反应"
  if (typeof v === 'string' && v !== state.view || (v === state.view && id !== undefined)) {
    // 历史栈（goBack 用）
    state.hist.push({ view: state.view, albumKey: state.albumKey, artist: state.artist, playlistId: state.playlistId, smartKind: state.smartKind, biliPid: state.biliPid });
    if (state.hist.length > 30) state.hist.shift();
  }
  state.view = v;
  if (v === 'album') state.albumKey = decodeURIComponent(id);
  if (v === 'artist') state.artist = decodeURIComponent(id);
  if (v === 'playlist') state.playlistId = id;
  if (v === 'smart') state.smartKind = id;
  if (v === 'online') state.biliPid = id;
  render();
  if (v === 'playlist') loadPlaylistView();
  if (v === 'enrich') loadEnrich();
  if (v === 'stats') loadStats();
  if (v === 'smart') loadSmart();
  if (v === 'online') loadOnlineView();
}
function goBack() {
  closeLyrics();
  const prev = state.hist && state.hist.pop();
  if (!prev) { go('albums'); return; }
  Object.assign(state, { view: prev.view, albumKey: prev.albumKey, artist: prev.artist, playlistId: prev.playlistId, smartKind: prev.smartKind });
  render();
  if (prev.view === 'playlist') loadPlaylistView();
  if (prev.view === 'smart') loadSmart();
}
const enc = encodeURIComponent;
// 顶栏按钮：有历史=返回；首页=home 图标（禁用态，纯位置指示）
function topBackGo() { if (state.hist.length) goBack(); }

/* ================= 重复曲目检测（同名+主艺人+时长≤2s 聚类） ================= */
let DUPS = null;
async function loadDups() {
  try { DUPS = await invoke('dup_scan'); } catch { DUPS = []; }
  cntDup.textContent = DUPS.length || '';
  if (state.view === 'dups') render();
}
function vDups() {
  if (DUPS == null) { requestAnimationFrame(loadDups); return '<div class="empty">扫描中…</div>'; }
  if (!DUPS.length) return `<div class="h-row"><h1>重复检测</h1></div>
    <div class="empty"><b>没有检测到重复曲目</b><br><span class="muted">判重规则：同名（忽略括号标注）+ 同主艺人 + 时长差 ≤2 秒</span></div>`;
  return `<div class="h-row"><h1>重复检测</h1><span class="sub">${DUPS.length} 组</span></div>
  <p class="muted" style="font-size:12px;margin:0 0 14px">同名（忽略括号标注）+ 同主艺人 + 时长差 ≤2 秒视为重复；点行播放，行尾「藏」可隐藏不需要的版本</p>
  ${DUPS.map((g, gi) => `
  <div class="set-card" style="padding:14px 18px;margin-bottom:12px">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
      <b style="font-size:14px">${esc(g.title)}</b>
      <span class="muted" style="font-size:12px">${esc(g.artist)}</span>
      <span class="cnt">${g.items.length} 个版本</span>
    </div>
    <div class="tlist">${g.items.map(t => trow(trackById(t.id) || t, { path: true })).join('')}</div>
  </div>`).join('')}`;
}

/* ================= 智能歌单（设计文档 6.2：运行时视图，非 playlists 实体） ================= */
const SMART_META = {
  favorites: { title: '收藏', sub: '心形标记的曲目（运行时视图，不占歌单实体）' },
  recent: { title: '最近播放', sub: '按最后播放时间排序 · 来自 play_history' },
  top: { title: '最常播放', sub: '按播放次数排序 · 来自 play_history' },
};
async function loadSmart() {
  SMART_TRACKS = await invoke('smart_list', { kind: state.smartKind });
  if (state.view === 'smart') render();
  renderSide();
}
function vSmart() {
  const m = SMART_META[state.smartKind] || SMART_META.favorites;
  const ts = SMART_TRACKS;
  return `<div class="h-row"><h1>${m.title}</h1><span class="sub">${ts.length} 首 · ${m.sub}</span>
    <span class="grow" style="flex:1"></span>
    ${ts.length ? '<button class="btn pri" onclick="playSmart()">' + UI.play + ' 播放全部</button>' : ''}</div>
  <div class="tlist"><div class="tlist-h"><span>#</span><span>标题</span><span>专辑</span><span>时长</span></div>
  ${ts.length ? ts.map((t, k) => trow(t, { no: k + 1 })).join('')
   : `<div class="empty">还没有内容<br><span class="muted">${state.smartKind === 'favorites' ? '曲目行尾 ♥ 收藏' : '播放过的曲目会出现在这里'}</span></div>`}</div>`;
}
function playSmart() {
  const ids = SMART_TRACKS.map(t => t.id);
  if (ids.length) playList(ids, 0);
}
function render() {
  ['albums', 'artists', 'tracks', 'folders', 'stats', 'dups', 'lyricsfetch', 'enrich', 'settings'].forEach(v =>
    document.getElementById('nav-' + v).classList.toggle('on', state.view === v));
  // 歌单入口：总览/本地详情/在线详情都高亮（歌单是同一个导航项）
  document.getElementById('nav-playlists')
    .classList.toggle('on', ['playlists', 'playlist', 'online'].includes(state.view));
  ['favorites', 'recent', 'top'].forEach(k =>
    document.getElementById('nav-' + k).classList.toggle('on', state.view === 'smart' && state.smartKind === k));
  renderSide(); renderCrumb();
  const map = { albums: vAlbums, album: vAlbum, artists: vArtists, artist: vArtist, tracks: vTracks, folders: vFolders, stats: vStats, dups: vDups, playlist: vPlaylist, lyricsfetch: vLyricsFetch, enrich: vEnrich, smart: vSmart, settings: vSettings, online: vOnline, playlists: vPlaylistsAll };
  // 设置页单页模式：记下内容区滚动位置（render 会重建 DOM），渲染后恢复——
  // 否则改任何设置项（缓存开关等触发 render）都会跳回顶部
  const keepScroll = state.view === 'settings' ? (document.getElementById('setBody')?.scrollTop ?? null) : null;
  view.innerHTML = map[state.view]();
  syncMvButtons(); // 曲目行 MV 按钮态（视图含 .trk 时才发请求）
  // 设置页分栏布局：main-inner 撑满高度供左菜单固定 / 右内容区独立滚动
  document.querySelector('.main-inner').classList.toggle('settings-mode', state.view === 'settings');
  if (state.view === 'settings') {
    if (keepScroll != null) { const b = document.getElementById('setBody'); if (b) b.scrollTop = keepScroll; }
    bindSetSpy();
    // 已隐藏列表默认折叠：仅展开过才加载（首次展开在 toggleHiddenList 里触发）
    requestAnimationFrame(() => { loadAutoBk(); loadBiliCacheInfo(); loadBiliHires(); loadBiliOn(); if (hiddenOpen) loadHidden(); });
  }
  // 视图切换回到顶部（保留滚动位置会"落"在中部）
  const mainEl = document.getElementById('main');
  if (mainEl) mainEl.scrollTop = 0;
  // 顶栏返回按钮：有历史=返回箭头；首页=home 图标（禁用态占位，非交互）
  const tb = document.getElementById('topBack');
  if (tb) {
    const home = !state.hist.length;
    tb.classList.toggle('at-home', home);
    tb.title = home ? '首页' : '返回';
  }
  if (state.view === 'artist') loadArtistHero();
}
function onSearch(q) {
  state.search = q.trim().toLowerCase();
  const clear = document.getElementById('searchClear');
  if (clear) clear.hidden = !state.search;
  if (!['albums', 'tracks', 'artists'].includes(state.view)) go('albums'); else render();
}
function clearSearch() {
  const box = document.getElementById('searchBox');
  if (box) box.value = '';
  onSearch('');
}
// 合作艺人拆分（数据驱动）：正则硬拆（/ feat. ft.）+ 曲库已知名最长匹配（. 、 & , 等任意连接符）
let ARTIST_SET = new Set();
function rebuildArtistSet() {
  ARTIST_SET = new Set();
  const add = s => { (s || '').split(/\s*\/\s*|\s*(?:feat\.?|ft\.?)\s+/i).forEach(x => {
    const t = x.trim();
    if (!t || t.length > 40) return;
    // 点连接组合名（周杰伦.梁心颐.杨瑞代）不能整串入集合——否则 artistsOf 的 has() 捷径
    // 命中、跳过拆分逻辑，组合名原样成卡。各段入集合，逼整串走贪心拆分。
    // 段各 ≥2 字才拆：B.o.B / J.Cole 这类英文缩写艺人保留整串。
    const dotted = t.split('.').map(y => y.trim()).filter(Boolean);
    if (dotted.length > 1 && dotted.every(y => y.length >= 2)) { dotted.forEach(y => ARTIST_SET.add(y)); return; }
    ARTIST_SET.add(t);
  }); };
  L.albums.forEach(a => { add(a.artist); });
  L.tracks.forEach(t => { add(t.artist); });
}
const artistsOf = s => {
  if (!s) return [];
  const hard = s.split(/\s*\/\s*|\s*(?:feat\.?|ft\.?)\s+/i).map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const p of hard) {
    if (ARTIST_SET.has(p)) { out.push(p); continue; }
    // 段中贪心找已知名（最长优先），处理「周杰伦.梁心颐.杨瑞代」这类任意连接
    let rest = p;
    let guard = 0;
    while (rest && guard++ < 8) {
      let best = '';
      for (const n of ARTIST_SET) {
        if (n.length > best.length && rest.includes(n)) best = n;
      }
      if (best) {
        out.push(best);
        rest = rest.replace(best, ' ').replace(/^[.\s,&、;；+×·与]+|[.\s,&、;；+×·与]+$/g, '').trim();
      } else break;
    }
    if (!rest) continue;
    // 剩余无已知名：清连接符；若点分段各 ≥2 字则按点拆（中文人名惯例），否则整段保留
    const cleaned = rest.replace(/^[.\s,&、;；+×·与]+|[.\s,&、;；+×·与]+$/g, '').trim();
    if (!cleaned) continue;
    const dotted = cleaned.split('.').map(x => x.trim()).filter(Boolean);
    if (dotted.length > 1 && dotted.every(x => x.length >= 2)) out.push(...dotted);
    else out.push(cleaned);
  }
  return [...new Set(out.filter(Boolean))];
};
// 合作艺人显示：拆分后 ≤2 位全显示，>2 位「前两位 + 等N位」
const fmtArtists = s => {
  const a = artistsOf(s);
  if (a.length <= 2) return a.join('、');
  return a.slice(0, 2).join('、') + ' 等' + a.length + ' 位';
};
const hit = t => !state.search || t.title.toLowerCase().includes(state.search) || t.artist.toLowerCase().includes(state.search) || t.album.toLowerCase().includes(state.search);

/* ================= 视图 ================= */
function vAlbums() {
  // 自定义顺序（长按封面拖动）∪ 新增专辑（默认艺人拼音序追加末尾）
  const list = orderedAlbums()
    .filter(a => !state.search || a.album.toLowerCase().includes(state.search) || a.artist.toLowerCase().includes(state.search));
  if (!L.albums.length) return `<div class="empty"><b>曲库还是空的</b><br>点击侧栏「添加音乐目录」选择你的音乐文件夹<br><span class="muted">支持 MP3 / FLAC / WAV / OGG / M4A / AAC / Opus</span><br><button class="btn pri" style="margin-top:14px" onclick="doScan()">添加音乐目录</button></div>`;
  // 搜索时：歌曲命中置顶（可点播，上下文=过滤集），其后才是专辑卡片
  let songs = '';
  if (state.search) {
    const ts = L.tracks.filter(hit);
    if (ts.length) {
      songs = `<div class="nav-h" style="padding-left:0">歌曲（${ts.length}）</div>
      <div class="tlist">${ts.slice(0, 20).map((t, k) => trow(t, { no: k + 1 })).join('')}
      ${ts.length > 20 ? `<div class="empty" style="padding:12px">仅显示前 20 首 · <span style="color:var(--accent);cursor:pointer" onclick="go('tracks')">查看全部</span></div>` : ''}</div>
      <div class="nav-h" style="padding-left:0;margin-top:20px">专辑</div>`;
    } else {
      songs = `<div class="nav-h" style="padding-left:0">专辑</div>`;
    }
  }
  return `<div class="h-row"><h1>${state.search ? '搜索' : '专辑'}</h1><span class="sub">${state.search ? `${list.length} 张专辑` : list.length + ' 张专辑'}</span></div>
  ${songs}
  <div class="grid">${list.map(a => `<div class="album-card" data-key="${enc(a.album_key)}" onclick="go('album','${enc(a.album_key)}')" title="长按封面可拖动排序"><div class="cv-wrap">${cover(a.cover, a.album, 150)}
    <div class="img-ovl" onclick="event.stopPropagation();coverSourceDialog('album','${enc(a.album_key)}')">获取</div></div>
    <div class="album-meta"><div class="t">${esc(a.album)}</div>
    <div class="a">${esc(fmtArtists(a.artist))}${a.year ? ' · ' + a.year : ''}</div>
    <div class="a">${sbadge(a.source)} · ${a.track_count} 首</div></div></div>`).join('')}</div>`;
}
/// 歌单总览（专辑页同款卡片网格）：本地歌单 + 在线歌单，自定义顺序混排
/// （长按封面拖动；新增歌单按默认序追加在末尾）
function vPlaylistsAll() {
  const local = L.playlists;
  const online = L.biliPlaylists;
  const total = local.length + online.length;
  if (!total) {
    return `<div class="h-row"><h1>歌单</h1><span class="sub">0 个</span></div>
      <div class="empty"><b>还没有歌单</b><br>点侧栏「＋ 新建歌单」创建，或在添加 B 站链接时选择在线歌单<br><button class="btn pri" style="margin-top:14px" onclick="uiNewPlaylist()">新建歌单</button></div>`;
  }
  const ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  const ICON_DEL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
  const acts = (kind, id) => `<div class="pl-card-acts">
      <button title="重命名" onclick="event.stopPropagation();${kind === 'bili' ? 'uiBiliRename' : 'uiRename'}(${id})">${ICON_EDIT}</button>
      <button title="删除" onclick="event.stopPropagation();${kind === 'bili' ? 'uiBiliDelete' : 'uiDelete'}(${id})">${ICON_DEL}</button></div>`;
  const localCard = p => `
    <div class="album-card" data-plorder="l${p.id}" onclick="go('playlist',${p.id})" title="长按封面可拖动排序">
      <div class="cv-wrap">${cover(p.cover, p.name, 150)}${acts('local', p.id)}</div>
      <div class="album-meta"><div class="t">${esc(p.name)}</div>
        <div class="a">${p.count} 首</div></div></div>`;
  const onlineCard = p => `
    <div class="album-card" data-plorder="b${p.id}" onclick="go('online',${p.id})" title="长按封面可拖动排序">
      <div class="cv-wrap">${p.cover
        ? `<div class="cover" style="width:150px;height:150px"><img src="${p.cover}" referrerpolicy="no-referrer" loading="lazy"></div>`
        : cover(null, p.name, 150)}${acts('bili', p.id)}</div>
      <div class="album-meta"><div class="t">${esc(p.name)}</div>
        <div class="a">${p.hasNew ? '<span class="badge b-new" style="margin-right:4px">NEW</span>' : ''}<span class="pv-kind">在线</span>${p.count} 首</div></div></div>`;
  const cards = orderedPls().map(({ kind, p }) => (kind === 'local' ? localCard : onlineCard)(p)).join('');
  return `<div class="h-row"><h1>歌单</h1><span class="sub">${total} 个（本地 ${local.length} · 在线 ${online.length}）</span>
      <span style="flex:1"></span>
      <button class="btn pri" onclick="uiNewPlaylist()">${UI.plus} 新建歌单</button></div>
    <div class="grid">${cards}</div>`;
}

function albumTracks(key) {
  return L.tracks.filter(t => t.album_key === key)
    .sort((a, b) => a.disc - b.disc || (a.track_no || 999) - (b.track_no || 999) || a.id - b.id);
}
function vAlbum() {
  const a = L.albums.find(x => x.album_key === state.albumKey);
  if (!a) return '<div class="empty">专辑不存在</div>';
  const ts = albumTracks(a.album_key);
  const discs = [...new Set(ts.map(t => t.disc))];
  return `<div class="detail-head" data-key="${enc(a.album_key)}"><div class="cv-wrap">${cover(a.cover, a.album, 184)}<div class="img-ovl" onclick="coverSourceDialog('album','${enc(a.album_key)}')">设置封面</div></div>
   <div style="flex:1;min-width:0;padding-bottom:4px">
    <div class="kicker">专辑${discs.length > 1 ? ` · ${discs.length} CD` : ''}</div>
    <h1 style="display:flex;align-items:center;gap:10px">${esc(a.album)}</h1>
    <div class="meta"><b>${esc(fmtArtists(a.artist))}</b>${a.year ? ' · ' + a.year : ''} · ${ts.length} 首 · ${fmt(a.duration)} ${sbadge(a.source)}</div>
    <div class="acts">
      <button class="btn pri" onclick="playAlbumNow('${enc(a.album_key)}')">${UI.play} 播放全部</button>
    </div></div></div>
  <div class="tlist"><div class="tlist-h"><span>#</span><span>标题</span><span>排序依据</span><span>时长</span></div>
  ${ts.map((t, i) => {
    const pd = i ? ts[i - 1].disc : null;
    // 单碟专辑不显示 DISC 分隔头；多碟时曲目号也不再带碟前缀
    const single = discs.length <= 1;
    return (t.disc !== pd && !single ? `<div class="disc-h">── DISC ${t.disc} ──</div>` : '') +
      trow(t, { no: single ? (t.track_no || i + 1) : `${t.disc}-${String(t.track_no || i + 1).padStart(2, '0')}`, sort: true });
  }).join('')}</div>`;
}
function trow(t, opt = {}) {
  const now = state.curId === t.id;
  return `<div class="trk ${now ? 'playing' : ''}" data-tid="${t.id}" onclick="trkClick(event,${t.id})">
   <div class="no" style="cursor:pointer" title="播放">
     <span class="ply"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>
     <span class="num">${opt.no ?? '·'}</span><span class="eq"><i></i><i></i><i></i></span>
   </div>
   <div class="ti"><div class="t">${esc(t.title)} ${t.source !== 'tag' ? sbadge(t.source) : ''}${t.has_lyrics ? ' <span class="badge b-online b-lyr">词</span>' : ''}${t.has_tr ? '<span class="badge b-tr">译</span>' : ''}${MV_ENABLED && MV_MAP[t.id] ? '<span class="badge b-video b-mv">MV</span>' : ''}</div></div>
   <div class="ar">${opt.path && t.file_path
      ? `<span title="${esc(t.file_path)}" style="font-family:ui-monospace,monospace;font-size:11px;color:var(--tx2)">${esc(t.file_path.split('/').slice(-2).join('/'))}</span>`
      : opt.sort ? `<span class="muted">disc ${t.disc} · track ${t.track_no || '—'}</span>` : esc(t.album)}</div>
   <div class="du"><span class="dt">${fmt(t.duration)}</span><span class="ops">
     <button class="icobtn ${t.liked ? 'liked' : ''}" title="收藏" onclick="event.stopPropagation();doLike(${t.id})">♥</button>
     <button class="icobtn" title="加入歌单" onclick="addMenu(${t.id},event)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" width="13" height="13" style="display:block"><path d="M12 5v14M5 12h14"/></svg></button>
     <button class="icobtn" title="${t.has_lyrics ? '查看歌词' : '在线获取歌词（LRCLIB）'}" onclick="event.stopPropagation();lyricsAction(${t.id},this)">词</button>
     <button class="icobtn" title="隐藏（cue 整轨等长音频，设置 → 已隐藏 可恢复）" onclick="event.stopPropagation();doHide(${t.id})">藏</button>
     ${MV_ENABLED ? `<button class="icobtn mv-b${MV_MAP[t.id] ? ' on' : ''}" title="${MV_MAP[t.id] ? '单击播放 MV · 长按搜索/换绑/解绑' : '搜索并绑定 B 站 MV'}" onclick="event.stopPropagation()" onpointerdown="event.stopPropagation();mvPressStart(${t.id})" onpointerup="event.stopPropagation();mvPressEnd(${t.id})" onpointerleave="mvPressCancel()" onpointercancel="mvPressCancel()" oncontextmenu="event.preventDefault();event.stopPropagation()">MV</button>` : ''}
   </span></div></div>`;
}
function vArtists() {
  // 合作艺人（A/B、A feat. B）拆分聚合：每位独立艺人一张卡，曲目计入各位名下
  const stat = new Map(); // name -> {albums:Set, cnt}
  const bump = (n, albumKey, tracks) => {
    let s = stat.get(n);
    if (!s) { s = { albums: new Set(), cnt: 0 }; stat.set(n, s); }
    if (albumKey) s.albums.add(albumKey);
    s.cnt += tracks || 0;
  };
  L.tracks.forEach(t => artistsOf(t.artist).forEach(n => bump(n, t.album_key, 1)));
  L.albums.forEach(a => artistsOf(a.artist).forEach(n => bump(n, a.album_key, 0)));
  const names = [...stat.keys()].filter(n => !state.search || n.toLowerCase().includes(state.search))
    .sort((a, b) => (stat.get(b)?.cnt || 0) - (stat.get(a)?.cnt || 0));
  return `<div class="h-row"><h1>艺术家</h1><span class="sub">${names.length} 位</span></div>
  <div class="grid artist-grid">${names.map(n => {
    const st = stat.get(n) || { albums: new Set(), cnt: 0 };
    const img = state.artistImgs[n];
    const av = img
      ? `<img class="avatar big" src="${artistImgSrc(img)}" loading="lazy" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><div class="avatar big" style="${cstyle(n)};display:none">${n.slice(0, 2)}</div>`
      : `<div class="avatar big" style="${cstyle(n)}">${n.slice(0, 2)}</div>`;
    return `<div class="artist-card" onclick="go('artist','${enc(n)}')">
      <div class="cv-wrap round">${av}<div class="img-ovl" onclick="event.stopPropagation();coverSourceDialog('artist','${enc(n)}')">获取</div></div>
      <div class="nm">${esc(n)}</div><div class="ct">${st.albums.size} 张专辑 · ${st.cnt} 首</div></div>`;
  }).join('')}</div>`;
}
function vArtist() {
  const n = state.artist;
  // 合作曲目匹配：艺人名出现在拆分列表中即归属（The Weeknd feat. 曲目计入 The Weeknd 页）
  const als = L.albums.filter(a => a.artist === n || artistsOf(a.artist).includes(n));
  const top = L.tracks.filter(t => artistsOf(t.artist).includes(n)).slice(0, 6);
  return `<div id="artistHero" data-artist="${esc(n)}" class="artist-hero">
    <div class="cv-wrap round"><div class="avatar big" style="${cstyle(n)}">${n.slice(0, 2)}</div><div class="img-ovl" onclick="coverSourceDialog('artist','${enc(n)}')">设置头像</div></div>
    <div class="ah-body"><h1>${esc(n)}</h1>
    <div class="ah-meta">${als.length} 张专辑 · ${top.length} 首热门</div>
    <div class="ah-info" id="ahInfo"></div></div></div>
  ${top.length ? `<div class="nav-h" style="padding-left:0;margin-top:20px">曲目</div>
  <div class="tlist"><div class="tlist-h"><span>#</span><span>标题</span><span>专辑</span><span>时长</span></div>
  ${top.map((t, k) => trow(t, { no: k + 1 })).join('')}</div>` : ''}
  <div class="nav-h" style="padding-left:0;margin-top:22px">专辑</div>
  <div class="grid">${als.map(a => `<div class="album-card" data-key="${enc(a.album_key)}" onclick="go('album','${enc(a.album_key)}')"><div class="cv-wrap">${cover(a.cover, a.album, 150)}
    <div class="img-ovl" onclick="event.stopPropagation();coverSourceDialog('album','${enc(a.album_key)}')">获取</div></div>
    <div class="album-meta"><div class="t">${esc(a.album)}</div><div class="a">${a.year || '—'} · ${a.track_count} 首</div></div></div>`).join('')}</div>`;
}
// 在线获取面板：各渠道结果分区展示，用户自由选择采用
async function fetchArtistPack(nEnc, btn) {
  const n = decodeURIComponent(nEnc);
  if (btn) { btn.disabled = true; const o = btn.textContent; btn.textContent = '获取中…'; btn.dataset.old = o; }
  // 立即弹窗 + loading（多源并发搜索需数秒）
  modal('在线获取 · ' + n, `<div class="lyr-loading"><span class="spin"></span>正在并行搜索：本地 / 自定义源 / Wikipedia / MusicBrainz / Deezer…</div>`, '', true);
  let v;
  try { v = await invoke('fetch_artist_pack', { name: n, baseUrl: trSrcUrl() || null }); }
  catch (e) { closeModal(); toast(String(e), 'err'); if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '在线获取'; } return; }
  if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '在线获取'; }
  window.__artistPack = { name: n, data: v };
  window.__artistPack = { name: n, data: v, selImg: -1 };
  const h = [];
  if (v.imgs && v.imgs.length) {
    h.push(`<div id="avPreview" class="cv-preview" style="border-radius:50%;width:170px;height:170px"><span class="muted" style="font-size:12px">点击图片选中并预览</span></div>
    <div class="pack-src">歌手图片 <span class="pg-cnt">${v.imgs.length} 张</span></div>
    <div class="cover-grid av-grid">${v.imgs.map((x, i) => `
      <div class="av-pick"><img src="${artistImgSrc(x.url)}" loading="lazy" onload="this.dataset.dim=this.naturalWidth+'×'+this.naturalHeight;this.closest('.av-pick').querySelector('.src-tag').textContent='${esc(x.src)} · '+this.dataset.dim" onclick="pickArtistImg(${i},this)"><span class="src-tag">${esc(x.src)}</span></div>`).join('')}</div>`);
  } else {
    h.push('<div class="pack-src">歌手图片</div><p class="muted">各渠道均无结果（fanart 需配置 Key）</p>');
  }
  if (v.wiki) {
    h.push(`<div class="pack-src">简介 <span class="src-tag">Wikipedia</span></div>
    <div class="pack-text">${esc(v.wiki)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('wiki')">采用此简介</button>`);
  }
  if (v.mb) {
    h.push(`<div class="pack-src">信息 <span class="src-tag">MusicBrainz</span></div>
    <div class="pack-text">${esc(v.mb)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('meta')">采用此信息</button>`);
  }
  if (v.custom && v.custom.bio) {
    h.push(`<div class="pack-src">简介 <span class="src-tag">自定义源</span></div>
    <div class="pack-text">${esc(v.custom.bio)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('wiki_custom')">采用此简介</button>`);
  }
  if (v.adb && v.adb.bio) {
    h.push(`<div class="pack-src">简介 <span class="src-tag">TheAudioDB${v.adb.bio_is_cn ? ' · 中文' : ''}</span></div>
    <div class="pack-text">${esc(v.adb.bio)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('wiki_adb')">采用此简介</button>`);
  }
  if (v.adb && v.adb.meta) {
    h.push(`<div class="pack-src">信息 <span class="src-tag">TheAudioDB</span></div>
    <div class="pack-text">${esc(v.adb.meta)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('meta_adb')">采用此信息</button>`);
  }
  if (v.lfm && v.lfm.bio) {
    h.push(`<div class="pack-src">简介 <span class="src-tag">Last.fm</span></div>
    <div class="pack-text">${esc(v.lfm.bio)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('wiki_lfm')">采用此简介</button>`);
  }
  if (v.lfm && v.lfm.meta) {
    h.push(`<div class="pack-src">信息 <span class="src-tag">Last.fm</span></div>
    <div class="pack-text">${esc(v.lfm.meta)}</div>
    <button class="btn sm" style="margin-top:8px" onclick="applyPackField('meta_lfm')">采用此信息</button>`);
  }
  const hasImgs = v.imgs && v.imgs.length;
  modal('在线获取 · ' + n, h.join('') || '<p class="muted">所有渠道均无结果</p>',
    `${hasImgs ? `<button class="btn pri" id="avApply" disabled onclick="applyArtistImgConfirm()">确认应用头像</button>` : ''}<button class="btn" onclick="closeModal()">关闭</button>`, true);
}
function pickArtistImg(i, el) {
  const pk = window.__artistPack;
  if (!pk) return;
  pk.selImg = i;
  document.querySelectorAll('.av-pick img').forEach(x => x.style.outline = '');
  if (el) el.style.outline = '2px solid var(--accent)';
  const pv = document.getElementById('avPreview');
  if (pv) pv.innerHTML = `<img src="${artistImgSrc(pk.data.imgs[i].url)}" style="width:100%;height:100%;object-fit:cover;border-radius:50%">`;
  const btn = document.getElementById('avApply');
  if (btn) btn.disabled = false;
}
async function applyArtistImgConfirm() {
  const pk = window.__artistPack;
  if (!pk || pk.selImg < 0) return;
  const btn = document.getElementById('avApply');
  if (btn) { btn.disabled = true; btn.textContent = '应用中…'; }
  const url = pk.data.imgs[pk.selImg].url;
  try {
    await invoke('set_artist_field', { name: pk.name, field: 'img', value: url });
    state.artistImgs[pk.name] = url;
    closeModal();
    // 局部刷新：直接替换 hero 头像（硬更新，不依赖缓存回读；回读链路若有静默失败也不影响视觉）
    const heroAv = document.querySelector('#artistHero .avatar');
    if (heroAv) heroAv.outerHTML = `<img class="avatar big" src="${artistImgSrc(url)}" alt="">`;
    // 艺术家列表卡片（若当前视图有同名卡片）：头像原地换
    document.querySelectorAll('.artist-card').forEach(card => {
      if (card.querySelector('.nm')?.textContent === pk.name) {
        const old = card.querySelector('.avatar');
        if (old && old.tagName === 'DIV') old.outerHTML = `<img class="avatar big" src="${artistImgSrc(url)}" loading="lazy">`;
        else if (old) old.src = artistImgSrc(url);
      }
    });
    loadArtistHero(); // 简介等其余区域仍走原逻辑
    toast('头像已应用', 'ok');
  } catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = '确认应用头像'; }
  }
}
async function applyPackField(field, i, img) {
  const pk = window.__artistPack;
  if (!pk) return;
  let value = '';
  if (field === 'img') value = pk.data.imgs[i].url;
  else if (field === 'wiki') value = pk.data.wiki || '';
  else if (field === 'wiki_lfm') value = (pk.data.lfm && pk.data.lfm.bio) || '';
  else if (field === 'meta_lfm') value = (pk.data.lfm && pk.data.lfm.meta) || '';
  else if (field === 'wiki_adb') value = (pk.data.adb && pk.data.adb.bio) || '';
  else if (field === 'wiki_custom') value = (pk.data.custom && pk.data.custom.bio) || '';
  else if (field === 'meta_adb') value = (pk.data.adb && pk.data.adb.meta) || '';
  else value = pk.data.mb || '';
  const f = field.startsWith('wiki') ? 'wiki' : field.startsWith('meta') ? 'meta' : field;
  const btn = img ? null : event && event.target && event.target.closest('button');
  if (img) img.style.outline = '2px solid var(--accent)';
  if (btn) { btn.disabled = true; const o = btn.textContent; btn.textContent = '应用中…'; btn.dataset.old = o; }
  try {
    await invoke('set_artist_field', { name: pk.name, field: f, value });
    if (field === 'img') { state.artistImgs[pk.name] = value; render(); loadArtistHero(); }
    else { loadArtistHero(); }
    toast('已应用', 'ok');
  } catch (e) {
    if (img) img.style.outline = '';
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '采用'; }
    toast(String(e), 'err');
  }
}
// 歌手卡异步加载：读缓存填充头像与简介
async function loadArtistHero() {
  const hero = document.getElementById('artistHero');
  if (!hero) return;
  const n = hero.dataset.artist;
  try {
    const v = await invoke('artist_info', { name: n });
    if (v.img) state.artistImgs[n] = v.img;
    const avatar = hero.querySelector('.avatar');
    const heroImg = state.artistImgs[n] || v.img; // 本地约定图（artist.jpg）优先
    if (heroImg) { avatar.outerHTML = `<img class="avatar big" src="${artistImgSrc(heroImg)}" alt="" onerror="this.outerHTML='<div class=\\'avatar big\\' style=\\'${cstyle(n)}\\'>${esc(n.slice(0, 2))}</div>'">`; }
    const info = document.getElementById('ahInfo');
    if (info) {
      info.innerHTML = `${v.meta ? `<div class="ah-mb">${esc(v.meta)}</div>` : ''}${v.wiki ? `<div class="ah-wiki" id="ahWiki" onclick="toggleWiki()">${esc(v.wiki)}</div><button class="wiki-toggle" id="wikiTg" style="display:none" onclick="toggleWiki()">展开 ▾</button>` : ''}`;
      if (!v.meta && !v.wiki) info.innerHTML = '<div class="ah-wiki muted">暂无歌手信息（Deezer / 维基 / MusicBrainz 均无结果）</div>';
      // 简介超 3 行折叠：显示展开按钮
      requestAnimationFrame(() => {
        const w = document.getElementById('ahWiki');
        const tg = document.getElementById('wikiTg');
        if (w && tg && w.scrollHeight > w.clientHeight + 4) tg.style.display = '';
      });
    }
  } catch { /* 静默：缓存/下次再试 */ }
}
function vTracks() {
  const { key, dir } = state.tracksSort;
  const fg = state.trackFilter || {};
  // 过滤：搜索词 + 流派 + 年代（AND）
  const rows = L.tracks.filter(t => hit(t)
    && (!fg.genre || (t.genre || '') === fg.genre)
    && (!fg.decade || (t.year && Math.floor(t.year / 10) * 10 === +fg.decade))).slice();
  let hint = '';
  if (key === 'dur') {
    rows.sort((a, b) => (a.duration - b.duration) * dir);
    hint = ` · 按时长${dir > 0 ? '↑' : '↓'}`;
  } else if (key === 'title') {
    rows.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') * dir);
    hint = ` · 按标题${dir > 0 ? '↑' : '↓'}`;
  } else if (key === 'plays') {
    rows.sort((a, b) => ((a.plays || 0) - (b.plays || 0)) * dir || b.duration - a.duration);
    hint = ` · 按播放次数${dir > 0 ? '↑' : '↓'}`;
  } else if (key === 'added') {
    rows.sort((a, b) => (a.id - b.id) * dir);
    hint = ` · 按添加时间${dir > 0 ? '↑' : '↓'}`;
  }
  const th = (k, label) => key === k
    ? `<span class="th-sort on" onclick="toggleTracksSort('${k}')" title="切换${label}排序">${label} ${dir > 0 ? '↑' : '↓'}</span>`
    : `<span class="th-sort" onclick="toggleTracksSort('${k}')" title="切换${label}排序">${label} ⇅</span>`;
  // 筛选条：流派 / 年代（选项从曲库实时聚合）+ 排序下拉（与表头三态共用状态机）
  const genres = [...new Set(L.tracks.map(t => t.genre).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const decades = [...new Set(L.tracks.map(t => t.year && t.year > 1900 ? Math.floor(t.year / 10) * 10 : null).filter(Boolean))].sort();
  const sel = (opts, val, fn, lab) => `<select onchange="${fn}" style="padding:6px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);font-size:12px;outline:none">
    <option value="">${lab}</option>${opts.map(o => `<option value="${o}" ${String(val) === String(o) ? 'selected' : ''}>${typeof o === 'number' ? o + 's' : esc(o)}</option>`).join('')}</select>`;
  const sortSel = `<select onchange="setTracksSortKey(this.value)" style="padding:6px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);font-size:12px;outline:none">
    ${[['', '默认排序'], ['title', '标题'], ['dur', '时长'], ['plays', '播放次数'], ['added', '添加时间']].map(([v, l]) => `<option value="${v}" ${key === v || (!v && !key) ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="btn sm" onclick="toggleTracksDir()" title="切换方向" ${key ? '' : 'disabled'}>${dir > 0 ? '↑' : '↓'}</button>`;
  return `<div class="h-row"><h1>曲目</h1><span class="sub">${rows.length} 首${state.search ? ' · 过滤中' : ''}${hint}</span></div>
  <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px">
    ${sel(genres, fg.genre, 'setTrackFilter("genre",this.value)', '全部流派')}
    ${sel(decades, fg.decade, 'setTrackFilter("decade",this.value)', '全部年代')}
    <span style="flex:1"></span>${sortSel}
  </div>
  <div class="tlist"><div class="tlist-h"><span>#</span>${th('title', '标题')}<span>专辑</span>${th('dur', '时长')}</div>
  ${rows.map((t, k) => trow(t, { no: k + 1 })).join('') || '<div class="empty">无匹配</div>'}</div>`;
}
function setTrackFilter(k, v) { state.trackFilter = { ...(state.trackFilter || {}), [k]: v }; render(); }
/* ================= 网格卡片自定义排序（长按封面拖动，专辑/歌单页共用） =================
   顺序存 localStorage（专辑存 album_key 列表；歌单存 'l{id}'/'b{id}' 混合列表），
   渲染时自定义序在前、新增项按默认序追加在末尾。长按 500ms 激活拖动，
   拖动中原卡片占位、克隆卡片跟随指针，跨卡片的左右半区决定插前/插后。 */
const lsJson = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v ?? d; } catch { return d; } };

/// 专辑渲染顺序：自定义序 ∪ 新增专辑（默认艺人拼音序追加在末尾）
function orderedAlbums() {
  const ord = lsJson('lyra.albumOrder', []);
  const by = new Map(L.albums.map(a => [a.album_key, a]));
  const out = [];
  for (const k of ord) {
    const a = by.get(k);
    if (a) { out.push(a); by.delete(k); }
  }
  out.push(...[...by.values()].sort((a, b) =>
    a.artist.localeCompare(b.artist, 'zh-CN') || a.album.localeCompare(b.album, 'zh-CN')));
  return out;
}

/// 歌单渲染顺序：[{kind:'local'|'online', p}] 自定义混排 ∪ 新增（本地前在线后追加）
function orderedPls() {
  const ord = lsJson('lyra.plOrder', []);
  const by = new Map([
    ...L.playlists.map(p => ['l' + p.id, { kind: 'local', p }]),
    ...L.biliPlaylists.map(p => ['b' + p.id, { kind: 'online', p }]),
  ]);
  const out = [];
  for (const k of ord) {
    const it = by.get(k);
    if (it) { out.push(it); by.delete(k); }
  }
  out.push(...L.playlists.filter(p => by.has('l' + p.id)).map(p => ({ kind: 'local', p })));
  out.push(...L.biliPlaylists.filter(p => by.has('b' + p.id)).map(p => ({ kind: 'online', p })));
  return out;
}

let GD = null;          // 拖动会话 {timer,card,kind,ghost,ox,oy}
let gdEndedAt = 0;      // 拖动结束时间戳（吞掉松手后的 click，防误开详情）
function gridDragDown(e) {
  if (state.search || e.button !== 0) return; // 过滤中/非左键不允许排序
  const card = e.target.closest?.('.cv-wrap')?.closest('.album-card');
  if (!card) return;
  const kind = state.view === 'albums' ? 'albums' : state.view === 'playlists' ? 'pls' : null;
  if (!kind) return;
  GD = { kind, card, timer: 0, ghost: null };
  GD.timer = setTimeout(() => gridDragBegin(e), 500);
  const cancel = () => { if (GD && !GD.ghost) clearTimeout(GD.timer); };
  window.addEventListener('pointerup', cancel, { once: true });
  window.addEventListener('pointercancel', cancel, { once: true });
}
function gridDragBegin(e) {
  if (!GD) return;
  const r = GD.card.getBoundingClientRect();
  const ghost = GD.card.cloneNode(true);
  ghost.classList.add('gd-ghost');
  ghost.style.width = r.width + 'px';
  ghost.style.height = r.height + 'px';
  document.body.appendChild(ghost);
  GD.ghost = ghost;
  GD.ox = e.clientX - r.left;
  GD.oy = e.clientY - r.top;
  GD.card.classList.add('gd-src');
  document.body.classList.add('grid-dragging');
  gdGhostMove(e.clientX, e.clientY);
  window.addEventListener('pointermove', gridDragMove);
  window.addEventListener('pointerup', gridDragEnd, { once: true });
  window.addEventListener('pointercancel', gridDragEnd, { once: true });
}
function gdGhostMove(x, y) {
  GD.ghost.style.left = (x - GD.ox) + 'px';
  GD.ghost.style.top = (y - GD.oy) + 'px';
}
function gridDragMove(e) {
  if (!GD?.ghost) return;
  gdGhostMove(e.clientX, e.clientY);
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.album-card');
  if (over && over !== GD.card) {
    const r = over.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2; // 目标卡片左右半区 → 插后/插前
    over.parentNode.insertBefore(GD.card, after ? over.nextSibling : over);
  }
  // 视口边缘自动滚动（网格常超一屏）
  const m = document.getElementById('main');
  if (m) {
    const mr = m.getBoundingClientRect();
    if (e.clientY < mr.top + 64) m.scrollTop -= 16;
    else if (e.clientY > mr.bottom - 64) m.scrollTop += 16;
  }
}
function gridDragEnd() {
  if (!GD) return;
  clearTimeout(GD.timer);
  if (GD.ghost) {
    GD.ghost.remove();
    GD.card.classList.remove('gd-src');
    document.body.classList.remove('grid-dragging');
    window.removeEventListener('pointermove', gridDragMove);
    // 读取 DOM 顺序持久化（DOM 已是最终布局，不重渲染防滚动跳动）；
    // 专辑卡片 data-key 是 encodeURIComponent 编码，解码回原始 album_key 匹配
    const keyOf = c => GD.kind === 'albums' ? decodeURIComponent(c.dataset.key || '') : c.dataset.plorder;
    const keys = [...view.querySelectorAll('.album-card')].map(keyOf).filter(Boolean);
    localStorage.setItem(GD.kind === 'albums' ? 'lyra.albumOrder' : 'lyra.plOrder', JSON.stringify(keys));
    gdEndedAt = Date.now();
    toast('排序已保存', 'ok');
  }
  GD = null;
}
// 拖动结束后的 click 吞掉（capture 先于卡片 onclick）
document.addEventListener('click', e => {
  if (Date.now() - gdEndedAt < 350 && e.target.closest?.('.album-card')) {
    e.stopImmediatePropagation();
    e.preventDefault();
  }
}, true);
view.addEventListener('pointerdown', gridDragDown);
function setTracksSortKey(k) { state.tracksSort = { key: k || null, dir: 1 }; render(); }
function toggleTracksDir() { state.tracksSort.dir *= -1; render(); }
// 三态循环：默认 → 升序 → 降序 → 默认；点另一列直接从该列升序开始
function toggleTracksSort(key) {
  const s = state.tracksSort;
  if (s.key !== key) { s.key = key; s.dir = 1; }
  else if (s.dir > 0) s.dir = -1;
  else { s.key = null; s.dir = 1; }
  render();
}
async function doHide(tid) {
  try {
    await invoke('set_track_hidden', { trackId: tid, hidden: true });
    toast('已隐藏（设置 → 已隐藏 可恢复）', 'info');
    await refresh();
    if (state.view === 'dups') loadDups(); // 隐藏版本后重新分组（组可能随之消失）
  } catch (e) { toast(String(e), 'err'); }
}
async function doUnhide(tid) {
  try {
    await invoke('set_track_hidden', { trackId: tid, hidden: false });
    toast('已取消隐藏', 'ok');
    await refresh();
    if (state.view === 'settings') loadHidden();
  } catch (e) { toast(String(e), 'err'); }
}
function playHidden(tid) { playList([tid], 0); }
async function loadHidden() {
  const el = document.getElementById('hiddenList');
  if (!el) return;
  let list = [];
  try { list = await invoke('hidden_tracks'); } catch { }
  HID_N = list.length;
  const cnt = document.getElementById('hidCount');
  if (cnt) cnt.textContent = HID_N;
  if (!list.length) { el.innerHTML = '<p class="desc">没有隐藏的曲目</p>'; return; }
  el.innerHTML = `<div class="tlist"><div class="tlist-h"><span>#</span><span>标题</span><span>专辑</span><span>时长</span></div>
    ${list.map((t, i) => `<div class="trk" title="点击试听" onclick="playHidden(${t.id})">
      <div class="no"><span class="num">${i + 1}</span></div>
      <div class="ti"><div class="t">${esc(t.title)}</div></div>
      <div class="ar">${esc(t.album || '—')}</div>
      <div class="du"><span class="dt">${fmt(t.duration)}</span><span class="ops">
        <button class="icobtn" title="取消隐藏，重新出现在所有列表" onclick="event.stopPropagation();doUnhide(${t.id})">恢复</button>
      </span></div></div>`).join('')}</div>`;
}
/* 已隐藏列表折叠展开（默认收起，展开时加载） */
let hiddenOpen = false, HID_N = null;
function toggleHiddenList() {
  hiddenOpen = !hiddenOpen;
  const list = document.getElementById('hiddenList');
  if (list) list.style.display = hiddenOpen ? '' : 'none';
  const tg = document.querySelector('#hidHead .abk-tg');
  if (tg) tg.textContent = hiddenOpen ? '收起 ▴' : '展开 ▾';
  if (hiddenOpen && list && !list.dataset.loaded) { list.dataset.loaded = '1'; loadHidden(); }
}
function vPlaylist() {
  const p = L.playlists.find(x => x.id === state.playlistId);
  if (!p) return '<div class="empty">歌单不存在</div>';
  return `<div class="detail-head">
   <div class="cv-wrap"><div class="collage" id="plCollage"></div><div class="img-ovl" onclick="coverSourceDialog('playlist','${p.id}')">设置封面</div></div>
   <div style="flex:1;min-width:0;padding-bottom:4px">
    <div class="kicker">歌单</div><h1 style="display:flex;align-items:center;gap:10px">${esc(p.name)}</h1>
    <div class="meta" id="plMeta">加载中…</div>
    <div class="acts">
      <button class="btn pri" onclick="playPl(${p.id})">${UI.play} 播放全部</button>
      <button class="btn" onclick="exportM3U(${p.id})"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>导出 M3U8</button>
      <button class="btn" id="btnPlEdit" onclick="togglePlEdit()" ${p.count ? '' : 'disabled'}>${plEditBtnHtml(false)}</button>
    </div></div></div>
  <div class="tlist" id="plTracks"><div class="empty">加载中…</div></div>`;
}
async function loadPlaylistView() {
  const p = L.playlists.find(x => x.id === state.playlistId);
  if (!p || state.view !== 'playlist') return;
  const ts = await invoke('playlist_detail', { pid: p.id });
  p._tracks = ts;
  if (p.cover) {
    // 自定义封面：单图铺满整个拼贴框
    plCollage.innerHTML = `<div class="cell" style="grid-column:1/3;grid-row:1/3"><img src="${convertFileSrc(p.cover)}"></div>`;
  } else {
    const covers = ts.slice(0, 4);
    plCollage.innerHTML = Array.from({ length: 4 }, (_, i) => {
      const t = covers[i];
      return `<div class="cell">${t && t.cover ? `<img src="${convertFileSrc(t.cover)}">` : (t ? esc(t.album.slice(0, 2)) : '')}</div>`;
    }).join('');
  }
  plMeta.textContent = `${ts.length} 首 · ${fmt(ts.reduce((n, t) => n + t.duration, 0))}${p.cover ? ' · 自定义封面' : ' · 前 4 首封面拼贴'}${plEditing ? ' · 编辑模式（拖动排序 · ✕ 移出）' : ''}`;
  // 编辑模式：拖拽排序 + 移出；普通模式与专辑页一致（trow：点击播放 + 行尾操作按钮）
  const grip = '<svg width="14" height="14" viewBox="0 0 24 24" fill="var(--tx2)"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';
  plTracks.innerHTML = `<div class="tlist-h"><span>#</span><span>标题${plEditing ? '（拖动排序）' : ''}</span><span>艺人</span><span>时长</span></div>` +
    (ts.length ? ts.map((t, k) => plEditing
      ? `<div class="trk pl-sort-row" draggable="true" data-idx="${k}"
          ondragstart="plDragStart(event,${k})" ondragover="plDragOver(event,${k})" ondrop="plDrop(event,${k})" ondragend="plDragEnd()">
          <div class="no">${grip}</div>
          <div class="ti"><div class="t">${esc(t.title)}</div></div><div class="ar">${esc(t.artist)}</div>
          <div class="du"><span class="dt">${fmt(t.duration)}</span><span class="ops">
           <button class="icobtn" title="移出歌单" onclick="removePlTrack(${k})">✕</button></span></div></div>`
      : trow(t, { no: k + 1 })).join('')
    : '<div class="empty">空歌单 · 去曲目列表行尾 ＋ 加入</div>');
}
/* ---- 歌单编辑模式：拖拽排序（HTML5 DnD）+ 移出歌曲 ---- */
let plEditing = false, plDragFrom = -1;
// 编辑/完成按钮（lucide 线条图标，与播放器其他 SVG 按钮同风格）
const plEditBtnHtml = done => done
  ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><polyline points="20 6 9 17 4 12"/></svg>完成`
  : `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>编辑歌单`;
function togglePlEdit() {
  plEditing = !plEditing;
  const btn = document.getElementById('btnPlEdit');
  if (btn) btn.innerHTML = plEditBtnHtml(plEditing);
  loadPlaylistView();
}
function plDragStart(ev, k) {
  plDragFrom = k;
  ev.dataTransfer.effectAllowed = 'move';
  try { ev.dataTransfer.setData('text/plain', String(k)); } catch {}
  ev.target.closest('.pl-sort-row')?.classList.add('dragging');
}
function plDragOver(ev, k) {
  ev.preventDefault();
  ev.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('.pl-sort-row.drag-over').forEach(x => x.classList.remove('drag-over'));
  const row = ev.target.closest('.pl-sort-row');
  if (row && k !== plDragFrom) row.classList.add('drag-over');
}
function plDrop(ev, k) {
  ev.preventDefault();
  const from = plDragFrom;
  plDragFrom = -1;
  if (from < 0 || from === k) return plDragEnd();
  invoke('move_playlist_track', { pid: state.playlistId, from, to: k }).then(loadPlaylistView);
}
function plDragEnd() {
  document.querySelectorAll('.pl-sort-row.dragging, .pl-sort-row.drag-over').forEach(x => x.classList.remove('dragging', 'drag-over'));
}
function removePlTrack(k) {
  invoke('remove_playlist_track', { pid: state.playlistId, idx: k }).then(() => { loadPlaylistView(); renderSide(); });
}
async function playPl(pid) {
  const ts = await invoke('playlist_detail', { pid });
  if (!ts.length) return toast('歌单为空', 'info');
  playList(ts.map(t => t.id), 0);
}
async function exportM3U(pid) {
  try {
    const msg = await invoke('export_playlist_m3u', { pid });
    toast(msg, 'ok');
  } catch (e) { if (String(e) !== '未选择位置') toast(String(e), 'err'); }
}

async function doLike(tid) {
  const liked = await invoke('toggle_like', { trackId: tid });
  const t = trackById(tid);
  if (t) t.liked = liked;
  render();
  if (state.view === 'smart' && state.smartKind === 'favorites') loadSmart();
  toast(liked ? '已收藏 ♥' : '已取消收藏', liked ? 'ok' : 'info');
}

/* ================= 文件夹视图（树状导航：根 → 子目录 → 直属曲目） ================= */
const dirOf = p => p.slice(0, p.lastIndexOf('/'));
function vFolders() {
  const cur = state.folder; // null=顶层（根列表）
  if (cur == null) {
    const rows = SCAN_ROOTS.map(r => ({
      dir: r,
      count: L.tracks.filter(t => t.file_path.startsWith(r + '/')).length,
    })).filter(r => r.count > 0);
    return `<div class="h-row"><h1>文件夹</h1><span class="sub">${SCAN_ROOTS.length} 个音乐根目录</span></div>
    <div class="tlist" style="padding:8px">${rows.length ? rows.map(r => folderRow(r.dir, r.count)).join('')
      : '<div class="empty">未配置音乐目录 · 侧栏「添加音乐目录」</div>'}</div>`;
  }
  const prefix = cur + '/';
  const subdirs = new Map();
  const own = [];
  for (const t of L.tracks) {
    const d = dirOf(t.file_path);
    if (d === cur) own.push(t);
    else if (d.startsWith(prefix)) {
      const name = d.slice(prefix.length).split('/')[0];
      subdirs.set(name, (subdirs.get(name) || 0) + 1);
    }
  }
  own.sort((a, b) => (a.track_no || 999) - (b.track_no || 999) || a.title.localeCompare(b.title));
  const subs = [...subdirs.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-Hans-CN'));
  // 面包屑
  const crumbs = [];
  if (SCAN_ROOTS.includes(cur)) {
    crumbs.push({ name: cur.split('/').pop(), dir: cur });
  } else {
    const root = SCAN_ROOTS.find(r => cur.startsWith(r + '/'));
    if (root) {
      crumbs.push({ name: root.split('/').pop(), dir: root });
      let rest = cur.slice(root.length + 1).split('/');
      rest.forEach((seg, i) => {
        if (seg) crumbs.push({ name: seg, dir: root + '/' + rest.slice(0, i + 1).join('/') });
      });
    } else {
      crumbs.push({ name: cur.split('/').pop(), dir: cur });
    }
  }
  const total = own.length + [...subdirs.values()].reduce((a, b) => a + b, 0);
  // 歌曲 / 子文件夹双 tab（两者都有时；默认歌曲）。tab 状态跨目录保持——目录树浏览时不必反复切
  const both = own.length > 0 && subs.length > 0;
  const tab = state.folderTab || 'tracks';
  // 头部工具行：返回 + 面包屑导航（父级可点、当前段高亮）+ 右侧操作
  return `<div class="fd-head">
    <button class="btn sm" onclick="upFolder()" title="上一级">←</button>
    <div class="fd-crumbs">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--tx2)" stroke-width="2" style="flex:none"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
      ${crumbs.map((c, i) => `<span class="seg ${i === crumbs.length - 1 ? 'cur' : ''}" onclick="enterFolder('${enc(c.dir)}')">${esc(c.name)}</span>${i < crumbs.length - 1 ? '<span class="sep">/</span>' : ''}`).join('')}
      <span class="sub" style="margin-left:8px">${total} 首${subs.length ? ` · ${subs.length} 个子文件夹` : ''}</span>
    </div>
    <span style="flex:1"></span>
    ${own.length ? '<button class="btn sm pri" onclick="playFolderOwn()">' + UI.play + ' 播放</button>' : ''}
  </div>
  ${both ? `<div class="q-tabs" style="margin-bottom:14px">
    <div class="q-tab ${tab === 'tracks' ? 'on' : ''}" onclick="setFolderTab('tracks')">歌曲（${own.length}）</div>
    <div class="q-tab ${tab === 'dirs' ? 'on' : ''}" onclick="setFolderTab('dirs')">子文件夹（${subs.length}）</div>
  </div>` : ''}
  ${(!both || tab === 'tracks') && own.length ? `<div class="tlist"><div class="tlist-h"><span>#</span><span>标题</span><span>专辑</span><span>时长</span></div>
    ${own.map((t, k) => trow(t, { no: k + 1 })).join('')}</div>` : ''}
  ${(!both || tab === 'dirs') && subs.length ? `<div class="tlist" style="padding:8px">
    ${subs.map(([name, n]) => folderRow(cur + '/' + name, n, name)).join('')}
  </div>` : ''}`;
}
function setFolderTab(t) { state.folderTab = t; render(); }
function folderRow(dir, count, displayName) {
  const name = displayName ?? dir.split('/').pop();
  return `<div class="artist-row" onclick="enterFolder('${enc(dir)}')">
    <div class="avatar" style="background:var(--bg3);border-radius:10px"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--tx1)" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg></div>
    <div><div class="nm">${esc(name)}</div><div class="ct">${count} 首</div></div></div>`;
}
function enterFolder(dir) { state.folder = decodeURIComponent(dir); render(); }
function upFolder() {
  const cur = state.folder;
  if (cur == null) return;
  if (SCAN_ROOTS.includes(cur)) { state.folder = null; }
  else {
    const parent = dirOf(cur);
    state.folder = SCAN_ROOTS.some(r => parent.startsWith(r) ) ? parent : null;
  }
  render();
}
function playFolderOwn() {
  const cur = state.folder;
  if (cur == null) return;
  const own = L.tracks.filter(t => dirOf(t.file_path) === cur);
  if (own.length) playList(own.map(t => t.id), 0);
}

/* ================= A-B 段落循环（练歌/学外语；不持久化，切歌清除） ================= */
const abLoop = { a: null, b: null };
function uiAbLoop() {
  if (abLoop.a == null) {
    abLoop.a = state.t;
    btnAb.classList.add('half');
    btnAb.title = 'A-B 循环：设 B 点';
    toast(`A 点 ${fmt(state.t)}（再点设 B）`, 'info');
  } else if (abLoop.b == null) {
    if (state.t <= abLoop.a + 0.5) return toast('B 点需在 A 点之后', 'err');
    abLoop.b = state.t;
    btnAb.classList.remove('half'); btnAb.classList.add('on');
    btnAb.title = 'A-B 循环中（点击清除）';
    toast(`A-B 循环 ${fmt(abLoop.a)} – ${fmt(abLoop.b)}`, 'ok');
  } else {
    resetAbLoop();
    toast('A-B 循环已清除', 'info');
  }
  renderAbMarks();
}
function resetAbLoop() {
  abLoop.a = abLoop.b = null;
  btnAb.classList.remove('half', 'on');
  btnAb.title = 'A-B 循环：设 A 点';
  renderAbMarks();
}
// 进度条上的 A/B 竖线 + 区间高亮（pointer-events:none，不挡点击 seek）
function renderAbMarks() {
  const el = document.getElementById('abMarks');
  if (!el) return;
  if (abLoop.a == null || !state.dur) { el.innerHTML = ''; return; }
  const pct = s => Math.min(100, Math.max(0, s / state.dur * 100));
  el.innerHTML = abLoop.b == null
    ? `<div style="position:absolute;left:${pct(abLoop.a)}%;top:-2px;bottom:-2px;width:2px;background:var(--warn);border-radius:1px;pointer-events:none"></div>`
    : `<div style="position:absolute;left:${pct(abLoop.a)}%;width:${pct(abLoop.b) - pct(abLoop.a)}%;top:0;bottom:0;background:rgba(251,188,36,.18);pointer-events:none"></div>
       <div style="position:absolute;left:${pct(abLoop.a)}%;top:-2px;bottom:-2px;width:2px;background:var(--warn);border-radius:1px;pointer-events:none"></div>
       <div style="position:absolute;left:${pct(abLoop.b)}%;top:-2px;bottom:-2px;width:2px;background:var(--warn);border-radius:1px;pointer-events:none"></div>`;
}

/* ================= 播放速度 / 睡眠定时 ================= */
/// 从按钮正上方向上弹出气泡菜单
function popAbove(btn, inner) {
  menuRoot.innerHTML = `<div class="menu">${inner}</div>`;
  menuRoot.style.display = 'block';
  const m = menuRoot.firstChild;
  const r = btn.getBoundingClientRect();
  menuRoot.style.top = (r.top - m.offsetHeight - 8) + 'px';
  menuRoot.style.left = Math.min(Math.max(8, r.left + r.width / 2 - m.offsetWidth / 2), innerWidth - m.offsetWidth - 8) + 'px';
}

/* ================= 播放条功能开关（设置 → 功能，默认关闭） ================= */
const FEAT_BTN = { speed: 'btnSpeed', sleep: 'btnSleep', ab: 'btnAb' };
const featOn = k => localStorage.getItem('lyra.feat.' + k) === '1';
// 按开关显示/隐藏播放条按钮（boot 与开关切换时调用）
function applyFeatBtns() {
  for (const [k, id] of Object.entries(FEAT_BTN)) {
    const el = document.getElementById(id);
    if (el) el.style.display = featOn(k) ? '' : 'none';
  }
}
function toggleFeat(k, on) {
  localStorage.setItem('lyra.feat.' + k, on ? '1' : '0');
  applyFeatBtns();
  // 关闭时复位运行态，防功能隐身但逻辑还在跑
  if (!on) {
    if (k === 'speed' && SPEED !== 1.0) { SPEED = 1.0; btnSpeed.textContent = '1.0x'; invoke('set_speed', { v: 1.0 }); toast('倍速已重置为 1.0x', 'info'); }
    if (k === 'sleep' && sleepAt) { sleepAt = 0; btnSleep.classList.remove('on'); toast('已取消睡眠定时', 'info'); }
    if (k === 'ab' && (abLoop.a != null || abLoop.b != null)) { resetAbLoop(); toast('A-B 循环已清除', 'info'); }
  }
}

let BGPLAY = false;
async function loadBgPlay() { try { BGPLAY = await invoke('get_bgplay'); } catch { } }
async function toggleBgPlay(on) {
  try { BGPLAY = await invoke('set_bgplay', { on }); toast(on ? '后台播放已开启：关窗继续播放，点 Dock 图标恢复' : '后台播放已关闭：关窗即退出', 'info'); }
  catch (e) { toast(String(e), 'err'); }
}

let SPEED = 1.0;
let spdTimer = null;
const SPD_MARKS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
async function loadSpeed() { SPEED = await invoke('get_speed'); btnSpeed.textContent = fmtSpeed(SPEED); }
const fmtSpeed = v => parseFloat((+v).toFixed(2)) + 'x';
function uiSpeed() {
  popAbove(btnSpeed, `
    <div class="pop-h">播放速度<span class="sub">音调随速度变化 · 双击滑块归位</span></div>
    <div class="spd-pop">
      <div class="spd-val" id="spdVal">${fmtSpeed(SPEED)}</div>
      <input type="range" min="0.5" max="3" step="0.05" value="${SPEED}" id="spdSlider"
        oninput="spdSlide(this.value)" ondblclick="this.value=1;spdSlide(1)">
      <div class="spd-marks">
        ${SPD_MARKS.map(v => `<button class="spd-mark ${Math.abs(v - SPEED) < 0.001 ? 'on' : ''}" onclick="spdJump(${v})">${v}</button>`).join('')}
      </div>
    </div>`);
}
function spdSlide(v) {
  SPEED = parseFloat(v);
  const lab = document.getElementById('spdVal');
  if (lab) lab.textContent = fmtSpeed(SPEED);
  btnSpeed.textContent = fmtSpeed(SPEED);
  document.querySelectorAll('.spd-mark').forEach(el =>
    el.classList.toggle('on', Math.abs(parseFloat(el.textContent) - SPEED) < 0.001));
  clearTimeout(spdTimer);
  spdTimer = setTimeout(() => invoke('set_speed', { v: SPEED }), 120);
}
function spdJump(v) {
  const s = document.getElementById('spdSlider');
  if (s) s.value = v;
  spdSlide(v);
}

let sleepAt = 0;
function uiSleep() {
  const leftMs = sleepAt ? sleepAt - Date.now() : 0;
  const left = leftMs > 0 ? Math.ceil(leftMs / 60000) : 0;
  const opts = [15, 30, 45, 60, 90, 120];
  popAbove(btnSleep, `
    ${left ? `<div class="sleep-live"><span class="sl-moon">🌙</span><div><b>${left}</b> 分钟后暂停<button class="btn sm" onclick="setSleep(0)">取消</button></div></div><div class="pop-h">重新设定</div>` : '<div class="pop-h">睡眠定时<span class="sub">到点自动暂停</span></div>'}
    <div class="sleep-grid">
      ${opts.map(m => `<button class="sleep-item" onclick="setSleep(${m})"><b>${m}</b><i>分钟</i></button>`).join('')}
    </div>`);
}
function setSleep(min) {
  closeMenu();
  if (!min) { sleepAt = 0; btnSleep.classList.remove('on'); return toast('已取消睡眠定时', 'info'); }
  sleepAt = Date.now() + min * 60000;
  btnSleep.classList.add('on');
  toast(`将在 ${min} 分钟后暂停播放`, 'ok');
}

/* ================= 歌词偏移（每曲独立，localStorage） ================= */
const lyOffKey = () => 'lyra.lyOff.' + (state.src === 'bili' && state.biliNow?.tid ? 'b' + state.biliNow.tid : state.curId);
const lyOff = () => parseFloat(localStorage.getItem(lyOffKey()) || '0');
function renderLyOffBox() {
  const svg = p => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  lyOffBox.innerHTML = `
    <button onclick="nudgeLyOff(0.25)" title="歌词放慢 0.25 秒">${svg('<path d="m18 17-5-5 5-5"/><path d="m11 17-5-5 5-5"/>')}</button>
    <button onclick="nudgeLyOff(-0.25)" title="歌词加快 0.25 秒">${svg('<path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/>')}</button>
    <button onclick="${state.src === 'bili' ? 'uiBiliLyricsSearch()' : 'fetchOneLyrics(state.curId,this)'}" title="${state.src === 'bili' ? '搜索歌词' : '获取歌词'}">${svg('<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>')}</button>`;
}
function nudgeLyOff(d) {
  // 0.25s 步进：按 1/4 秒取整，避免浮点累加误差（0.25/0.5/0.75…）
  const v = Math.round((lyOff() + d) * 4) / 4;
  localStorage.setItem(lyOffKey(), String(v));
  updateLyricHighlight(true);
  updateLyOffUI();
  toast(`歌词偏移 ${v > 0 ? '+' : ''}${v}s`, 'info');
}
function resetLyOff() { localStorage.removeItem(lyOffKey()); updateLyricHighlight(true); updateLyOffUI(); toast('歌词偏移已重置', 'info'); }
function updateLyOffUI() { /* 按钮无状态显示，无需重渲染 */ }

/* ================= 多选批量 ================= */
const sel = { ids: new Set(), anchor: -1 };
function currentViewIds(id) {
  let ctx;
  if (state.view === 'album') ctx = albumTracks(state.albumKey);
  else if (state.view === 'smart') ctx = SMART_TRACKS;
  else if (state.view === 'playlist') ctx = (L.playlists.find(p => p.id === state.playlistId) || {})._tracks || [];
  else if (state.view === 'folders') ctx = L.tracks; // 文件夹视图范围选择退化为全库顺序
  else if (state.view === 'dups') ctx = (DUPS || []).flatMap(g => g.items.map(x => trackById(x.id))).filter(Boolean);
  else ctx = L.tracks.filter(hit);
  if (!ctx.some(t => t.id === id)) ctx = [trackById(id)].filter(Boolean);
  return ctx.map(t => t.id);
}
function trkClick(ev, id) {
  if (ev.metaKey || ev.ctrlKey) {
    ev.preventDefault(); ev.stopPropagation();
    if (sel.ids.has(id)) sel.ids.delete(id); else sel.ids.add(id);
    sel.anchor = id;
    renderSelState();
    return;
  }
  if (ev.shiftKey) {
    ev.preventDefault(); ev.stopPropagation();
    const ids = currentViewIds(id);
    const a = ids.indexOf(sel.anchor >= 0 ? sel.anchor : id);
    const b = ids.indexOf(id);
    if (a >= 0 && b >= 0) {
      ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => sel.ids.add(x));
      renderSelState();
    }
    return;
  }
  if (sel.ids.size) { sel.ids.clear(); renderSelState(); }
  playFromView(id);
}
function renderSelState() {
  // 行高亮
  document.querySelectorAll('.trk').forEach(el => {
    const id = parseInt(el.dataset.tid);
    el.classList.toggle('sel', sel.ids.has(id));
  });
  // 浮条
  if (sel.ids.size) {
    selBar.style.display = 'flex';
    selBar.innerHTML = `<span>已选 <b>${sel.ids.size}</b> 首</span>
      <button class="btn sm" onclick="selLike()">♥ 收藏</button>
      <button class="btn sm" onclick="selAddMenu(event)">${UI.plus} 加入歌单</button>
      <button class="btn sm" onclick="selClear()">${UI.x} 取消</button>`;
  } else {
    selBar.style.display = 'none';
  }
}
function selClear() { sel.ids.clear(); sel.anchor = -1; renderSelState(); }
async function selLike() {
  let n = 0;
  for (const id of sel.ids) {
    const t = trackById(id);
    if (t && !t.liked) { await invoke('toggle_like', { trackId: id }); t.liked = true; n++; }
  }
  await refresh(); selClear();
  toast(`已收藏 ${n} 首`, 'ok');
}
function selAddMenu(ev) {
  if (!L.playlists.length) return toast('还没有歌单，先侧栏新建一个', 'info');
  menuRoot.innerHTML = `<div class="menu"><div class="menu-h">加入歌单（${sel.ids.size} 首）</div>
    ${L.playlists.map(p => `<div class="menu-i" onclick="selDoAdd(${p.id})">${esc(p.name)}</div>`).join('')}</div>`;
  menuRoot.style.top = ev.clientY + 'px';
  menuRoot.style.left = Math.min(ev.clientX, innerWidth - 240) + 'px';
  menuRoot.style.display = 'block';
}
async function selDoAdd(pid) {
  closeMenu();
  let n = 0;
  for (const tid of sel.ids) {
    if (await invoke('add_to_playlist', { pid, tid })) n++;
  }
  selClear(); await refresh();
  if (state.view === 'playlist') loadPlaylistView();
  toast(`已加入 ${n} 首`, 'ok');
}

/* ================= 备份 / 写回 / 交叉淡入淡出 ================= */
async function doBackup(btn) {
  btn.disabled = true; btn.textContent = '打包中…';
  try { const msg = await invoke('backup_library'); toast(msg, 'ok'); }
  catch (e) { if (String(e) !== '未选择位置') toast(String(e), 'err'); }
  btn.disabled = false; btn.textContent = '备份';
}
async function doRestore(btn) {
  btn.disabled = true;
  try {
    const msg = await invoke('restore_library');
    toast(msg, 'ok');
    setTimeout(() => toast('建议现在重启好好听歌（⌘Q 后重新打开）', 'info'), 800);
  } catch (e) { if (String(e) !== '未选择文件') toast(String(e), 'err'); }
  btn.disabled = false;
}
/* ---- 自动备份：操作级快照（最多 10 份），设置页折叠列表 ---- */
let AUTO_BK = [], autoBkOpen = false;
const AUTO_BK_TRG = { cover: '封面获取', artist: '歌手获取', lyrics: '歌词获取', tr: '翻译获取' };
const fmtAutoBkTime = ts => {
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
function autoBkRows() {
  return AUTO_BK.length
    ? AUTO_BK.map(b => `<div class="abk-row"><span class="t">${fmtAutoBkTime(b.ts)}</span><span class="tg">${AUTO_BK_TRG[b.trigger] || b.trigger}</span>
       <span class="dt" title="${esc(b.detail || '')}">${esc(b.detail || '')}</span>
       <button class="btn sm" onclick="restoreAutoBk(${b.ts},'${b.trigger}',this)">恢复</button></div>`).join('')
    : '<div class="abk-none">暂无自动备份——封面 / 歌手 / 歌词 / 翻译获取成功后自动创建</div>';
}
async function loadAutoBk() {
  try { AUTO_BK = await invoke('list_auto_backups'); } catch { return; }
  // 离开设置页后 DOM 不在，静默跳过；数据已在内存，下次渲染带上
  const cnt = document.getElementById('abkCount');
  if (!cnt || state.view !== 'settings') return;
  cnt.textContent = `${AUTO_BK.length}/10`;
  const list = document.getElementById('autoBkList');
  if (list) list.innerHTML = autoBkRows();
}
function toggleAutoBk() {
  autoBkOpen = !autoBkOpen;
  const list = document.getElementById('autoBkList');
  if (list) list.style.display = autoBkOpen ? '' : 'none';
  const tg = list?.closest('.abk')?.querySelector('.abk-head .abk-tg');
  if (tg) tg.textContent = autoBkOpen ? '收起 ▴' : '展开 ▾';
}
async function restoreAutoBk(ts, trigger, btn) {
  btn.disabled = true;
  try {
    const msg = await invoke('restore_auto_backup', { file: `auto-${ts}-${trigger}.zip` });
    toast(msg, 'ok');
    setTimeout(() => toast('建议现在重启好好听歌（⌘Q 后重新打开）', 'info'), 800);
  } catch (e) { toast(String(e), 'err'); btn.disabled = false; }
}
/* 待写回曲目（source=online：在线补全过元数据、尚未固化到文件标签） */
const vSettingsWB = () => L.tracks.filter(t => t.source === 'online' && !t.hidden);
let wbOpen = false;
function vSettingsWBRows() {
  const list = vSettingsWB();
  return list.length
    ? list.map(t => `<div class="abk-row"><span class="dt" title="${esc(t.title)} - ${esc(t.artist)}">${esc(t.title)} · ${esc(t.artist)}</span><span class="tg">${esc(t.album || '')}</span></div>`).join('')
    : '<div class="abk-none">没有待写回的曲目</div>';
}
function toggleWbList() {
  wbOpen = !wbOpen;
  const list = document.getElementById('wbList');
  if (list) list.style.display = wbOpen ? '' : 'none';
  const tg = list?.closest('.abk')?.querySelector('.abk-head .abk-tg');
  if (tg) tg.textContent = wbOpen ? '收起 ▴' : '展开 ▾';
}
// 封面清理：dry-run 预览 → modal 确认 → 执行
async function doCleanCovers(btn) {
  btn.disabled = true; const old = btn.textContent; btn.textContent = '扫描中…';
  let dry;
  try { dry = await invoke('clean_covers', { dryRun: true }); }
  catch (e) { toast(String(e), 'err'); btn.disabled = false; btn.textContent = old; return; }
  btn.disabled = false; btn.textContent = old;
  if (!dry.removed) return toast('没有未引用的封面，无需清理', 'ok');
  modal('清理封面缓存', `<p style="color:var(--tx1);line-height:1.9">检测到 <b>${dry.removed}</b> 个未引用封面文件，共 <b>${dry.freed_mb} MB</b>。<br><span class="muted">删除后不影响现有封面显示；被删封面若再次需要会自动重新获取。</span></p>`,
    `<button class="btn" onclick="closeModal()">取消</button>
     <button class="btn pri" onclick="confirmCleanCovers()">清理</button>`, true);
}
async function confirmCleanCovers() {
  try {
    const r = await invoke('clean_covers', { dryRun: false });
    closeModal();
    toast(`已清理 ${r.removed} 个文件，释放 ${r.freed_mb} MB`, 'ok');
  } catch (e) { toast(String(e), 'err'); }
}
async function doWritebackAll(btn) {
  btn.disabled = true; btn.textContent = '写回中…';
  try {
    const r = await invoke('writeback_all');
    toast(`写回完成：成功 ${r.ok}${r.fail ? ` · 失败 ${r.fail}` : ''}${r.first_err ? '（如 ' + r.first_err + '）' : ''}`, r.fail ? 'info' : 'ok');
    await refresh(); // 刷新待写回数量与列表
  } catch (e) { toast(String(e), 'err'); }
  btn.disabled = false; btn.textContent = '写回全部补全结果';
}
async function writebackOne(tid, btn) {
  btn.disabled = true; btn.textContent = '写回中…';
  try { await invoke('writeback_track', { trackId: tid }); toast('已写回到音频文件', 'ok'); }
  catch (e) { toast(String(e), 'err'); btn.disabled = false; btn.textContent = '写回文件'; }
  closeModal();
}

let CROSSFADE = 0;
let RG_MODE = 'off';
const CF_OPTS = [[0, '关闭（无缝衔接）'], [1000, '1 秒'], [2000, '2 秒'], [3000, '3 秒'], [4000, '4 秒'], [6000, '6 秒'], [8000, '8 秒']];
async function loadCrossfade() { CROSSFADE = await invoke('get_crossfade'); }
async function saveRgMode(mode) {
  RG_MODE = await invoke('set_rg_mode', { mode });
  toast(`ReplayGain：${mode === 'off' ? '关' : mode === 'track' ? 'Track 模式' : 'Album 模式'}`, 'info');
  render();
}
async function saveCrossfade(ms) {
  CROSSFADE = await invoke('set_crossfade', { ms });
  toast(`交叉淡入淡出：${ms === 0 ? '关（无缝衔接）' : ms / 1000 + ' 秒'}`, 'info');
  render();
}

/* ================= 曲库统计 ================= */
let STATS = null;
async function loadStats() {
  STATS = await invoke('get_stats');
  if (state.view === 'stats') render();
}
const fmtDur = s => s >= 3600 ? Math.floor(s / 3600) + ' 小时 ' + Math.round(s % 3600 / 60) + ' 分' : Math.round(s / 60) + ' 分钟';
function vStats() {
  if (!STATS) return '<div class="empty">加载中…</div>';
  const o = STATS.overview;
  const bar = (rows, color) => {
    const max = Math.max(...rows.map(r => r.n), 1);
    return rows.map(r => `<div class="stat-row">
      <span class="sr-name">${esc(r.name)}</span>
      <span class="sr-bar"><i style="width:${(r.n / max * 100).toFixed(1)}%;background:${color || 'var(--accent)'}"></i></span>
      <span class="sr-val">${r.n}</span></div>`).join('');
  };
  return `<div class="h-row"><h1>曲库统计</h1><span class="sub">本地计算 · 来自 play_history 与 tracks</span></div>
  <div class="stat-chips">
    <div class="chip"><div class="v">${o.tracks}</div><div class="k">曲目</div></div>
    <div class="chip"><div class="v">${o.albums}</div><div class="k">专辑</div></div>
    <div class="chip"><div class="v">${o.artists}</div><div class="k">艺人</div></div>
    <div class="chip"><div class="v" style="font-size:15px;line-height:1.3;margin-top:3px">${fmtDur(o.total_dur)}</div><div class="k">总时长</div></div>
    <div class="chip"><div class="v">${o.liked}</div><div class="k">收藏</div></div>
    <div class="chip"><div class="v">${o.enriched}</div><div class="k">在线补全</div></div>
    <div class="chip"><div class="v">${o.plays}</div><div class="k">累计播放</div></div>
    <div class="chip"><div class="v">${o.days7}</div><div class="k">近 7 天</div></div>
  </div>
  ${STATS.month_top.length ? `<div class="set-card"><h3>本月最常听 · Top 10</h3>${bar(STATS.month_top)}</div>` : ''}
  ${STATS.genres.length ? `<div class="set-card"><h3>流派分布</h3>${bar(STATS.genres, 'var(--ok)')}</div>` : ''}
  ${STATS.decades.length ? `<div class="set-card"><h3>年代分布</h3>${bar(STATS.decades, 'var(--warn)')}</div>` : ''}`;
}

/* ================= 主题（暗/亮/跟随系统 + 强调色） ================= */
const ACCENTS = [
  ['#5b8cff', '#8b5cf6', '晨蓝'],
  ['#8b5cf6', '#d946ef', '罗兰紫'],
  ['#10b981', '#14b8a6', '薄荷绿'],
  ['#f59e0b', '#f97316', '琥珀橙'],
  ['#ec4899', '#f43f5e', '玫瑰粉'],
  ['#06b6d4', '#3b82f6', '青碧'],
];
const themeMode = () => localStorage.getItem('lyra.theme') || 'auto';
const themeAccent = () => parseInt(localStorage.getItem('lyra.accent') || '0');
const sysDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
function applyTheme() {
  const mode = themeMode();
  const light = mode === 'light' || (mode === 'auto' && !sysDark());
  document.body.classList.toggle('light', light);
  const [a, a2] = ACCENTS[themeAccent()] || ACCENTS[0];
  document.body.style.setProperty('--accent', a);
  document.body.style.setProperty('--accent2', a2);
  // 侧栏外观区同步
  const tb = document.getElementById('sideThemeBtn');
  if (tb) tb.textContent = light ? '🌙 切换暗色' : '☀ 切换亮色';
  const sa = document.getElementById('sideAccents');
  if (sa && !sa.childElementCount) {
    sa.innerHTML = ACCENTS.map(([c], i) =>
      `<span class="side-accent ${themeAccent() === i ? 'on' : ''}" style="background:${c}" onclick="setAccent(${i})"></span>`).join('');
  } else if (sa) {
    sa.querySelectorAll('.side-accent').forEach((el, i) => el.classList.toggle('on', themeAccent() === i));
  }
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (themeMode() === 'auto') applyTheme(); });
function setTheme(mode) {
  localStorage.setItem('lyra.theme', mode);
  applyTheme();
  toast(`主题：${mode === 'auto' ? '跟随系统' : mode === 'light' ? '亮色' : '暗色'}`, 'info');
  render();
}
function setAccent(i) {
  localStorage.setItem('lyra.accent', String(i));
  applyTheme();
  render();
}
function toggleThemeQuick(btn) {
  const light = document.body.classList.contains('light');
  setTheme(light ? 'dark' : 'light');
}
applyTheme();

/* ================= 歌单操作 ================= */
function uiNewPlaylist() {
  modal('新建歌单', `<div class="field"><label>歌单名称</label><input id="mName" placeholder="例如：深夜驾驶" onkeydown="if(event.key==='Enter')okNewPl()"></div>
    <label style="display:flex;gap:8px;align-items:center;margin-top:10px;font-size:13px;cursor:pointer"><input type="checkbox" id="mIsBili">作为在线歌单（B 站来源，粘贴链接添加内容）</label>`,
    `<button class="btn" onclick="closeModal();importM3U()">${UI.down} 导入 M3U/M3U8</button>${BILI_ON ? `<button class="btn" onclick="closeModal();uiBiliAdd()">${UI.play} B站链接</button>` : ''}<span style="flex:1"></span><button class="btn" onclick="closeModal()">取消</button><button class="btn pri" onclick="okNewPl()">创建</button>`);
  setTimeout(() => mName.focus(), 40);
}
async function okNewPl() {
  const n = mName.value.trim(); if (!n) return;
  if (document.getElementById('mIsBili')?.checked) {
    // 在线歌单：建空 bili 歌单，跳详情页引导添加内容
    const pid = await invoke('bili_create_playlist', { name: n });
    closeModal(); await refresh();
    go('online', pid); toast('已创建在线歌单「' + esc(n) + '」，可添加视频或合集', 'ok');
    return;
  }
  await invoke('create_playlist', { name: n });
  closeModal(); await refresh();
  const p = L.playlists[L.playlists.length - 1];
  go('playlist', p.id); toast('已创建「' + esc(n) + '」', 'ok');
}
function uiRename(id) {
  const p = L.playlists.find(x => x.id === id);
  modal('重命名歌单', `<div class="field"><label>歌单名称</label><input id="mName" value="${esc(p.name)}"></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn pri" onclick="confirmRename(${id})">保存</button>`);
  setTimeout(() => { mName.focus(); mName.select(); }, 40);
}
async function confirmRename(id) {
  const n = mName.value.trim(); if (!n) return;
  await invoke('rename_playlist', { id, name: n });
  closeModal(); await refresh();
}
function uiDelete(id) {
  const p = L.playlists.find(x => x.id === id);
  modal('删除歌单', `<p style="color:var(--tx1);line-height:1.9">删除歌单 <b>「${esc(p.name)}」</b>？<br><span class="muted">仅删除歌单与关联（级联），不删除任何曲目文件。</span></p>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn danger" onclick="doDeletePl(${id})">删除</button>`);
}
async function doDeletePl(id) {
  await invoke('delete_playlist', { id });
  closeModal(); go('albums'); await refresh(); toast('歌单已删除', 'ok');
}
function addMenu(tid, ev) {
  ev.stopPropagation();
  menuRoot.innerHTML = `<div class="menu">${L.playlists.map(p => `<div class="mi" onclick="doAdd(${p.id},${tid})">${esc(p.name)}<span class="n">${p.count} 首</span></div>`).join('')}
   <div class="msep"></div><div class="mi" onclick="closeMenu();uiNewPlaylist()">${UI.plus} 新建歌单…</div></div>`;
  menuRoot.style.display = 'block';
  menuRoot.style.left = Math.min(ev.clientX, innerWidth - 220) + 'px';
  menuRoot.style.top = Math.min(ev.clientY, innerHeight - 260) + 'px';
}
async function doAdd(pid, tid) {
  const added = await invoke('add_to_playlist', { pid, tid });
  closeMenu();
  toast(added ? '已加入歌单（position 尾部追加）' : '已在歌单中（不重复加入）', added ? 'ok' : 'info');
  await refresh();
  if (state.view === 'playlist') loadPlaylistView();
}

/* ================= 歌词补全视图 ================= */
function vLyricsFetch() {
  const noLyric = L.tracks.filter(t => !t.has_lyrics);
  const hasLyric = L.tracks.length - noLyric.length;
  return `<div class="h-row"><h1>歌词补全</h1><span class="sub">LRCLIB（免 key · 同步 LRC）· 已接入</span></div>
  <div class="set-card"><h3>统计</h3>
   <p class="desc">有歌词 ${hasLyric} 首（外部 .lrc / 内嵌 / LRCLIB 缓存）· 缺歌词 ${noLyric.length} 首。获取结果写入本地库（lyrics_online 列），断网后依然可用。</p>
   <button class="btn pri" onclick="batchFetchLyrics()" ${noLyric.length ? '' : 'disabled'}>为缺歌词的 ${noLyric.length} 首批量获取（逐首请求，尊重服务端）</button></div>
  <div class="set-card"><h3>缺歌词曲目</h3>
  ${noLyric.length ? noLyric.slice(0, 100).map(t => `<div class="lf-row">${cover(t.cover, t.album, 34, 6)}
    <span class="t">${esc(t.title)} <span class="muted">· ${esc(t.artist)}</span></span>
    <button class="btn sm" onclick="fetchOneLyrics(${t.id},this)">获取</button></div>`).join('')
   : '<div class="empty">全部曲目都有歌词了 ✓</div>'}</div>`;
}
async function fetchOneLyrics(tid, btn) {
  if (btn) { btn.disabled = true; btn.dataset.old = btn.textContent; btn.textContent = '搜索中…'; }
  // 立即弹出面板 + loading（网络搜索需数秒，不能让用户干等无反馈）
  modal('选择歌词来源', `<div class="lyr-loading"><span class="spin"></span>正在搜索各渠道候选…（自定义源 + LRCLIB，约需数秒）</div>`, '<button class="btn" onclick="closeModal()">取消</button>', true);
  let r;
  try { r = await invoke('lyrics_search', { trackId: tid, baseUrl: trSrcUrl() || null }); }
  catch (e) {
    closeModal();
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '获取'; }
    return null;
  }
  if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '获取'; }
  window.__lyrPick = { tid, mode: 'local', sel: null, body: null };
  window.__lyrGroups = r.groups || [];
  renderLyricsPickerModal(`当前曲目：${esc((r.track || {}).title || '')} — ${esc((r.track || {}).artist || '')} · 点击预览，确认后应用`);
  return null;
}

/// 「选择歌词来源」弹窗渲染（本地曲/在线曲共用）：
/// 候选分组 + 预览区 + 确认应用；点击候选走共享 pickLyrics
function renderLyricsPickerModal(footerNote) {
  const groups = window.__lyrGroups || [];
  let h;
  if (!groups.length) {
    h = '<p class="muted">所有渠道均无候选结果（检查自定义源是否运行 / 网络连通）</p>';
  } else {
    h = `<div id="lyrPreview" class="pack-text" style="min-height:44px;display:flex;align-items:center;justify-content:center;color:var(--tx2);font-size:12px;margin-bottom:6px">点击候选预览歌词</div>` +
    groups.map(g => {
      const items = g.items || [];
      return `<div class="pack-src">${esc(g.src)} <span class="pg-cnt">${items.length} 条</span></div>` +
        (items.length ? `<div class="cand-list">${items.map((x, i) => `
          <div class="cand-item" id="cand-${g.src === 'LRCLIB' ? 'lrclib' : 'custom'}-${i}" onclick="pickLyrics(${i},'${g.src === 'LRCLIB' ? 'lrclib' : 'custom'}')">
            <div class="ci-main"><b>${esc(x.title)}</b> — ${esc(x.artist)}${x.album && x.album !== '未命名专辑' ? ' · ' + esc(x.album) : ''}</div>
            <div class="ci-sub">${x.duration ? fmt(x.duration) : ''}${x.dur_ok === true ? ' · <span class="src-st ok">时长匹配</span>' : (x.dur_ok === false ? ' · <span class="src-st bad">时长不符</span>' : '')}${x.synced === true ? ' · 时间轴' : (x.synced === false ? ' · 纯文本' : '')}${x.has_tr ? ' · <span class="badge b-tr">译</span>' : ''}</div>
          </div>`).join('')}</div>` : '<p class="muted" style="margin:0 0 6px">无候选</p>');
    }).join('');
  }
  if (footerNote) h += `<p class="muted" style="font-size:11px;margin-top:8px">${footerNote}</p>`;
  modal('选择歌词来源', h,
    `<button class="btn" onclick="closeModal()">取消</button>
     <button class="btn pri" id="lyrConfirm" disabled onclick="confirmLyrics()">确认应用</button>`, true);
}
function pickLyrics(i, src) {
  const g = (window.__lyrGroups || []).find(x => (src === 'lrclib' ? x.src === 'LRCLIB' : x.src !== 'LRCLIB'));
  const item = g && g.items[i];
  if (!item) return;
  // 选中态
  document.querySelectorAll('.cand-item').forEach(x => x.style.outline = '');
  const el = document.getElementById(`cand-${src}-${i}`);
  if (el) el.style.outline = '2px solid var(--accent)';
  const pv = document.getElementById('lyrPreview');
  const btn = document.getElementById('lyrConfirm');
  if (btn) btn.disabled = true;
  if (pv) pv.innerHTML = '<span class="spin"></span> 正在拉取歌词正文…';
  window.__lyrPick.sel = { src, item };
  invoke('lyrics_fetch_item', { item, src, baseUrl: trSrcUrl() || null })
    .then(v => {
      window.__lyrPick.body = v;
      // 预览确认有翻译 → 回填候选行"译"徽标（自定义源列表期未知正文）
      if (v.translation && !item.has_tr) {
        item.has_tr = true;
        const row = document.getElementById(`cand-${src}-${i}`);
        if (row && !row.querySelector('.b-tr')) {
          const sub = row.querySelector('.ci-sub');
          if (sub) sub.insertAdjacentHTML('beforeend', ' · <span class="badge b-tr">译</span>');
        }
      }
      // 预览：strip 时间戳，前 12 行
      const lines = (v.lrc || '').split('\n').map(l => l.replace(/\[\d{2}:\d{2}(?:\.\d{2,3})?\]/g, '').trim()).filter(Boolean).slice(0, 12);
      if (pv) pv.innerHTML = lines.map(l => esc(l)).join('<br>') + ((v.translation) ? '<br><span style="color:var(--tx2)">（含中文翻译）</span>' : '') || '（无正文）';
      if (btn) btn.disabled = false;
    })
    .catch(e => {
      if (pv) pv.innerHTML = `<span style="color:var(--err)">${esc(String(e))}</span>`;
    });
}
async function confirmLyrics() {
  const pk = window.__lyrPick;
  if (!pk || !pk.sel || !pk.body) return;
  const btn = document.getElementById('lyrConfirm');
  if (btn) { btn.disabled = true; btn.textContent = '应用中…'; }
  try {
    // 在线曲：翻译按时间戳合并进 LRC 后存 bili_tracks.lyrics
    if (pk.mode === 'bili') {
      const lrc = mergeTrLrc(pk.body.lrc || '', pk.body.translation || '');
      await invoke('bili_lyrics_save', { tid: pk.tid, lrc });
      closeModal();
      toast('歌词已保存', 'ok');
      if (lyrics.classList.contains('open')) await refreshLyricsView();
      return;
    }
    const label = pk.sel.src === 'lrclib' ? 'LRCLIB' : '自定义源';
    const msg = await invoke('lyrics_apply', { trackId: pk.tid, lrc: pk.body.lrc, translation: pk.body.translation || null, srcLabel: label });
    closeModal();
    toast(msg, 'ok');
    // 应用了翻译 → 立即同步列表徽标（后端已 recompute 写库；非当前曲 refreshLyricsView 管不到）
    if (pk.body.translation) syncTrBadge(pk.tid, true);
    // 「词」徽标局部刷新（不整页 render，滚动位置不动）
    syncLyricsBadge(pk.tid, true);
    // 歌词页开着且正在播这首 → 原地刷新；从列表按钮获取（页未开）不动歌词页
    if (lyrics.classList.contains('open') && state.curId === pk.tid) await refreshLyricsView();
  } catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = '确认应用'; }
  }
}
async function batchFetchLyrics() {
  const noLyric = L.tracks.filter(t => !t.has_lyrics);
  toast(`开始批量获取 ${noLyric.length} 首（逐首请求）`, 'info');
  let ok = 0, fail = 0;
  for (const t of noLyric) {
    try { await invoke('fetch_online_lyrics', { trackId: t.id }); ok++; } catch { fail++; }
    await new Promise(r => setTimeout(r, 350)); // 温和限速
  }
  await refresh();
  toast(`批量完成：成功 ${ok} · 未收录 ${fail}`, ok ? 'ok' : 'info');
}
function playAlbumNow(keyEnc) {
  const key = decodeURIComponent(keyEnc);
  const ids = albumTracks(key).map(t => t.id);
  if (ids.length) playList(ids, 0);
}
async function lyricsAction(id, btn) {
  // 直接弹多源选择，应用后局部刷新行徽标——不跳转歌词页、不改动当前播放曲目
  await fetchOneLyrics(id, btn);
}

/* ================= 元数据补全（MusicBrainz，设计文档 5.4） ================= */
let ENRICH = [];
async function loadEnrich() {
  ENRICH = await invoke('list_enrich');
  cntEn.textContent = ENRICH.length || '';
  if (state.view === 'enrich') render();
}
function vEnrich() {
  const guessed = L.tracks.filter(t => t.source === 'guessed' || t.artist === '未知艺术家' || t.album === '未命名专辑').length;
  const applied = L.tracks.filter(t => t.source === 'online').length;
  return `<div class="h-row"><h1>元数据补全</h1><span class="sub">MusicBrainz 文本匹配 · 高置信自动应用 / 中置信人工确认（5.4）</span></div>
  <div class="stat-chips">
    <div class="chip"><div class="v" style="color:var(--warn)">${ENRICH.length}</div><div class="k">待确认</div></div>
    <div class="chip"><div class="v" style="color:var(--ok)">${applied}</div><div class="k">已应用（online）</div></div>
    <div class="chip"><div class="v">${guessed}</div><div class="k">缺失/推断候选曲目</div></div></div>
  <div class="set-card" style="margin-bottom:20px">
    <p class="desc">按 标题+艺人+时长 匹配 MusicBrainz（严格 1 req/s）：<b>有真实标题但缺专辑/年份/艺人</b>的曲目走文本匹配，
    置信度 ≥0.9 自动应用、0.5–0.9 进入待确认；<b>标题本身无效</b>（Unknown 01 / 乱码文件名）的曲目文本匹配无意义，
    需要<b>音频指纹识别（AcoustID，规划中）</b>，扫描时会单独计数跳过。结果写入本地库，仅覆盖缺失字段，来源标记 online（可撤销）。</p>
    <button class="btn pri" id="enrichBtn" onclick="doEnrichMissing()" ${guessed ? '' : 'disabled'}>扫描缺失曲目并在线补全（最多 20 首）</button>
    <span class="muted" id="enrichProg" style="margin-left:12px"></span></div>
  ${ENRICH.length ? ENRICH.map((e, ei) => {
    const c = e.candidates[e.ci ?? 0] || e.candidates[0];
    if (!c) return '';
    if (!e.sel) e.sel = { title: true, artist: true, album: true, year: true };
    const pct = Math.round(e.conf * 100);
    const col = e.conf >= .9 ? 'var(--ok)' : e.conf >= .6 ? 'var(--warn)' : 'var(--err)';
    const C = 2 * Math.PI * 23;
    const KEY = { '标题': 'title', '艺人': 'artist', '专辑': 'album', '年份': 'year' };
    const localFlds = ['标题', '艺人', '专辑', '年份'].map(k => {
      const v = k === '标题' ? e.title : k === '艺人' ? e.artist : k === '专辑' ? (e.album ?? '—') : (e.year ?? '—');
      return `<div class="fld"><span class="fk">${k}</span><span class="fv">${esc(v)}</span></div>`;
    }).join('');
    const candFlds = ['标题', '艺人', '专辑', '年份'].map(k => {
      const key = KEY[k];
      const v = key === 'title' ? c.title : key === 'artist' ? c.artist : key === 'album' ? (c.album ?? '—') : (c.year ?? '—');
      const noVal = v === '—';
      return `<div class="fld" style="${noVal ? 'opacity:.4' : ''}">${noVal ? '' : `<input type="checkbox" class="fchk" ${e.sel[key] ? 'checked' : ''} onchange="toggleField(${ei},'${key}',this.checked)">`}<span class="fk">${k}</span><span class="fv">${esc(v)}</span></div>`;
    }).join('');
    const listening = state.curId === e.track_id;
    const selCount = Object.values(e.sel).filter(Boolean).length;
    return `<div class="ecard" ${listening ? 'style="box-shadow:inset 0 0 0 1px var(--accent)"' : ''}>
      <div class="top">
       <button class="btn sm ${listening ? 'pri' : ''}" style="flex:none" onclick="playEnrichTrack(${e.track_id})" title="播放该曲目，听完再决定">${listening ? UI.note + ' 试听中' : UI.play + ' 试听'}</button>
       <span class="fn">${esc(e.title)} · ${esc(e.artist)}</span><span class="sp"></span>
       <span class="muted">${pct >= 90 ? '高置信' : pct >= 60 ? '中置信 · 需确认' : '低置信'}</span></div>
      <div class="body">
        <div class="col"><div class="ch">本地（现状）</div>${localFlds}</div>
        <div class="mid"><div class="conf"><svg width="54" height="54"><circle cx="27" cy="27" r="23" fill="none" stroke="var(--bg4)" stroke-width="4"/>
          <circle cx="27" cy="27" r="23" fill="none" stroke="${col}" stroke-width="4" stroke-linecap="round" stroke-dasharray="${C * e.conf} ${C}"/></svg>
          <span class="val" style="color:${col}">${pct}%</span></div>
         <span class="muted">${(e.ci ?? 0) + 1}/${e.candidates.length}</span>
         <button class="btn sm" ${e.candidates.length < 2 ? 'disabled' : ''} onclick="cycleEC(${ei})">⇄ 换一个</button></div>
        <div class="col cand"><div class="ch" style="display:flex;align-items:center;gap:6px">
          <input type="checkbox" class="fchk-all" ${Object.values(e.sel).every(Boolean) ? 'checked' : ''} onchange="toggleAllFields(${ei},this.checked)">
          <span style="width:46px;text-align:left;flex:none">全选</span>
          <span class="badge b-online">${esc(c.provider)}</span>
        </div>${candFlds}</div>
      </div>
      <div class="foot"><span class="muted">应用所选 ${selCount} 项（勾选=用候选值，未勾=保持本地）· 来源标记 online</span><span class="sp"></span>
       <button class="btn sm" onclick="dismissE(${e.track_id})">✗ 忽略</button>
       <button class="btn sm pri" onclick="applyE(${e.track_id},${ei})">✓ 应用所选</button></div></div>`;
  }).join('')
  : `<div class="empty">没有待确认的补全<br><span class="muted">已处理过的曲目（应用/忽略/无匹配）不会重复查询 MusicBrainz；<br>网络失败的曲目下次点击会自动重试。Unknown/乱码标题需指纹识别（规划中）</span></div>`}`;
}
function cycleEC(i) { ENRICH[i].ci = ((ENRICH[i].ci ?? 0) + 1) % ENRICH[i].candidates.length; ENRICH[i].sel = null; render(); }
function toggleField(ei, key, on) { ENRICH[ei].sel[key] = on; syncCardSel(ei); }
function toggleAllFields(ei, on) {
  Object.keys(ENRICH[ei].sel).forEach(k => ENRICH[ei].sel[k] = on);
  syncCardSel(ei);
}
/// 局部同步卡片勾选 UI（全选框状态 + 底部计数）
function syncCardSel(ei) {
  const e = ENRICH[ei];
  const card = document.querySelectorAll('.ecard')[ei];
  if (!card) return;
  const allOn = Object.values(e.sel).every(Boolean);
  const all = card.querySelector('.fchk-all');
  if (all) all.checked = allOn;
  const muted = card.querySelector('.foot .muted');
  if (muted) {
    const n = Object.values(e.sel).filter(Boolean).length;
    muted.textContent = `应用所选 ${n} 项（勾选=用候选值，未勾=保持本地）· 来源标记 online`;
  }
}
function playEnrichTrack(tid) { playList([tid], 0); }
async function applyE(tid, ei) {
  const sel = ENRICH[ei].sel || {};
  const fields = Object.keys(sel).filter(k => sel[k]);
  if (!fields.length) return toast('至少勾选一个要应用的字段', 'err');
  try {
    await invoke('apply_enrich', { trackId: tid, candIdx: ENRICH[ei].ci ?? 0, fields });
    toast(`已应用 ${fields.length} 个字段（${fields.join('/')}），来源 online（可撤销）`, 'ok');
  } catch (e) { toast(String(e), 'err'); return; }
  await refresh(); await loadEnrich();
}
async function dismissE(tid) {
  await invoke('dismiss_enrich', { trackId: tid });
  await loadEnrich(); toast('已忽略该候选', 'info');
}
async function doEnrichMissing() {
  const btn = enrichBtn; btn.disabled = true;
  try {
    const r = await invoke('enrich_missing', { baseUrl: trSrcUrl() || null });
    toast(r.message || '补全完成', (r.applied || r.review) ? 'ok' : 'info');
    if (r.error) toast('部分查询失败（如持续出现请反馈）: ' + r.error, 'err', { copy: true });
  } catch (e) { toast(String(e), 'err', { copy: true }); }
  btn.disabled = false; enrichProg.textContent = '';
  await refresh(); await loadEnrich();
}

/* ================= 设置 ================= */
let PROVIDERS = [];
const t2sEnabled = () => localStorage.getItem('lyra.t2s') !== '0';
const trSrcUrl = () => (localStorage.getItem('lyra.trSrc') || '').trim();
async function fetchTranslation(id, btn) {
  const url = trSrcUrl();
  if (!url) return toast('请先在 设置 → 联网增强 → 自定义源 配置地址', 'err');
  if (btn) { btn.disabled = true; btn.dataset.old = btn.textContent; btn.textContent = '获取中…'; btn.classList.add('loading'); }
  try {
    const msg = await invoke('fetch_translation', { trackId: id, baseUrl: url });
    toast(msg, 'ok');
  } catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '获取翻译'; btn.classList.remove('loading'); }
    return;
  }
  await refreshLyricsView();
}
function setT2s(on) {
  localStorage.setItem('lyra.t2s', on ? '1' : '0');
  if (lyrics.classList.contains('open')) refreshLyricsView();
  toast('歌词繁体转简体：' + (on ? '开' : '关'), 'info');
}
function saveTrSrc() {
  localStorage.setItem('lyra.trSrc', trSrcInput.value.trim());
  toast('自定义源地址已保存', 'ok');
}
// 连通性测试：分层诊断（适配器 → 网易云上游），不依赖播放曲目
async function testTrSrc() {
  const url = trSrcUrl();
  if (!url) return toast('请先填写地址', 'err');
  toast('测试中…', 'info');
  try { toast(await invoke('test_custom_source', { baseUrl: url }), 'ok'); }
  catch (e) { toast(String(e), 'err'); }
}
let SCAN_ROOTS = [], CACHE_INFO = { enabled: true, limit_mb: 2048, used_mb: 0 };
async function loadCacheInfo() {
  CACHE_INFO = await invoke('get_cache_info');
  if (state.view === 'settings') render();
}
async function saveCacheCfg(enabled, mb) {
  CACHE_INFO = await invoke('set_cache_config', { enabled, limitMb: mb });
  toast(`缓存：${enabled ? '开 · ' + fmtMB(mb) : '关'}`, 'ok');
  if (state.view === 'settings') render();
}
async function clearCache(btn) {
  btn.disabled = true;
  CACHE_INFO = await invoke('clear_cache');
  toast(`已清理，释放 ${CACHE_INFO.used_mb} MB`, 'ok');
  render();
}
const fmtMB = mb => mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB';
const CACHE_OPTS = [512, 1024, 2048, 4096, 8192, 0];
let BILI_CACHE_INFO = { usedMb: 0, files: 0 };
let BILI_HIRES = { enabled: false, sessdata: '' };
let BILI_ON = true;
async function loadBiliOn() {
  try {
    const v = await invoke('get_bili_enabled');
    const changed = v !== BILI_ON;
    BILI_ON = v;
    if (changed && state.view === 'settings') render();
  } catch { /* 静默 */ }
}
/// 功能总开关：关闭时停在线播放并隐藏侧栏（数据与缓存保留）
async function toggleBiliEnabled(on) {
  try {
    await invoke('set_bili_enabled', { on });
    BILI_ON = on;
    if (!on && state.src === 'bili') { await invoke('bili_stop'); state.src = 'local'; }
    toast(on ? '在线歌单已开启' : '在线歌单已关闭（数据与缓存保留）', 'ok');
    refresh();
  } catch (e) { toast(String(e), 'err'); }
}
/// MV 绑定功能总开关：关闭隐藏全部入口（按钮/徽标/播放条图标），数据保留
let MV_ENABLED = true;
/// B 站开关子设置（高音质登录/音频缓存）默认折叠，点按钮展开（状态跨 render 保持）
let biliSubOpen = false;
function toggleBiliSub() {
  biliSubOpen = !biliSubOpen;
  const el = document.getElementById('biliSub');
  if (el) el.style.display = biliSubOpen ? '' : 'none';
  const tg = document.getElementById('biliSubTg');
  if (tg) tg.textContent = biliSubOpen ? '收起子设置 ▴' : '子设置（高音质登录 / 音频缓存） ▾';
}
async function loadMvEnabled() {
  try {
    const v = await invoke('get_mv_enabled');
    const changed = v !== MV_ENABLED;
    MV_ENABLED = v;
    if (changed) render(); // 重绘去/回显 MV 按钮与徽标
  } catch { /* 静默 */ }
}
async function toggleMvEnabled(on) {
  try {
    await invoke('set_mv_enabled', { on });
    MV_ENABLED = on;
    if (!on) {
      if (MV_OPEN != null && videoOverlay.style.display !== 'none') closeVideo(); // MV 视频开着先关
      if (MV_SEARCH) { MV_SEARCH = null; closeModal(); } // 搜索弹窗开着先关
    }
    toast(on ? 'MV 绑定已开启' : 'MV 绑定已关闭（绑定数据保留）', 'ok');
    render();
    syncBar();
  } catch (e) { toast(String(e), 'err'); }
}
// 数据签名：render → rAF → load → render 的闭环靠"无变化不重绘"打断，
// 否则设置页持续重建 DOM，keepScroll 不断恢复滚动位置——表现为滚动失灵
let _biliInfoSig = '', _biliHiresSig = '';
async function loadBiliCacheInfo() {
  try {
    const r = await invoke('get_bili_cache_info');
    const sig = JSON.stringify(r);
    const changed = sig !== _biliInfoSig;
    BILI_CACHE_INFO = r;
    _biliInfoSig = sig;
    if (changed && state.view === 'settings') render();
  } catch { /* 静默 */ }
}
async function loadBiliHires() {
  try {
    const r = await invoke('get_bili_hires');
    const sig = JSON.stringify(r);
    const changed = sig !== _biliHiresSig;
    BILI_HIRES = r;
    _biliHiresSig = sig;
    if (changed && state.view === 'settings') render();
  } catch { /* 静默 */ }
}
/// 高音质开关：关 = 清除本地 SESSDATA；开 = 展开设置区（保存后才生效）
async function biliHiresToggle(on) {
  if (!on) {
    try {
      await invoke('set_bili_hires', { sessdata: '' });
      BILI_HIRES = { enabled: false, sessdata: '' };
      toast('已关闭并清除本地 SESSDATA', 'ok');
      render();
    } catch (e) { toast(String(e), 'err'); }
  } else {
    BILI_HIRES.enabled = true; // 展开输入区（未保存前不生效）
    render();
  }
}
async function saveBiliSd(btn) {
  const v = document.getElementById('biliSd').value.trim();
  if (!v) return toast('请先粘贴 SESSDATA', 'info');
  btn.disabled = true;
  try {
    await invoke('set_bili_hires', { sessdata: v });
    BILI_HIRES = { enabled: true, sessdata: v };
    toast('已保存，之后的播放与缓存将尝试更高音质', 'ok');
    render();
  } catch (e) { toast(String(e), 'err'); btn.disabled = false; }
}
async function clearBiliCache(btn) {
  btn.disabled = true;
  try {
    const r = await invoke('clear_bili_cache');
    toast(`已清理，释放 ${r.freedMb} MB`, 'ok');
    await loadBiliCacheInfo();
    if (state.view === 'online') loadOnlineView();
  } catch (e) { toast(String(e), 'err'); btn.disabled = false; }
}
let FADE_MS = 10;
const FADE_OPTS = [5, 10, 20, 50, 100, 200, 500];
async function loadFade() { FADE_MS = await invoke('get_fade'); }
async function saveFade(on, ms) {
  FADE_MS = on ? ms : 0;
  await invoke('set_fade', { ms: FADE_MS });
  toast(`音量渐入渐出：${on ? ms + 'ms' : '关'}`, 'info');
  render();
}

/* ================= 均衡器（10 段，M5） ================= */
const EQ_FREQS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
const EQ_PRESETS = {
  '平坦': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '流行': [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
  '摇滚': [4, 3, 1, 0, -1, 0, 1, 3, 4, 4],
  '爵士': [2, 2, 1, 2, -1, -1, 0, 1, 3, 3],
  '古典': [3, 2, 0, 0, 0, 0, 0, 1, 2, 3],
  '人声': [-2, -1, 1, 3, 4, 4, 3, 1, 0, -1],
  '低音增强': [6, 5, 3, 1, 0, 0, 0, 0, 0, 0],
};
let EQ = { enabled: false, gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], toneOn: false, bass: 0, treble: 0 };
const eqCommit = () => invoke('set_eq', { enabled: EQ.enabled, gains: EQ.gains, toneOn: EQ.toneOn, bass: EQ.bass, treble: EQ.treble });

/* —— 频响曲线（前端复刻 biquad 系数，合成 10 段 peak + 音调搁架）—— */
const EQ_FREQS_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
function eqBiquad(type, f0, gdb, fs) {
  const A = Math.pow(10, gdb / 40), w0 = 2 * Math.PI * f0 / fs;
  const sin = Math.sin(w0), cos = Math.cos(w0);
  if (type === 'peak') {
    const al = sin / (2 * 1.4), a0 = 1 + al / A;
    return { b: [(1 + al * A) / a0, -2 * cos / a0, (1 - al * A) / a0], a: [1, (-2 * cos) / a0, (1 - al / A) / a0] };
  }
  const al = sin / (2 * 0.7), taa = 2 * Math.sqrt(A) * al;
  if (type === 'low') {
    const a0 = (A + 1) + (A - 1) * cos + taa;
    return { b: [A * ((A + 1) - (A - 1) * cos + taa) / a0, 2 * A * ((A - 1) - (A + 1) * cos) / a0, A * ((A + 1) - (A - 1) * cos - taa) / a0],
             a: [1, -2 * ((A - 1) + (A + 1) * cos) / a0, ((A + 1) + (A - 1) * cos - taa) / a0] };
  }
  // RBJ Audio EQ Cookbook 原文公式（DC=0dB、Nyquist=+g 双约束数值验证通过）
  const a0 = (A + 1) - (A - 1) * cos + taa;
  return { b: [A * ((A + 1) + (A - 1) * cos + taa) / a0, -2 * A * ((A - 1) + (A + 1) * cos) / a0, A * ((A + 1) + (A - 1) * cos - taa) / a0],
           a: [1, 2 * ((A - 1) - (A + 1) * cos) / a0, ((A + 1) - (A - 1) * cos - taa) / a0] };
}
function eqDbAt(f, scope) {
  // scope: 'eq'（仅 10 段 peak）/ 'tone'（仅音调搁架）——两条曲线独立展示；
  // EQ 段随 EQ 开关、音调随音调开关，两者相互独立
  const fs = 48000;
  let segs = [];
  if (scope !== 'tone' && EQ.enabled) {
    EQ_FREQS_HZ.forEach((fr, i) => { if (Math.abs(EQ.gains[i] ?? 0) > 0.05) segs.push(eqBiquad('peak', fr, EQ.gains[i], fs)); });
  }
  if (scope !== 'eq' && EQ.toneOn) {
    if (Math.abs(EQ.bass) > 0.05) segs.push(eqBiquad('low', 200, EQ.bass, fs));
    if (Math.abs(EQ.treble) > 0.05) segs.push(eqBiquad('high', 3500, EQ.treble, fs));
  }
  let db = 0;
  for (const bq of segs) {
    const w = 2 * Math.PI * f / fs, c = Math.cos(w), s = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nR = bq.b[0] + bq.b[1] * c + bq.b[2] * c2, nI = -(bq.b[1] * s + bq.b[2] * s2);
    const dR = 1 + bq.a[1] * c + bq.a[2] * c2, dI = -(bq.a[1] * s + bq.a[2] * s2);
    db += 10 * Math.log10(Math.max((nR * nR + nI * nI) / (dR * dR + dI * dI), 1e-12));
  }
  return db;
}
function eqSmoothPath(pts) {
  if (pts.length < 3) return 'M' + pts.map(p => p.join(',')).join('L');
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    d += `C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}
function drawEqCurve() {
  const el = document.getElementById('eqCurve');
  if (!el) return;
  const W = 700, H = 130, mid = H / 2, span = mid - 8, N = 160;
  const traceEq = () => {
    const pts = [];
    for (let i = 0; i <= N; i++) {
      const f = 20 * Math.pow(1000, i / N); // 20Hz → 20kHz 对数轴
      const y = mid - (eqDbAt(f, 'eq') / 15) * span;
      pts.push([(i / N) * W, Math.max(5, Math.min(H - 5, y))]);
    }
    return eqSmoothPath(pts);
  };
  // 音调曲线独立刻度：0%（0dB）贴底部基线，100%（+12dB）到顶部（Poweramp 风格，仅提升）
  const traceTone = () => {
    const pts = [];
    for (let i = 0; i <= N; i++) {
      const f = 20 * Math.pow(1000, i / N);
      const db = Math.max(0, eqDbAt(f, 'tone'));
      const y = (H - 6) - (db / 12) * (H - 12);
      pts.push([(i / N) * W, Math.max(5, Math.min(H - 5, y))]);
    }
    return eqSmoothPath(pts);
  };
  // EQ 曲线（主题色 + 渐变填充）
  const dEq = traceEq();
  el.setAttribute('d', dEq);
  const fill = document.getElementById('eqCurveFill');
  if (fill) fill.setAttribute('d', dEq + `L${W},${H} L0,${H} Z`);
  // 音调曲线（浅蓝实线 + 底部面积填充，独立底部基线；关闭时不画）
  const toneEl = document.getElementById('eqToneCurve');
  if (toneEl) {
    const dTone = EQ.toneOn ? traceTone() : '';
    toneEl.setAttribute('d', dTone);
    const toneFill = document.getElementById('eqToneFill');
    if (toneFill) toneFill.setAttribute('d', dTone ? dTone + `L${W},${H - 4} L0,${H - 4} Z` : '');
  }
}
let eqTimer = null;
/// 当前增益匹配的预设名（无匹配 = 自定义），localStorage 持久化供重启后下拉选中
const eqMatchPreset = () => {
  const found = Object.keys(EQ_PRESETS).find(k =>
    EQ_PRESETS[k].length === EQ.gains.length && EQ_PRESETS[k].every((g, i) => Math.abs(g - (EQ.gains[i] ?? 0)) < 0.01));
  return found || '自定义';
};
let eqPresetName = '自定义';
async function loadEq() {
  EQ = await invoke('get_eq');
  eqPresetName = eqMatchPreset();
  localStorage.setItem('lyra.eqPreset', eqPresetName);
}
function openEq() {
  const sliders = EQ_FREQS.map((f, i) => `
    <div class="eq-band">
      <input type="range" min="-12" max="12" step="0.5" value="${EQ.gains[i] ?? 0}"
        oninput="eqSlide(${i},this.value)">
      <span class="eq-v" id="eqv${i}">${(EQ.gains[i] ?? 0) > 0 ? '+' : ''}${(EQ.gains[i] ?? 0).toFixed(1)}</span>
      <span class="eq-f">${f}</span>
    </div>`).join('');
  modal('均衡器 EQ · 10 段', `
    <div style="display:flex;gap:10px;align-items:center;margin-bottom:14px;flex-wrap:wrap">
      <label class="switch"><input type="checkbox" ${EQ.enabled ? 'checked' : ''} onchange="eqToggle(this.checked)"><i></i></label>
      <span>启用</span>
      <select id="eqSel" onchange="eqPreset(this.value)">
        ${Object.keys(EQ_PRESETS).map(k => `<option ${k === eqPresetName ? 'selected' : ''}>${k}</option>`).join('')}
        ${eqPresetName === '自定义' ? '<option selected>自定义</option>' : ''}
      </select>
      <span class="muted" style="font-size:12px">双击滑块归零 · 实时生效（采样级滤波）</span>
    </div>
    <div class="eq-grid" ${EQ.enabled ? '' : 'style="opacity:.45"'}>${sliders}</div>
    <svg class="eq-chart" viewBox="0 0 700 130" preserveAspectRatio="none">
      <defs><linearGradient id="eqFillGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="var(--accent)" stop-opacity=".28"/>
        <stop offset="1" stop-color="var(--accent)" stop-opacity="0"/>
      </linearGradient></defs>
      ${EQ_FREQS_HZ.map((f, i) => {
        const x = ((Math.log10(f / 20) / 3) * 700).toFixed(1);
        return `<line x1="${x}" x2="${x}" y1="8" y2="122" class="eq-grid-line"/>
          <text x="${x}" y="127" text-anchor="middle" class="eq-grid-lab">${EQ_FREQS[i]}</text>`;
      }).join('')}
      <line x1="0" x2="700" y1="65" y2="65" class="eq-zero-line"/>
      <path id="eqCurveFill" fill="url(#eqFillGrad)"/>
      <path id="eqCurve" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round"/>
      <path id="eqToneFill" fill="var(--accent)" fill-opacity=".15"/>
      <path id="eqToneCurve" fill="none" stroke="var(--accent)" stroke-opacity=".5" stroke-width="2" stroke-linejoin="round"/>
    </svg>
    <div class="tone-row">
      <label class="switch" style="flex:none"><input type="checkbox" ${EQ.toneOn ? 'checked' : ''} onchange="eqToneToggle(this.checked)"><i></i></label>
      <span style="flex:none;font-size:13px">音调</span>
      <span class="tone-lab">低音</span>
      <input type="range" min="0" max="100" step="1" value="${eqDbToPct(EQ.bass)}" oninput="eqTone('bass',this.value)" ondblclick="this.value=0;eqTone('bass',0)">
      <span class="tone-v" id="tvBass">${eqDbToPct(EQ.bass)}%</span>
      <span class="tone-lab">高音</span>
      <input type="range" min="0" max="100" step="1" value="${eqDbToPct(EQ.treble)}" oninput="eqTone('treble',this.value)" ondblclick="this.value=0;eqTone('treble',0)">
      <span class="tone-v" id="tvTreble">${eqDbToPct(EQ.treble)}%</span>
    </div>`,
    `<button class="btn" onclick="closeModal()">关闭</button>`, true);
  setTimeout(() => document.querySelectorAll('.eq-band input').forEach((el, i) => {
    el.ondblclick = () => { el.value = 0; eqSlide(i, 0); };
  }), 0);
  drawEqCurve();
}
/// 下拉同步：匹配当前增益的预设（必要时动态补「自定义」选项并选中）
function eqUpdateSel() {
  eqPresetName = eqMatchPreset();
  localStorage.setItem('lyra.eqPreset', eqPresetName);
  const sel = document.getElementById('eqSel');
  if (!sel) return;
  if (eqPresetName === '自定义' && ![...sel.options].some(o => o.value === '自定义' || o.text === '自定义')) {
    sel.add(new Option('自定义', '自定义'));
  }
  sel.value = eqPresetName;
}
function eqSlide(i, v) {
  EQ.gains[i] = parseFloat(v);
  document.getElementById('eqv' + i).textContent = (v > 0 ? '+' : '') + parseFloat(v).toFixed(1);
  eqUpdateSel(); drawEqCurve();
  clearTimeout(eqTimer);
  eqTimer = setTimeout(() => { eqTimer = null; eqCommit(); }, 120);
}
/// 局部同步滑块/数值 UI（不重建弹窗，避免闪烁与下拉选中丢失）
function eqSyncSliders() {
  document.querySelectorAll('.eq-band input').forEach((inp, i) => {
    inp.value = EQ.gains[i] ?? 0;
  });
  EQ_FREQS.forEach((_, i) => {
    const v = document.getElementById('eqv' + i);
    if (v) {
      const g = EQ.gains[i] ?? 0;
      v.textContent = (g > 0 ? '+' : '') + g.toFixed(1);
    }
  });
  const grid = document.querySelector('.eq-grid');
  if (grid) grid.style.opacity = EQ.enabled ? '' : '0.45';
}
function eqToggle(on) { EQ.enabled = on; eqCommit(); eqSyncSliders(); drawEqCurve(); }
function eqToneToggle(on) {
  EQ.toneOn = on;
  const row = document.querySelector('.tone-row');
  if (row) row.style.opacity = on ? '' : '0.45';
  eqCommit(); drawEqCurve();
}
/// Poweramp 风格音调映射：0–100%，0=无效果（平直），100=最大增强 +12dB（仅提升无衰减）
const eqPctToDb = pct => parseFloat(pct) / 100 * 12;
const eqDbToPct = db => Math.round(db / 12 * 100);
function eqTone(kind, pct) {
  EQ[kind] = eqPctToDb(pct);
  const el = document.getElementById(kind === 'bass' ? 'tvBass' : 'tvTreble');
  if (el) el.textContent = Math.round(pct) + '%';
  drawEqCurve();
  clearTimeout(eqTimer);
  eqTimer = setTimeout(() => { eqTimer = null; eqCommit(); }, 120);
}
function eqPreset(name) {
  EQ.gains = [...EQ_PRESETS[name]];
  if (!EQ.enabled) EQ.enabled = true;
  eqPresetName = name;
  localStorage.setItem('lyra.eqPreset', name);
  eqCommit();
  eqSyncSliders();
}

/* ================= 专辑封面在线获取与切换（M4） ================= */
let selCover = null;
function pickCover(u, el) {
  selCover = u;
  document.querySelectorAll('.cover-grid img').forEach(x => x.classList.remove('sel'));
  el.classList.add('sel');
  const pv = document.getElementById('cvPreview');
  if (pv) pv.innerHTML = `<img src="${u}">`;
  const btn = document.getElementById('cvApply');
  if (btn) btn.disabled = false;
}
async function fetchAlbumCovers(keyEnc) {
  const key = decodeURIComponent(keyEnc);
  // 立即弹窗 + loading（规范 §1.1：绝不无反馈等待）
  modal('选择专辑封面', `<div class="lyr-loading"><span class="spin"></span>正在并行查询：自定义源 / Deezer / Last.fm / iTunes…（约需数秒）</div>`,
    '<button class="btn" onclick="closeModal()">取消</button>');
  let r;
  try { r = await invoke('fetch_album_covers', { albumKey: key, baseUrl: trSrcUrl() || null }); }
  catch (e) { closeModal(); toast(String(e), 'err'); return; }
  renderCoverPicker(r.covers || [], r.status || [], '选择专辑封面',
    `applyAlbumCoverConfirm('${enc(key)}')`, '下载入库，专辑内全部曲目同步');
}
// 封面候选 → 选择网格弹窗（专辑/歌单共用；选中写 selCover，#cvApply 调 applyCall 片段）
function renderCoverPicker(urls, status, title, applyCall, applyHint) {
  const statLine = (status || []).map(s => `<span class="src-st ${s.n ? 'ok' : 'bad'}">${esc(s.src)}：${s.skipped ? '未配置' : (s.n ? s.n + ' 张' : '无结果/失败')}</span>`).join('　');
  if (!urls.length) {
    modal(title, `<p class="muted">各渠道均无结果</p><p style="margin-top:8px">${statLine}</p>`,
      '<button class="btn" onclick="closeModal()">关闭</button>');
    return;
  }
  const groups = {};
  urls.forEach(x => { (groups[x.src] = groups[x.src] || []).push(x.url); });
  modal(title,
    `<div id="cvPreview" class="cv-preview"><span class="muted" style="font-size:12px">点击下方封面选中并预览</span></div>
     <p class="muted" style="margin:6px 0 4px">${statLine}</p>` +
    Object.entries(groups).map(([src, list]) => `
    <div class="pack-src">${esc(src)} <span class="pg-cnt">${list.length} 张</span></div>
    <div class="cover-grid">${list.map(u => `
      <div class="cv-item"><img src="${u}" loading="lazy" onload="this.closest('.cv-item').querySelector('.cv-dim').textContent=this.naturalWidth+'×'+this.naturalHeight" onclick="pickCover('${u}',this)"><div class="cv-dim"></div></div>`).join('')}</div>`).join('')
    + `<p class="muted" style="margin-top:10px">点击选中并预览，确认后应用（${applyHint}）</p>`,
    `<button class="btn" onclick="closeModal()">取消</button>
     <button class="btn pri" id="cvApply" disabled onclick="${applyCall}">确认应用</button>`);
}

/* ================= 封面来源选择：本地图片 / 网络搜索（专辑·歌手·歌单） ================= */
function coverSourceDialog(kind, arg) {
  const titles = { album: '设置专辑封面', artist: '设置歌手头像', playlist: '设置歌单封面' };
  const pl = kind === 'playlist' ? L.playlists.find(x => x.id === Number(arg)) : null;
  modal(titles[kind] || '设置封面',
    `<p class="muted" style="padding:4px 0 10px">选择封面来源：</p>
     <div style="display:flex;gap:12px;justify-content:center;padding:6px 0 12px">
       <button class="btn pri" style="min-width:140px" onclick="coverLocal('${kind}','${arg}')">本地图片</button>
       <button class="btn" style="min-width:140px" onclick="coverSearch('${kind}','${arg}')">网络搜索</button>
     </div>` +
    (pl && pl.cover ? `<div style="text-align:center"><button class="btn sm" onclick="applyPlaylistCover('${arg}','')">清除封面（恢复拼贴）</button></div>` : ''),
    '<button class="btn" onclick="closeModal()">取消</button>');
}
function coverSearch(kind, arg) {
  if (kind === 'album') fetchAlbumCovers(arg);
  else if (kind === 'artist') fetchArtistPack(arg);
  else fetchPlaylistCovers(arg);
}
async function coverLocal(kind, arg) {
  let p;
  try { p = await invoke('pick_image_file'); } catch (e) { toast(String(e), 'err'); return; }
  if (!p) return; // 用户取消选择
  if (kind === 'album') { selCover = p; closeModal(); applyAlbumCoverConfirm(arg); }
  else if (kind === 'artist') artistImgLocal(arg, p);
  else applyPlaylistCover(arg, p);
}
async function artistImgLocal(nEnc, path) {
  const n = decodeURIComponent(nEnc);
  const localVal = 'local:' + path;
  try {
    await invoke('set_artist_field', { name: n, field: 'img', value: localVal });
    state.artistImgs[n] = localVal;
    closeModal();
    // 与 applyArtistImgConfirm 相同的局部刷新（hero + 列表卡片头像原地替换）
    const heroAv = document.querySelector('#artistHero .avatar');
    if (heroAv) heroAv.outerHTML = `<img class="avatar big" src="${artistImgSrc(localVal)}" alt="">`;
    document.querySelectorAll('.artist-card').forEach(card => {
      if (card.querySelector('.nm')?.textContent === n) {
        const old = card.querySelector('.avatar');
        if (old && old.tagName === 'DIV') old.outerHTML = `<img class="avatar big" src="${artistImgSrc(localVal)}" loading="lazy">`;
        else if (old) old.src = artistImgSrc(localVal);
      }
    });
    loadArtistHero();
    toast('头像已应用', 'ok');
  } catch (e) { toast(String(e), 'err'); }
}
async function fetchPlaylistCovers(pidEnc) {
  const pid = Number(pidEnc);
  const kw = (L.playlists.find(x => x.id === pid) || {}).name || '';
  modal('网络搜索歌单封面', `<div class="lyr-loading"><span class="spin"></span>正在并行查询：自定义源 / Deezer / Last.fm / iTunes…（关键词：${esc(kw)}）</div>`,
    '<button class="btn" onclick="closeModal()">取消</button>');
  let r;
  try { r = await invoke('fetch_keyword_covers', { keyword: kw, baseUrl: trSrcUrl() || null }); }
  catch (e) { closeModal(); toast(String(e), 'err'); return; }
  renderCoverPicker(r.covers || [], r.status || [], '选择歌单封面',
    `applyPlaylistCoverConfirm('${pid}')`, '下载入库，仅作为歌单封面');
}
async function applyPlaylistCoverConfirm(pidEnc) {
  if (!selCover) return;
  applyPlaylistCover(pidEnc, selCover);
}
async function applyPlaylistCover(pidEnc, url) {
  const btn = document.getElementById('cvApply');
  if (btn) { btn.disabled = true; btn.textContent = '应用中…'; }
  try {
    const newPath = await invoke('set_playlist_cover', { pid: Number(pidEnc), url: url || null });
    selCover = null;
    closeModal();
    toast(newPath ? '歌单封面已应用' : '自定义封面已清除', 'ok');
    const p = L.playlists.find(x => x.id === Number(pidEnc));
    if (p) p.cover = newPath || null;
    if (state.view === 'playlist' && state.playlistId === Number(pidEnc)) loadPlaylistView();
  } catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = '确认应用'; }
  }
}
async function applyAlbumCoverConfirm(keyEnc) {
  if (!selCover) return;
  const key = decodeURIComponent(keyEnc);
  const btn = document.getElementById('cvApply');
  if (btn) { btn.disabled = true; btn.textContent = '应用中…'; }
  try {
    const newPath = await invoke('apply_album_cover', { albumKey: key, url: selCover });
    closeModal();
    toast('封面已应用', 'ok');
    // 局部刷新：只换封面图，不动列表 DOM（保留滚动位置继续浏览）
    const a = L.albums.find(x => x.album_key === key);
    if (a) a.cover = newPath;
    // 属性值存的是 enc(key)，选择器必须用同款编码后的值匹配
    document.querySelectorAll(`[data-key="${enc(key)}"] .cover`).forEach(cv => {
      cv.classList.remove('flat');
      cv.innerHTML = `<img src="${convertFileSrc(newPath)}">`;
    });
    // 详情页遮罩/其它视图下次渲染自然更新
  } catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = '确认应用'; }
  }
}

/* ================= M3U8 导入 ================= */
async function importM3U() {
  try {
    const r = await invoke('import_m3u8');
    toast(`已导入「${r.name}」：匹配 ${r.matched}/${r.total}${r.missing ? ` · 缺失 ${r.missing}（路径未命中曲库）` : ''}`, r.missing ? 'info' : 'ok');
    await refresh();
  } catch (e) { if (String(e) !== '未选择文件') toast(String(e), 'err'); }
}
async function loadScanRoots() {
  SCAN_ROOTS = await invoke('get_scan_roots');
}
function vSettings() {
  const TI = {
    providers: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    lyrics: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    appearance: '<circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
    playback: '<path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/>',
    library: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    hidden: '<path d="M9.88 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 8 10 8a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>',
    about: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    feature: '<path d="m12 2 3 7h7l-5.5 4.5L18.5 21 12 16.5 5.5 21l2-7.5L2 9h7z"/>',
  };
  // 单页设置：所有分区纵向平铺，左侧菜单仅做锚点跳转 + 滚动高亮（scrollspy）
  const SECS = [['library', '曲库'], ['playback', '播放'], ['feature', '功能开关'], ['appearance', '外观'], ['lyrics', '歌词'], ['providers', '联网增强'], ['hidden', '已隐藏'], ['about', '关于']];

  /* ---- 播放 ---- */
  const on = FADE_MS > 0;
  const cur = on ? (FADE_OPTS.includes(FADE_MS) ? FADE_MS : 10) : 10;
  const secPlayback = `<div class="set-card"><h3>音量渐入渐出</h3>
     <p class="desc">切歌时音量平滑过渡，消除爆音；关闭则硬切。</p>
     <div class="tgl"><div><div class="tt">启用渐入渐出</div>
      <div class="td">${on ? '当前 ' + FADE_MS + 'ms' : '已关闭'}</div></div>
      <label class="switch"><input type="checkbox" ${on ? 'checked' : ''} onchange="saveFade(this.checked,${cur})"><i></i></label></div>
     <div class="frow" style="${on ? '' : 'opacity:.45;pointer-events:none'}"><label>渐变时长</label>
      <select onchange="saveFade(true,parseInt(this.value))">
        ${FADE_OPTS.map(ms => `<option value="${ms}" ${on && FADE_MS === ms ? 'selected' : ''}>${ms} ms</option>`).join('')}
      </select></div></div>
    <div class="set-card"><h3>交叉淡入淡出（Crossfade）</h3>
     <p class="desc">曲尾前若干秒下一首渐入、当前曲渐出，重叠过渡；关闭则无缝衔接。与单曲循环互斥。</p>
     <div class="frow"><label>过渡时长</label>
      <select onchange="saveCrossfade(parseInt(this.value))">
        ${CF_OPTS.map(([ms, lab]) => `<option value="${ms}" ${CROSSFADE === ms ? 'selected' : ''}>${lab}</option>`).join('')}
      </select></div></div>
    <div class="set-card"><h3>ReplayGain 响度归一</h3>
     <p class="desc">按响度补偿音量，切歌不再忽大忽小。<b>播放时自动分析</b>；「标签写回」可把结果固化到音频文件。
     Track 适合歌单乱序，Album 适合整专辑聆听。</p>
     <div class="frow"><label>模式</label>
      <select onchange="saveRgMode(this.value)">
        ${[['off', '关闭'], ['track', 'Track（按单曲）'], ['album', 'Album（按专辑）']].map(([v, l]) =>
          `<option value="${v}" ${RG_MODE === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select></div></div>`;

  /* ---- 外观 ---- */
  const mode = themeMode();
  const secAppearance = `<div class="set-card"><h3>主题</h3>
     <p class="desc">亮色 / 暗色 / 跟随系统。</p>
     <div class="frow"><label>模式</label>
      <select onchange="setTheme(this.value)">
        ${[['auto', '跟随系统'], ['light', '亮色'], ['dark', '暗色']].map(([v, l]) =>
          `<option value="${v}" ${mode === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      <button class="btn sm" onclick="toggleThemeQuick(this)">${mode === 'light' || (mode === 'auto' && !sysDark()) ? '🌙 切暗色' : '☀️ 切亮色'}</button></div></div>
    <div class="set-card"><h3>强调色</h3>
     <p class="desc">按钮、进度条、选中态等主题色。</p>
     <div class="accent-dots">
      ${ACCENTS.map(([c1, , name], i) =>
        `<div class="accent-dot ${themeAccent() === i ? 'on' : ''}" style="background:${c1}" title="${name}" onclick="setAccent(${i})"></div>`).join('')}
     </div></div>`;

  /* ---- 歌词 ---- */
  const secLyrics = `<div class="set-card"><h3>歌词显示</h3>
     <div class="tgl"><div><div class="tt">繁体转简体</div>
      <div class="td">标题、艺人、专辑名与歌词显示为简体，只影响显示不改动文件。</div></div>
      <label class="switch"><input type="checkbox" ${t2sEnabled() ? 'checked' : ''} onchange="setT2s(this.checked)"><i></i></label></div>
     <div class="tgl"><div><div class="tt">歌词优先级</div>
      <div class="td">外部同名 .lrc → 内嵌标签 → 在线缓存</div></div></div></div>`;

  /* ---- 在线服务（自定义源 + 各数据源） ---- */
  const CATS = ['歌词', '元数据', '封面图片', '歌手图片', '歌手信息'];
  const CAT_ICON = {
    '歌词': '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    '元数据': '<path d="M4 6h16M4 12h16M4 18h10"/>',
    '封面图片': '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    '歌手图片': '<circle cx="12" cy="8" r="4"/><path d="M6 21v-1a6 6 0 0 1 12 0v1"/>',
    '歌手信息': '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  };
  const ready = p => !!p.on || (p.needKey && state.keys[p.id]);
  const card = p => {
    const k = p.needKey ? state.keys[p.id] : null;
    const badge = p.on ? '<span class="order-badge">已接入</span>'
      : k ? '<span class="order-badge">Key ✓</span>'
      : p.needKey ? '<span class="key-badge">需要 Key</span>'
      : '<span class="plan-badge">规划中</span>';
    return `<div class="prov ${ready(p) ? '' : 'off'}">
      <div class="r1"><span class="nm"><span class="dot"></span>${esc(p.nm)}</span>${badge}</div>
      <div class="caps">${(p.caps || []).map(c => `<span class="cap">${c}</span>`).join('')}</div>
      <div class="desc2">${esc(p.desc)}</div>
      <div class="meta"><span title="认证">${esc(p.auth)}</span><span class="sep">·</span><span title="限流">${esc(p.rate)}</span></div>
      <div class="foot"><span class="res" id="pr-${p.id}"></span>
       ${p.needKey ? `<button class="btn sm" onclick="openKeyModal('${p.id}','${esc(p.nm)}')">${k ? '管理 Key' : '配置 Key'}</button>` : ''}
       <button class="btn sm" onclick="testProv('${p.id}',this)" ${ready(p) ? '' : 'disabled'}>测试</button></div></div>`;
  };
  const secProviders = `<div class="set-card"><h3>自定义源（歌词 / 翻译 / 封面 三合一）</h3>
     <p class="desc">配置自建服务地址后<b>优先于</b>内置源使用；无结果自动回退，结果缓存本地断网可用。</p>
     <div style="display:flex;gap:8px;flex-wrap:wrap">
      <input id="trSrcInput" placeholder="http://127.0.0.1:3989" value="${esc(trSrcUrl())}" style="flex:1;min-width:240px;padding:8px 12px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);font-size:13px;outline:none">
      <button class="btn sm" onclick="saveTrSrc()">保存</button>
      <button class="btn sm" onclick="testTrSrc()">测试连通</button>
     </div></div>
    <div class="set-card"><h3>数据源</h3>
     <p class="desc">按能力分类的在线数据源。</p>
     ${CATS.map(cat => {
      const ps = PROVIDERS.filter(p => (p.cat || []).includes(cat));
      if (!ps.length) return '';
      const onn = ps.filter(p => p.on).length;
      return `<div class="prov-group">
       <div class="pg-head"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${CAT_ICON[cat]}</svg>
        <b>${cat}</b><span class="pg-cnt">${onn ? onn + ' 已接入 · ' : ''}${ps.length} 个源</span>
        <span class="grow" style="flex:1"></span></div>
       ${ps.map(card).join('')}</div>`;
    }).join('')}</div>`;

  /* ---- 曲库 ---- */
  const secLibrary = `<div class="set-card"><h3>音乐目录</h3>
     <p class="desc">目录内的文件变动自动扫描入库（约 2 秒延迟），未变动的文件增量跳过。</p>
     ${SCAN_ROOTS.length ? SCAN_ROOTS.map(r => `<div class="lf-row" style="border-color:var(--line)">
       <span class="t" style="font-family:ui-monospace,monospace;font-size:12px">${esc(r)}</span>
       <button class="btn sm" onclick="doRemoveRoot('${esc(r).replace(/'/g, '&#39;')}',this)">移除</button></div>`).join('')
      : '<div class="empty">尚未配置目录 · 用侧栏「添加音乐目录」</div>'}
     <button class="btn pri" style="margin-top:12px" onclick="doScan()">${UI.plus} 添加音乐目录</button></div>
    <div class="set-card"><h3>音频缓存</h3>
     <p class="desc">首次播放自动缓存到内置盘，再次播放明显提速（外置盘 / 网络盘曲库尤其有效）；超出上限按最久未播清理。</p>

     <div class="tgl"><div><div class="tt">启用缓存</div>
      <div class="td">当前占用 <b>${fmtMB(CACHE_INFO.used_mb)}</b> · 与曲库同盘时自动跳过</div></div>
      <label class="switch"><input type="checkbox" ${CACHE_INFO.enabled ? 'checked' : ''} onchange="saveCacheCfg(this.checked,${CACHE_INFO.limit_mb})"><i></i></label></div>
     <div class="frow"><label>缓存上限</label>
      <select onchange="saveCacheCfg(${CACHE_INFO.enabled ? 'true' : 'false'},parseInt(this.value))">
        ${CACHE_OPTS.map(mb => `<option value="${mb}" ${CACHE_INFO.limit_mb === mb ? 'selected' : ''}>${mb === 0 ? '不限制' : fmtMB(mb)}</option>`).join('')}
      </select>
      <button class="btn sm" onclick="clearCache(this)">清理缓存</button></div></div>
    <div class="set-card"><h3>备份与恢复</h3>
     <p class="desc">备份包含曲库、播放会话、设置与封面；恢复会覆盖当前数据，完成后需重启应用。</p>
     <div class="frow">
      <button class="btn" onclick="doBackup(this)">备份</button>
      <button class="btn" onclick="doRestore(this)">恢复…</button>
     </div>
     <div class="abk">
      <div class="abk-head" onclick="toggleAutoBk()">自动备份（<span id="abkCount">${AUTO_BK.length}/10</span>）<span class="abk-tg">${autoBkOpen ? '收起 ▴' : '展开 ▾'}</span></div>
      <div class="abk-desc">封面 / 歌手 / 歌词 / 翻译获取成功后自动快照，恢复即回到该时刻</div>
      <div id="autoBkList" style="display:${autoBkOpen ? '' : 'none'}">${autoBkRows()}</div>
     </div></div>
    <div class="set-card"><h3>标签写回</h3>
     <p class="desc">把在线补全的元数据写回音频文件，换播放器或重装后仍保留；只写文本字段，不动封面与音频。当前 <b>${vSettingsWB().length}</b> 首待写回。</p>
     <div class="frow">
      <button class="btn" onclick="doWritebackAll(this)">写回全部补全结果</button>
     </div>
     <div class="abk">
      <div class="abk-head" onclick="toggleWbList()">待写回列表（${vSettingsWB().length}）<span class="abk-tg">${wbOpen ? '收起 ▴' : '展开 ▾'}</span></div>
      <div id="wbList" style="display:${wbOpen ? '' : 'none'};max-height:300px;overflow-y:auto">${vSettingsWBRows()}</div>
     </div></div>
    <div class="set-card"><h3>封面缓存清理</h3>
     <p class="desc">删除封面缓存目录中已不被曲库引用的孤儿文件（换封面/删曲目后残留）。</p>
     <div class="frow">
      <button class="btn" onclick="doCleanCovers(this)">清理未引用封面</button>
     </div></div>`;

  /* ---- 已隐藏（默认折叠，展开时加载） ---- */
  const secHidden = `<div class="set-card"><h3>已隐藏歌曲</h3>
     <div class="abk" style="margin-top:0;border-top:none;padding-top:0">
      <div class="abk-head" id="hidHead" onclick="toggleHiddenList()">隐藏列表（<span id="hidCount">${HID_N ?? '…'}</span>）<span class="abk-tg">${hiddenOpen ? '收起 ▴' : '展开 ▾'}</span></div>
      <div class="abk-desc">隐藏的曲目不出现在曲目、专辑、搜索与播放中；点击行试听，可恢复</div>
      <div id="hiddenList" style="display:${hiddenOpen ? '' : 'none'}"><p class="desc">加载中…</p></div>
     </div></div>`;

  /* ---- 关于 ---- */
  const secAbout = `<div class="about-hero">
      <img src="icon.png" alt="好好听歌">
      <h2>好好听歌</h2>
      <div class="ver">版本 ${esc(state.version)}</div>
      <div class="upd-row" style="display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap;margin-top:12px">
        <button class="btn sm" onclick="checkUpdate(true,this)">检查更新</button>
        <span id="updResult"></span>
      </div>
      <p>本地优先的桌面音乐播放器<br>播放与曲库管理完全离线可用，联网只用于可选的歌词、封面与元数据补全</p>
     </div>`;

  /* ---- 功能（播放条可选功能开关，默认关闭） ---- */
  const featRow = (k, name, desc, usage) => `<div class="tgl"><div><div class="tt">${name}</div><div class="td">${desc}</div></div>
    <label class="switch"><input type="checkbox" ${featOn(k) ? 'checked' : ''} onchange="toggleFeat('${k}',this.checked)"><i></i></label></div>
    ${usage ? `<div class="feat-usage">${usage}</div>` : ''}`;
  const secFeature = `<div class="set-card">
     ${featRow('speed', '倍速播放', '0.5–3.0x 气泡调节（音调随速度变化），适合听播客/课程。')}
     ${featRow('sleep', '睡眠定时', '15–120 分钟到点自动暂停，适合睡前听。')}
     ${featRow('ab', 'A-B 循环', '进度条设 A/B 两点区间循环，适合练歌/学外语。',
       '用法：播放条点「A‑B」第一次设起点（黄色竖线），第二次设终点并开始循环（区间高亮），第三次清除；切歌自动清除。')}
     <div class="tgl"><div><div class="tt">后台播放</div>
      <div class="td">开启后关闭窗口最小化到后台继续播放（托盘菜单 / 媒体键可控，点 Dock 图标恢复窗口）；关闭则关窗即退出。</div></div>
      <label class="switch"><input type="checkbox" ${BGPLAY ? 'checked' : ''} onchange="toggleBgPlay(this.checked)"><i></i></label></div>
     <div class="tgl"><div><div class="tt">在线歌单（B 站）</div>
      <div class="td">关闭后隐藏侧栏在线歌单与相关入口、停止在线播放（数据与缓存保留，重新开启即恢复）。订阅追更开关在各个歌单的详情页。</div></div>
      <label class="switch"><input type="checkbox" ${BILI_ON ? 'checked' : ''} onchange="toggleBiliEnabled(this.checked)"><i></i></label></div>
     ${BILI_ON ? `
     <div style="margin:2px 0 4px 6px">
      <button id="biliSubTg" class="btn sm" onclick="toggleBiliSub()">${biliSubOpen ? '收起子设置 ▴' : '子设置（高音质登录 / 音频缓存） ▾'}</button>
      <div id="biliSub" style="display:${biliSubOpen ? '' : 'none'};padding-left:14px;border-left:2px solid var(--line2);margin-top:6px">
     <div class="tgl"><div><div class="tt">高音质（B 站登录）</div>
      <div class="td">未登录上限 192kbps AAC；登录解锁更高档位（Hi-Res FLAC 需大会员）。对之后的播放与缓存生效，已缓存不自动升级。</div></div>
      <label class="switch"><input type="checkbox" ${BILI_HIRES.enabled ? 'checked' : ''} onchange="biliHiresToggle(this.checked)"><i></i></label></div>
     ${BILI_HIRES.enabled ? `
     <div style="display:flex;gap:8px;align-items:center;margin:8px 0 0;flex-wrap:wrap">
       <button class="btn sm pri" onclick="invoke('bili_login_open').catch(e=>toast(String(e),'err'))">登录 B 站（扫码，自动回填）</button>
       <button class="btn sm" onclick="biliLogout(this)" title="清除 WebView 登录态与本地 SESSDATA，回到未登录状态">清除登录</button>
       <span class="muted" style="font-size:11px">登录后在弹窗内扫码，成功后自动保存，无需手动复制</span></div>
     <div class="field" style="margin:10px 0 0"><label>SESSDATA（也可手动粘贴）</label>
      <div style="display:flex;gap:8px">
       <input id="biliSd" type="password" value="${esc(BILI_HIRES.sessdata || '')}" placeholder="粘贴浏览器中的 SESSDATA 值" spellcheck="false" style="flex:1;min-width:220px;padding:8px 12px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);font-size:12px;font-family:ui-monospace,monospace;outline:none">
       <button class="btn sm" onclick="saveBiliSd(this)">保存</button></div>
      <p class="desc" style="margin-top:8px;line-height:1.8"><b>获取方式</b>：电脑浏览器登录 bilibili.com → 按 <code>F12</code> 打开开发者工具 → 顶部「应用 / Application」标签 → 左侧「Cookie」→ 选中 <code>https://www.bilibili.com</code> → 找到 <code>SESSDATA</code> 一行 → 复制「值」列的完整内容，粘贴到上方输入框并保存。</p>
      <p class="desc" style="margin-top:6px;line-height:1.8;color:var(--err,#e5484d)"><b>⚠ 风险须知</b>：SESSDATA <b>等同你的 B 站账号登录凭证</b>。本应用将其<b>明文保存在本机</b>配置文件中，仅随音频请求发送至 B 站官方接口，不上传任何第三方服务器。请勿在他人或公用设备上配置；若怀疑泄露，前往 B 站「设置 → 安全中心 → 退出全部设备登录」可使其立即失效。关闭上方开关即自动删除本地记录。</p>
     </div>` : ''}
     <div class="frow" style="margin-top:8px"><label>音频缓存</label>
      <span class="td">占用 <b>${fmtMB(BILI_CACHE_INFO.usedMb || 0)}</b> · ${BILI_CACHE_INFO.files || 0} 首 · 仅音频不含视频，断网可播</span>
      <button class="btn sm" onclick="clearBiliCache(this)">清理</button></div>
      </div>
     </div>
    ` : ''}
     <div class="tgl"><div><div class="tt">MV 绑定（B 站视频）</div>
      <div class="td">本地曲可搜索绑定 B 站 MV（曲目行 MV 按钮/徽标、播放条 MV 图标）。关闭后隐藏全部 MV 入口，绑定数据保留，重新开启即恢复。</div></div>
      <label class="switch"><input type="checkbox" ${MV_ENABLED ? 'checked' : ''} onchange="toggleMvEnabled(this.checked)"><i></i></label></div>
     </div>`;

  const secs = { playback: secPlayback, appearance: secAppearance, lyrics: secLyrics, providers: secProviders, library: secLibrary, feature: secFeature, hidden: secHidden, about: secAbout };
  return `<div class="set-page">
   <aside class="set-nav">${SECS.map(([k, n]) => `<div class="set-nav-item" data-sec="${k}" onclick="setNavTo('${k}')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${TI[k]}</svg><span>${n}</span></div>`).join('')}</aside>
   <div class="set-body" id="setBody">${SECS.map(([k, n], i) => `<div class="set-sec" data-sec="${k}"><div class="set-sec-title">${n}</div>${secs[k]}</div>`).join('')}</div></div>`;
}
// 锚点跳转：滚动到分区（smooth），左菜单高亮同步
function setNavTo(k) {
  const body = document.getElementById('setBody');
  const sec = body?.querySelector(`.set-sec[data-sec="${k}"]`);
  if (body && sec) body.scrollTo({ top: Math.max(0, sec.offsetTop - 12), behavior: 'smooth' });
  document.querySelectorAll('.set-nav-item').forEach(x => x.classList.toggle('on', x.dataset.sec === k));
}
// scrollspy：内容区滚动时高亮左侧菜单当前分区（rAF 节流）
function bindSetSpy() {
  const body = document.getElementById('setBody');
  if (!body) return;
  document.querySelector('.set-nav-item')?.classList.add('on');
  let raf = 0;
  body.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      let cur = null;
      body.querySelectorAll('.set-sec').forEach(s => { if (s.offsetTop - 70 <= body.scrollTop) cur = s.dataset.sec; });
      if (cur) document.querySelectorAll('.set-nav-item').forEach(x => x.classList.toggle('on', x.dataset.sec === cur));
    });
  }, { passive: true });
}
function openKeyModal(id, nm) {
  const cur = state.keys[id] || '';
  const link = (u, t) => `<a href="#" onclick="event.preventDefault();invoke('open_external',{url:'${u}'})" style="color:var(--accent)">${t} ↗</a>`;
  const hint = {
    lastfm: link('https://www.last.fm/api/account/create', '在 last.fm 免费申请'),
    fanart: link('https://fanart.tv/register', '在 fanart.tv 免费申请 personal API key'),
    discogs: link('https://www.discogs.com/settings/developers', '在 Discogs 免费生成 personal access token'),
    acoustid: link('https://acoustid.org/api-key', '在 AcoustID 免费申请'),
    theaudiodb: link('https://www.patreon.com/theaudiodb', 'Patreon 赞护获取 API Key（$6/月，行业标准源）'),
  }[id] || '';
  modal('配置 ' + nm + ' 凭证',
    `<div class="field" style="margin-bottom:8px"><label style="font-size:12px;color:var(--tx2)">API Key / Token</label>
     <input id="keyInput" value="${esc(cur)}" placeholder="粘贴 key" style="width:100%;padding:8px 12px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);outline:none"></div>
     <p class="muted" style="font-size:11.5px">${hint}</p>`,
    `<button class="btn pri" onclick="saveKey('${id}')">保存</button>
     ${cur ? `<button class="btn" onclick="saveKey('${id}',true)">清除</button>` : ''}
     <button class="btn" onclick="closeModal()">取消</button>`, true);
}
async function saveKey(id, clear) {
  const v = clear ? '' : (document.getElementById('keyInput').value || '').trim();
  try {
    await invoke('set_key', { id, key: v });
    state.keys = (await invoke('get_keys')) || {};
    closeModal();
    toast(v ? 'Key 已保存' : 'Key 已清除', 'ok');
    render();
  } catch (e) { toast(String(e), 'err'); }
}
async function testProv(id, btn) {
  btn.disabled = true; const old = btn.textContent;
  btn.innerHTML = '<span class="spin"></span> 测试中';
  const el = document.getElementById('pr-' + id);
  try {
    const r = await invoke('test_provider', { id });
    el.innerHTML = `<b class="ok">HTTP ${r.status}</b> · <b>${r.latencyMs}ms</b> · 命中 <b>${r.hits}</b> 条`;
  } catch (e) {
    el.innerHTML = `<b style="color:var(--err)">失败</b> · ${esc(String(e))}`;
  }
  btn.disabled = false; btn.textContent = old;
}

/* ================= 在线歌单（B站） ================= */
/// 数据独立于本地曲库（bili_* 表），曲目不进专辑/歌手/曲目视图——结构性隔离。
/// 播放走 BiliPlayer 独立音频管线（rust 侧与本地互斥出声，前端按 state.src 分发）。
let BILI_DETAIL = null; // { playlist, tracks, hiddenCount }（详情页缓存，biliNow 查标题用）

function vOnline() {
  const p = L.biliPlaylists.find(x => x.id === state.biliPid);
  if (!p) return '<div class="empty">歌单不存在</div>';
  const isSeason = p.seasonId != null;
  // 视频来源（分P/单视频）也能订阅：UP 主新增 P 时自动追更
  const hasSource = isSeason || !!p.srcBvid;
  const kindLabel = isSeason ? '合集' : (p.srcBvid ? '视频来源' : '');
  return `<div class="detail-head">
   <div class="cv-wrap"><div class="collage" id="biliCollage"><div class="empty" style="padding:40px 10px;font-size:12px">加载中…</div></div></div>
   <div style="flex:1;min-width:0;padding-bottom:4px">
    <div class="kicker">在线歌单 · B站${kindLabel ? ' · ' + kindLabel : ''}</div><h1>${esc(p.name)}</h1>
    <div class="meta" id="biliMeta">加载中…</div>
    <div id="biliSrcBox" class="muted" style="font-size:11px;margin-top:4px"></div>
    <div class="acts">
      <button class="btn pri" onclick="playBiliPl(${p.id})">${UI.play} 播放全部</button>
      <button class="btn" onclick="uiBiliAdd(${p.id})">${UI.plus} 添加视频/合集</button>
      <button class="btn" onclick="biliCacheAll(${p.id})" title="缓存全部音频（仅音乐，不含视频画面）">${UI.down} 缓存全部</button>
      ${hasSource ? `<button class="btn" onclick="biliSyncNow(${p.id})">${UI.refresh} 立即同步</button>
      <button class="btn" onclick="biliToggleSub(${p.id},${p.subscribed ? 'false' : 'true'})" title="${isSeason ? '合集更新时自动追更' : '该视频新增分 P 时自动加入歌单'}">${p.subscribed ? '取消订阅' : '订阅追更'}</button>` : ''}
    </div></div></div>
  <div class="bili-tips">在线歌单曲目不进入专辑、艺术家、曲目库，与本地上传的音乐完全隔离。来源音质上限 192kbps AAC（B 站未登录档位）。</div>
  <div class="tlist" id="biliTracks"><div class="empty">加载中…</div></div>
  <div id="biliHiddenBox" style="display:none"></div>`;
}

async function loadOnlineView() {
  const p = L.biliPlaylists.find(x => x.id === state.biliPid);
  if (!p || state.view !== 'online') return;
  try { BILI_DETAIL = await invoke('bili_playlist_detail', { pid: state.biliPid }); }
  catch (e) { toast(String(e), 'err'); return; }
  if (state.view !== 'online') return;
  // 后端已清 has_new（打开即已读）：同步内存并刷新侧栏角标
  if (p?.hasNew) { p.hasNew = false; renderSide(); }
  const { playlist: pl, tracks, hiddenCount } = BILI_DETAIL;
  warmBiliCovers([pl.cover, ...tracks.map(t => t.cover)]);
  // 封面：合集/视频封面直连（referrerpolicy 规避 B 站图床防盗链），无封面用色块
  const col = document.getElementById('biliCollage');
  if (col) col.innerHTML = pl.cover
    ? `<div class="cell" style="grid-column:1/3;grid-row:1/3"><img src="${pl.cover}" referrerpolicy="no-referrer"></div>`
    : `<div class="cell" style="grid-column:1/3;grid-row:1/3;${cstyle(pl.name)}"><span class="init" style="font-size:26px">${esc(pl.name.slice(0, 2))}</span></div>`;
  const meta = document.getElementById('biliMeta');
  if (meta) {
    const sum = tracks.reduce((n, t) => n + t.duration, 0);
    meta.textContent = `${tracks.length} 首 · 约 ${Math.round(sum / 60)} 分钟${pl.subscribed ? ' · 已订阅（自动追更）' : ''}`;
  }
  // 来源原始链接（导入时保存；点击复制）
  const sb = document.getElementById('biliSrcBox');
  if (sb) {
    if (pl.srcUrl) {
      const short = pl.srcUrl.length > 64 ? pl.srcUrl.slice(0, 64) + '…' : pl.srcUrl;
      sb.innerHTML = `来源：<span style="cursor:pointer;text-decoration:underline" title="点击复制来源链接" onclick="copyBiliSrc()">${esc(short)}</span>`;
    } else {
      sb.innerHTML = '';
    }
  }
  const el = document.getElementById('biliTracks');
  if (!tracks.length) {
    el.innerHTML = '<div class="empty">歌单为空<br><span class="muted">点上方「添加视频/合集」，粘贴 B 站链接</span></div>';
  } else {
    // 排序只影响显示顺序：行上记 originalIdx（合集 position 序内的索引），
    // 点击播放仍从该曲在队列中的真实位置开播，队列顺序不被排序打乱
    const { key, dir } = state.biliSort;
    const shown = tracks.map((t, i) => ({ t, i }));
    if (key === 'title') shown.sort((a, b) => a.t.title.localeCompare(b.t.title, 'zh-CN') * dir);
    else if (key === 'date') shown.sort((a, b) => ((a.t.pubdate ?? 0) - (b.t.pubdate ?? 0)) * dir);
    else if (key === 'dur') shown.sort((a, b) => (a.t.duration - b.t.duration) * dir);
    const th = (k, label) => key === k
      ? `<span class="th-sort on" onclick="biliSortBy('${k}')" title="切换${label}排序">${label} ${dir > 0 ? '↑' : '↓'}</span>`
      : `<span class="th-sort" onclick="biliSortBy('${k}')" title="切换${label}排序">${label} ⇅</span>`;
    el.innerHTML = `<div class="tlist-h"><span>#</span><span></span>${th('title', '标题')}<span>UP 主</span>${th('date', '日期')}${th('dur', '时长')}</div>` + shown.map(({ t, i }, vi) => `
      <div class="trk ${state.src === 'bili' && state.biliNow?.tid === t.id ? 'playing' : ''}" onclick="playBiliAt(${i})" title="点击播放（在线流）">
        <div class="no" style="cursor:pointer" title="播放">
          <span class="ply"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>
          <span class="num">${vi + 1}</span><span class="eq"><i></i><i></i><i></i></span>
        </div>
        <div class="bcover">${t.cover
          ? `<img src="${t.cover}" referrerpolicy="no-referrer" loading="lazy">`
          : cover(null, t.title, 36, 6)}</div>
        <div class="ti"><div class="t">${esc(t.title)}${t.cached ? ` <span class="badge b-clean" title="已缓存音频，断网可播">缓</span>${t.cache_quality ? `<span class="muted" style="font-size:10.5px;margin-left:2px">${esc(t.cache_quality)}</span>` : ''}` : ''}</div></div>
        <div class="ar">${esc(t.upper || '—')}</div>
        <div class="ar" style="color:var(--tx2);font-size:12px">${t.pubdate ? fmtDate(t.pubdate) : '—'}</div>
        <div class="du"><span class="dt">${fmt(t.duration)}</span><span class="ops">
          <button class="icobtn" title="看视频" onclick="event.stopPropagation();openVideo('${t.bvid}', ${t.id})">${BICO.video}</button>
          ${t.cached ? '' : `<button class="icobtn bili-cache-btn" title="缓存音频（断网可播）" data-tid="${t.id}" onclick="event.stopPropagation();biliCacheTrack(${t.id},this)">${BICO.download}</button>`}
          <button class="icobtn" title="在当前歌单隐藏" onclick="event.stopPropagation();biliHide(${t.id},true)">${BICO.hide}</button>
          <button class="icobtn" title="从歌单移除" onclick="event.stopPropagation();uiBiliRemove(${t.id})">${BICO.trash}</button>
        </span></div></div>`).join('');
  }
  const hb = document.getElementById('biliHiddenBox');
  if (hb) {
    hb.style.display = hiddenCount ? '' : 'none';
    if (hiddenCount) {
      const hid = await invoke('bili_hidden_tracks', { pid: state.biliPid }).catch(() => []);
      hb.innerHTML = `<div class="abk" id="biliHidHead" style="cursor:pointer" onclick="toggleBiliHidden()">
        <span class="abk-tg">${biliHiddenOpen ? '收起 ▴' : '展开 ▾'}</span>已隐藏（${hiddenCount}）
        <span class="muted" style="font-size:11px;margin-left:8px">仅当前歌单隐藏，其他歌单不受影响</span></div>
        <div id="biliHidList" style="display:${biliHiddenOpen ? '' : 'none'}" class="tlist">
          <div class="tlist-h"><span>#</span><span></span><span>标题</span><span>UP 主</span><span>日期</span><span style="text-align:right">操作</span></div>
          ${hid.map((t, i) => `
          <div class="trk"><div class="no"><span class="num">${i + 1}</span></div>
          <div class="bcover">${t.cover
            ? `<img src="${t.cover}" referrerpolicy="no-referrer" loading="lazy">`
            : cover(null, t.title, 36, 6)}</div>
          <div class="ti"><div class="t">${esc(t.title)}</div></div>
          <div class="ar">${esc(t.upper || '—')}</div>
          <div class="ar" style="color:var(--tx2);font-size:12px">${t.pubdate ? fmtDate(t.pubdate) : '—'}</div>
          <div class="du"><button class="icobtn" title="恢复显示（仅当前歌单）" onclick="biliHide(${t.id},false)">${BICO.eye}</button></div></div>`).join('')}</div>`;
    }
  }
}
let biliHiddenOpen = false;
function toggleBiliHidden() {
  biliHiddenOpen = !biliHiddenOpen;
  const list = document.getElementById('biliHidList');
  if (list) list.style.display = biliHiddenOpen ? '' : 'none';
  const tg = document.querySelector('#biliHidHead .abk-tg');
  if (tg) tg.textContent = biliHiddenOpen ? '收起 ▴' : '展开 ▾';
}

/// 表头三态排序：点同列翻转方向，点不同列切换（null → key → 翻转 → 回 null 由 alt 提供，简化为 null→key→翻转循环）
function biliSortBy(key) {
  const s = state.biliSort;
  if (s.key === key) {
    s.dir = -s.dir;
  } else {
    s.key = key; s.dir = 1;
  }
  loadOnlineView();
}

/* ================= 视频模式（MSE 自建播放器 + iframe 回退） =================
/// 本地代理（Rust 127.0.0.1，注入 Referer/SESSDATA）→ fetch 双轨流 →
/// MediaSource 双 SourceBuffer（video avc1 + audio mp4a）喂 <video>。
/// 画质随登录态解锁（区别于 iframe 官方播放器的游客 360P）。
/// 视频自带音频轨——打开前必须暂停音乐管线防叠音，关闭后从暂停点继续。 */
let videoWasPlaying = false; // 打开覆盖层时音乐是否在播（关闭后据此恢复）
let MSE = null; // { ms, sbs, queues, aborts, done, tid, bvid, videos, quality, bytes, totals }
let MSE_OPENING_TID = null; // 正在打开视频的曲目 tid（openVideo 由按钮触发后，loaded 联动不重复装载）
let MSE_VIDEO_VOL = null; // 视频独立音量（首次取播放器音量做初值，之后记忆视频自己的调节）

async function openVideo(bvid, tid, mv = false) {
  if (!bvid) return;
  MSE_BVID_CACHE = bvid;
  MSE_OPENING_TID = tid; // 标记"该曲的视频正在打开"，供 loaded 联动去重
  if (lyrics.classList.contains('open')) toggleLyrics();
  if (mv) {
    // 本地曲 MV 模式：音乐上下文保持本地（播放条仍显示本地曲信息），
    // 暂停本地播放（关视频直接续播），不切 B 站管线
    videoWasPlaying = state.src === 'local' && state.playing;
    if (state.playing) invoke('music_pause').catch(() => {});
    state.playing = false;
  } else {
    videoWasPlaying = state.src === 'bili' && state.playing;
    invoke('bili_pause').catch(() => {});
  }
  lastNpId = null; syncBar(); // 立即切换到「视频播放中」标识
  // 音量显示切到视频独立音量（关闭时恢复音乐音量），气泡/图标一致
  state._musicVol = state.volume;
  if (MSE_VIDEO_VOL != null) state.volume = MSE_VIDEO_VOL;
  // 从歌单行直接点「视频」：同步把音乐上下文切到这首（建队/加载后台进行，
  // loading 事件立即刷新播放条曲目信息；视频开着时加载完自动静音）
  // MV 模式跳过（本地上下文不动）
  if (!mv && tid && (state.src !== 'bili' || state.biliNow?.tid !== tid)) {
    invoke('bili_play_one', { tid }).catch(() => {});
  }
  videoOverlay.style.display = '';
  // 播放器模式偏好（lyra.videoPlayer：'mse'|'iframe'，默认 mse）
  if (localStorage.getItem('lyra.videoPlayer') === 'iframe') {
    openVideoIframe(bvid, MSE?.page || state.biliNow?.page);
    return;
  }
  videoFrame.style.display = 'none';
  videoFrame.src = 'about:blank';
  mseVideo.style.display = '';
  voQualWrap.style.display = 'none';
  voBuf.textContent = '';
  try {
    await mseStart(tid, bvid);
  } catch (e) {
    toast(`MSE 播放失败：${e}，已回退官方播放器`, 'err');
    mseFallbackIframe();
  }
}

/// 官方播放模式：**独立顶层窗口**加载 B 站内嵌播放页（非 iframe）。
/// 原因：iframe 是跨站子框架，WebKit 拒绝携带 .bilibili.com cookie（实测
/// 720P+ 选择时提示需登录）；顶层导航是同站请求，登录态/高清/弹幕全部正常。
/// 官方窗口加载哪种页面：main = B 站完整视频页（画质/弹幕全功能），
/// player = 纯播放器页（界面最简）。偏好跨曲/重启保持
function videoSite() {
  return localStorage.getItem('lyra.videoSite') === 'player' ? 'player' : 'main';
}
function syncVideoSiteBtn() {
  const b = document.getElementById('voSiteBtn');
  if (b) {
    b.textContent = videoSite() === 'player' ? 'player ⇄ B站主站' : 'B站主站 ⇄ player';
  }
}

/// 切换主站/player 页面并重载当前视频窗口
function toggleVideoSite() {
  const next = videoSite() === 'player' ? 'main' : 'player';
  localStorage.setItem('lyra.videoSite', next);
  syncVideoSiteBtn();
  toast(next === 'player' ? '已切换纯播放器页' : '已切换 B 站主站页（可切画质/弹幕）', 'ok');
  const bvid = MSE?.bvid || MSE_BVID_CACHE || state.biliNow?.bvid;
  if (!bvid || videoOverlay.style.display === 'none') return;
  if (localStorage.getItem('lyra.videoPlayer') === 'iframe') {
    openVideoIframe(bvid, state.biliNow?.page || 1);
  }
}

function openVideoIframe(bvid, page) {
  mseTeardown();
  mseVideo.style.display = 'none';
  videoFrame.style.display = 'none'; // 不再用内嵌 iframe
  voQualWrap.style.display = 'none';
  voBuf.textContent = '';
  voFallbackBtn.textContent = '自建播放器 ▸';
  if (!bvid) return;
  const r = document.getElementById('videoOverlay')?.querySelector('.vo-frame')?.getBoundingClientRect();
  if (!r) return;
  syncVideoSiteBtn();
  // 抽屉打开时让出右侧空间（切歌重开视频也要保持一致，否则会盖住播放列表）
  const w = Math.max(320, Math.round(r.width - drawerInset));
  invoke('bili_video_open', {
    bvid, page: page || 1,
    x: Math.round(r.left), y: Math.round(r.top),
    w, h: Math.round(r.height),
    mode: videoSite(),
  }).catch(e => toast(`打开官方播放窗口失败：${e}`, 'err'));
}

/// 抽屉打开时为它让出的右侧宽度（不隐藏视频——隐藏会让视频区域露出黑底）
let drawerInset = 0;

/// 官方窗口模式下布局变化时同步位置尺寸
function syncBiliVideoBounds() {
  if (localStorage.getItem('lyra.videoPlayer') !== 'iframe') return;
  if (videoOverlay.style.display === 'none') return;
  const r = videoOverlay.querySelector('.vo-frame')?.getBoundingClientRect();
  if (!r) return;
  // 抽屉（330px）盖在 HTML 层之上但盖不住原生子 WebView——
  // 让出右侧空间而不是隐藏，视频继续可见
  const w = Math.max(320, Math.round(r.width - drawerInset));
  invoke('bili_video_bounds', {
    x: Math.round(r.left), y: Math.round(r.top),
    w, h: Math.round(r.height),
  }).catch(() => {});
}

/// 播放器模式切换（按钮）：写偏好，切歌/重开保持
function toggleVideoPlayerMode() {
  const toIframe = localStorage.getItem('lyra.videoPlayer') !== 'iframe';
  localStorage.setItem('lyra.videoPlayer', toIframe ? 'iframe' : 'mse');
  toast(toIframe ? '已切换官方窗口（偏好已保存）' : '已切换自建播放器（偏好已保存）', 'ok');
  const bvid = MSE?.bvid || MSE_BVID_CACHE;
  const tid = MSE?.tid;
  if (toIframe) {
    openVideoIframe(bvid, MSE?.page || state.biliNow?.page);
  } else if (bvid) {
    openVideo(bvid, tid);
  }
}

/// MSE 装载：manifest（清晰度列表）→ 双 SourceBuffer 流式 append。
/// wantQuality：切换清晰度传入；缺省用上次偏好（localStorage）或 480P 起步
async function mseStart(tid, bvid, wantQuality) {
  mseTeardown();
  const gen = ++MSE_GEN; // 代际：连点切歌时旧装载的 await 醒来发现代际不符即自弃
  const manifest = tid ? await invoke('bili_media_manifest', { tid }) : { videos: [] };
  if (gen !== MSE_GEN) return; // 已被更新的一次装载接管
  const videos = manifest.videos || [];
  // 清晰度：显式指定 > 上次偏好 > 480P 起步 > 最低档
  const pref = +(localStorage.getItem('lyra.videoQuality') || 0);
  const pick = list => list.find(v => v.id === wantQuality)
    || list.find(v => v.id === pref)
    || list.find(v => v.id === 32) || list.find(v => v.id === 16)
    || list.filter(v => v.id <= 64).pop() || list[0];
  const q = pick(videos);
  const quality = q ? q.id : 0;
  if (q) localStorage.setItem('lyra.videoQuality', String(quality));
  const ms = new MediaSource();
  const url = URL.createObjectURL(ms);
  mseVideo.src = url;
  // 视频音量独立：首次（无记忆值）才用播放器音量做初值，此后保持视频自己的调节
  if (MSE_VIDEO_VOL == null) {
    MSE_VIDEO_VOL = Math.min(1, Math.max(0, state.volume ?? 0.8));
  }
  mseVideo.volume = MSE_VIDEO_VOL;
  MSE = { ms, sbs: {}, queues: {}, aborts: [], done: {}, tid, bvid, videos, quality, bytes: {}, totals: {}, autoplayTried: false };
  await new Promise((res, rej) => {
    ms.addEventListener('sourceopen', res, { once: true });
    ms.addEventListener('error', () => rej('MediaSource 打开失败'), { once: true });
    setTimeout(() => rej('MediaSource 超时'), 5000);
  });
  if (gen !== MSE_GEN) return; // sourceopen 等待期间被打断（ms 已孤儿）
  // 双轨：video（manifest codecs）+ audio（固定 mp4a）
  const mimes = {
    video: q ? `video/mp4; codecs="${q.codecs}"` : null,
    audio: 'audio/mp4; codecs="mp4a.40.2"',
  };
  for (const kind of ['video', 'audio']) {
    if (!mimes[kind]) continue;
    if (!MediaSource.isTypeSupported(mimes[kind])) {
      if (kind === 'video') throw `不支持 ${mimes[kind]}`;
      continue;
    }
    const sb = ms.addSourceBuffer(mimes[kind]);
    MSE.sbs[kind] = sb;
    MSE.queues[kind] = [];
    MSE.done[kind] = false;
    sb.mode = 'sequence';
    sb.addEventListener('error', () => console.warn(`[mse] ${kind} error`));
    // 串行泵：updateend 后取下一块
    sb.addEventListener('updateend', () => msePump(kind));
    // 启动下载
    mseFetchTrack(tid, kind, quality);
  }
  // 清晰度下拉
  if (videos.length) {
    voQual.innerHTML = videos.map(v =>
      `<option value="${v.id}" ${v.id === quality ? 'selected' : ''}>${v.quality}</option>`).join('');
    voQualWrap.style.display = '';
  }
  voFallbackBtn.textContent = '官方播放器(弹幕) ↗';
}

/// 协议 URL：macOS/Linux 为 bs://localhost/，Windows(WebView2) 为 http://bs.localhost/
/// （convertFileSrc 会把整个 path 连同 query 编码进路径段，后端无法解析，故手拼）
const bsUrl = (tid, kind, id) => {
  const q = `stream?tid=${tid}&kind=${kind}&id=${id}`;
  return /Windows/i.test(navigator.userAgent) ? `http://bs.localhost/${q}` : `bs://localhost/${q}`;
};

/// 拉取单轨：bs:// 协议分段 Range 循环 → 分块入队。
/// 分段 2MB：协议响应为整段字节，Range 控制单次内存；串行 await 天然限并发。
/// 结束判定三通道：416（范围越界=到尾）/ 回包短于请求段（尾段或 200 全量）/
/// total 对齐——部分 CDN 节点忽略 Range 回 200 全量，content-range 判 total
/// 失灵后多拉一段得 416，此前被当失败弹 toast（但数据其实已够，播放正常）
async function mseFetchTrack(tid, kind, quality) {
  const ctl = new AbortController();
  MSE.aborts.push(ctl);
  const base = bsUrl(tid, kind, kind === 'video' ? quality : 0);
  const CHUNK = 2 * 1024 * 1024;
  let fed = 0;
  try {
    let pos = 0, total = 0;
    for (;;) {
      if (!MSE || MSE.sbs[kind] == null) return; // 已被清理
      const resp = await fetch(base, { headers: { Range: `bytes=${pos}-${pos + CHUNK - 1}` }, signal: ctl.signal });
      if (resp.status === 416) break; // 请求范围越过文件尾 = 正常完成
      if (!resp.ok) throw `HTTP ${resp.status}`;
      const cr = resp.headers.get('content-range') || '';
      const m = cr.match(/\/(\d+)$/);
      if (m) total = +m[1];
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (!buf.length) break;
      if (!MSE || MSE.sbs[kind] == null) return;
      fed += buf.byteLength;
      MSE.bytes[kind] = (MSE.bytes[kind] || 0) + buf.byteLength;
      MSE.totals[kind] = total;
      MSE.queues[kind].push(buf);
      msePump(kind);
      mseBufLabel();
      pos += buf.byteLength;
      if (buf.byteLength < CHUNK) break; // 尾段；200 全量（整文件一次回）也在此结束
      if (total && pos >= total) break;
    }
    MSE.done[kind] = true;
    msePump(kind); // 尾部 flush
    mseMaybeEnd();
  } catch (e) {
    if (ctl.signal.aborted) return;
    console.warn(`[mse] ${kind} 拉取失败:`, e);
    // 已喂入数据后的中途失败不弹提示（画面/声音仍在，弹了只会困扰）；
    // 仅在一字节未得（该轨真的没了）时提示
    if (!fed) toast(`视频${kind === 'video' ? '' : '音频'}流加载失败`, 'err');
  }
}

function msePump(kind) {
  const m = MSE;
  if (!m || !m.sbs[kind] || m.sbs[kind].updating) return;
  const chunk = m.queues[kind].shift();
  if (chunk) {
    try { m.sbs[kind].appendBuffer(chunk); } catch (e) { console.warn('[mse] append', e); }
    // 自动播放：首个数据块入队后播一次（用户暂停/后续块不强制——autoplay 仅尝试一次）
    if (!m.autoplayTried) {
      m.autoplayTried = true;
      mseVideo.play().catch(() => { /* WebView 拒绝非交互自动播放则等用户点播放 */ });
    }
  }
}

function mseMaybeEnd() {
  const m = MSE;
  if (!m) return;
  const all = Object.keys(m.sbs).every(k => m.done[k] && m.queues[k].length === 0);
  if (all && m.ms.readyState === 'open') {
    try { m.ms.endOfStream(); } catch { /* 忽略 */ }
    // 加载完成后保留双轨体积显示（总量），不隐藏
    voBuf.textContent = Object.keys(m.bytes)
      .map(k => `${k === 'video' ? '视频' : '音频'} ${fmtMBs(m.bytes[k])}`)
      .join(' · ');
  }
}

const fmtMBs = b => (b / 1048576).toFixed(1) + 'MB';
function mseBufLabel() {
  const m = MSE;
  if (!m) return;
  const parts = Object.keys(m.bytes).map(k =>
    `${k === 'video' ? '视频' : '音频'} ${fmtMBs(m.bytes[k])}${m.totals[k] ? '/' + fmtMBs(m.totals[k]) : ''}`);
  voBuf.textContent = parts.join(' · ');
}

/// 切清晰度：以所选档位重建（恢复播放进度；音频轨随重建）
async function mseSwitchQuality(id) {
  if (!MSE) return;
  const tid = MSE.tid;
  const t = mseVideo.currentTime;
  mseTeardown();
  await mseStart(tid, MSE_BVID_CACHE || null, +id);
  if (t > 1) {
    const trySeek = setInterval(() => {
      if (mseVideo.buffered.length && mseVideo.buffered.end(0) > t) {
        mseVideo.currentTime = t;
        clearInterval(trySeek);
      }
    }, 300);
    setTimeout(() => clearInterval(trySeek), 30000);
  }
}
let MSE_BVID_CACHE = null;

/// 立即打断当前视频装载/播放：切歌点击瞬间调用（不等新曲 loaded）。
/// teardown 断流 + 代际号 +1 使在途的 mseStart/fetch 循环自动废弃；
/// 视频区显示「切换中」，新曲 loaded 事件联动 openVideo 重新装载
let MSE_GEN = 0;
function mseInterrupt() {
  if (videoOverlay.style.display === 'none') return;
  mseTeardown();
  MSE_GEN++;
  voQualWrap.style.display = 'none';
  voBuf.textContent = '';
}

function mseTeardown() {
  if (MSE) {
    MSE.aborts.forEach(a => a.abort());
    try {
      for (const k of Object.keys(MSE.sbs)) {
        if (MSE.ms.readyState === 'closed') break;
        if (!MSE.sbs[k].updating) MSE.ms.removeSourceBuffer(MSE.sbs[k]);
      }
    } catch { /* 忽略 */ }
    try { MSE.ms.endOfStream(); } catch { /* 忽略 */ }
  }
  MSE = null;
  mseVideo.removeAttribute('src');
  mseVideo.load();
}

/// MSE 异常自动回退：官方播放器（游客 360P）——不写偏好，下次仍优先 MSE
function mseFallbackIframe() {
  openVideoIframe(MSE?.bvid || MSE_BVID_CACHE, MSE?.page || state.biliNow?.page);
}

function closeVideo() {
  if (videoOverlay.style.display === 'none') return;
  videoOverlay.style.display = 'none';
  mseTeardown();
  invoke('bili_video_close').catch(() => {});
  videoFrame.src = 'about:blank';
  // 音量显示恢复音乐音量
  if (state._musicVol != null) {
    state.volume = state._musicVol;
    state._musicVol = null;
    updateVolIcon(state.volume);
  }
  lastNpId = null; syncBar();
  // 本地曲 MV 模式：关闭视频保持暂停（与 B 站视频关闭行为一致），用户手动续播
  MV_OPEN = null;
  videoWasPlaying = false;
}
/// 播放条右侧按钮：B 站曲=视频图标；本地曲已绑 MV=MV 图标。
/// 显隐/图标统一在 syncBar（每 500ms 必然路过），此函数仅供事件即时刷新
function syncVideoBtn() {
  syncBar();
}

/// 右侧视频/MV 按钮点击分发：视频开着→关；B 站曲→开视频；本地曲绑了 MV→开 MV
function videoBtnClick() {
  if (videoOverlay.style.display !== 'none') { closeVideo(); return; }
  if (state.src === 'bili' && state.biliNow?.bvid) { openVideo(state.biliNow.bvid, state.biliNow.tid); return; }
  if (MV_ENABLED && state.src === 'local' && state.curId != null && MV_MAP[state.curId]) mvAction(state.curId);
}

async function biliCacheTrack(tid, btn) {
  // 点击立即反馈（下载在后台线程，完成后事件刷新为「缓」徽标）
  if (btn) {
    btn.disabled = true;
    btn.textContent = '0%';
    btn.title = '缓存中…';
  }
  try { await invoke('bili_cache_track', { tid }); }
  catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.innerHTML = BICO.download; btn.title = '缓存音频'; }
  }
}

/// 缓存进度：更新对应行按钮的百分比
function updateCacheBtn(tid, received, total) {
  const btn = document.querySelector(`.bili-cache-btn[data-tid="${tid}"]`);
  if (!btn) return;
  if (total > 0) {
    btn.textContent = Math.min(99, Math.round(received / total * 100)) + '%';
  } else {
    btn.textContent = fmtMBs(received);
  }
}
async function biliCacheAll(pid) {
  try {
    const n = await invoke('bili_cache_playlist', { pid });
    toast(n ? `开始缓存 ${n} 首（后台下载，仅音频）` : '全部已缓存', n ? 'ok' : 'info');
  } catch (e) { toast(String(e), 'err'); }
}

/// 从歌单移除曲目（确认后真删；缓存文件保留）
function uiBiliRemove(tid, btn) {
  const t = BILI_DETAIL?.tracks?.find(x => x.id === tid);
  modal('移除曲目',
    `<p style="color:var(--tx1);line-height:1.9">从当前歌单移除 <b>「${esc(t ? t.title : '该曲目')}」</b>？<br>
      <span class="muted">仅从本歌单删除该条目，其他歌单不受影响；已缓存的音频文件保留。</span></p>`,
    `<span style="flex:1"></span><button class="btn" onclick="closeModal()">取消</button>
     <button class="btn danger" onclick="doBiliRemove(${tid})">移除</button>`);
}
async function doBiliRemove(tid) {
  try {
    await invoke('bili_remove_track', { tid });
    closeModal();
    toast('已从歌单移除', 'ok');
    await refresh();
    if (state.view === 'online') loadOnlineView();
    else render();
  } catch (e) { toast(String(e), 'err'); }
}

async function biliHide(tid, hidden) {
  try {
    await invoke('bili_hide_track', { tid, hidden });
    loadOnlineView(); renderSide();
  } catch (e) { toast(String(e), 'err'); }
}

async function playBiliPl(pid) {
  try { await invoke('bili_play_tracks', { pid, start: 0 }); state.src = 'bili'; state.biliPid = pid; }
  catch (e) { toast(String(e), 'err'); }
}
/// 点击瞬间的乐观反馈：播放条立即切到目标曲并标「⏳ 加载中…」。
/// 后端的 loading/loaded 事件到达后会刷新为真实状态——目的让点击立刻
/// 有视觉响应，避免"以为没点到"而反复点
function biliOptimistic(t) {
  if (!t || !t.id) return;
  state.src = 'bili';
  state.biliNow = { tid: t.id, title: t.title, cover: t.cover, upper: t.upper, bvid: t.bvid, loading: true, pid: state.biliNow?.pid };
  lastNpId = null;
  syncBar();
}

/// 通用 UI 图标（stroke 线性风格，12px，按钮内与文字混排）——
/// 取代 ▶ ＋ ⤓ ⟳ ✦ ✕ 等字符图标，与全局 SVG 风格统一
const UISVG = (p, w = 12) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="${w}" height="${w}" style="vertical-align:-1.5px;margin-right:3px;flex:none">${p}</svg>`;
const UI = {
  play: UISVG('<polygon points="7 4 20 12 7 20 7 4" fill="currentColor" stroke="none"/>'),
  plus: UISVG('<path d="M12 5v14M5 12h14"/>'),
  down: UISVG('<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/>'),
  refresh: UISVG('<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/>'),
  x: UISVG('<path d="M18 6 6 18M6 6l12 12"/>'),
  spark: UISVG('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/>'),
  note: UISVG('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
  playOnly: (w) => UISVG('<polygon points="7 4 20 12 7 20 7 4" fill="currentColor" stroke="none"/>', w).replace('style="vertical-align:-1.5px;margin-right:3px;flex:none"', 'style="display:block"'),
};

/// 在线歌单行内操作图标（stroke 线性风格，13px）
const BICO = {
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg>',
  hide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="m2 2 20 20"/><path d="M10.6 5.2A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1"/><path d="M6.6 6.6A16.7 16.7 0 0 0 2 12s3.5 7 10 7a10.5 10.5 0 0 0 4.3-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
};

/// 立即把第 idx 行标记为播放中（不等后端事件回流）
function markBiliRowPlaying(idx) {
  document.querySelectorAll('#biliTracks .trk').forEach((el, i) => {
    el.classList.toggle('playing', i === idx);
  });
  document.querySelectorAll('#biliHidList .trk').forEach(el => el.classList.remove('playing'));
}

async function playBiliAt(idx) {
  if (!BILI_DETAIL) return;
  biliOptimistic(BILI_DETAIL.tracks?.[idx]); // 立即反馈
  markBiliRowPlaying(idx);
  mseInterrupt();
  try {
    // 单击行 = 以当前歌单为队列从该曲播放（队列在 rust 侧重建）
    await invoke('bili_play_tracks', { pid: state.biliPid, start: idx });
    state.src = 'bili';
  } catch (e) { toast(String(e), 'err'); }
}

/// 清除登录状态（WebView cookie + 配置 SESSDATA）
async function biliLogout(btn) {
  btn.disabled = true;
  try {
    await invoke('bili_logout');
    toast('已清除登录状态（视频与音乐均回到游客）', 'ok');
    loadBiliHires();
  } catch (e) {
    toast(String(e), 'err');
  } finally {
    btn.disabled = false;
  }
}

/// 复制当前在线歌单的来源链接
function copyBiliSrc() {
  const u = BILI_DETAIL?.playlist?.srcUrl;
  if (!u) return;
  navigator.clipboard.writeText(u).then(() => toast('来源链接已复制', 'ok')).catch(() => {});
}

/// 历史歌单绑定来源：粘合集/视频链接后写入 mid/season_id 或 src_bvid 并开启订阅
function uiBindSource(pid) {
  modal('绑定歌单来源',
    `<p class="desc" style="line-height:1.7">该歌单创建于早期版本，未记录来源，因此无法订阅追更。<br>
      粘贴它的来源链接（合集地址或分 P 视频地址）即可开启订阅——之后合集/视频更新时会自动追更。</p>
     <div class="field" style="margin-top:12px"><label>来源链接</label>
       <input id="mBindUrl" placeholder="合集：space.bilibili.com/…/lists/…&#10;视频：www.bilibili.com/video/BV…"></div>`,
    `<span style="flex:1"></span><button class="btn" onclick="closeModal()">取消</button>
     <button class="btn pri" onclick="okBindSource(${pid})">绑定</button>`);
  setTimeout(() => document.getElementById('mBindUrl')?.focus(), 50);
}
async function okBindSource(pid) {
  const url = document.getElementById('mBindUrl')?.value.trim();
  if (!url) return;
  try {
    const r = await invoke('bili_bind_source', { pid, url });
    closeModal();
    toast(r.kind === 'season' ? '已绑定合集来源，正在同步…' : '已绑定视频来源，正在同步…', 'ok');
    await refresh();
    if (state.view === 'online') loadOnlineView();
    invoke('bili_sync_playlist', { pid }).catch(() => {});
  } catch (e) { toast(String(e), 'err'); }
}

async function biliSyncNow(pid) {
  try {
    await invoke('bili_sync_playlist', { pid });
    toast('同步中…', 'info');
  } catch (e) { toast(String(e), 'err'); }
}
async function biliToggleSub(pid, on) {
  try {
    await invoke('bili_set_subscribed', { pid, on });
    const p = L.biliPlaylists.find(x => x.id === pid);
    if (p) p.subscribed = on;
    toast(on ? '已订阅：合集更新后自动追更' : '已取消订阅', 'ok');
    render(); loadOnlineView();
  } catch (e) { toast(String(e), 'err'); }
}

async function uiBiliRename(pid) {
  const p = L.biliPlaylists.find(x => x.id === pid);
  if (!p) return;
  modal('重命名在线歌单', `<div class="field"><label>歌单名称</label><input id="mBName" value="${esc(p.name)}"></div>`,
    `<span style="flex:1"></span><button class="btn" onclick="closeModal()">取消</button><button class="btn pri" onclick="okBiliRename(${pid})">保存</button>`);
  setTimeout(() => document.getElementById('mBName')?.focus(), 50);
}
async function okBiliRename(pid) {
  const name = document.getElementById('mBName').value.trim();
  if (!name) return;
  try {
    await invoke('bili_rename_playlist', { id: pid, name });
    closeModal(); refresh();
  } catch (e) { toast(String(e), 'err'); }
}
async function uiBiliDelete(pid) {
  const p = L.biliPlaylists.find(x => x.id === pid);
  if (!p) return;
  modal('删除在线歌单', `<p class="desc">删除「<b>${esc(p.name)}</b>」？曲目列表将一并移除（不影响本地图库）。</p>`,
    `<span style="flex:1"></span><button class="btn" onclick="closeModal()">取消</button><button class="btn pri" onclick="okBiliDelete(${pid})">删除</button>`);
}
async function okBiliDelete(pid) {
  try {
    await invoke('bili_remove_playlist', { id: pid });
    closeModal();
    if (state.biliPid === pid) go('albums');
    refresh();
  } catch (e) { toast(String(e), 'err'); }
}

/// 添加在线歌单：粘 URL → 识别类型 → 预览确认（合集可勾选订阅）→ 导入/加入
/// targetPid 传入 = 歌单详情页「添加」（合并加入该歌单）
async function uiBiliAdd(targetPid) {
  modal('添加在线歌单（B站）', `
    <div class="field"><label>粘贴 B 站链接</label>
      <input id="mBiliUrl" placeholder="合集：space.bilibili.com/…/lists/…&#10;视频：www.bilibili.com/video/BV…"></div>
    <div id="mBiliPreview"></div>`,
    `<span style="flex:1"></span><button class="btn" onclick="closeModal()">取消</button><button class="btn pri" id="mBiliGo" onclick="biliAddGo(${targetPid ?? 'null'})">识别并添加</button>`);
  setTimeout(() => document.getElementById('mBiliUrl')?.focus(), 50);
}
async function biliAddGo(targetPid) {
  const url = document.getElementById('mBiliUrl').value.trim();
  const box = document.getElementById('mBiliPreview');
  const btn = document.getElementById('mBiliGo');
  if (!url) return;
  btn.disabled = true; btn.textContent = '识别中…';
  let pv;
  try { pv = await invoke('bili_parse_preview', { url }); }
  catch (e) { btn.disabled = false; btn.textContent = '识别并添加'; box.innerHTML = `<p class="desc" style="color:var(--err,#e5484d)">${esc(String(e))}</p>`; return; }
  warmBiliCovers([pv.cover, ...(pv.pages || []).map(x => x.cover)]);
  if (pv.kind === 'season') {
    // 合集：预览 + 订阅勾选；已指定歌单则合并加入
    box.innerHTML = `
      <div class="bili-pv">
        ${pv.cover ? `<img src="${pv.cover}" referrerpolicy="no-referrer">` : `<div class="cover flat" style="width:64px;height:64px;${cstyle(pv.name)}"><span class="init">${esc(pv.name.slice(0, 2))}</span></div>`}
        <div style="flex:1;min-width:0"><b>${esc(pv.name)}</b><div class="muted" style="font-size:12px;margin-top:2px"><span class="pv-kind">合集</span>共 ${pv.total} 个视频${targetPid ? ' · 将追加到当前歌单' : ''}</div></div>
      </div>
      ${targetPid ? '' : `<div class="field" style="margin-top:10px"><label>歌单名称</label>
        <input id="mBiliName" value="${esc(pv.name)}" placeholder="默认合集名，可修改"></div>`}
      <label style="display:flex;gap:8px;align-items:center;margin-top:10px;font-size:13px"><input type="checkbox" id="mBiliSub" checked>订阅更新（合集新增视频时自动追更）</label>
      <p class="muted" style="font-size:11px;margin-top:8px">来源音质上限 192kbps AAC。</p>`;
    btn.textContent = '导入选中合集'; btn.disabled = false;
    btn.onclick = async () => {
      btn.disabled = true; btn.textContent = '导入中…';
      const sub = document.getElementById('mBiliSub')?.checked ?? false;
      const name = targetPid ? null : (document.getElementById('mBiliName')?.value.trim() || null);
      try {
        const pid = await invoke('bili_import_season', { url, targetPid: targetPid ?? null, subscribe: sub, name });
        closeModal();
        toast('合集导入已开始，后台拉取曲目…', 'ok');
        if (!targetPid) go('online', pid);
      } catch (e) { toast(String(e), 'err'); btn.disabled = false; btn.textContent = '导入选中合集'; }
    };
  } else {
    // 单视频：指定歌单直接加入；否则弹选择
    // 多 P 且分 P 名与总标题不同：让用户按标题名直接选曲目标题（分 P 名 / 视频总标题）。
    // 注意不能用 .field 容器——其 input{width:100%} 会把 radio 拉满行、标题挤成零宽
    const pmRadio = (pv.pages > 1 && pv.partSample && pv.partSample !== pv.name) ? `
      <div style="margin-top:10px">
        <div style="font-size:12px;color:var(--tx2);margin-bottom:6px">曲目标题</div>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-top:5px;min-width:0;cursor:pointer">
          <input type="radio" name="mBiliPm" value="part" checked style="flex:none;width:auto;margin:0">
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(pv.partSample)}</span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-top:5px;min-width:0;cursor:pointer">
          <input type="radio" name="mBiliPm" value="total" style="flex:none;width:auto;margin:0">
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(pv.name)}</span>
        </label>
      </div>` : '';
    const partMode = () => document.querySelector('input[name="mBiliPm"]:checked')?.value || 'part';
    box.innerHTML = `
      <div class="bili-pv">
        ${pv.cover ? `<img src="${pv.cover}" referrerpolicy="no-referrer">` : ''}
        <div style="flex:1;min-width:0"><b>${esc(pv.name)}</b><div class="muted" style="font-size:12px;margin-top:2px"><span class="pv-kind">${pv.pages > 1 ? '分P视频' : '单视频'}</span>${pv.pages > 1 ? `${pv.pages} 个分 P · 每个 P 独立成曲 · 总时长 ` : '时长 '}${fmt(pv.duration)}${pv.upper ? ' · UP：' + esc(pv.upper) : ''}</div></div>
      </div>${pmRadio}`;
    if (targetPid) {
      btn.textContent = '加入当前歌单'; btn.disabled = false;
      btn.onclick = async () => {
        try {
          const r = await invoke('bili_add_video', { url, pid: targetPid, bindSource: false, partMode: partMode() });
          closeModal();
          toast(r.added ? '已加入歌单' : '已在歌单中（不重复加入）', r.added ? 'ok' : 'info');
          refresh(); if (state.view === 'online') loadOnlineView();
        } catch (e) { toast(String(e), 'err'); }
      };
    } else {
      const opts = L.biliPlaylists.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
      box.insertAdjacentHTML('beforeend', `
        <div class="field" style="margin-top:10px"><label>歌单名称（新建时使用）</label>
          <input id="mBiliName" value="${esc(pv.name)}" placeholder="默认视频名，可修改"></div>
        <div class="field" style="margin-top:10px"><label>加入歌单</label>
          <select id="mBiliPid"><option value="new">＋ 新建在线歌单</option>${opts}</select></div>`);
      btn.textContent = '添加'; btn.disabled = false;
      btn.onclick = async () => {
        const v = document.getElementById('mBiliPid').value;
        const customName = document.getElementById('mBiliName')?.value.trim() || pv.name;
        try {
          const isNew = v === 'new';
          const pid = isNew ? await invoke('bili_create_playlist', { name: customName }) : Number(v);
          // 新建 → 该歌单即此视频来源（可订阅分P追更）；加入已有混合歌单 → 不登记
          const r = await invoke('bili_add_video', { url, pid, bindSource: isNew, partMode: partMode() });
          closeModal();
          toast(r.added ? '已加入歌单' : '已在歌单中（不重复加入）', r.added ? 'ok' : 'info');
          await refresh();
          go('online', pid); // 添加完成直接跳转目标歌单
        } catch (e) { toast(String(e), 'err'); }
      };
    }
  }
}

/* ================= 播放 ================= */
async function playList(ids, start) {
  state.src = 'local'; // 本地管线接管播放条（B 站管线由 rust 侧互斥停止）
  state.biliNow = null; // 清在线曲显示，防播放条残留 B 站信息
  if (videoOverlay.style.display !== 'none') closeVideo(); // MV 视频开着先关（防本地开播叠音）
  lastNpId = null;
  state.queue = ids.map(trackById).filter(Boolean); // 队列快照（前端持有，事件驱动 index）
  try { await invoke('play_tracks', { ids, start }); }
  catch (e) { toast(String(e), 'err'); }
  lastQSig = ''; renderQueueList();
}
function playFromView(id) {
  const ts = L.tracks.filter(hit);
  // 上下文：当前视图顺序（专辑视图按专辑内排序）
  let ctx;
  if (state.view === 'album') ctx = albumTracks(state.albumKey);
  else if (state.view === 'playlist') ctx = (L.playlists.find(p => p.id === state.playlistId) || {})._tracks || [trackById(id)];
  else if (state.view === 'dups') ctx = (DUPS || []).flatMap(g => g.items.map(x => trackById(x.id))).filter(Boolean);
  else ctx = ts;
  if (!ctx.some(t => t.id === id)) ctx = [trackById(id)];
  const ids = ctx.map(t => t.id);
  playList(ids, Math.max(0, ids.indexOf(id)));
}
function clearQueue() {
  if (state.src === 'bili') { invoke('bili_stop').then(() => { refresh(); renderQueueList(true); }); return; }
  invoke('set_shuffle', { on: false }); toast('提示：右键曲目可从队列上下文播放（演示）', 'info');
}
async function uiShuffle() {
  // 只有两档：关 = 顺序播放队列；开 = 所有歌曲随机（全库洗牌重建队列）
  await setShuffleMode(state.shuffleMode > 0 ? 0 : 1);
}
async function setShuffleMode(m) {
  m = m > 0 ? 1 : 0;
  state.shuffleMode = m;
  state.shuffle = m > 0;
  // B 站管线独立队列，随机开关需单独同步（顺序模式两端都是列表循环）
  invoke('bili_set_shuffle', { on: m > 0 }).catch(() => {});
  syncShuffleBtn(m);
  try { await invoke('set_shuffle_mode', { mode: m }); } catch (e) { toast(String(e), 'err'); }
  toast(m ? '随机播放：开 · 所有歌曲随机' : '随机播放：关 · 按队列顺序', 'info');
  renderQueueList(); // 队列被重建/还原，立刻刷新面板
}
function syncShuffleBtn(m) {
  btnShuffle.classList.toggle('on', m > 0);
  btnShuffle.title = m > 0 ? '随机播放：开（点击关闭）' : '随机播放：关（点击开启）';
}
function closeModalPop() { menuRoot.style.display = 'none'; }
const REPEAT_TXT = ['循环：关（播完停止）', '循环：列表', '循环：单曲'];
function uiRepeat() {
  state.repeat = ((state.repeat ?? 1) + 1) % 3;
  invoke('set_repeat', { mode: state.repeat });
  syncRepeatBtn();
  toast(REPEAT_TXT[state.repeat], 'info');
}
function syncRepeatBtn() {
  const r = state.repeat ?? 1;
  btnRepeat.classList.toggle('on', r !== 0);
  btnRepeat.classList.toggle('one', r === 2);
  btnRepeat.style.color = r === 2 ? 'var(--accent)' : '';
  btnRepeat.title = REPEAT_TXT[r];
}
let volTimer = null;
let lastVol = 0.8; // 静音前音量（恢复用）
const volSvg = v =>
  v <= 0.001
    ? '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6"/><path d="m17 9 6 6"/>'
    : v < 0.5
      ? '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>'
      : '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a9 9 0 0 1 0 14"/>';
function updateVolIcon(v) {
  const el = document.getElementById('volIcon');
  if (el) el.innerHTML = volSvg(v);
  btnVol.classList.toggle('off', v <= 0.001);
}
/// 音量气泡：悬停喇叭图标向上弹出（竖向滑条 + 数值 + 静音切换）；点击图标=静音切换
let volPopOpen = false, volPopTimer = null;
function uiVolPop() {
  const v = Math.round((state.volume ?? 0.8) * 100);
  popAbove(btnVol, `
    <div class="menu-h" style="justify-content:center;text-align:center;padding:10px 10px 0"><b id="volVal" style="display:inline-block;min-width:46px;font-variant-numeric:tabular-nums;text-align:center">${v}</b></div>
    <div style="display:flex;flex-direction:column;align-items:center;padding:8px 10px 10px">
      <input type="range" min="0" max="100" step="1" value="${v}" id="volSlider"
        style="-webkit-appearance:slider-vertical;writing-mode:vertical-lr;direction:rtl;width:22px;height:130px;accent-color:var(--accent)"
        oninput="setVolVal(this.value)">
    </div>`);
  volPopOpen = true;
}
// 悬停弹出 / 移开延时关闭（移入气泡取消关闭）
btnVol.addEventListener('mouseenter', () => { clearTimeout(volPopTimer); uiVolPop(); });
btnVol.addEventListener('mouseleave', () => {
  volPopTimer = setTimeout(() => { if (volPopOpen) closeMenu(); }, 250);
});
menuRoot.addEventListener('mouseenter', () => clearTimeout(volPopTimer));
menuRoot.addEventListener('mouseleave', () => {
  if (volPopOpen) volPopTimer = setTimeout(() => closeMenu(), 200);
});
{ // closeMenu 时清除气泡标记
  const _origClose = closeMenu;
  closeMenu = function () { volPopOpen = false; _origClose(); };
}
/// 视频模式（MSE 开着）判定：底部音量控件路由到视频
const videoCtlActive = () => state.src === 'bili'
  && videoOverlay.style.display !== 'none' && mseVideo.style.display !== 'none';

function setVolVal(pct) {
  state.volume = pct / 100;
  const lab = document.getElementById('volVal');
  if (lab) lab.textContent = pct;
  updateVolIcon(state.volume);
  clearTimeout(volTimer);
  volTimer = setTimeout(() => {
    if (videoCtlActive()) {
      mseVideo.volume = state.volume; // 视频独立音量（volumechange 记忆）
    } else {
      invoke(state.src === 'bili' ? 'bili_set_volume' : 'set_volume', { v: state.volume });
    }
  }, 80);
}
function toggleMute() {
  if ((state.volume ?? 0.8) > 0.001) {
    lastVol = state.volume;
    state.volume = 0;
  } else {
    state.volume = lastVol > 0.001 ? lastVol : 0.8;
  }
  if (videoCtlActive()) {
    mseVideo.volume = state.volume;
  } else {
    invoke(state.src === 'bili' ? 'bili_set_volume' : 'set_volume', { v: state.volume });
  }
  updateVolIcon(state.volume);
  uiVolPop(); // 刷新气泡内容
}
function seekClk(ev) {
  if (officialVideoActive()) return; // 官方播放器模式下进度由 B 站页面控制
  if (!state.dur || !Number.isFinite(state.dur)) return; // 时长异常（NaN/Infinity）不发出 seek
  const r = ev.currentTarget.getBoundingClientRect();
  const sec = state.dur * Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
  if (!Number.isFinite(sec)) return;
  // MSE 视频开着（任意音源，含本地曲 MV 模式）：拖动直接控制视频
  if (videoOverlay.style.display !== 'none' && mseVideo.style.display !== 'none') {
    try { mseVideo.currentTime = sec; } catch { /* 未缓冲区间由视频自行处理 */ }
    return;
  }
  if (state.src === 'bili') {
    invoke('bili_seek', { ms: Math.round(sec * 1000) });
    return;
  }
  invoke('seek', { sec });
}
/// B 站官方播放器模式（子 WebView 承载 B 站页面，音频由它自己控制）
const officialVideoActive = () => videoOverlay.style.display !== 'none'
  && mseVideo.style.display === 'none';

/// activeSource 分发：播放/暂停/上下曲/音量按当前音源路由（本地 Hi-Fi / B站独立管线）。
/// MSE 视频开着时播放条直接控制视频（音乐已被静音，控制它无意义）
function togglePlayMain() {
  if (officialVideoActive()) return; // 官方播放器：播放/暂停由 B 站页面自身控制
  // MSE 视频开着（任意音源，含本地曲 MV 模式）：播放/暂停控制视频
  if (videoOverlay.style.display !== 'none' && mseVideo.style.display !== 'none') {
    if (mseVideo.paused) mseVideo.play().catch(() => {}); else mseVideo.pause();
    return;
  }
  if (state.src === 'bili') {
    invoke('bili_toggle_play');
    return;
  }
  invoke('toggle_play');
}
/// 上一曲/下一曲：点击瞬间给加载反馈（目标曲未知，仅标记当前标题加载中）
function markBiliSwitching() {
  if (state.biliNow) {
    state.biliNow.loading = true;
    lastNpId = null;
    syncBar();
  }
}

function prevMain() {
  if (state.src === 'bili') {
    mseInterrupt(); // 视频装载/播放立即打断（不等新曲 loaded）
    markBiliSwitching();
    invoke('bili_prev').catch(e => toast(String(e), 'err'));
    return;
  }
  // 本地曲 MV 视频开着：切歌先关视频（否则本地新曲在视频声下叠音）
  if (videoOverlay.style.display !== 'none') closeVideo();
  invoke('prev_track');
}
function nextMain() {
  if (state.src === 'bili') {
    mseInterrupt();
    markBiliSwitching();
    invoke('bili_next').catch(e => toast(String(e), 'err'));
    return;
  }
  if (videoOverlay.style.display !== 'none') closeVideo();
  invoke('next_track');
}

/* ================= 底栏 / 队列 / 歌词 ================= */
let lastTrackId = null;
let lastNpId = null, lastPlayBtn = '', lastQSig = '¬', lastQPullAt = 0;
/* 轻量同步曲目行"译"徽标：预览/应用确认翻译后更新前端内存与 DOM，
   不触发整库 refresh（后端写库不会自动反映到前端 L.tracks 缓存） */
function syncTrBadge(tid, has) {
  if (tid == null) return;
  const t = trackById(tid);
  if (t) t.has_tr = has;
  document.querySelectorAll(`.trk[data-tid="${tid}"] .ti .t`).forEach(el => {
    const b = el.querySelector('.b-tr');
    if (has && !b) el.insertAdjacentHTML('beforeend', ' <span class="badge b-tr">译</span>');
    else if (!has && b) b.remove();
  });
}
/* 轻量同步曲目行"词"徽标：应用歌词后局部更新（同 syncTrBadge 思路，不动滚动位置） */
function syncLyricsBadge(tid, has) {
  if (tid == null) return;
  const t = trackById(tid);
  if (t) t.has_lyrics = has;
  document.querySelectorAll(`.trk[data-tid="${tid}"] .ti .t`).forEach(el => {
    const b = el.querySelector('.b-lyr');
    if (has && !b) el.insertAdjacentHTML('beforeend', ' <span class="badge b-online b-lyr">词</span>');
    else if (!has && b) b.remove();
  });
}

/* 切歌时迁移曲目行“正在播放”高亮：只动 class，不整页重绘——
   全量 render 会销毁重建主视图（滚动回顶、封面图重载闪烁） */
function updateNowRows() {
  view.querySelectorAll('.trk.playing').forEach(r => r.classList.remove('playing'));
  if (state.curId != null) {
    view.querySelectorAll(`.trk[data-tid="${state.curId}"]`).forEach(r => r.classList.add('playing'));
  }
}

/* ================= 本地曲 MV 绑定（B 站视频 ↔ 本地曲） =================
   曲目行「MV」按钮：已绑定→解析 tid 走现有视频模式（MSE/官方窗口）；
   未绑定→弹窗搜索（wbi 签名接口）→预览→绑定。绑定身份 (bvid,cid)。 */
let MV_MAP = {};        // trackId -> {bvid,cid,title,cover,upper}
let MV_SEARCH = null;   // 弹窗态 {trackId,dur,results}
let MV_OPEN = null;     // MV 视频模式中对应的本地曲 trackId（null=非 MV 模式）

/// 渲染后批量同步当前视图曲目的 MV 按钮态 + 标题 MV 徽标（专辑/曲目/歌单统一；无行即跳过）
async function syncMvButtons() {
  if (!MV_ENABLED) return; // 功能关闭：不发请求也不显示按钮/徽标
  const rows = document.querySelectorAll('.trk[data-tid]');
  if (!rows.length) return;
  const ids = [...new Set([...rows].map(r => +r.dataset.tid))];
  try {
    Object.assign(MV_MAP, await invoke('mv_bindings_for', { trackIds: ids }));
  } catch { return; }
  rows.forEach(r => syncMvRowState(r.dataset.tid));
}

/// 同步单行：按钮高亮 + 标题徽标（绑定后/解绑后即时刷新用）
function syncMvRowState(tid) {
  const bound = !!MV_MAP[tid];
  document.querySelectorAll(`.trk[data-tid="${tid}"]`).forEach(r => {
    const b = r.querySelector('.mv-b');
    if (b) b.classList.toggle('on', bound);
    const tEl = r.querySelector('.ti .t');
    if (tEl) {
      const badge = tEl.querySelector('.b-mv');
      if (bound && !badge) tEl.insertAdjacentHTML('beforeend', ' <span class="badge b-video b-mv">MV</span>');
      else if (!bound && badge) badge.remove();
    }
  });
}

/// 长按（500ms）→ 搜索/换绑弹窗；单击由 mvPressEnd 判定分发
let MV_PRESS_TIMER = null, MV_FIRED = false;
function mvPressStart(tid) {
  MV_FIRED = false;
  clearTimeout(MV_PRESS_TIMER);
  MV_PRESS_TIMER = setTimeout(() => {
    MV_FIRED = true;
    const t = trackById(tid);
    if (t) mvSearchOpen(t);
  }, 500);
}
function mvPressEnd(tid) {
  clearTimeout(MV_PRESS_TIMER);
  if (MV_FIRED) { MV_FIRED = false; return; } // 长按已处理
  mvAction(tid);
}
function mvPressCancel() { clearTimeout(MV_PRESS_TIMER); }

/// MV 按钮单击：已绑定→MV 视频模式（本地上下文不动，播放条仍显示本地曲，
/// 关视频直接续播本地曲）；未绑定→搜索弹窗
async function mvAction(tid) {
  if (!MV_ENABLED) return;
  const t = trackById(tid);
  if (!t) return;
  if (MV_MAP[tid]) {
    try {
      const r = await invoke('mv_resolve', { trackId: tid });
      MV_OPEN = tid;
      openVideo(r.bvid, r.tid, true);
    } catch (e) { toast(String(e), 'err'); }
    return;
  }
  mvSearchOpen(t);
}

/// 搜索弹窗：预填「歌手 - 歌名」；已绑定时顶部显示当前绑定 + 解绑
function mvSearchOpen(t) {
  if (!MV_ENABLED) return;
  MV_SEARCH = { trackId: t.id, dur: t.duration, results: null };
  const q = [t.artist, t.title].filter(Boolean).join(' ');
  modal(`绑定 MV · ${t.title}`, `
    <div style="display:flex;gap:8px;margin-bottom:12px">
      <input id="mvQ" value="${esc(q)}" placeholder="关键词（歌名 / 歌手 - 歌名 / +MV）" style="flex:1;padding:9px 12px;border-radius:9px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx1);outline:none;font-size:13px"
        onkeydown="if(event.key==='Enter'){event.preventDefault();mvSearchGo()}">
      <button class="btn" onclick="mvSearchGo()">搜索</button>
    </div>
    <div id="mvCur"></div>
    <div id="mvList" style="max-height:46vh;overflow:auto"><div class="muted" style="padding:22px 0;text-align:center;font-size:13px">回车或点搜索 · 结果可先预览再绑定<br>时长与本地曲吻合的会标「时长吻合」</div></div>
  `, `<button class="btn" onclick="closeModal()">关闭</button>`);
  mvCurRender();
  setTimeout(() => { const i = document.getElementById('mvQ'); if (i) { i.focus(); i.select(); } }, 60);
}

async function mvSearchGo() {
  const q = document.getElementById('mvQ')?.value?.trim();
  const el = document.getElementById('mvList');
  if (!q || !el || !MV_SEARCH) return;
  el.innerHTML = '<div style="padding:26px;text-align:center"><span class="spin"></span></div>';
  try {
    const r = await invoke('mv_search', { keyword: q });
    if (!MV_SEARCH || !document.getElementById('mvList')) return; // 弹窗已关
    MV_SEARCH.results = r;
    el.innerHTML = r.length
      ? r.map((v, i) => mvRow(v, i)).join('')
      : '<div class="muted" style="padding:22px 0;text-align:center">没有结果，试试更短的关键词</div>';
  } catch (e) {
    if (document.getElementById('mvList'))
      document.getElementById('mvList').innerHTML = `<div class="muted" style="padding:22px 0;text-align:center">${esc(String(e))}</div>`;
  }
}

/// 搜索结果行：封面 + 标题/UP/时长 + 预览/绑定
function mvRow(v, i) {
  const near = MV_SEARCH.dur && v.duration && Math.abs(v.duration - MV_SEARCH.dur) <= 3;
  const bound = MV_MAP[MV_SEARCH.trackId]?.bvid === v.bvid;
  // hdslb 封面 CDN 拒绝携带应用 origin 的 Referer——必须 no-referrer（与在线歌单封面同规则）；
  // http 一律升级 https（协议相对 // 与 ATS 明文拦截兼容）
  const c0 = v.cover || '';
  const cover = c0.startsWith('//') ? 'https:' + c0
    : c0.startsWith('http://') ? 'https://' + c0.slice(7) : c0;
  return `<div class="mv-row">
    ${cover ? `<img src="${esc(cover)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.visibility='hidden'">` : '<div class="mv-ph"></div>'}
    <div class="mv-info">
      <div class="mv-t">${esc(v.title)}${near ? ' <span class="badge b-clean">时长吻合</span>' : ''}</div>
      <div class="mv-a">${esc(v.upper)} · ${fmt(v.duration)}</div>
      <div class="mv-a mv-stat">${v.play ? (v.play >= 10000 ? (v.play / 10000).toFixed(1) + '万' : v.play) + '播放' : ''}${v.danmaku ? (v.play ? ' · ' : '') + (v.danmaku >= 10000 ? (v.danmaku / 10000).toFixed(1) + '万' : v.danmaku) + '弹幕' : ''}</div>
    </div>
    <div class="mv-ops">
      <button class="btn" onclick="mvPreview(${i})">预览</button>
      <button class="btn pri" onclick="mvBind(${i})">${bound ? '换绑' : '绑定'}</button>
    </div>
  </div>`;
}

/// 预览：落 MV 库拿 tid（不写绑定）→ 现有视频模式播放；关视频回弹窗继续选
async function mvPreview(i) {
  const v = MV_SEARCH?.results?.[i];
  if (!v) return;
  try {
    const tid = await invoke('mv_ensure', {
      bvid: v.bvid, cid: 0, title: v.title,
      cover: v.cover || null, duration: v.duration, upper: v.upper,
    });
    openVideo(v.bvid, tid);
  } catch (e) { toast(String(e), 'err'); }
}

async function mvBind(i) {
  const v = MV_SEARCH?.results?.[i];
  if (!v) return;
  const trackId = MV_SEARCH.trackId;
  try {
    await invoke('mv_bind', {
      trackId, bvid: v.bvid, cid: 0, title: v.title,
      cover: v.cover || null, duration: v.duration, upper: v.upper,
    });
    MV_MAP[trackId] = { bvid: v.bvid, cid: 0, title: v.title, cover: v.cover, upper: v.upper };
    syncMvRowState(trackId);
    toast('MV 已绑定', 'ok');
    mvCurRender();
  } catch (e) { toast(String(e), 'err'); }
}

async function mvUnbind() {
  const trackId = MV_SEARCH.trackId;
  try {
    await invoke('mv_unbind', { trackId });
    delete MV_MAP[trackId];
    syncMvRowState(trackId);
    toast('已解绑', 'info');
    mvCurRender();
  } catch (e) { toast(String(e), 'err'); }
}

/// 弹窗内当前绑定条（换绑场景：先展示已绑的，可解绑）
function mvCurRender() {
  const el = document.getElementById('mvCur');
  if (!el || !MV_SEARCH) return;
  const b = MV_MAP[MV_SEARCH.trackId];
  el.innerHTML = b ? `<div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;padding:10px 12px;background:var(--bg2);border-radius:10px;font-size:13px">
    <span class="badge b-video">已绑</span><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(b.title || b.bvid)}</span>
    <button class="btn" onclick="mvUnbind()">解绑</button></div>` : '';
}
function syncBar() {
  // 视频按钮显隐统一在此同步（取代散落调用点，任何音源/状态变化必然一致）：
  // B 站在线曲有 bvid → 视频图标；本地曲已绑 MV → MV 图标（点击打开 MV 视频）
  {
    const b = document.getElementById('btnVideo');
    const showBili = state.src === 'bili' && !!state.biliNow?.bvid;
    const showMv = MV_ENABLED && state.src === 'local' && state.curId != null && !!MV_MAP[state.curId];
    if (b) {
      b.hidden = !(showBili || showMv);
      if (showMv && !showBili) {
        b.innerHTML = '<span style="font-size:11px;font-weight:800;letter-spacing:.5px;color:#ff9a6c">MV</span>';
        b.title = '播放本曲 MV（B 站视频）';
      } else {
        b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg>';
        b.title = '看视频（MSE 播放，画质随登录态）';
      }
    }
    const bl = document.getElementById('btnLyrics');
    if (bl) bl.hidden = false; // 在线曲也支持歌词（手动搜索/粘贴）
    // 官方播放器播放时：播放/暂停与进度拖动交给 B 站页面（禁用底部控制，
    // 否则点了会开播音乐造成叠音）
    const pb = document.getElementById('btnPlay');
    if (pb) pb.disabled = officialVideoActive();
    // 功能图标显隐分清两种状态：均衡器/倍速/A-B 仅在「视频播放中」隐藏
    // （在线歌单播歌曲时保持显示）；歌词按音源隐藏（在线歌曲无歌词）；
    // 睡眠定时保留（双源均生效）
    const videoOn = videoOverlay.style.display !== 'none';
    for (const id of ['btnEq', 'btnSpeed', 'btnAb']) {
      const el = document.getElementById(id);
      if (el) el.hidden = videoOn;
    }
  }
  // 队列可能被随机重建，state.queue 只在队列面板打开时同步 → 当前曲以后端推送为准
  // B 站模式：播放条展示 biliNow（在线曲目不入 L.tracks，本地查找必空）
  const t = state.src === 'bili' ? null : (trackById(state.curId) || state.curTrack);
  // 封面/曲名只在曲目变化时重绘：500ms 重写 <img> 会不断销毁重建导致闪烁
  const nid = state.src === 'bili' ? ('b' + (state.biliNow?.tid ?? -1)) : (t ? t.id : null);
  if (nid !== lastNpId) {
    lastNpId = nid;
    if (state.src === 'bili' && state.biliNow) {
      const b = state.biliNow;
      // 视频播放中与在线音乐是两种状态：徽标与副标题明确区分
      const videoOn = videoOverlay.style.display !== 'none';
      const isMse = mseVideo.style.display !== 'none';
      if (b.mv) {
        // 本地曲 MV：封面走本地路径（convertFileSrc），标题=本地曲名 + MV 徽标
        npCover.innerHTML = `<div style="opacity:${b.loading ? .55 : 1}">${cover(b.coverLocal, b.title, 56, 8)}</div>`;
        npTitle.innerHTML = `${esc(b.title)} <span class="badge b-video" title="B 站 MV：${esc(b.mvTitle || b.bvid || '')}">MV</span>${b.loading ? ' <span class="muted" style="font-size:11px"><span class="spin"></span> 加载中…</span>' : ''}`;
        const albumLink = b.albumKey
          ? `<span class="np-link" onclick="event.stopPropagation();go('album','${enc(b.albumKey)}')" title="打开专辑">${esc(b.album)}</span>`
          : esc(b.album || '');
        npArtist.innerHTML = videoOn
          ? (isMse ? `MV 视频播放中 · 进度即视频进度` : `MV 视频播放中 · B 站官方播放器`)
          : `${esc(b.upper || '')} · ${albumLink} · MV 音轨`;
      } else {
      npCover.innerHTML = b.cover
        ? `<div class="cover" style="width:56px;height:56px;border-radius:8px;opacity:${b.loading ? .55 : 1}"><img src="${b.cover}" loading="lazy" referrerpolicy="no-referrer"></div>`
        : cover(null, b.title, 56, 8);
      npTitle.innerHTML = `${esc(b.title)} ${videoOn
        ? '<span class="badge b-video" title="视频播放中">视频</span>'
        : '<span class="badge b-online" title="B站在线歌单曲目">B站</span>'}${b.loading ? ' <span class="muted" style="font-size:11px"><span class="spin"></span> 加载中…</span>' : ''}`;
      // 副标题：歌单名可点击跳转（来源歌单由 loaded 事件推送 pid）
      {
        const pl = b.pid > 0 ? L.biliPlaylists?.find(x => x.id === b.pid) : null;
        npArtist.innerHTML = videoOn
          ? (isMse ? '视频播放中 · 进度即视频进度' : '视频播放中 · B 站官方播放器')
          : `${pl
              ? `<span class="np-link" onclick="event.stopPropagation();go('online', ${b.pid})" title="打开歌单">${esc(pl.name)}</span>`
              : '在线歌单'}${b.upper ? ` · UP：${esc(b.upper)}` : ''}`;
      }
      } // end 非MV（在线歌单曲目）
    } else {
      npCover.innerHTML = t ? cover(t.cover, t.album, 56, 8) : cover(null, '好好听歌', 56, 8);
      // 本地曲 MV 视频开着：标题加 MV 徽标、副标题切视频态（进度由视频事件驱动）
      const mvOn = MV_OPEN != null && videoOverlay.style.display !== 'none';
      npTitle.innerHTML = t
        ? `${esc(t.title)}${mvOn ? ' <span class="badge b-video" title="B 站 MV 视频播放中">MV</span>' : ''}`
        : '—';
      npArtist.innerHTML = mvOn
        ? (mseVideo.style.display !== 'none' ? 'MV 视频播放中 · 进度即视频进度' : 'MV 视频播放中 · B 站官方播放器')
        : (t
        ? `${artistsOf(t.artist).slice(0, 2).map(n => `<span class="np-link" onclick="event.stopPropagation();go('artist','${enc(n)}')" title="打开歌手页">${esc(n)}</span>`).join('、')}${artistsOf(t.artist).length > 2 ? ' 等' + artistsOf(t.artist).length + ' 位' : ''} · <span class="np-link" onclick="event.stopPropagation();go('album','${enc(t.album_key)}')" title="打开专辑">${esc(t.album)}</span>`
        : '');
    }
  }
  tCur.textContent = fmt(state.t); tDur.textContent = fmt(state.dur);
  const pct = state.dur ? state.t / state.dur * 100 : 0;
  progFill.style.width = pct + '%'; progDot.style.left = pct + '%';
  const btnSvg = state.playing ? 'pause' : 'play';
  if (btnSvg !== lastPlayBtn) {
    lastPlayBtn = btnSvg;
    btnPlay.innerHTML = state.playing
      ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  }
  btnShuffle.classList.toggle('on', state.shuffleMode > 0);
  if (lyrics.classList.contains('open')) updateVinylArm();
  renderQueueList();
  if (state.curId !== lastTrackId) {
    const changed = lastTrackId !== null;
    lastTrackId = state.curId;
    if (changed) {
      // enrich 卡片的试听状态内嵌样式复杂，保持整绘；其余视图仅迁移行高亮
      if (state.view === 'enrich') render();
      else updateNowRows();
    }
    if (lyrics.classList.contains('open')) refreshLyricsView();
  }
}
async function renderQueueList(force = false) {
  // 队列以后端为唯一真源；面板收起时不拉取（全库随机队列可达数千首，拉取有代价）
  if (!drawer.classList.contains('open')) return;
  // 专辑 tab：不拉队列，直接刷专辑列表（纯前端数据，切歌高亮跟随）
  if (drawerTab === 'album') { renderAlbumList(); return; }
  if (state.src === 'bili') return renderBiliQueue();
  const now = Date.now();
  if (!force && now - lastQPullAt < 1200) return; // 拉取节流：500ms 心跳不必每次都问后端
  lastQPullAt = now;
  let v;
  try { v = await invoke('queue_list'); } catch { return; }
  const q = v.tracks || [], idx = v.index ?? -1;
  // 签名不含播放状态：暂停/继续不重绘（封面闪烁），动画随下次队列/切歌重绘纠正
  const sig = q.map(x => x.id).join(',') + '|' + idx;
  if (sig === lastQSig) return;
  lastQSig = sig;
  state.queue = q; state.queueIndex = idx; // 本地镜像（当前曲显示等处复用）
  qCount.textContent = q.length ? `· ${q.length} 首` : '';
  // 全库随机队列可达数千首，DOM 只渲染前 600 行（索引仍与后端一致）
  const MAX_ROWS = 600;
  const shown = q.length > MAX_ROWS ? q.slice(0, MAX_ROWS) : q;
  qList.innerHTML = q.length ? shown.map((t, k) => `
    <div class="q-item ${k === idx ? 'now' : ''}" onclick="playQueueAt(${k})">
      ${cover(t.cover, t.album, 40, 6)}<div><div class="t">${esc(t.title)}${k === idx && state.playing ? ' <span class="eq" style="display:inline-flex"><i></i><i></i></span>' : ''}</div>
      <div class="a">${esc(t.artist)}</div></div>
      ${k === idx ? '' : `<button class="rm" title="从队列移除" onclick="event.stopPropagation();removeQueueAt(${k})">✕</button>`}</div>`).join('')
      + (q.length > shown.length ? `<div class="empty" style="padding:14px 10px">仅显示前 ${shown.length} 首 · 共 ${q.length} 首</div>` : '')
    : '<div class="empty" style="padding:40px 10px">队列为空<br><span class="muted">播放专辑或歌单生成队列</span></div>';
  // 自动定位：当前曲滚到列表中部（渲染截断 600 行内才可见）
  const nowEl = qList.querySelector('.q-item.now');
  if (nowEl) qList.scrollTop = Math.max(0, nowEl.offsetTop - qList.clientHeight / 2 + nowEl.offsetHeight / 2);
}
/// B 站队列：查库拼信息（封面直连 + UP 主行），点击跳播；不支持单项移除
let BILI_QUEUE = []; // 后端队列快照（点击时立即显示曲目信息用）

async function renderBiliQueue() {
  let v;
  try { v = await invoke('bili_queue_list'); } catch { return; }
  const q = v.tracks || [], idx = v.index ?? -1;
  BILI_QUEUE = q;
  warmBiliCovers(q.map(t => t.cover));
  const sig = 'b:' + q.map(x => x.id).join(',') + '|' + idx;
  if (sig === lastQSig) return;
  lastQSig = sig;
  qCount.textContent = q.length ? `· ${q.length} 首` : '';
  qList.innerHTML = q.length ? q.map((t, k) => `
    <div class="q-item ${k === idx ? 'now' : ''}" onclick="biliQueueAt(${k})">
      ${t.cover
        ? `<div class="cover" style="width:40px;height:40px;border-radius:6px"><img src="${t.cover}" referrerpolicy="no-referrer" loading="lazy"></div>`
        : cover(null, t.title, 40, 6)}<div><div class="t">${esc(t.title)}${k === idx && state.playing ? ' <span class="eq" style="display:inline-flex"><i></i><i></i></span>' : ''}</div>
      <div class="a">${esc(t.artist || '哔哩哔哩')}</div></div></div>`).join('')
    : '<div class="empty" style="padding:40px 10px">在线队列为空<br><span class="muted">播放在线歌单生成队列</span></div>';
  const nowEl = qList.querySelector('.q-item.now');
  if (nowEl) qList.scrollTop = Math.max(0, nowEl.offsetTop - qList.clientHeight / 2 + nowEl.offsetHeight / 2);
}
/// 队列项立即选中（.now）
function markQueueNow(k) {
  document.querySelectorAll('#qList .q-item').forEach((el, i) => {
    el.classList.toggle('now', i === k);
  });
}

async function biliQueueAt(k) {
  markQueueNow(k);
  mseInterrupt();
  // 点击瞬间用后端队列快照做乐观反馈（此前取 state.queue 恒为空 → 无 loading）
  const q = BILI_QUEUE[k];
  if (q) biliOptimistic({ id: q.id, title: q.title, cover: q.cover, upper: q.artist });
  try { await invoke('bili_queue_jump', { index: k }); } catch (e) { toast(String(e), 'err'); }
}
async function playQueueAt(k) { try { await invoke('queue_jump', { index: k }); } catch (e) { toast(String(e), 'err'); } }
async function removeQueueAt(k) { try { await invoke('queue_remove', { index: k }); renderQueueList(true); } catch (e) { toast(String(e), 'err'); } }
function toggleWiki() {
  const w = document.getElementById('ahWiki');
  const tg = document.getElementById('wikiTg');
  if (!w) return;
  const open = w.classList.toggle('full');
  if (tg) { tg.textContent = open ? '收起 ▴' : '展开 ▾'; tg.style.display = ''; }
}
function toggleDrawer() {
  const open = drawer.classList.contains('open');
  if (open) {
    drawer.classList.remove('open'); btnQueue.classList.remove('on');
    drawerInset = 0;
    syncBiliVideoBounds();
  } else {
    drawer.classList.add('open'); btnQueue.classList.add('on');
    // 子 WebView 是原生层，永远盖在 HTML 之上：抽屉打开时让出右侧 340px，
    // 视频缩窄但继续可见（此前直接隐藏，视频区露出黑底）
    drawerInset = 340;
    syncBiliVideoBounds();
    renderQueueList(true).then(scrollDrawerToNow);
  }
}
// 抽屉外点击收起：不挡任何交互（无实体遮罩层），弹窗/菜单/toast 内的点击不触发
document.addEventListener('click', ev => {
  if (!drawer.classList.contains('open')) return;
  for (const id of ['drawer', 'btnQueue', 'modalRoot', 'menuRoot', 'toastRoot']) {
    const el = document.getElementById(id);
    if (el && el.contains(ev.target)) return;
  }
  drawer.classList.remove('open');
  btnQueue.classList.remove('on');
  drawerInset = 0;
  syncBiliVideoBounds();
});
/* ---- 抽屉双 tab：播放队列 / 当前专辑 ---- */
let drawerTab = 'queue';
// 当前 tab 列表滚到当前曲中部（打开抽屉 / 切 tab / 重绘后调用）
function scrollDrawerToNow() {
  const el = drawerTab === 'album' ? document.getElementById('aList') : document.getElementById('qList');
  const nowEl = el?.querySelector('.q-item.now');
  if (el && nowEl) el.scrollTop = Math.max(0, nowEl.offsetTop - el.clientHeight / 2 + nowEl.offsetHeight / 2);
}
function switchDrawerTab(t) {
  drawerTab = t;
  document.getElementById('qTabQueue')?.classList.toggle('on', t === 'queue');
  document.getElementById('qTabAlbum')?.classList.toggle('on', t === 'album');
  document.getElementById('qList').style.display = t === 'queue' ? '' : 'none';
  document.getElementById('aList').style.display = t === 'album' ? '' : 'none';
  document.getElementById('qClearBtn').style.display = t === 'queue' ? '' : 'none';
  if (t === 'queue') renderQueueList(true).then(scrollDrawerToNow);
  else { renderAlbumList(); scrollDrawerToNow(); }
}
// 当前曲所在专辑曲目（前端数据，disc/track 序）；点击以专辑为上下文播放。
// 签名变化检测（不含播放状态：暂停/继续不重绘，避免封面闪烁）；重绘后当前曲定位到列表中部
let lastAlbumSig = '¬';
function renderAlbumList() {
  const el = document.getElementById('aList');
  if (!el || !drawer.classList.contains('open')) return;
  const cur = trackById(state.curId) || state.curTrack;
  const sig = cur ? `${cur.album_key}|${cur.id}` : '';
  if (sig === lastAlbumSig) return;
  lastAlbumSig = sig;
  if (!cur) { qCount.textContent = ''; el.innerHTML = '<div class="empty" style="padding:40px 10px">未在播放</div>'; return; }
  const ts = albumTracks(cur.album_key);
  if (!ts.length) { qCount.textContent = ''; el.innerHTML = '<div class="empty" style="padding:40px 10px">当前曲目不在专辑中</div>'; return; }
  const key = cur.album_key;
  qCount.textContent = `· ${ts.length} 首`;
  el.innerHTML = ts.map(t => `
    <div class="q-item a-item ${t.id === cur.id ? 'now' : ''}" onclick="playAlbumFrom('${enc(key)}',${t.id})" title="${esc(t.title)}">
      ${cover(t.cover, t.album, 40, 6)}
      <div><div class="t">${t.track_no ? t.track_no + '. ' : ''}${esc(t.title)}${t.id === cur.id && state.playing ? ' <span class="eq" style="display:inline-flex"><i></i><i></i></span>' : ''}</div>
      <div class="a">${esc(t.artist)}</div></div>
      <span class="dur muted">${fmt(t.duration)}</span></div>`).join('');
  // 自动定位：当前曲滚到列表中部（offsetTop 需要 .list 为 offsetParent）
  const nowEl = el.querySelector('.q-item.now');
  if (nowEl) el.scrollTop = Math.max(0, nowEl.offsetTop - el.clientHeight / 2 + nowEl.offsetHeight / 2);
}
async function playAlbumFrom(albumKeyEnc, tid) {
  const ids = albumTracks(decodeURIComponent(albumKeyEnc)).map(t => t.id);
  if (ids.length) playList(ids, Math.max(0, ids.indexOf(tid)));
}

// 唱针角度：暂停抬起 35°；播放中随进度从外圈(-25°)滑向内圈(15°)
function updateVinylArm() {
  const arm = document.getElementById('vinylArm');
  if (!arm) return;
  if (!state.playing) { arm.style.transform = ''; return; }
  const p = state.dur ? Math.min(1, state.t / state.dur) : 0;
  arm.style.transform = `rotate(${-25 + 40 * p}deg)`;
}
async function toggleLyrics() {
  lyrics.classList.toggle('open');
  btnLyrics.classList.toggle('on', lyrics.classList.contains('open'));
  if (lyrics.classList.contains('open')) await refreshLyricsView();
}
/// 收起歌词页（不刷新、不发请求）；导航跳转时调用
function closeLyrics() {
  if (!lyrics.classList.contains('open')) return;
  lyrics.classList.remove('open');
  btnLyrics.classList.remove('on');
}
/* ---- 在线曲歌词（LRCLIB 手动搜索） ---- */
let BILI_LY_SEARCH = []; // 搜索结果暂存（点击保存用索引引用，避免把 LRC 塞进 onclick）

/// 解析 LRC 文本为 { synced, lines:[{t,l,tr?}] }；无时间戳按纯文本处理。
/// 双语 LRC（同时间戳相邻双行）自动合并为 {t, l, tr}——与本地 .tr 渲染一致
function parseLrc(text) {
  const lines = [];
  let synced = false;
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^((?:\[[^\]]*\])+)(.*)$/);
    if (!m) continue;
    const content = m[2].trim();
    const tags = [...m[1].matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!tags.length) continue; // [ti:] [ar:] 等元信息
    for (const t of tags) {
      const sec = parseInt(t[1], 10) * 60 + parseFloat(t[2].replace(':', '.'));
      if (Number.isFinite(sec)) {
        lines.push({ t: sec, l: content });
        synced = true;
      }
    }
  }
  if (!lines.length) {
    const plain = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    return { synced: false, lines: plain.map(l => ({ t: 0, l })) };
  }
  lines.sort((a, b) => a.t - b.t);
  const merged = [];
  for (const ln of lines) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.t - ln.t) < 0.01 && last.tr == null && ln.l) {
      last.tr = ln.l;
    } else {
      merged.push(ln);
    }
  }
  return { synced, lines: merged };
}

/// 在线曲歌词搜索（两步式）：
/// 第一步：关键词输入弹窗（在线曲无元数据，需手动指定）
/// 第二步：与本地曲完全同款的「选择歌词来源」弹窗（loading → 候选 → 预览 → 确认应用）
function uiBiliLyricsSearch() {
  const b = state.biliNow || {};
  modal('搜索歌词',
    `<div style="display:flex;gap:8px">
       <input id="mLyQ" placeholder="歌名 / 歌手关键词" value="${esc(b.title || '')}"
         style="flex:1;padding:9px 12px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);font-size:12.5px;outline:none"
         onkeydown="if(event.key==='Enter')biliLyricsGo()">
       <button type="button" class="btn pri" onclick="biliLyricsGo()">搜索</button></div>`,
    `<span style="flex:1"></span><button type="button" class="btn" onclick="closeModal()">取消</button>`);
  // modal 是同步 innerHTML 渲染，元素立即可用——focus 同步执行。
  // （此前 setTimeout 60ms 的 focus+select 会在用户快速点击「搜索」时抢走
  //  按钮焦点、吞掉第一次 click——"要点 2 次才响应"的根因）
  const el = document.getElementById('mLyQ');
  if (el) { el.focus(); el.select(); }
}

/// 第二步：搜索并弹出结果弹窗（复用本地同款：渲染/预览/确认全共享，
/// 仅数据来源与保存目标不同——由 __lyrPick.mode 区分）
async function biliLyricsGo() {
  const q = document.getElementById('mLyQ')?.value.trim(); // 输入框最新值
  if (!q) { toast('请输入关键词', 'info'); return; } // 不静默：让点击必有反馈
  closeModal();
  const tid = state.biliNow?.tid;
  if (!tid) { toast('当前没有在线曲目在播', 'info'); return; }
  modal('选择歌词来源', `<div class="lyr-loading"><span class="spin"></span>正在搜索各渠道候选…（自定义源 + LRCLIB，约需数秒）</div>`, '<button class="btn" onclick="closeModal()">取消</button>', true);
  let r;
  try {
    r = await invoke('bili_lyrics_search', { keyword: q, baseUrl: trSrcUrl() || null });
  } catch (e) {
    closeModal();
    toast(String(e), 'err');
    return;
  }
  window.__lyrPick = { tid, mode: 'bili', sel: null, body: null };
  window.__lyrGroups = r.groups || [];
  renderLyricsPickerModal(`关键词：${esc(q)} · 点击预览，确认后应用`);
}

/// 翻译 LRC 按时间戳对齐插入主 LRC（同时间戳相邻双行，parseLrc 会合并为 {t,l,tr}）
function mergeTrLrc(lrc, trLrc) {
  if (!trLrc || !trLrc.trim()) return lrc;
  const trMap = new Map();
  for (const m of trLrc.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\](.*)/g)) {
    const t = parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.'));
    const txt = m[3].trim();
    if (txt) trMap.set(Math.round(t), txt);
  }
  if (!trMap.size) return lrc;
  return lrc.split(/\r?\n/).map(line => {
    const m = line.match(/^\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/);
    if (!m) return line;
    const t = Math.round(parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.')));
    const tr = trMap.get(t);
    return tr ? `${line}\n${m[0]}${tr}` : line;
  }).join('\n');
}

async function refreshLyricsView() {
  const isBili = state.src === 'bili' && state.biliNow?.tid;
  // ---- 数据源（唯一分叉点）：本地=库内歌词，在线=手动搜索保存的 LRC ----
  let doc, t = {};
  if (isBili) {
    const raw = await invoke('bili_lyrics_get', { tid: state.biliNow.tid }).catch(() => '');
    doc = raw && raw.trim() ? parseLrc(raw) : { synced: false, lines: [] };
    t = { title: state.biliNow.title, artist: `在线歌单${state.biliNow.upper ? ' · UP：' + state.biliNow.upper : ''}`, album: null, cover: null, _bili: true };
  } else {
    if (!state.curId) { lyLines.classList.add('empty-mode'); lyLines.innerHTML = '<div class="ly-empty"><div class="t">未在播放</div></div>'; return; }
    doc = await invoke('get_lyrics', { trackId: state.curId, t2s: t2sEnabled() });
    // 预览即同步列表"译"徽标（get_lyrics 命令已按真实判定写库，这里同步前端内存+DOM）
    syncTrBadge(state.curId, (doc.source || '').includes('双语'));
    t = trackById(state.curId) || state.curTrack || {};
  }
  state.lyric = doc;
  // ---- 以下渲染完全复用（本地/在线一致） ----
  lyTitle.textContent = t.title || '';
  lyArtist.textContent = [t.album && t.album !== '未命名专辑' ? t.album : null, t.artist].filter(Boolean).join(' · ');
  vinylCover.innerHTML = t._bili
    ? (state.biliNow.cover
        ? `<img src="${state.biliNow.cover}" referrerpolicy="no-referrer">`
        : `<div class="init" style="${cstyle(t.title || '?')}">${esc((t.title || '?')[0])}</div>`)
    : (t.cover
        ? `<img src="${convertFileSrc(t.cover)}">`
        : `<div class="init" style="${cstyle(t.album || t.title)}">${esc((t.album || t.title || '?')[0])}</div>`);
  // 旋转/唱针随播放状态
  lyrics.classList.toggle('playing', !!state.playing);
  lyBg.style.cssText = cstyle(t.album || t.title || 'Lyra') + ';position:absolute;right:-140px;top:-140px;width:520px;height:520px;border-radius:50%;filter:blur(130px);opacity:.35';
  // 有歌词、无翻译、已配置自定义翻译源 → 末尾提供获取入口（本地曲）
  if (!isBili && doc.lines.length && doc.lines.every(x => !x.tr) && trSrcUrl()) {
    lyLines.insertAdjacentHTML('beforeend',
      `<div class="ly-line" style="margin-top:30px"><button class="btn" onclick="fetchTranslation(${state.curId},this)">${UI.spark} 获取中文翻译（自定义源）</button></div>`);
  }
  // 偏移校准：synced 歌词显示（本地/在线一致；步进按钮第三个按音源分发）
  if (doc.synced && doc.lines.length) {
    renderLyOffBox();
  } else {
    lyOffBox.innerHTML = '';
  }
  lyLines.classList.toggle('empty-mode', !doc.lines.length);
  lyLastActive = -1;
  lyLines.innerHTML = doc.lines.length
    ? doc.lines.map((x, i) => `<div class="ly-line${doc.synced ? '' : ' active'}" id="ll${i}">${esc(x.l) || '&nbsp;'}${x.tr ? `<span class="tr">${esc(x.tr)}</span>` : ''}${doc.synced ? `<span class="ly-seek"><i>${fmt(x.t)}</i><button onclick="event.stopPropagation();seekLyLine(${i})" title="跳到此处播放"><svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg></button></span>` : ''}</div>`).join('')
    : `<div class="ly-empty"><div class="t">暂无歌词</div>
       <button class="btn" onclick="${isBili ? 'uiBiliLyricsSearch()' : `fetchOneLyrics(${state.curId},this).then(refreshLyricsView)`}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="margin-right:6px;flex:none"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>${isBili ? '搜索歌词' : '获取歌词'}</button></div>`;
  updateLyricHighlight(true);
}
/* 手动滚动状态：滚动后 3s 内不自动跟随，期间高亮行右侧显示时间+跳播按钮 */
let lyUserUntil = 0, lyUserTimer = null, lyAutoScrolling = false, lyLastActive = -1, lyPreviewRaf = 0;
function lyUserScroll() {
  if (!state.lyric || !state.lyric.synced || !state.lyric.lines.length) return;
  lyUserUntil = Date.now() + 3000;
  lyLines.classList.add('user-scrolling');
  // rAF 节流：滚动事件高频触发，合并到下一帧，避免行边界来回切换闪烁
  cancelAnimationFrame(lyPreviewRaf);
  lyPreviewRaf = requestAnimationFrame(lyPreview);
  clearTimeout(lyUserTimer);
  lyUserTimer = setTimeout(() => {
    lyLines.classList.remove('user-scrolling');
    lyUserUntil = 0;
    lyLastActive = -2;          // 强制视为变化：恢复播放行高亮并滚回
    updateLyricHighlight();
  }, 3000);
}
// 视口第 4 行的歌词作为预览高亮（右侧显示该行时间+跳播）
function lyPreview() {
  const first = lyLines.querySelector('.ly-line');
  if (!first) return;
  const y = lyLines.scrollTop + first.offsetHeight * 3.5;
  let c = 0;
  document.querySelectorAll('.ly-line').forEach((el, i) => { if (el.offsetTop + el.offsetHeight / 2 <= y) c = i; });
  document.querySelectorAll('.ly-line').forEach((el, i) => el.classList.toggle('active', i === c));
}
lyLines.addEventListener('wheel', lyUserScroll, {passive:true});
lyLines.addEventListener('scroll', () => { if (!lyAutoScrolling) lyUserScroll(); });
function seekLyLine(i) {
  const ln = state.lyric && state.lyric.lines[i];
  if (!ln) return;
  if (state.src === 'bili') {
    invoke('bili_seek', { ms: Math.round(ln.t * 1000) });
  } else {
    invoke('seek', { sec: ln.t });
  }
  lyUserUntil = 0;
  lyLines.classList.remove('user-scrolling');
  clearTimeout(lyUserTimer);
  lyLastActive = -2;
  updateLyricHighlight();
}
function updateLyricHighlight(init) {
  if (!state.lyric || !state.lyric.synced) return;
  // 手动浏览态：高亮归预览逻辑管，播放高亮不抢（3s 超时后强制恢复）
  if (lyLines.classList.contains('user-scrolling')) return;
  const off = lyOff();
  let c = 0;
  for (let i = 0; i < state.lyric.lines.length; i++) if (state.t - off >= state.lyric.lines[i].t) c = i;
  document.querySelectorAll('.ly-line').forEach((el, i) => el.classList.toggle('active', i === c));
  if (c !== lyLastActive) {
    lyLastActive = c;
    const act = document.getElementById('ll' + c);
    // 手动滚动 3s 内不跟随；且仅高亮行变化时滚动（3s 后等下一句才回去）
    if (act && (init || Date.now() >= lyUserUntil)) {
      lyAutoScrolling = true;
      // 高亮行固定在可视区第 4 行（约 1/4 处）：下方可见更多后续歌词
      const lineH = act.offsetHeight || 49;
      lyLines.scrollTop = act.offsetTop - lineH * 3;
      setTimeout(() => lyAutoScrolling = false, 700);
    }
  }
}

/* ================= 曲目详情 ================= */
function openTrackDetail() {
  // 在线曲也走歌词页（已有歌词功能）；视频入口保留在播放条视频按钮与行内「视频」
  if (state.src === 'bili') {
    toggleLyrics();
    return;
  }
  const t = trackById(state.curId) || state.curTrack;
  if (!t) return;
  const row = (k, v, src) => `<tr><td>${k}</td><td>${esc(v)}</td><td>${sbadge(src)}</td></tr>`;
  const f = (label, id, val, ph) => `<div class="field" style="margin-bottom:8px"><label style="font-size:12px;color:var(--tx2)">${label}</label>
    <input id="${id}" value="${esc(String(val ?? ''))}" placeholder="${ph}" style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--bg2);color:var(--tx0);outline:none"></div>`;
  modal('曲目详情 · 编辑',
    `${f('标题', 'edTitle', t.title, '标题')}
      ${f('艺人', 'edArtist', t.artist, '艺人')}
      ${f('专辑', 'edAlbum', t.album === '未命名专辑' ? '' : t.album, '专辑名')}
      <div style="display:flex;gap:10px">
        ${f('年份', 'edYear', t.year ?? '', '2001').replace('width:100%', 'flex:1')}
        ${f('Track', 'edTrack', t.track_no || '', '3').replace('width:100%', 'flex:1')}
      </div>
      <p class="muted" style="margin-top:6px;font-size:12px">来源：${sbadge(t.source)} · 留空/不改的字段保持原值</p>
      <p class="muted" style="margin-top:4px;font-size:11px">文件：${esc(t.file_path || '')}</p>`,
    `<button class="btn" onclick="metaSearch(${t.id})">元数据</button>
     <span style="flex:1"></span>
     <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--tx1);cursor:pointer;user-select:none" title="保存同时把修改写回音频文件标签">
       <input type="checkbox" id="edWriteback" ${localStorage.getItem('lyra.edWb') === '1' ? 'checked' : ''}
         onchange="localStorage.setItem('lyra.edWb', this.checked ? '1' : '0')" style="accent-color:var(--accent)">写回文件
     </label>
     <button class="btn pri" onclick="saveTrackFields(${t.id})">保存修改</button>
     <button class="btn" onclick="closeModal()">关闭</button>`, true);
}
// 在线元数据查询（规范 §1 三段式）
async function metaSearch(tid) {
  const t = trackById(tid) || {};
  modal('元数据查询 · ' + (t.title || ''), `<div class="lyr-loading"><span class="spin"></span>正在搜索：自定义源 / iTunes / Deezer…（约需数秒）</div>`,
    '<button class="btn" onclick="openTrackDetail()">返回</button>', true);
  let r;
  try { r = await invoke('meta_search', { trackId: tid, baseUrl: trSrcUrl() || null }); }
  catch (e) { toast(String(e), 'err'); openTrackDetail(); return; }
  window.__metaPick = { tid, sel: null, body: null };
  const groups = r.groups || [];
  const dur = (r.track || {}).duration || 0;
  let h = groups.map(g => {
    const items = g.items || [];
    const st = items.length ? `${items.length} 条` : (g.err ? '失败' : '无结果');
    // 失败原因直接展示（未配置 / 连接失败 / HTTP 码），避免用户猜"为什么没数据"
    const why = (!items.length && g.err) ? `<div class="muted" style="font-size:11px;margin:-2px 0 8px 12px">${esc(g.err)}</div>` : '';
    // 整组时长全不符：多为翻唱/Live 或本源未收录（下架），明确提示看其他源
    const allBad = items.length > 0 && items.every(x => x.dur_ok === false);
    const warn = allBad ? ' <span class="src-st bad">⚠ 全部时长不符（多为翻唱 / 本源未收录）</span>' : '';
    return `<div class="pack-src">${esc(g.src)} <span class="pg-cnt">${st}</span>${warn}</div>` + why +
      (items.length ? `<div class="cand-list">${items.map((x, i) => `
        <div class="cand-item cand-apply" id="mc-${i}" data-src="${esc(g.src)}" onclick="pickMeta(${i},'${esc(g.src)}',this)">
          <div class="ci-body">
            <div class="ci-main"><b>${esc(x.title)}</b> — ${esc(x.artist)}${x.album ? ' · ' + esc(x.album) : ''}</div>
            <div class="ci-sub">${x.duration ? fmt(x.duration) : ''}${x.dur_ok ? ' · <span class="src-st ok">时长匹配</span>' : ' · <span class="src-st bad">时长不符</span>'}${x.year ? ' · ' + x.year : ''}</div>
          </div>
          <button class="btn sm" onclick="applyMetaDirect(${i},'${esc(g.src)}',this,event)">应用</button>
        </div>`).join('')}</div>` : '');
  }).join('');
  h += `<p class="muted" style="font-size:11px;margin-top:8px">当前：${esc(t.title || '')} — ${esc(t.artist || '')}${dur ? ' · ' + fmt(dur) : ''} · 点击候选预览字段</p>`;
  h = `<div id="metaPreview" class="pack-text" style="min-height:40px;display:flex;align-items:center;justify-content:center;color:var(--tx2);font-size:12px">点击候选预览将应用的字段</div>` + h;
  window.__metaGroups = groups;
  modal('元数据查询 · ' + (t.title || ''), h,
    `<button class="btn" onclick="openTrackDetail()">返回</button>
     <button class="btn pri" id="metaApply" disabled onclick="applyMetaConfirm()">应用元数据</button>`, true);
}
function pickMeta(i, src, el) {
  const g = (window.__metaGroups || []).find(x => x.src === src);
  const item = g && g.items[i];
  if (!item) return;
  document.querySelectorAll('.cand-item').forEach(x => x.style.outline = '');
  if (el) el.style.outline = '2px solid var(--accent)';
  const pv = document.getElementById('metaPreview');
  const btn = document.getElementById('metaApply');
  if (btn) { btn.disabled = true; btn.textContent = '应用元数据'; }
  if (pv) pv.innerHTML = '<span class="spin"></span> 正在拉取字段…';
  const srcKey = src === 'iTunes' ? 'itunes' : src === 'Deezer' ? 'deezer' : 'custom';
  window.__metaPick.sel = { src: srcKey, item, srcLabel: src };
  // custom 需补拉年份/track；itunes/deezer 候选已含
  const p = srcKey === 'custom'
    ? invoke('meta_fetch_item', { src: srcKey, id: String(item.id), baseUrl: trSrcUrl() || null }).catch(() => item)
    : Promise.resolve({ ...item, track_no: null });
  p.then(v => {
    window.__metaPick.body = v;
    const t = trackById(window.__metaPick.tid) || {};
    const row = (k, nv, cur) => `<div class="mr-row ${nv && String(nv) !== String(cur ?? '') ? 'diff' : ''}"><span class="k">${k}</span><span class="v">${esc(String(nv ?? ''))}</span><span class="old">${nv && String(nv) !== String(cur ?? '') ? '原：' + esc(String(cur ?? '')) : ''}</span></div>`;
    if (pv) pv.innerHTML = row('标题', v.title, t.title) + row('艺人', v.artist, t.artist) + row('专辑', v.album, t.album) + row('年份', v.year, t.year) + (v.track_no ? row('Track', v.track_no, t.track_no) : '');
    if (btn) btn.disabled = false;
  }).catch(e => { if (pv) pv.innerHTML = `<span style="color:var(--err)">${esc(String(e))}</span>`; });
}
// 候选行一键应用：跳过预览直接拉字段并应用（与 applyMetaConfirm 同一应用逻辑）
async function applyMetaDirect(i, src, btn, ev) {
  ev.stopPropagation();
  const g = (window.__metaGroups || []).find(x => x.src === src);
  const item = g && g.items[i];
  const tid = window.__metaPick?.tid;
  if (!item || tid == null || btn.disabled) return;
  btn.disabled = true; const old = btn.textContent; btn.textContent = '应用中…';
  const srcKey = src === 'iTunes' ? 'itunes' : src === 'Deezer' ? 'deezer' : 'custom';
  const v = srcKey === 'custom'
    ? await invoke('meta_fetch_item', { src: srcKey, id: String(item.id), baseUrl: trSrcUrl() || null }).catch(() => item)
    : { ...item, track_no: null };
  const t = trackById(tid) || {};
  const fields = {};
  for (const k of ['title', 'artist', 'album']) {
    if (v[k] && v[k] !== t[k]) fields[k] = v[k];
  }
  if (v.year && parseInt(v.year) !== t.year) fields.year = parseInt(v.year);
  if (v.track_no && parseInt(v.track_no) !== t.track_no) fields.track_no = parseInt(v.track_no);
  if (!Object.keys(fields).length) { toast('字段与当前一致，无需应用', 'info'); btn.disabled = false; btn.textContent = old; return; }
  try {
    await invoke('update_track_fields', { trackId: tid, fields });
    closeModal();
    toast('元数据已应用（' + Object.keys(fields).join('、') + '）', 'ok');
    await refresh();
    lastNpId = null;
    syncBar();
    if (lyrics.classList.contains('open')) refreshLyricsView();
  } catch (e) {
    toast(String(e), 'err');
    btn.disabled = false; btn.textContent = old;
  }
}
async function applyMetaConfirm() {
  const pk = window.__metaPick;
  if (!pk || !pk.sel || !pk.body) return;
  const btn = document.getElementById('metaApply');
  if (btn) { btn.disabled = true; btn.textContent = '应用中…'; }
  const v = pk.body;
  const t = trackById(pk.tid) || {};
  const fields = {};
  for (const k of ['title', 'artist', 'album']) {
    if (v[k] && v[k] !== t[k]) fields[k] = v[k];
  }
  if (v.year && parseInt(v.year) !== t.year) fields.year = parseInt(v.year);
  if (v.track_no && parseInt(v.track_no) !== t.track_no) fields.track_no = parseInt(v.track_no);
  if (!Object.keys(fields).length) { closeModal(); toast('字段与当前一致，无需应用', 'info'); return; }
  try {
    await invoke('update_track_fields', { trackId: pk.tid, fields });
    closeModal();
    toast('元数据已应用（' + Object.keys(fields).join('、') + '）', 'ok');
    await refresh();
    // 播放器信息刷新：底栏只按曲目 id 变化重绘，同曲改字段需强制重绘；歌词页开着同步刷新
    lastNpId = null;
    syncBar();
    if (lyrics.classList.contains('open')) refreshLyricsView();
  } catch (e) {
    toast(String(e), 'err');
    if (btn) { btn.disabled = false; btn.textContent = '应用元数据'; }
  }
}
async function saveTrackFields(tid) {
  const fields = {};
  const t = trackById(tid) || {};
  const cur = { title: t.title, artist: t.artist, album: t.album, year: t.year, track_no: t.track_no };
  const get = id => document.getElementById(id)?.value.trim();
  const v = { title: get('edTitle'), artist: get('edArtist'), album: get('edAlbum'), year: get('edYear'), track_no: get('edTrack') };
  for (const k of ['title', 'artist', 'album']) {
    if (v[k] && v[k] !== cur[k]) fields[k] = v[k];
  }
  if (v.year && parseInt(v.year) !== cur.year) fields.year = parseInt(v.year);
  if (v.track_no && parseInt(v.track_no) !== cur.track_no) fields.track_no = parseInt(v.track_no);
  if (!Object.keys(fields).length) { closeModal(); return toast('没有修改', 'info'); }
  try { await invoke('update_track_fields', { trackId: tid, fields }); }
  catch (e) { return toast(String(e), 'err'); }
  closeModal();
  // 勾选「写回文件」→ 保存同时固化到音频文件标签
  let wbOk = null;
  if (document.getElementById('edWriteback')?.checked) {
    try { await invoke('writeback_track', { trackId: tid }); wbOk = true; }
    catch { wbOk = false; }
  }
  toast('已保存（来源标记：手动）' + (wbOk === true ? '，已写回文件' : wbOk === false ? '（写回文件失败，检查文件权限）' : ''), wbOk === false ? 'info' : 'ok');
  await refresh();
  // 播放器信息刷新：底栏只按曲目 id 变化重绘，同曲改标题需强制重绘；歌词页开着同步刷新
  lastNpId = null;
  syncBar();
  if (lyrics.classList.contains('open')) refreshLyricsView();
}

/* ================= 通用组件 ================= */
// 弹窗双模式：foot 为空 → A 式（右上角圆形 × 关闭，无底栏）；foot 非空 → B 式（底部固定按钮行，不随内容滚动）
// title 可为空（空则不渲染标题行）
function modal(title, body, foot, wide) {
  const hasFoot = !!foot && foot.trim() !== '';
  const closeBtn = hasFoot ? '' :
    `<button class="m-close" onclick="closeModal()" title="关闭"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>`;
  const head = (title || closeBtn) ? `<div class="mh">${title ? `<h3>${title}</h3>` : '<span style="flex:1"></span>'}${closeBtn}</div>` : '';
  modalRoot.innerHTML = `<div class="modal${wide ? ' wide' : ''}${hasFoot ? ' has-foot' : ''}">${head}<div class="mb">${body}</div>${hasFoot ? `<div class="mf">${foot}</div>` : ''}</div>`;
  modalRoot.classList.add('open');
}
function closeModal() {
  // 冲刷 EQ/音调防抖：弹窗关闭前确保最后一次调整已提交（否则丢失）
  if (eqTimer) {
    clearTimeout(eqTimer); eqTimer = null;
    eqCommit().catch?.(e => toast(String(e), 'err'));
  }
  modalRoot.classList.remove('open');
}
function closeMenu() { menuRoot.style.display = 'none'; }
document.addEventListener('click', e => { if (menuRoot.style.display === 'block' && !menuRoot.contains(e.target)) closeMenu(); }, true);
async function copyText(s) {
  try { await navigator.clipboard.writeText(s); return true; }
  catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = 0;
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch { return false; }
  }
}
/* ================= 版本更新（GitHub Release 检测 + 应用内下载安装） ================= */
const openExternal = url => invoke('open_external', { url });
let updChecking = false;
let updInstalling = false;
let updLastUrl = '';
async function checkUpdate(manual, btn) {
  if (updChecking) return;
  updChecking = true;
  const row = document.getElementById('updResult');
  const setRow = html => { if (row) row.innerHTML = html; };
  if (btn) { btn.disabled = true; btn.dataset.old = btn.textContent; btn.textContent = '检查中…'; }
  if (manual) setRow('<span class="muted">正在检查更新…</span>');
  try {
    const r = await invoke('check_update');
    if (r.has_update) {
      const v = 'v' + r.latest;
      updLastUrl = r.url || '';
      if (manual) setRow(`<span style="color:var(--ok)">发现新版本 ${esc(v)}（当前 v${esc(r.current)}）</span> <button class="btn sm" onclick="installUpdate(this)">下载并安装</button> <button class="btn sm" onclick="openExternal('${r.url}')">发布页</button>`);
      // 静默发现新版：toast 提示 +「查看」跳转发布页（sticky 常驻，✕ 可关闭）
      else toast(`发现新版本 ${v}`, 'info', { sticky: true, action: { label: '查看', fn: () => openExternal(r.url) } });
    } else if (manual) setRow(`<span class="muted">已是最新版本（v${esc(r.current)}）</span>`);
  } catch (e) {
    // 手动：友好报错；静默：完全吞掉（离线等场景不打扰）
    if (manual) setRow(`<span class="muted">检查失败：${esc(String(e))}</span>`);
  }
  // 无论成败都记录本次检查时间（24h 节流，含失败——离线时不反复请求）
  localStorage.setItem('lyra.updateCheck', String(Date.now()));
  if (btn) { btn.disabled = false; btn.textContent = btn.dataset.old || '检查更新'; }
  updChecking = false;
}

/* 应用内更新：经 tauri-plugin-updater 下载 latest.json 指向的包 → minisign 验签 → 安装 → 重启。
   进度由后端 update-progress 事件推送；Windows 安装器会自行接管并退出进程。 */
async function installUpdate(btn) {
  if (updInstalling) return;
  updInstalling = true;
  const row = document.getElementById('updResult');
  const setRow = html => { if (row) row.innerHTML = html; };
  if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
  setRow('<span class="muted">准备下载更新…</span>');
  let unlisten = null;
  try {
    unlisten = await listen('update-progress', e => {
      const { downloaded = 0, total = 0 } = e.payload || {};
      const pct = total ? Math.min(100, Math.round(downloaded * 100 / total)) : null;
      const size = (downloaded / 1048576).toFixed(1) + ' MB';
      setRow(`<span class="muted">正在下载更新 ${pct != null ? pct + '%' : size}…</span>`);
    });
    const v = await invoke('install_update');
    setRow(`<span style="color:var(--ok)">已安装 v${esc(v)}，正在重启…</span>`);
    setTimeout(() => invoke('restart_app'), 800);
  } catch (e) {
    setRow(`<span class="muted">自动更新失败：${esc(String(e))}</span>
      <button class="btn sm" onclick="installUpdate(this)">重试</button>
      ${updLastUrl ? `<button class="btn sm" onclick="openExternal('${updLastUrl}')">手动下载</button>` : ''}`);
    if (btn) { btn.disabled = false; btn.textContent = '下载并安装'; }
  } finally {
    if (unlisten) unlisten();
    updInstalling = false;
  }
}

function toast(msg, type, opts = {}) {
  const t = document.createElement('div');
  t.className = 'toast ' + (type || '');
  const txt = document.createElement('span');
  txt.textContent = (type === 'ok' ? '✓ ' : type === 'err' ? '✕ ' : 'ℹ ') + msg;
  t.appendChild(txt);
  if (opts.copy) {
    const cp = document.createElement('button');
    cp.className = 'toast-btn';
    cp.textContent = '复制';
    cp.onclick = async () => {
      const ok = await copyText(msg);
      cp.textContent = ok ? '已复制' : '复制失败';
      setTimeout(() => (cp.textContent = '复制'), 1500);
    };
    t.appendChild(cp);
  }
  if (opts.action) {
    // 附加操作按钮（如「查看」跳转）：点击执行后移除提示条
    const ab = document.createElement('button');
    ab.className = 'toast-btn';
    ab.textContent = opts.action.label;
    ab.onclick = () => { opts.action.fn(); t.remove(); };
    t.appendChild(ab);
  }
  if (opts.sticky) {
    const x = document.createElement('button');
    x.className = 'toast-btn';
    x.textContent = '✕';
    x.title = '关闭';
    x.onclick = () => t.remove();
    t.appendChild(x);
  }
  toastRoot.appendChild(t);
  if (!opts.sticky) {
    setTimeout(() => { t.style.transition = '.3s'; t.style.opacity = 0; t.style.transform = 'translateX(30px)'; setTimeout(() => t.remove(), 320); }, 3400);
  }
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && sel.ids.size) { selClear(); return; }
  if (e.code === 'Space' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); invoke('toggle_play'); }
});

/* ================= 扫描 ================= */
async function doScan(btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await invoke('pick_and_scan');
    toast(`扫描完成：处理 ${r.scanned} · 更新 ${r.changed} · 移除 ${r.removed}`, 'ok');
    await refresh();
  } catch (e) {
    if (String(e) !== '未选择目录') toast(String(e), 'err');
  }
  if (btn) btn.disabled = false;
  loadScanRoots();
}
async function doRemoveRoot(path, btn) {
  btn.disabled = true;
  try { await invoke('remove_scan_root', { path }); } catch (e) { toast(String(e), 'err'); btn.disabled = false; return; }
  toast('已移除（目录内曲目保留，不再自动监听）', 'ok');
  loadScanRoots();
  if (state.view === 'settings') render();
}

/* ================= 启动 ================= */
(async function boot() {
  // JS 运行时错误可见化：任何异常弹 toast，避免静默失败
  window.addEventListener('error', e => toast('JS 错误: ' + e.message, 'err'));
  window.addEventListener('unhandledrejection', e => toast('异步错误: ' + (e.reason && e.reason.message || e.reason), 'err'));

  try {
    await listen('scan-progress', e => {
      const { done, total } = e.payload;
      // 侧栏进度条已移除，扫描进度静默（完成时 scan-done 事件有 toast）
    });
    await listen('playback-position', e => {
      // 睡眠定时到点 → 按当前活动源暂停（须在音源过滤之前——否则 B 站/视频
      // 播放时下面 return 导致定时器永不触发）
      if (sleepAt && Date.now() >= sleepAt) {
        sleepAt = 0; btnSleep.classList.remove('on');
        if (state.src === 'bili') {
          invoke('bili_pause').catch(() => {});
          const mv = document.getElementById('mseVideo');
          if (videoOverlay.style.display !== 'none' && mv && !mv.paused) mv.pause();
        } else {
          invoke('toggle_play');
        }
        toast('睡眠定时到了，已暂停播放 🌙', 'info');
      }
      // 双管线互斥：本地 ticker 恒发事件（暂停也发），B 站播放时必须忽略，
      // 否则两路事件交替改写 state.t/dur → 时间轴来回跳变闪烁
      if (state.src !== 'local') return;
      // MV 视频开着时播放条由视频事件驱动（本地已暂停，事件会拿冻结位置覆盖视频进度）
      if (videoOverlay.style.display !== 'none' && mseVideo.style.display !== 'none') return;
      const p = e.payload;
      state.playing = p.playing; state.t = p.position; state.dur = p.duration;
      state.shuffle = p.shuffle; state.queueIndex = p.queue_index;
      // A-B 循环：越出 B 点即回 A（500ms 事件粒度内）
      if (abLoop.b != null && state.playing && state.t >= abLoop.b) {
        invoke('seek', { sec: abLoop.a });
      }
      if (typeof p.repeat === 'number' && p.repeat !== state.repeat) { state.repeat = p.repeat; syncRepeatBtn(); }
      if (p.track) {
        state.curTrack = p.track;
        if (p.track.id !== state.curId) { state.curId = p.track.id; resetAbLoop(); } // 切歌清除
      }
      // 音量图标/气泡与真实音量同步（会话恢复时 UI 默认值的问题；差异判断避免打断拖动）
      if (typeof p.volume === 'number' && Math.abs(p.volume - (state.volShown ?? -1)) > 0.01) {
        state.volShown = p.volume; state.volume = p.volume;
        updateVolIcon(p.volume);
        const s = document.getElementById('volSlider');
        if (s) { s.value = Math.round(p.volume * 100); }
        const lab = document.getElementById('volVal');
        if (lab) lab.textContent = Math.round(p.volume * 100);
      }
      syncBar();
      if (lyrics.classList.contains('open')) {
        lyrics.classList.toggle('playing', !!p.playing);
        updateLyricHighlight();
      }
    });
  } catch (e) {
    // 失败：常驻不消失 + 可复制（便于报障），手动 ✕ 关闭
    toast('事件监听注册失败（时间轴/歌词将不可用）: ' + e, 'err', { sticky: true, copy: true });
  }
  // 视频覆盖层：Esc 关闭（音乐从暂停点继续）
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeVideo(); });
  // 官方视频窗口跟随主窗口尺寸变化（防抖：拖动窗口边时 resize 事件极密集，
  // 每次都会跨进程设置窗口位置尺寸）
  let boundsTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(syncBiliVideoBounds, 180);
  });
  // 视频独立音量记忆：用户在视频控件上的调节跨视频保持（不再被播放器音量覆盖）
  document.getElementById('mseVideo')?.addEventListener('volumechange', () => {
    MSE_VIDEO_VOL = document.getElementById('mseVideo').volume;
  });
  // 视频开着时播放条整体反映视频（播放态/进度/时长），播放/暂停/拖动控制视频
  {
    const mv = document.getElementById('mseVideo');
    const videoActive = () => videoOverlay.style.display !== 'none' && mseVideo.style.display !== 'none';
    mv?.addEventListener('play', () => { if (videoActive()) { state.playing = true; syncBar(); } });
    mv?.addEventListener('pause', () => { if (videoActive()) { state.playing = false; syncBar(); } });
    mv?.addEventListener('timeupdate', () => { if (videoActive()) { state.t = mv.currentTime; syncBar(); } });
    mv?.addEventListener('durationchange', () => { if (videoActive()) { state.dur = mv.duration || 0; syncBar(); } });
  }
  PROVIDERS = await invoke('get_providers');
  // 页面 reload / 重启后的音源对齐：B 站管线若仍有当前曲（恢复态或仍在播），
  // 前端 activeSource 切到 bili 并拉取歌单详情填充播放条，避免"声音是 B 站、显示是本地"
  try {
    const bs = await invoke('bili_get_state');
    if (bs.tid >= 0 && bs.queueLen > 0) {
      state.src = 'bili';
      state.biliPid = bs.pid;
      state.playing = bs.playing;
      state.t = bs.positionMs / 1000;
      state.dur = bs.durationMs / 1000;
      if (bs.pid > 0) {
        BILI_DETAIL = await invoke('bili_playlist_detail', { pid: bs.pid }).catch(() => null);
        const t = BILI_DETAIL?.tracks?.find(x => x.id === bs.tid);
        state.biliNow = t
          ? { tid: bs.tid, title: t.title, cover: t.cover, upper: t.upper, bvid: t.bvid }
          : { tid: bs.tid, title: '在线曲目', cover: null, upper: null, bvid: null };
      }
      syncBar();
      syncVideoBtn();
    }
  } catch { /* 命令不存在或无状态时静默 */ }
  await refresh();
  await loadEnrich();
  await loadScanRoots();
  loadMvEnabled(); // MV 功能开关（首帧前赋值，false 时首绘即无 MV 按钮）
  loadFade();
  loadEq();
  loadSpeed();
  loadBgPlay();
  applyFeatBtns(); // 播放条功能开关（默认关闭：倍速/睡眠/A-B 不占位）
  loadCrossfade();
  loadRg();
  // 启动 3s 后静默检查更新（避开首屏加载；24h 节流，失败不重复请求）
  setTimeout(() => {
    const last = +(localStorage.getItem('lyra.updateCheck') || 0);
    if (Date.now() - last > 864e5) checkUpdate(false);
  }, 3000);
  async function loadRg() { try { RG_MODE = await invoke('get_rg_mode'); } catch (e) { } }
  listen('scan-done', async e => {
    const { changed, removed, auto } = e.payload;
    if (auto) {
      toast(`检测到文件变动：更新 ${changed} · 移除 ${removed}，曲库已自动刷新`, 'ok');
      await refresh();
    }
  });
  // 曲库数据静默刷新（has_tr 回填完成等场景；不弹 toast）
  listen('library-changed', () => { refresh(); });
  /* ---- 在线歌单（B站）事件 ---- */
  listen('bili-state', e => {
    if (state.src !== 'bili') return; // 互斥：仅活动音源驱动播放条
    // MSE 视频开着时播放条由视频事件驱动（音乐已静音，其状态不覆盖视频显示）
    if (videoOverlay.style.display !== 'none' && mseVideo.style.display !== 'none') return;
    const p = e.payload;
    // 停止态（队列清空/退出播放）：清当前曲信息并隐藏视频按钮
    if (p.tid < 0 && state.biliNow) {
      state.biliNow = null;
      lastNpId = null;
      syncVideoBtn();
      return;
    }
    state.playing = p.playing;
    state.t = p.positionMs / 1000;
    state.dur = p.durationMs / 1000;
    syncBar();
    // 歌词页开着时随进度高亮/滚动（与本地 playback-position 一致）
    if (lyrics.classList.contains('open')) {
      lyrics.classList.toggle('playing', !!p.playing);
      updateLyricHighlight();
    }
  });
  // 加载即时反馈：切歌/自动推进构造期间（未命中预载时 1-2s 网络）
  // 立即更新播放条目标曲并标 loading——消除"点了没反应"的卡感
  listen('bili-track-loading', e => {
    const { tid, title } = e.payload;
    state.biliNow = { tid, title: title || '加载中…', cover: state.biliNow?.cover || null, upper: state.biliNow?.upper || null, bvid: null, loading: true, pid: state.biliNow?.pid };
    lastNpId = null;
    syncBar();
  });
  listen('bili-track-loaded', e => {
    const { tid } = e.payload;
    // 标题/封面从当前详情缓存取（详情页打开时），兜底用事件内标题
    const found = BILI_DETAIL?.tracks?.find(x => x.id === tid);
    if (e.payload.mvTrack) {
      // 本地曲 MV：播放条按本地曲信息渲染（coverLocal=本地封面路径走 convertFileSrc），
      // B 站视频标题存 mvTitle 供徽标悬浮提示
      const m = e.payload.mvTrack;
      state.biliNow = {
        tid, title: m.title, upper: m.artist, cover: null, coverLocal: m.cover,
        album: m.album, albumKey: m.albumKey, mvTitle: e.payload.title,
        bvid: e.payload.bvid || null, page: 1, pid: -1, mv: true,
      };
    } else {
      state.biliNow = found
        ? { tid, title: found.title, cover: found.cover, upper: found.upper, bvid: found.bvid, page: found.page, pid: e.payload.pid ?? state.biliNow?.pid }
        : { tid, title: e.payload.title || '在线曲目', cover: null, upper: null, bvid: e.payload.bvid || null, page: 1, pid: e.payload.pid ?? state.biliNow?.pid };
    }
    if (state.biliNow?.cover) warmBiliCovers([state.biliNow.cover]);
    lastNpId = null; // 强制重绘播放条
    syncVideoBtn();
    // 歌词页开着：切歌立即刷新为新曲歌词（与本地曲切歌行为一致）
    if (lyrics.classList.contains('open')) refreshLyricsView();
    // 视频模式下的切歌联动：MSE 跟随换视频（重装载）；新曲加载后立即静音
    // （防叠音，同时兜底 openVideo 时"加载中的 Pause 被 Play 覆盖"的竞态），
    // 关闭视频后从这首继续播（用户切歌 = 想看/听这首）
    if (videoOverlay.style.display !== 'none') {
      const nTid = state.biliNow?.tid;
      // 去重：从行点「视频」时 openVideo 已启动装载（或已在播这首），
      // loaded 联动再调一次会造成双份 MSE 拉流/闪帧
      const busy = (MSE && MSE.tid === nTid) || MSE_OPENING_TID === nTid;
      if (state.biliNow?.bvid && nTid && !busy) {
        MSE_BVID_CACHE = state.biliNow.bvid;
        openVideo(state.biliNow.bvid, nTid);
      }
      invoke('bili_pause').catch(() => {});
    }
    if (state.view === 'online') loadOnlineView(); // 刷新行高亮
  });
  listen('bili-track-error', e => {
    const { message } = e.payload;
    if (state.src === 'bili') toast(`在线曲目跳过：${message}`, 'info');
  });
  listen('bili-import-progress', e => {
    const { done, total } = e.payload;
    // 正在看该歌单：节流重载列表，曲目边导入边出现（不必等全部完成）
    if (state.view === 'online' && done % 20 === 0) loadOnlineView();
  });
  listen('bili-import-done', async e => {
    const { added, skipped, error } = e.payload;
    if (error) toast(`合集导入失败：${error}`, 'err');
    else toast(`合集导入完成：新增 ${added} 首${skipped ? ` · 跳过 ${skipped} 首（已在歌单）` : ''}`, 'ok');
    // 必须先等 refresh 重绘完成再拉详情：refresh 内部的 render 会重建 DOM，
    // 若与其并发，已加载的曲目/封面会被覆盖回「加载中」
    await refresh();
    if (state.view === 'online') loadOnlineView();
  });
  listen('bili-login-ok', e => {
    toast('登录成功：SESSDATA 已保存，视频画质与音乐音质均已解锁', 'ok');
    // 设置页可见时刷新（显示已保存状态）
    if (state.view === 'settings') loadBiliHires();
  });
  listen('bili-sync-result', async e => {
    const { added, error, auto } = e.payload;
    if (error) toast(`同步失败：${error}`, 'err');
    else if (added > 0) toast(`追更 ${added} 首`, 'ok');
    else if (!auto) toast('是最新', 'info'); // 自动轮询无更新保持静默
    await refresh();
    if (state.view === 'online') loadOnlineView();
  });
  // 缓存完成：更新详情缓存标记并局部重绘（进度事件量大不做 UI，下载快）
  listen('bili-cache-progress', e => {
    const { tid, received, total } = e.payload;
    updateCacheBtn(tid, received, total);
  });
  listen('bili-cache-done', e => {
    const { tid, error } = e.payload;
    const t = BILI_DETAIL?.tracks?.find(x => x.id === tid);
    if (t) {
      t.cached = !error;
      if (e.payload.quality) t.cache_quality = e.payload.quality; // 新缓存档位（已缓存原样返回不覆盖）
    }
    if (state.view === 'online') loadOnlineView();
    if (error) {
      toast(`缓存失败：${error}`, 'err');
      // 列表未重绘时也把按钮恢复为可重试状态
      const btn = document.querySelector(`.bili-cache-btn[data-tid="${tid}"]`);
      if (btn) { btn.disabled = false; btn.innerHTML = BICO.download; }
    }
  });
  listen('enrich-progress', e => {
    const { done, total, title } = e.payload;
    enrichProg.textContent = total ? `匹配中 ${done}/${total}${title ? ' · ' + title : ''}（1 req/s 限流）` : '';
  });
  try { state.shuffleMode = ((await invoke('get_config')).shuffle_mode ?? 0) > 0 ? 1 : 0; } catch {}
  try { state.keys = (await invoke('get_keys')) || {}; } catch {}
  try { const v = await window.__TAURI__.app.getVersion(); if (v) state.version = v; } catch {}
  try { state.artistImgs = await invoke('artist_cached_imgs'); } catch {}
  syncShuffleBtn(state.shuffleMode);
  if (state.view === 'playlist') loadPlaylistView();
  syncBar();
  renderQueueList();
})();
