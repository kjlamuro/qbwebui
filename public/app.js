/* ══════════════════════════════════════════════════════════
   qBWebUI · 前端逻辑
   ══════════════════════════════════════════════════════════ */

/* ?v= 与 index.html / sw.js 的版本号保持一致：URL 变了才会绕过 iOS PWA 的旧缓存 */
// 注意：翻译函数故意导入成 tr，不是 t —— 代码里 t 是「种子对象」的惯用局部变量名
// （createRow(t) / updateRow(el, t) / renderDetail 里的 const t = state.map.get(hash)），
// 若叫 t 会被这些局部变量遮蔽，点到详情面板就 TypeError: t is not a function。
import { t as tr, getLang, setLang, onLangChange, localeTag, applyDom, bootI18n } from './i18n.js?v=20261204sched';

/* 先把静态文案铺成目标语言，再往下跑业务逻辑 —— head 里的内联脚本已经把 body 藏住了，
   这一步在同一次任务里完成，所以不会看到中文闪一下再变英文。 */
bootI18n();

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const isMobile = () => window.matchMedia('(max-width: 900px)').matches;
/* 软键盘设备：这类设备上任何隐式 focus 都会把键盘顶出来，只有用户主动点编辑框才该弹 */
const hasSoftKeyboard = () => isMobile() || window.matchMedia('(hover: none) and (pointer: coarse)').matches;

const LS = {
  theme: 'qb.theme',
  interval: 'qb.interval',
  creds: 'qb.creds',
  thumbs: 'qb.thumbs',
  kinds: 'qb.kinds',
  listTitle: 'qb.listTitle',
  addMode: 'qb.addMode',
  sidebar: 'qb.sidebar',
};

const config = { target: '' };

/* ── 状态 ─────────────────────────────────────────────── */
const state = {
  list: [],
  map: new Map(),
  filter: 'all',
  category: '',
  tag: '',
  q: '',
  sort: { key: 'added_on', dir: -1 },
  selected: new Set(),
  server: {},
  rid: 0,
  detailHash: null,
  detailData: null,
  detailTab: 'files',
  fileEdit: false, // 文件列表的勾选默认锁着，点「修改下载列表」才解锁
  categories: {},
  tags: [],
  pollMs: Number(localStorage.getItem(LS.interval) ?? 2000),
  connected: false,
  firstLoad: true,
  limit: 150,        // 增量渲染：当前最多渲染多少行，滚到底再追加
  visibleTotal: 0,   // 当前筛选条件下的总条数（含还没渲染的）
  prefs: null,
  loggedIn: false,
  pending: new Map(), // 乐观状态覆盖，避免轮询回弹造成的闪烁
  /* 预约下载：hash -> { startAt, name }，内容以服务端 data/schedule.json 为准，这里只是镜像 */
  schedules: new Map(),
  schedulesAt: 0,
  /* 封面：自定义图 > 目录自动图 > 类型图标 */
  coverOn: localStorage.getItem('qb.thumbs') !== '0',
  coverV: new Map(),    // hash -> 版本号，用于刷新图片缓存
  coverMode: new Map(), // hash -> custom | tvdb | auto | icon
  coverFlag: new Map(), // hash -> 1 有封面 / 0 明确没有（后端只读缓存给的结论，缺省=还没问过）
  coverAsked: new Set(), // 已经问过「有没有封面」的 hash
  coverKind: new Map(), // hash -> video | audio | image | book | archive | other（后端按文件权重判定）
  kindAsked: new Set(), // 已经问过后端的 hash
  kindAt: 0,
  /* TheTVDB 刮削：是否可用由服务端决定（密钥在服务端，页面不持有） */
  tvdb: { enabled: false, configured: false, auto: 'off', lang: 'zho' },
  /* 列表标题：off = 原始文件名；media = 媒体名为主；original = 原始名为主（媒体名做副标题） */
  listTitleMode: localStorage.getItem('qb.listTitle') || 'off',
  mediaTitles: new Map(), // hash -> { name, year, type }（刮削到的媒体数据）
};

/* ── 格式化 ───────────────────────────────────────────── */
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

function fmtBytes(n, digits) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (n === 0) return '0 B';
  let i = 0;
  let v = Math.abs(n);
  while (v >= 1024 && i < UNITS.length - 1) { v /= 1024; i++; }
  const d = digits ?? (v >= 100 ? 0 : v >= 10 ? 1 : 2);
  return `${v.toFixed(d)} ${UNITS[i]}`;
}

const fmtSpeed = (n) => (n > 0 ? `${fmtBytes(n)}/s` : '—');

function fmtEta(sec) {
  if (sec === null || sec === undefined || sec < 0 || sec >= 8640000) return '∞';
  if (sec < 60) return `${sec}s`;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (getLang() === 'en') {
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }
  if (d > 0) return `${d}天${h}时`;
  if (h > 0) return `${h}时${m}分`;
  return `${m}分`;
}

function fmtDate(ts) {
  if (!ts || ts <= 0) return '—';
  const d = new Date(ts * 1000);
  const p = (x) => String(x).padStart(2, '0');
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return `${sameYear ? '' : d.getFullYear() + '-'}${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtDuration(sec) {
  if (!sec || sec <= 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (getLang() === 'en') {
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

const pct = (v) => `${(Math.min(1, Math.max(0, v)) * 100).toFixed(1)}%`;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 作品名：中文用书名号，英文用弯引号（英文界面里《》很突兀） */
const titled = (s) => (!s ? '' : getLang() === 'en' ? `“${s}”` : `《${s}》`);

/* ── 种子状态映射 ─────────────────────────────────────── */
const STATE_MAP = {
  downloading: { key: 'dl', label: '下载中' },
  forcedDL: { key: 'dl', label: '下载中' },
  metaDL: { key: 'dl', label: '获取元数据' },
  allocating: { key: 'dl', label: '分配空间' },
  stalledDL: { key: 'stall', label: '等待中' },
  queuedDL: { key: 'queue', label: '排队中' },
  pausedDL: { key: 'pause', label: '已暂停' },
  stoppedDL: { key: 'pause', label: '已暂停' },
  uploading: { key: 'seed', label: '做种中' },
  forcedUP: { key: 'seed', label: '做种中' },
  stalledUP: { key: 'stall', label: '做种等待' },
  queuedUP: { key: 'queue', label: '排队中' },
  pausedUP: { key: 'pause', label: '已暂停' },
  stoppedUP: { key: 'pause', label: '已完成' },
  checkingUP: { key: 'check', label: '校验中' },
  checkingDL: { key: 'check', label: '校验中' },
  checkingResumeData: { key: 'check', label: '恢复中' },
  moving: { key: 'check', label: '移动中' },
  missingFiles: { key: 'err', label: '文件缺失' },
  error: { key: 'err', label: '错误' },
  unknown: { key: 'stall', label: '未知' },
};

const statusOf = (x) => {
  const s = STATE_MAP[x.state] || { key: 'stall', label: x.state || '未知' };
  return { key: s.key, label: tr(s.label) };
};
const isPaused = (t) => /paused|stopped/i.test(t.state);
/** 明确处于运行态（下载 / 做种 / 排队 / 强制 / metaDL / stalled），和 lib/schedule.mjs 的口径一致 */
const isRunningState = (t) => /^(downloading|uploading|queued|forced|stalled|metaDL)/i.test(t.state || '');
const isComplete = (t) => t.progress >= 0.9999;

const FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'downloading', label: '下载中' },
  { id: 'seeding', label: '做种中' },
  { id: 'completed', label: '已完成' },
  { id: 'paused', label: '已暂停' },
  { id: 'error', label: '错误' },
];

function matchFilter(t, f) {
  switch (f) {
    case 'downloading': return !isPaused(t) && !isComplete(t);
    case 'seeding': return !isPaused(t) && isComplete(t) && statusOf(t).key === 'seed';
    case 'completed': return isComplete(t);
    case 'paused': return isPaused(t);
    case 'error': return statusOf(t).key === 'err';
    default: return true;
  }
}

/* ── API ──────────────────────────────────────────────── */
async function api(path, opts = {}) {
  const res = await fetch(`/api/v2${path}`, { credentials: 'same-origin', ...opts });
  if (res.status === 401) {
    onUnauthorized();
    const err = new Error('unauthorized');
    err.unauthorized = true;
    throw err;
  }
  const text = await res.text();
  if (!res.ok) {
    // 把状态码和原始 body 带出来：/torrents/add 在 qBittorrent 5.2 里「全部失败」是
    // HTTP 409 + 纯文本 "Conflict"，单看 message 没法判断，调用方要自己解析。
    const err = new Error(text.trim() || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return text;
}

async function apiJson(path, opts) {
  const text = await api(path, opts);
  try { return JSON.parse(text); } catch { return text; }
}

/** 本服务自己的端点（/__*），不经过 qBittorrent 代理，所以不能走 api() */
async function localJson(path) {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const post = (path, data) => {
  const body = data instanceof FormData ? data : new URLSearchParams(data || {});
  return api(path, { method: 'POST', body });
};

const torrentsAction = (action, hashes, extra = {}) =>
  post(`/torrents/${action}`, { hashes: hashes.join('|'), ...extra });

/* ── /torrents/add 的返回解析 ──────────────────────────────
   qBittorrent 5.2（WebAPI 2.14+）换了响应格式：
     · 成功：200 + JSON {success_count, failure_count, pending_count, added_torrent_ids}
     · 需要异步拉元数据（比如 http 链接）：202 + 同样的 JSON，pending_count > 0
     · 全部失败（种子已在列表里等）：409 + 纯文本 "Conflict"
   旧版（≤ 5.1）是 200 + 纯文本 "Ok." / "Fails."（失败也是 200）。
   所以不能再用 /fail/i 直接匹配 body —— 成功 JSON 里的 failure_count 字段名就会命中，
   种子明明加进去了却提示「qBittorrent 拒绝了该种子」。这里统一归一化。 */
function parseAddSummary(text) {
  if (!text.startsWith('{')) return null;
  let r;
  try { r = JSON.parse(text); } catch { return null; }
  if (!r || typeof r !== 'object') return null;
  if (!('success_count' in r) && !('failure_count' in r) && !('pending_count' in r) && !('added_torrent_ids' in r)) return null;
  const success = Number(r.success_count) || 0;
  const pending = Number(r.pending_count) || 0;
  const failure = Number(r.failure_count) || 0;
  // 只要有一个真的进了队列（或者正在异步拉元数据）就不算失败，部分失败另外提示
  return { ok: success + pending > 0, success, pending, failure, message: '' };
}

function parseAddResult(body, status = 200) {
  const text = String(body ?? '').trim();

  const summary = parseAddSummary(text);
  if (summary) return summary;

  // 非摘要 body：2xx 空 body 当成功（个别版本的服务端会吃掉 "Ok."），
  // 4xx/5xx 和旧版的 "Fails." 都是失败
  if (status < 400 && !/^fail/i.test(text)) {
    return { ok: true, success: 1, pending: 0, failure: 0, message: '' };
  }

  let message = '';
  if (text.startsWith('{')) {
    // 本服务反代 / 上游返回的错误 JSON：{error, message}
    try {
      const r = JSON.parse(text);
      message = String(r.message || r.error || '');
    } catch { /* 忽略 */ }
  } else if (!/^(ok|fails?|conflict|unsupported media type)\.?$/i.test(text)) {
    // "Fails." / "Conflict" 这种 HTTP 语气词没有信息量，留给调用方用默认文案；
    // 415 之类 qB 会附一句人话（可能是它自己的界面语言），原样展示更有用
    message = text;
  }
  return { ok: false, success: 0, pending: 0, failure: 1, message };
}

/** 提交 /torrents/add：api() 对 409/415 会抛异常，这里把正常返回和错误 body 一起解析 */
async function addTorrents(fd) {
  try {
    return parseAddResult(await api('/torrents/add', { method: 'POST', body: fd }), 200);
  } catch (err) {
    // 401 / 网络层错误（没有 status）原样抛给调用方，别当成「有 body 的响应」去解析
    if (err.unauthorized || !err.status) throw err;
    return parseAddResult(err.body ?? err.message, err.status);
  }
}

/* 兼容 5.x 的 stop/start 与旧版 pause/resume */
let useStopStart = true;
async function setPaused(hashes, paused) {
  // 手动「继续 / 立即开始」等于放弃预约：先撤销，免得到点服务端又去 start 一次
  if (!paused) await cancelSchedules(hashes);
  const primary = paused ? 'stop' : 'start';
  let res;
  try {
    res = await torrentsAction(useStopStart ? primary : primary === 'stop' ? 'pause' : 'resume', hashes);
  } catch (err) {
    if (err.unauthorized) throw err;
    useStopStart = !useStopStart;
    res = await torrentsAction(paused ? 'pause' : 'resume', hashes);
  }
  // qBittorrent 的状态切换是异步的，先乐观更新，并在 2.5s 内保持，避免轮询回弹
  const until = Date.now() + 2500;
  for (const h of hashes) {
    const t = state.map.get(h);
    if (!t) continue;
    const next = paused
      ? (isComplete(t) ? 'stoppedUP' : 'stoppedDL')
      : (isComplete(t) ? 'uploading' : 'downloading');
    t.state = next;
    state.pending.set(h, { state: next, until });
  }
  renderRows();
  if (state.detailHash) renderDetail();
  return res;
}

/* ══════════ 预约下载 ══════════ */
/*
 * 真正的定时器在服务端（lib/schedule.mjs）：种子先以暂停状态加入 qBittorrent，
 * 落一条「hash + 开始时间」到 data/schedule.json，到点由服务端调 /torrents/start。
 * 前端只做三件事：添加时把整个 multipart 交给 /__schedule/add（服务端一次完成
 * 转发 + 认领 hash + 登记，页面中途关掉也不会漏）、列表/详情展示预约时间、
 * 手动开始或删除时撤销预约。
 */
const SCHEDULE_REFRESH_MS = 15000;

/** 预约时间的人类可读形式：今天 20:00 / 明天 08:30 / 12-06 20:00 */
function fmtSchedule(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - day0) / 86400000);
  if (days === 0) return tr('今天 {time}', { time: hm });
  if (days === 1) return tr('明天 {time}', { time: hm });
  const ymd = d.getFullYear() === now.getFullYear()
    ? `${p(d.getMonth() + 1)}-${p(d.getDate())}`
    : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `${ymd} ${hm}`;
}

const scheduleSig = (map) => [...map.values()].map((x) => `${x.hash}:${x.startAt}`).sort().join('|');

/** 拉一次预约表（默认 15 秒内不重复拉）。返回 true 表示内容变了，调用方要重画列表 */
async function loadSchedules(force = false) {
  if (!force && Date.now() - state.schedulesAt < SCHEDULE_REFRESH_MS) return false;
  state.schedulesAt = Date.now();
  const prev = scheduleSig(state.schedules);
  try {
    const data = await localJson('/__schedule');
    const items = Array.isArray(data.items) ? data.items : [];
    state.schedules = new Map(items.filter((x) => x && x.hash).map((x) => [x.hash, x]));
    return scheduleSig(state.schedules) !== prev;
  } catch {
    return false; // 服务端重新启动中 / 断网：保留上一次的结果
  }
}

/** 本服务自己的写接口（/__schedule*），不走 qBittorrent 代理 */
async function postSchedule(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  if (res.status === 401) {
    onUnauthorized();
    const err = new Error('unauthorized');
    err.unauthorized = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.message || tr('预约登记失败'));
  return data;
}

/** 登记（或覆盖）预约；items = [{ hash, startAt, name? }] */
async function registerSchedules(items) {
  const data = await postSchedule('/__schedule', { items });
  const list = Array.isArray(data.items) ? data.items : [];
  state.schedules = new Map(list.map((x) => [x.hash, x]));
  state.schedulesAt = Date.now();
  return data.count || items.length;
}

/** 撤销预约。返回真撤掉的条数；失败也不抛，不能因为预约问题打断「继续下载 / 删除」 */
async function cancelSchedules(hashes) {
  const list = (Array.isArray(hashes) ? hashes : [hashes]).filter(Boolean);
  if (!list.length) return 0;
  // 不能因为本地镜像里没有就跳过：镜像可能是刚打开的页面 / 别的设备登记的 / 上一轮刷新失败，
  // 而「继续下载 / 删除」必须把服务端那条预约一起撤掉。这个请求很轻，索性每次都发。
  try {
    const data = await postSchedule('/__schedule/cancel', { hashes: list });
    if (Array.isArray(data.items)) state.schedules = new Map(data.items.map((x) => [x.hash, x]));
    else list.forEach((h) => state.schedules.delete(h));
    state.schedulesAt = Date.now();
    return data.removed || 0;
  } catch {
    return 0;
  }
}

/** 预约模式的添加：multipart 原样交给服务端，由它转发给 qBittorrent 并当场登记预约 */
async function addScheduledTorrents(fd, startAt) {
  const res = await fetch(`/__schedule/add?startAt=${encodeURIComponent(startAt)}`, {
    method: 'POST',
    body: fd,
    credentials: 'same-origin',
  });
  if (res.status === 401) {
    onUnauthorized();
    const err = new Error('unauthorized');
    err.unauthorized = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message === 'invalid-start-at' ? tr('开始时间无效，请检查设备时间是否准确') : (data.message || tr('添加失败')));
  }
  return data;
}

/** 服务端没能在添加响应里认出新增 hash（旧版 qB / 异步拉元数据超时）时，在后台补登记 */
function registerSchedulesLater(before, startAt) {
  waitNewHashes(before, 15000).then(async (fresh) => {
    if (!fresh.length) {
      toast(tr('种子已添加，但预约登记失败，请在列表中手动开始下载'), 'err');
      return;
    }
    // 排除「明确在跑」的新种子（多半是同一时间别的标签页普通添加的），其余（暂停 /
    // 校验中 / 还没进列表）都算本次预约——只挑暂停会把 checkingResumeData 这类过渡态漏掉，
    // 它们之后永远等不到补登记。一个可用的都没有时才退回全部，兜住上游忽略 paused 的版本。
    const usable = fresh.filter((h) => {
      const t = state.map.get(h);
      return !t || !isRunningState(t);
    });
    const picked = usable.length ? usable : fresh;
    try {
      const items = picked.map((hash) => ({ hash, startAt, name: state.map.get(hash)?.name || '' }));
      const n = await registerSchedules(items);
      if (n) {
        toast(tr('已预约 {n} 个种子，将于 {time} 自动开始', { n, time: fmtSchedule(startAt) }), 'ok');
        renderRows();
      }
    } catch (err) {
      if (!err.unauthorized) toast(err.message || tr('预约登记失败'), 'err');
    }
  });
}

/* ══════════ 渲染：列表 ══════════ */
const rowsEl = $('#rows');
const rowCache = new Map();
const listScrollEl = $('.list-scroll');

/* 增量渲染：一次只把前 PAGE 行挂进 DOM，滚到接近底部再追加下一页。
   之前试过 content-visibility:auto —— 它把视口外的行整块跳过，省了开销，
   但代价是滚动时新行得现算现画，肉眼能看到一行行冒出来（再加预热缓冲也不行：
   只是把开销挪前，帧耗时反而更高）。改成限量渲染后，滚动区里的行全是已布局好的，
   滚动不会触发「边滚边画」，而 DOM 规模也压下来了。 */
const PAGE = Number(localStorage.getItem('qb.page') || 150);
state.limit = PAGE;

/* ══════════ 封面缩略图 ══════════ */
/* 解析顺序：自定义上传图 → 种子目录里自动找到的图 → 类型图标（兜底） */

/* 类型由后端按「目录 / 种子文件清单里各类文件的体积权重」判定，
   前端只在还没拿到结果（或拿不到）时，用分类和名字先猜一个顶着 */
const KIND_META = {
  video: { cls: 'film', icon: 'i-film', label: '视频' },
  audio: { cls: 'music', icon: 'i-music', label: '音乐' },
  image: { cls: 'image', icon: 'i-image', label: '图片' },
  book: { cls: 'book', icon: 'i-book', label: '书籍' },
  archive: { cls: 'archive', icon: 'i-archive', label: '压缩包 / 镜像' },
  other: { cls: 'other', icon: 'i-inbox', label: '其他' },
};

const KIND_GUESS = [
  { kind: 'audio', re: /(music|audio|album|ost|flac|ape|dts|soundtrack|音乐|专辑|歌曲|演唱会|无损|原声)/i },
  { kind: 'image', re: /(photo|image|picture|wallpaper|comic|manga|画集|摄影|图片|壁纸|漫画|写真|绘本|图册)/i },
  { kind: 'video', re: /(movie|film|tv|series|episode|video|anime|documentary|电影|影视|剧集|动画|番剧|综艺|纪录片|视频|纪录)/i },
  { kind: 'book', re: /(ebook|book|pdf|epub|manga|书籍|电子书|小说|漫画|教材|画册)/i },
  { kind: 'archive', re: /(software|game|iso|zip|rar|7z|dmg|course|tutorial|软件|游戏|应用|课程|教程|文档|素材)/i },
];

function coverKind(t) {
  const known = state.coverKind.get(t.hash);
  // 后端说「other」只表示没判出来，这时名字/分类的猜测更靠谱，别拿它盖掉猜测
  if (known && known !== 'other' && KIND_META[known]) return KIND_META[known];
  const hay = `${t.category || ''} ${t.name || ''} ${t.tags || ''}`;
  for (const g of KIND_GUESS) if (g.re.test(hay)) return KIND_META[g.kind];
  return KIND_META[known] || KIND_META.other;
}

/**
 * 向后端批量问类型 + 有没有封面。一次请求拿完当前列表里还不知道的 hash，
 * 结果回填后只重画受影响的行，2 秒一次的轮询不会重复发请求。
 * 「有没有封面」是为了不再对没有图的种子发 /__cover/img —— 那会 404 一片红。
 */
let kindsBusy = false;
async function ensureKinds() {
  if (kindsBusy || !state.coverOn || !state.list.length) return;
  const now = Date.now();
  if (now - state.kindAt > 300_000) { state.kindAsked.clear(); state.coverAsked.clear(); state.kindAt = now; } // 目录内容会变，5 分钟复查一次
  const needKind = state.list.map((t) => t.hash).filter((h) => !state.coverKind.has(h) && !state.kindAsked.has(h));
  /* 类型可能是从 localStorage 预填的（首屏就有图标），但封面结论一定得问一次，
     否则每行还是会去试图片、继续 404 */
  const needCover = state.list.map((t) => t.hash).filter((h) => !state.coverFlag.has(h) && !state.coverAsked.has(h));
  const batch = [...new Set([...needKind, ...needCover])].slice(0, 120);
  if (!batch.length) return;
  kindsBusy = true;
  try {
    const res = await fetch('/__cover/kinds', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hashes: batch }),
    });
    const data = await res.json();
    const kinds = data?.kinds || {};
    const covers = data?.covers || {};
    // 成功拿到回执才记账：失败要留给下一轮重试，否则这一批封面就永远不加载了
    batch.forEach((h) => { state.kindAsked.add(h); state.coverAsked.add(h); });
    let changed = false;
    for (const h of batch) {
      const k = kinds[h] || 'other';
      if (state.coverKind.get(h) !== k) { state.coverKind.set(h, k); changed = true; }
      const f = covers[h];
      if ((f === 0 || f === 1) && state.coverFlag.get(h) !== f) { state.coverFlag.set(h, f); changed = true; }
    }
    saveKinds(); // 记住这一轮的结果，下次开页面首屏就有类型
    if (changed) {
      for (const el of rowCache.values()) el._v.coverKey = null;
      renderRows();
      if (state.detailHash) renderDetail();
    }
  } catch {
    batch.forEach((h) => { state.kindAsked.delete(h); state.coverAsked.delete(h); }); // 下轮重试
  } finally {
    kindsBusy = false;
  }
}

/**
 * 添加种子后立刻把类型写进后端缓存。
 * qBittorrent 收下种子就已有文件清单（元数据不依赖下载进度），所以这一步能当场定下
 * 类型：新行一出现就是对的图标，不用等下一次轮询去扫目录，缓存里也就有了第一条记录。
 */
async function seedKinds(hashes, hint = {}) {
  if (!hashes.length) return hashes;
  try {
    const res = await fetch('/__cover/seed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hashes, name: hint.name || '', category: hint.category || '' }),
    });
    const kinds = (await res.json()).kinds || {};
    let changed = false;
    for (const h of hashes) {
      const k = kinds[h];
      if (!k) continue;
      state.kindAsked.add(h);
      if (state.coverKind.get(h) !== k) { state.coverKind.set(h, k); changed = true; }
    }
    saveKinds();
    if (changed) {
      for (const el of rowCache.values()) el._v.coverKey = null;
      renderRows();
      if (state.detailHash) renderDetail();
    }
  } catch { /* 写不进去也不影响，下次轮询会补上 */ }
  return hashes;
}

/**
 * 类型也存一份在浏览器里。
 * 后端缓存命中时几毫秒就能返回，但首屏还是会用「名字猜」渲染一帧再翻成真图标；
 * 记住上次的结果后，刷新页面第一帧就是对的（类型基本不变，后端每轮仍会校准）。
 */
function loadKinds() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS.kinds) || '{}');
    for (const [h, k] of Object.entries(raw)) if (KIND_META[k]) state.coverKind.set(h, k);
  } catch { /* 坏数据就当没有 */ }
}

let kindsSaveTimer = null;
function saveKinds() {
  clearTimeout(kindsSaveTimer);
  kindsSaveTimer = setTimeout(() => {
    if (!state.list.length) return; // 列表还没到就别写，否则会把记住的类型清空
    try {
      const out = {};
      // 只留当前列表里的，避免删掉的种子越攒越多
      for (const t of state.list) {
        const k = state.coverKind.get(t.hash);
        if (k) out[t.hash] = k;
      }
      localStorage.setItem(LS.kinds, JSON.stringify(out));
    } catch { /* 存不下就算了，下次重新问后端 */ }
  }, 2000);
}

const coverUrl = (hash) => `/__cover/img?hash=${hash}&v=${state.coverV.get(hash) || 0}`;
const shortPath = (p) => (p && p.length > 44 ? `…${p.slice(-43)}` : p || '');

/** 让某一行的缩略图重新加载 */
function bumpCover(hash) {
  state.coverV.set(hash, Date.now());
  const t = state.map.get(hash);
  const el = rowCache.get(hash);
  if (el && t) { el._v.coverKey = null; updateRow(el, t); }
}

function setCoverOn(on, render = true) {
  state.coverOn = on;
  localStorage.setItem(LS.thumbs, on ? '1' : '0');
  rowsEl.classList.toggle('has-thumb', on);
  const btn = $('#thumbBtn');
  btn.classList.toggle('is-on', on);
  btn.setAttribute('aria-pressed', String(on));
  const box = $('#setThumbs');
  if (box) box.checked = on;
  if (!render) return;
  for (const el of rowCache.values()) el._v.coverKey = null;
  renderRows();
  if (on) ensureKinds(); // 关着的时候没必要问类型
}

const SORTERS = {
  name: (t) => t.name.toLowerCase(),
  size: (t) => t.size,
  progress: (t) => t.progress,
  dlspeed: (t) => t.dlspeed,
  upspeed: (t) => t.upspeed,
  ratio: (t) => t.ratio,
  eta: (t) => (t.eta < 0 || t.progress >= 1 ? Number.MAX_SAFE_INTEGER : t.eta),
  state: (t) => statusOf(t).label,
  added_on: (t) => t.added_on,
};

function visibleTorrents() {
  const q = state.q.trim().toLowerCase();
  let list = state.list.filter((t) => {
    if (!matchFilter(t, state.filter)) return false;
    if (state.category === '__none__') { if (t.category) return false; }
    else if (state.category && t.category !== state.category) return false;
    if (state.tag && !(t.tags || '').split(',').map((s) => s.trim()).includes(state.tag)) return false;
    if (q) {
      const mt = state.mediaTitles.get(t.hash);
      const hay = `${t.name} ${mt?.name || ''} ${t.category} ${t.tags} ${t.hash}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const get = SORTERS[state.sort.key] || SORTERS.added_on;
  const dir = state.sort.dir;
  list.sort((a, b) => {
    const va = get(a);
    const vb = get(b);
    if (typeof va === 'string') return va.localeCompare(vb, localeTag()) * dir;
    if (va === vb) return a.name.localeCompare(b.name) * dir;
    return (va - vb) * dir;
  });
  return list;
}

function createRow(t) {
  const el = document.createElement('div');
  el.className = 'row';
  el.dataset.hash = t.hash;
  el.innerHTML = `
    <div class="cell check"><label class="check-wrap"><input type="checkbox" /><span class="checkbox"></span></label></div>
    <div class="cell name">
      <div class="thumb" data-act="cover" title="封面•刮削" data-i18n-title="html.cover.title"><img alt="" loading="lazy" decoding="async" /><svg><use href="#i-inbox"/></svg></div>
      <div class="t-text"><div class="t-name"></div><span class="t-media" hidden></span><div class="t-sub"></div></div>
    </div>
    <div class="cell size"></div>
    <div class="cell prog"><div class="pbar"><i></i></div><div class="ptext"></div></div>
    <div class="cell dl"><b></b></div>
    <div class="cell up"><b></b></div>
    <div class="cell ratio"></div>
    <div class="cell eta"></div>
    <div class="cell state"><span class="pill"><i></i><span class="pl"></span></span></div>
    <div class="cell meta"></div>
    <div class="cell actions"><button class="icon-btn" data-act="menu" aria-label="操作" data-i18n-aria="html.col.actions"><svg><use href="#i-more"/></svg></button></div>
  `;
  const refs = {
    check: $('input', el),
    thumb: $('.thumb', el),
    thumbImg: $('.thumb img', el),
    thumbIco: $('.thumb svg use', el),
    name: $('.t-name', el),
    mediaName: $('.t-media', el),
    sub: $('.t-sub', el),
    size: $('.size', el),
    pbar: $('.pbar', el),
    fill: $('.pbar i', el),
    ptext: $('.ptext', el),
    dl: $('.dl b', el),
    up: $('.up b', el),
    ratio: $('.ratio', el),
    eta: $('.eta', el),
    pill: $('.pill', el),
    pillText: $('.pl', el),
    meta: $('.meta', el),
  };
  el._refs = refs;
  el._v = {};
  applyDom(el); // 行模板里那几处静态 title / aria-label
  refs.thumbImg.addEventListener('load', () => refs.thumb.classList.add('has-img'));
  refs.thumbImg.addEventListener('error', () => refs.thumb.classList.remove('has-img'));
  return el;
}

function updateRow(el, t) {
  const r = el._refs;
  const v = el._v;
  const st = statusOf(t);

  /* 后端说这个种子没有封面就别发图片请求了（以前每行都试一次，404 一片红）。
     刚上传 / 刚套用 TVDB 海报的那种一定是有图的，不受旧结论影响。 */
  const coverMode = state.coverMode.get(t.hash);
  const coverForced = coverMode === 'custom' || coverMode === 'tvdb';
  const coverFlag = state.coverFlag.get(t.hash);
  const coverKey = `${state.coverOn ? 1 : 0}|${state.coverV.get(t.hash) || 0}|${coverKind(t).kind}|${coverMode || ''}|${coverForced ? 1 : (coverFlag ?? '?')}`;
  if (v.coverKey !== coverKey) {
    v.coverKey = coverKey;
    const k = coverKind(t);
    r.thumb.className = `thumb k-${k.cls}`;
    r.thumbIco.setAttribute('href', `#${k.icon}`);
    r.thumb.classList.remove('has-img');
    if (state.coverOn && coverMode !== 'icon' && (coverForced || coverFlag === 1)) {
      r.thumbImg.src = coverUrl(t.hash);
    } else {
      r.thumbImg.removeAttribute('src');
    }
  }

  // 列表标题：按设置决定用原始文件名还是刮削到的 TVDB 媒体名，另一方做副标题
  const mt = state.mediaTitles.get(t.hash);
  const mediaName = mt?.name ? (mt.year ? `${mt.name} (${mt.year})` : mt.name) : '';
  const titleKey = `${state.listTitleMode}|${mediaName}|${t.name}`;
  if (v.titleKey !== titleKey) {
    v.titleKey = titleKey;
    const mode = state.listTitleMode;
    const useMedia = mode !== 'off' && mediaName && mediaName !== t.name;
    if (!useMedia) {
      r.name.textContent = t.name;
      r.name.title = t.name;
      r.mediaName.hidden = true;
      r.mediaName.textContent = '';
    } else if (mode === 'media') {
      r.name.textContent = mediaName;
      r.name.title = t.name; // 悬停可看原始文件名
      r.mediaName.hidden = false;
      r.mediaName.textContent = t.name;
    } else { // original：原始名为主，媒体名为副
      r.name.textContent = t.name;
      r.name.title = t.name;
      r.mediaName.hidden = false;
      r.mediaName.textContent = mediaName;
    }
  }

  const sched = state.schedules.get(t.hash);
  const schedTime = sched ? fmtSchedule(sched.startAt) : '';
  const catKey = `${t.category}|${t.tags}|${schedTime}`;
  if (v.cat !== catKey) {
    r.sub.innerHTML = '';
    if (t.category) {
      const b = document.createElement('span');
      b.className = 'badge-cat';
      b.textContent = t.category;
      r.sub.append(b);
    }
    (t.tags || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 2).forEach((tag) => {
      const s = document.createElement('span');
      s.className = 'tag-mini';
      s.textContent = tag;
      r.sub.append(s);
    });
    if (sched) {
      const b = document.createElement('span');
      b.className = 'badge-sched';
      b.title = tr('预约 {time}', { time: schedTime });
      b.innerHTML = '<svg><use href="#i-clock"/></svg>';
      b.append(document.createTextNode(schedTime));
      r.sub.append(b);
    }
    v.cat = catKey;
  }

  if (v.size !== t.size) { r.size.textContent = fmtBytes(t.size); v.size = t.size; }

  const p = t.progress;
  if (v.prog !== p) { r.fill.style.width = `${(p * 100).toFixed(2)}%`; r.ptext.textContent = pct(p); v.prog = p; }

  if (v.dl !== t.dlspeed) { r.dl.textContent = fmtSpeed(t.dlspeed); v.dl = t.dlspeed; }
  if (v.up !== t.upspeed) { r.up.textContent = fmtSpeed(t.upspeed); v.up = t.upspeed; }
  if (v.ratio !== t.ratio) { r.ratio.textContent = t.ratio > 0 ? t.ratio.toFixed(2) : '—'; v.ratio = t.ratio; }
  const etaTxt = isComplete(t) ? '—' : fmtEta(t.eta);
  if (v.eta !== etaTxt) { r.eta.textContent = etaTxt; v.eta = etaTxt; }

  // 预约中的种子实际处于暂停态：状态列直接写「预约」，具体时间在副标题的徽标里
  const schedPill = Boolean(sched) && isPaused(t);
  const pillKey = schedPill ? 'queue' : st.key;
  const pillLabel = schedPill ? tr('预约') : st.label;
  if (v.state !== pillKey || v.stateLabel !== pillLabel) {
    r.pill.className = `pill ${pillKey}`;
    r.pillText.textContent = pillLabel;
    v.state = pillKey;
    v.stateLabel = pillLabel;
  }

  const barCls = `pbar ${st.key === 'dl' ? 'dl' : st.key === 'seed' ? 'seed' : st.key === 'pause' ? 'pause' : st.key === 'err' ? 'err' : isComplete(t) ? 'done' : ''}`;
  if (v.barCls !== barCls) { r.pbar.className = barCls; v.barCls = barCls; }

  const metaTxt = `${fmtBytes(t.size)} · ↓ ${t.dlspeed > 0 ? fmtBytes(t.dlspeed) + '/s' : '0'} · ↑ ${t.upspeed > 0 ? fmtBytes(t.upspeed) + '/s' : '0'} · ${isComplete(t) ? tr('分享率 {v}', { v: (t.ratio || 0).toFixed(2) }) : tr('剩 {eta}', { eta: fmtEta(t.eta) })}`;
  if (v.meta !== metaTxt) { r.meta.textContent = metaTxt; v.meta = metaTxt; }

  const sel = state.selected.has(t.hash);
  if (v.sel !== sel) { r.check.checked = sel; el.classList.toggle('is-selected', sel); v.sel = sel; }
}

function renderRows() {
  const full = visibleTorrents();
  state.visibleTotal = full.length;
  // 一次只渲染前 state.limit 行，剩下的等滚到接近底部再追加
  const list = state.limit < full.length ? full.slice(0, state.limit) : full;
  const seen = new Set();

  list.forEach((t, i) => {
    let el = rowCache.get(t.hash);
    if (!el) {
      el = createRow(t);
      rowCache.set(t.hash, el);
      rowsEl.append(el);
      updateRow(el, t);
    } else {
      updateRow(el, t);
    }
    /* order / display 原来每轮无条件重写一遍：900 行就是 1800 次样式写入，
       值根本没变，却把整棵树的样式标脏了（实测闲置时 RecalcStyle 能到 1s/8s）。
       记在节点上，变了才写。 */
    if (el._order !== i) { el.style.order = i; el._order = i; }
    if (el._off) { el.style.display = ''; el._off = false; }
    seen.add(t.hash);
  });

  // 隐藏不再可见的行（保留节点，切换筛选无闪烁）
  for (const [hash, el] of rowCache) {
    if (!seen.has(hash) && !el._off) { el.style.display = 'none'; el._off = true; }
  }

  /* 保留节点只是为了切筛选不闪，已经不在 qB 里的种子必须回收：以前只把行设成
     display:none，节点和几个封面 Map 都不删，删种子删得越多内存越高，页面挂着
     不动也会一直涨。以 state.map 为准 —— 它在的只是被筛掉了，不在的才是真没了。 */
  if (rowCache.size > state.map.size) {
    for (const [hash, el] of rowCache) {
      if (state.map.has(hash)) continue;
      el.remove();
      rowCache.delete(hash);
      state.coverKind.delete(hash);
      state.coverFlag.delete(hash);
      state.coverAsked.delete(hash);
      state.coverV.delete(hash);
      state.coverMode.delete(hash);
      state.kindAsked.delete(hash);
      state.mediaTitles.delete(hash);
    }
  }

  const isEmpty = list.length === 0;
  $('#emptyView').hidden = !isEmpty || state.firstLoad;
  $('#skeletonView').hidden = !state.firstLoad;
  if (isEmpty && !state.firstLoad) {
    const searching = state.q || state.category || state.tag || state.filter !== 'all';
    $('#emptyTitle').textContent = searching ? tr('没有匹配的种子') : tr('这里还没有种子');
    $('#emptyDesc').textContent = searching ? tr('试试换个关键词或筛选条件') : tr('点击右上角「添加种子」开始下载');
    $('#emptyAddBtn').style.display = searching ? 'none' : '';
  }

  renderCounts();
}

/* 增量渲染的追加：快滚到底时再加载一页。
   600px 的提前量按「两三屏之前的空闲帧」留的，别等到真贴底才开始建节点。 */
let pagingLock = 0;
listScrollEl.addEventListener('scroll', () => {
  if (Date.now() < pagingLock) return;
  if (state.limit >= state.visibleTotal) return;
  const rest = listScrollEl.scrollHeight - listScrollEl.scrollTop - listScrollEl.clientHeight;
  if (rest < 600) { state.limit += PAGE; renderRows(); }
}, { passive: true });

/** 筛选 / 搜索 / 排序变了，回到第一页——不然改个关键词还停在「已加载 600 行」上 */
function resetPaging() {
  state.limit = PAGE;
  /* 必须同时回到顶部：内容一变短，浏览器会把 scrollTop 夹到新的底部，
     紧接着的 scroll 事件立刻判定「接近底部」，一瞬间连翻好几页，等于没重置。
     回到顶部的滚动动画期间也先锁住追加。 */
  pagingLock = Date.now() + 350;
  try { listScrollEl.scrollTo({ top: 0, behavior: 'instant' }); } catch { listScrollEl.scrollTop = 0; }
}

function renderCounts() {
  const counts = {};
  FILTERS.forEach((f) => { counts[f.id] = 0; });
  for (const t of state.list) {
    counts.all++;
    if (matchFilter(t, 'downloading')) counts.downloading++;
    if (matchFilter(t, 'seeding')) counts.seeding++;
    if (matchFilter(t, 'completed')) counts.completed++;
    if (matchFilter(t, 'paused')) counts.paused++;
    if (matchFilter(t, 'error')) counts.error++;
  }
  $$('[data-count]').forEach((el) => { el.textContent = counts[el.dataset.count] ?? 0; });

  // 分类计数
  const catCounts = {};
  for (const t of state.list) {
    if (!t.category) continue;
    catCounts[t.category] = (catCounts[t.category] || 0) + 1;
  }
  const catList = $('#catList');
  const allCats = new Set([...Object.keys(catCounts), ...Object.keys(state.categories || {})]);
  const cats = [...allCats].sort((a, b) => a.localeCompare(b, localeTag()));
  const sig = cats.map((c) => c + (catCounts[c] || 0)).join('|') + `#${state.category}`;
  if (catList._sig !== sig) {
    catList._sig = sig;
    catList.innerHTML =
      `<div class="side-row ${state.category === '__none__' ? 'is-active' : ''}" data-cat="__none__"><svg><use href="#i-inbox"/></svg><span class="side-row-name">${esc(tr('未分类'))}</span><em>${state.list.filter((t) => !t.category).length}</em></div>` +
      cats.map((c) => `<div class="side-row ${state.category === c ? 'is-active' : ''}" data-cat="${esc(c)}"><svg><use href="#i-folder"/></svg><span class="side-row-name">${esc(c)}</span><em>${catCounts[c] || 0}</em></div>`).join('');
  }

  // 标签
  const tagCounts = {};
  for (const t of state.list) {
    (t.tags || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((tag) => {
      tagCounts[tag] = (tagCounts[tag] || 0) + 1;
    });
  }
  const tags = Object.keys(tagCounts).sort((a, b) => a.localeCompare(b, localeTag()));
  const tagSig = tags.map((c) => c + tagCounts[c]).join('|') + `#${state.tag}`;
  const tagEl = $('#tagList');
  if (tagEl._sig !== tagSig) {
    tagEl._sig = tagSig;
    tagEl.innerHTML = tags.length
      ? tags.map((tag) => `<span class="tag-chip ${state.tag === tag ? 'is-active' : ''}" data-tag="${esc(tag)}"><span>${esc(tag)}</span></span>`).join('')
      : `<span class="hint">${esc(tr('暂无标签'))}</span>`;
  }

  // 移动端 chips
  const chips = $('#chips');
  const chipSig = FILTERS.map((f) => counts[f.id]).join(',') + `#${state.filter}`;
  if (chips._sig !== chipSig) {
    chips._sig = chipSig;
    chips.innerHTML = FILTERS.map((f) => `<button class="chip ${state.filter === f.id ? 'is-active' : ''}" data-chip="${f.id}">${esc(tr(f.label))}<b>${counts[f.id]}</b></button>`).join('');
  }

  // 批量条
  const n = state.selected.size;
  $('#bulkbar').hidden = n === 0;
  $('#bulkNum').textContent = n;
  const allChecked = visibleTorrents().length > 0 && visibleTorrents().every((t) => state.selected.has(t.hash));
  $('#selectAll').checked = allChecked;
}

/* ══════════ 累计流量 / 空间 ══════════ */
function renderServer() {
  const s = state.server || {};
  $('#topDl').textContent = fmtSpeed(s.dl_info_speed || 0);
  $('#topUp').textContent = fmtSpeed(s.up_info_speed || 0);
  $('#topPeers').textContent = s.total_peer_connections ?? 0;

  // 左下角放累计流量：alltime_* 是 qB 记的历史总量（重启不清零），
  // dl/up_info_data 是本次运行，放进 title —— 想核对「今天跑了多少」也有据可查。
  // 老版本 qB 没有 alltime 字段时回落到本次运行量，总比显示 0 强。
  const allDl = Number(s.alltime_dl) || Number(s.dl_info_data) || 0;
  const allUp = Number(s.alltime_ul) || Number(s.up_info_data) || 0;
  const sessionTitle = tr('本次运行 ↓ {dl} · ↑ {up}', {
    dl: fmtBytes(Number(s.dl_info_data) || 0),
    up: fmtBytes(Number(s.up_info_data) || 0),
  });
  for (const [id, total] of [['sideTotalDl', allDl], ['sideTotalUp', allUp]]) {
    const el = document.getElementById(id);
    if (!el) continue;
    const text = fmtBytes(total);
    if (el.textContent !== text) el.textContent = text;
    el.title = sessionTitle;
  }

  const free = s.free_space_on_disk || 0;
  const totalSize = state.list.reduce((a, t) => a + (t.size || 0), 0);
  const usedRatio = totalSize + free > 0 ? totalSize / (totalSize + free) : 0;
  $('#sideFree').textContent = fmtBytes(free);
  $('#sideFreeBar').style.width = `${Math.min(100, usedRatio * 100).toFixed(1)}%`;
  $('#sideFreeBar').parentElement.title = tr('种子占用 {size} · 剩余 {free}', { size: fmtBytes(totalSize), free: fmtBytes(free) });

  const alt = Boolean(s.use_alt_speed_limits);
  $('#altSpeedBtn').classList.toggle('is-on', alt);
  $('#altSpeedBtn').title = alt ? tr('备用速度限制：已开启') : tr('备用速度限制：已关闭');

  const online = s.connection_status === 'connected' || s.connection_status === 'firewalled';
  const conn = $('#connText');
  conn.textContent = online
    ? s.connection_status === 'firewalled' ? tr('已连接 · 防火墙中') : tr('已连接')
    : s.connection_status === 'disconnected' ? tr('未连接') : tr('连接中…');
  conn.className = online ? 'is-online' : 'is-offline';
}

/* ══════════ 速度折线（侧边栏 / 概览共用） ══════════ */
/* 数据来自服务端常驻采样（/__speed），所以刷新页面、重启服务端都不会从 0 开始。
   这里只负责把它画成一条线：按时间轴铺满整个窗口，采样没铺满时线条从右侧长出来。 */
/* 可选窗口：服务端 2 小时以内给 5 秒原始点，再长就换成分钟归档，否则一天的点传不动 */
const SPARK_WINDOWS = [300, 1800, 3600, 86400];
const SPARK_LS = 'qb.sparkWin';

function readSparkWindow() {
  const n = Number(localStorage.getItem(SPARK_LS));
  return SPARK_WINDOWS.includes(n) ? n : 300;
}

const SPARK = { data: null, at: 0, busy: false, win: readSparkWindow() };

/**
 * 曲线点的实际间隔（取中位数）。
 *
 * 上游（qB）响应慢的时候，服务端一轮采样可能被拖到十几秒才回来一个点；
 * 这时如果还拿固定的 15 秒当「断档」阈值，每个点都会被判成单独一段，
 * 折线就碎成一串看不见的点——5 分钟档尤其明显。所以断档阈值按实际节奏算。
 */
function sparkCadence(points, fallbackMs = 5000) {
  const d = [];
  for (let i = 1; i < points.length; i++) {
    const dt = points[i][0] - points[i - 1][0];
    if (dt > 0) d.push(dt);
  }
  if (!d.length) return Math.max(1000, Number(fallbackMs) || 5000);
  d.sort((a, b) => a - b);
  return d[Math.floor(d.length / 2)];
}

/** 点集 → 若干段 path。中断（服务端重启 / 采样断档）就另起一段，别拉一条假直线连过去 */
/* 纵向映射：上下各让出一点。0 值正好压在容器底边时，那条实线看着像卡片的下边框，
   不像曲线；峰值顶到边也会被描边裁掉半根。viewBox 高 30、实际 40px，一单位约 1.33px。 */
const SPARK_PAD_TOP = 2;
const SPARK_PAD_BOT = 3;
function sparkY(v, top, h) {
  const r = top > 0 ? Math.min(1, Math.max(0, v / top)) : 0;
  return h - SPARK_PAD_BOT - r * (h - SPARK_PAD_TOP - SPARK_PAD_BOT);
}

function sparkSegments(points, from, to, pick, top, h, gapMs) {
  const span = Math.max(1, to - from);
  const segs = [];
  let cur = null;
  let prevT = 0;
  for (const p of points) {
    const x = ((p[0] - from) / span) * 100;
    const y = sparkY(p[pick], top, h);
    const piece = `${x.toFixed(1)},${y.toFixed(1)}`;
    if (!cur || p[0] - prevT > gapMs) {
      cur = { d: `M${piece}`, x0: x.toFixed(1), x1: x.toFixed(1) };
      segs.push(cur);
    } else {
      cur.d += `L${piece}`;
      cur.x1 = x.toFixed(1);
    }
    prevT = p[0];
  }
  return segs;
}

/**
 * 服务端采样（5 秒一个点） + 一个「此刻」的实时点。
 * 服务端的点最多落后 5 秒，而界面每 2 秒就拿到了当前速度——不把这一笔接上去，
 * 曲线右端永远停在几秒前，看起来就是一条静止的线。
 */
function sparkFeed() {
  const d = SPARK.data;
  if (!d) return null;
  const stale = !!d.stale;
  // 断连时可能连一个点都没有，但状态得传下去，否则前端只会说「采样中」
  if (!Array.isArray(d.points) || !d.points.length) {
    return stale ? { points: [], stale, live: { dl: 0, up: 0 } } : null;
  }
  const s = state.server || {};
  const live = { dl: Math.max(0, s.dl_info_speed || 0), up: Math.max(0, s.up_info_speed || 0) };
  const now = Date.now();
  const last = d.points[d.points.length - 1];
  /* 接不接实时点看的是「源采样还在不在跑」：曲线点是按时段聚合的，最后一个桶的时间戳
     可能已经是 30 秒（24 小时档是 15 分钟）之前，按源采样间隔判断会一直判成「断档」，
     线就停在离右边缘一小段的地方，而那个呼吸光点是按容器右缘定位的——两个错位，
     看着像曲线断了。所以按实际采样节奏放宽一个桶的滞后，断连交给服务端的 stale 判断。 */
  const cad = sparkCadence(d.points, d.sampleMs || d.interval || 5000);
  const lag = Math.max(cad * 2, (Number(d.bucket) || 0) * 1000, 12000);
  // 断档太久就别硬接一条假线（服务端刚重启时会出现）
  const ok = !stale && now - last[0] <= lag;
  const points = ok ? [...d.points, [now, live.dl, live.up]] : d.points;
  const to = Math.max(now, points[points.length - 1][0]);
  // 数据还没攒满窗口（服务端刚重启 / 刚装上）时，横轴就用现有跨度铺满，
  // 否则曲线会缩在最右边一条缝里，看着像「没有数据」
  const from = Math.max(to - SPARK.win * 1000, points[0][0]);
  return { points, from, to, max: d.max, interval: d.interval, live, ok, stale };
}

/** 横轴实际覆盖多久——别在只采了 30 秒的时候硬说「近 5 分钟」 */
/** 当前所选区间本身该怎么称呼（没有数据时兜底用，别一律写成「近 5 分钟」） */
function sparkNominalText(win = SPARK.win) {
  const sec = SPARK_WINDOWS.includes(Number(win)) ? Number(win) : SPARK_WINDOWS[0];
  if (sec >= 3600) return tr('近 {n} 小时', { n: Math.round(sec / 3600) });
  return tr('近 {n} 分钟', { n: Math.round(sec / 60) });
}

function sparkRangeText(feed) {
  if (feed?.stale) return ''; // 断连时横轴范围没意义，别硬算出一个假数字
  /* 抬头只写所选档位本身。
     之前这里跟着「实际跨度」走：24 小时档攒够两小时数据后抬头写「近 2 小时」，
     而上面亮着的是「24 小时」，两个数字对着看就像坏了。实际跨度改放 title，
     鼠标停一下才需要这种细节，平时不该占着这行字。 */
  return sparkNominalText();
}

/** 把秒数说成人话（「2 小时」「45 分钟」「40 秒」），给 title 用 */
function sparkSpanText(sec) {
  const s = Math.max(1, Math.round(sec));
  const min = Math.max(1, Math.round(s / 60));
  // 先按分钟凑整再判断：1 小时窗口实际跨度常常是 3599 秒，直接比 3600 会写成「60 分钟」
  if (min >= 60) return tr('{n} 小时', { n: Math.round(s / 3600) });
  if (s >= 90) return tr('{n} 分钟', { n: min });
  return tr('{n} 秒', { n: s });
}

/**
 * 纵轴量程取窗口内的 95 分位，而不是绝对最大值。
 * 一次异常尖峰（qB 偶尔会报出离谱的瞬时值）就能把整条曲线压到底部，
 * 看着跟没有数据一样——峰值数字仍旧显示真峰值，只是不让它决定量程。
 */
function sparkScale(feed) {
  /* 只统计非零点。窗口里大半时间是空闲（0）时，把 0 也算进分位会让 95 分位落到 0，
     量程跟着塌成 1 B/s —— 这时任何一个尖峰都会被顶到天花板，画出来就是几根一样高的
     竖条，看着像坏了。所以非零点一个都没有时才走「没量程」那条分支。 */
  const vals = [];
  for (const p of feed.points) {
    if (p[1] > 0) vals.push(p[1]);
    if (p[2] > 0) vals.push(p[2]);
  }
  vals.sort((a, b) => a - b);
  const q = vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.95))] : 0;
  const live = Math.max(feed.live?.dl || 0, feed.live?.up || 0);
  // 全窗口没跑过流量：给个 1 KB/s 的地板，免得除零，也不至于把「刚好起步」的那点速度画满
  if (!q) return Math.max(1024, live * 1.12);
  /* 实时点也参与量程，但最多只给到 95 分位的 1.6 倍：
     24 小时窗口里「此刻正好在猛下」这一个点，不该把前 23 小时的曲线压成一条贴底的直线。
     超出的部分顶到上沿就算了——当前速度上面那排数字里有准确值。 */
  return Math.max(1024, Math.max(q, Math.min(live, q * 1.6)) * 1.12);
}

/**
 * 窗口内的峰值（下载 / 上传）。
 * 服务端老版本（没重启 / 缓存里还是旧响应）不带 max 时，就从曲线点里自己挑，
 * 免得峰值位置只剩一个「—」。
 */
function sparkPeaks() {
  const d = SPARK.data;
  let dl = Number(d?.max?.dl) || 0;
  let up = Number(d?.max?.up) || 0;
  if ((!dl || !up) && Array.isArray(d?.points)) {
    for (const p of d.points) {
      if (p[1] > dl) dl = p[1];
      if (p[2] > up) up = p[2];
    }
  }
  return { dl, up };
}

/**
 * 区间流量的前端兜底：服务端没给 bytes 时（老版本 / 还没重启），
 * 用曲线点自己按梯形积分算一遍，口径跟后端 history() 里那段保持一致。
 * 没有这层兜底，升级后没重启的那段时间里，整排数字都是「—」，看着像坏了。
 */
function sparkBytesFallback(d) {
  const pts = Array.isArray(d?.points) ? d.points : null;
  if (!pts || pts.length < 2) return null;
  const gapMs = Math.max(15000, (Number(d.sampleMs) || Number(d.interval) || 5000) * 3);
  let dl = 0;
  let up = 0;
  let span = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i][0] - pts[i - 1][0]) / 1000;
    if (dt <= 0 || dt * 1000 > gapMs) continue; // 断档跳过，不编数据
    dl += ((pts[i][1] + pts[i - 1][1]) / 2) * dt;
    up += ((pts[i][2] + pts[i - 1][2]) / 2) * dt;
    span += dt;
  }
  return { dl: Math.round(dl), up: Math.round(up), span: Math.round(span) };
}

/** 整窗口真的一点流量都没有（qB 空闲 / 只在做种）——折线和峰值文字都不该装作有数据 */
function sparkIdle(feed) {
  if (!feed || !Array.isArray(feed.points) || feed.points.length < 2) return false;
  const live = feed.live || { dl: 0, up: 0 };
  return !(live.dl > 0 || live.up > 0 || feed.points.some((p) => p[1] > 0 || p[2] > 0));
}

function sparkSvg(feed) {
  const points = feed && Array.isArray(feed.points) ? feed.points : [];
  // 一次都没连上时才用空态替代；已经连过、攒了点的，曲线照画（外层会调暗），
  // 别把历史一把抹掉——那才是真正有用的信息
  if (feed?.stale && points.length < 2) return `<div class="spark-empty">${esc(tr('已断连'))}</div>`;
  if (points.length < 2) return `<div class="spark-empty">${esc(tr('采样中…'))}</div>`;
  /* 采到了，但整窗口一点流量都没有。这时候老老实实画，就是一条贴着底边的直线——
     看起来跟「坏了」没区别，所以直接说明「无流量」，别让人对着一个空盒子猜。 */
  if (sparkIdle(feed)) return `<div class="spark-empty">${esc(tr('无流量'))}</div>`;
  const H = 30;
  const from = feed.from ?? points[0][0];
  const to = feed.to ?? points[points.length - 1][0];
  /* 断档判断用实际采样节奏的 2 倍：少一两个点不算断（采样偶尔抖一下），
     整段缺失才另起一段。24 小时档一个点代表 15 分钟，缺一段就是半小时的空白，
     所以还要兜住「点距的 1.8 倍」这个下限，别把长窗口的缺口连成假直线。 */
  const gap = Math.max(sparkCadence(points, feed.interval || 5000) * 2, (feed.interval || 5000) * 1.8, 12000);
  // 两条线共用量程，才看得出上下行谁更占带宽
  const top = sparkScale(feed);
  const dl = sparkSegments(points, from, to, 1, top, H, gap);
  const up = sparkSegments(points, from, to, 2, top, H, gap);
  const line = (segs) => segs.map((s) => s.d).join(' ');
  /* 不画面积。之前在「只分一段」时补过一层 13% 的填充，看着像个三角挺好看，
     但那只是断档刚好把曲线切成段的巧合：满速跑一段时，填充变成一整块灰蓝色方块，
     右端还留着一条硬直的竖边，比不填更吵。180px 宽的图里两条线本身就够读了。 */
  // 光点的纵向位置和曲线用同一套映射，否则点到末端时会和线错开几个像素
  const dotY = ((sparkY(feed.live?.dl || 0, top, H) / H) * 100).toFixed(1);
  const dot = feed.ok ? `<i class="spark-dot" style="top:${dotY}%"></i>` : '';
  return `<svg class="spark-svg" viewBox="0 0 100 ${H}" preserveAspectRatio="none" aria-hidden="true">
    <path d="${line(up)}" fill="none" stroke="var(--up)" stroke-width="1.3" stroke-opacity="0.6" vector-effect="non-scaling-stroke"/>
    <path d="${line(dl)}" fill="none" stroke="var(--dl)" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
  </svg>${dot}`;
}

function paintSpark() {
  const feed = sparkFeed();
  const html = sparkSvg(feed);
  for (const id of ['sideSpark', 'statsSpark']) {
    const el = document.getElementById(id);
    // 内容没变就别重写 DOM（两处都调，2 秒一轮，能省则省）
    if (el && el.dataset.paint !== html) {
      el.innerHTML = html;
      el.dataset.paint = html;
    }
  }
  const range = sparkRangeText(feed);
  const rangeEl = document.getElementById('statsSparkRange');
  if (rangeEl && rangeEl.textContent !== range) rangeEl.textContent = range;
  /* 连不上了就得说清楚：曲线会停在最后一次采到的时刻一动不动，
     不标一句，看起来和界面卡死毫无区别。 */
  const stale = !!(feed?.stale ?? SPARK.data?.stale);
  // 曲线区已经用空态写了「已断连」时，峰值位置就别重复第二遍
  const usingEmpty = !feed || !Array.isArray(feed.points) || feed.points.length < 2;
  const pk = sparkPeaks();
  /* 侧边栏只有一百多像素宽，两个方向一起写会挤成一坨：只报这一窗口里更大的那个方向，
     另一个方向放进 title。这样「峰值 ↓ 0 B/s」那种读上去像坏了的行就不会出现。 */
  const txt = stale
    ? (usingEmpty ? '' : tr('已断连'))
    : sparkIdle(feed) || (!pk.dl && !pk.up)
      ? '' // 空闲时峰值必然是 0，再写「峰值 ↓ —」只会让人以为读坏了
      : pk.dl >= pk.up
        ? tr('峰值 ↓ {v}', { v: fmtSpeed(pk.dl) })
        : tr('峰值 ↑ {v}', { v: fmtSpeed(pk.up) });
  const tipParts = [];
  if (pk.dl > 0) tipParts.push(`${tr('峰值下载')} ${fmtSpeed(pk.dl)}`);
  if (pk.up > 0) tipParts.push(`${tr('峰值上传')} ${fmtSpeed(pk.up)}`);
  const tip = tipParts.join(' · ');
  for (const id of ['sideSparkPeak', 'statsSparkPeak']) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.textContent !== txt) el.textContent = txt;
    if (tip && el.title !== tip) el.title = tip;
    el.classList.toggle('is-stale', stale);
  }
  // 断连时把曲线整块调暗，跟正常状态区分开
  for (const id of ['sideSpark', 'statsSpark']) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('is-stale', stale);
  }
  paintSparkVolume(feed);
  paintSparkWindow();
}

/**
 * 期间流量统计：下载量 / 上传量 / 平均速度。
 * 侧边栏顶部那张小表的第一行、概览卡里的四格都取自这里；
 * 第二行的「累计」是 qB 记的历史总量，由 renderServer() 写，两者口径别混。
 */
function paintSparkVolume(feed = sparkFeed()) {
  const d = SPARK.data;
  // 服务端新版直接给区间积分；老版本（或升级后还没重启）没有 bytes，就用曲线点自己积分兜底
  const bytes = d?.bytes || sparkBytesFallback(d);
  // 一点数据都没有（刚装上 / 断连）时别显示「0 B」，那看着像真的没跑过流量
  const blank = !feed || !Array.isArray(feed.points) || feed.points.length < 2 || !bytes;
  const span = Number(d?.span) || Number(bytes?.span) || 0;
  const avg = (v) => (blank || !span ? '—' : v > 0 ? fmtSpeed(Math.round(v / span)) : '0 B/s');
  const val = (v) => (blank ? '—' : fmtBytes(v));
  const cells = {
    sideRangeDl: val(bytes?.dl || 0),
    sideRangeUp: val(bytes?.up || 0),
    statsSparkDl: val(bytes?.dl || 0),
    statsSparkUp: val(bytes?.up || 0),
    statsSparkAvgDl: avg(bytes?.dl || 0),
    statsSparkAvgUp: avg(bytes?.up || 0),
  };
  for (const [id, text] of Object.entries(cells)) {
    const el = document.getElementById(id);
    if (el && el.textContent !== text) el.textContent = text;
  }
  // 区间那行的抬头：跟着所选窗口走，实际覆盖多久放 title（数据还没攒满时要能看出来）
  const lab = document.getElementById('cumRangeLab');
  const labText = sparkRangeText(feed) || sparkNominalText();
  if (lab && lab.textContent !== labText) lab.textContent = labText;
  if (lab) {
    const cover = span > 0 && SPARK.win && span < SPARK.win * 0.9
      ? tr('实际已统计 {v}', { v: sparkSpanText(span) })
      : '';
    if (lab.title !== cover) lab.title = cover;
  }
}

/** 让所有窗口切换按钮的高亮跟上当前选择（侧边栏和概览各一组） */
function paintSparkWindow() {
  $$('[data-spark-win]').forEach((btn) => {
    const on = Number(btn.dataset.sparkWin) === SPARK.win;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function setSparkWindow(win) {
  const next = Number(win);
  if (!SPARK_WINDOWS.includes(next) || next === SPARK.win) return;
  SPARK.win = next;
  localStorage.setItem(SPARK_LS, String(next));
  // 旧窗口的数据先清掉：留着会让新窗口的前一帧画着旧曲线、配着新标签
  SPARK.data = null;
  SPARK.at = 0;
  paintSpark();
  loadSpark(true);
}

/* 概览里的按钮是打开时才生成的，所以走事件委托而不是逐个绑定 */
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-spark-win]');
  if (btn) setSparkWindow(btn.dataset.sparkWin);
});

async function loadSpark(force = false) {
  const now = Date.now();
  if (SPARK.busy) return;
  // 窗口越长回的点越多，别拿 4 秒一轮的节奏去拉一天的曲线
  const minGap = SPARK.win > 3600 ? 15000 : 4000;
  if (!force && now - SPARK.at < minGap) return;
  SPARK.busy = true;
  const win = SPARK.win;
  try {
    const data = await localJson(`/__speed?window=${win}`);
    // 请求在路上时用户可能又切了窗口，回来的旧数据直接丢掉
    if (win !== SPARK.win) return;
    SPARK.data = data;
    SPARK.at = now;
    paintSpark();
  } catch {
    // 采样还没起来（或者服务端是老版本没有这个端点）：折线空着，不影响别的
  } finally {
    SPARK.busy = false;
  }
}

/* ══════════ 轮询 ══════════ */
let pollTimer = null;
let polling = false;

/**
 * 列表数据只由 /sync/maindata 的增量维护：首帧 rid=0 拿全量（和 info 一样大，但仅此一次），
 * 之后每轮只回变化的字段（几百字节）。全量 /torrents/info 只在首帧之外、遇到未知 hash
 * （增量补不齐）时兜底拉一次——种子多的时候它一次就是近 500KB，没必要每轮都拉。
 */
function applySync(sync) {
  /* 全量更新（首帧或 qB 重连后）就换一张空表，免得留下已经删掉的种子。
     必须把新表写回 state.map —— 之前只在局部变量里换表、只更新 state.list，
     结果 state.map 一直停在初始的空表上：按 hash 查详情的抽屉整块空白，
     多选后 updateRow 也拿不到数据。 */
  if (sync.full_update) state.map = new Map();
  const map = state.map;
  let unknown = false;
  for (const [hash, patch] of Object.entries(sync.torrents || {})) {
    const prev = map.get(hash);
    if (!prev && !sync.full_update) unknown = true; // 没底子的增量，补一次全量更稳妥
    map.set(hash, { ...(prev || {}), ...patch, hash });
  }
  for (const hash of sync.torrents_removed || []) map.delete(hash);
  if (sync.categories) state.categories = { ...state.categories, ...sync.categories };
  if (sync.categories_removed?.length) {
    const next = { ...state.categories };
    for (const c of sync.categories_removed) delete next[c];
    state.categories = next;
  }
  state.list = [...map.values()];
  return unknown;
}

async function refreshFullList() {
  const torrents = await apiJson('/torrents/info');
  if (!Array.isArray(torrents)) throw new Error('bad list');
  state.list = torrents;
  state.map = new Map(torrents.map((t) => [t.hash, t]));
}

async function tick() {
  if (polling) return;
  polling = true;
  try {
    const sync = await apiJson(`/sync/maindata?rid=${state.rid}`);
    if (!sync || typeof sync !== 'object') throw new Error('bad sync');
    const unknown = applySync(sync);
    /* 种子集合没变化就别重排整张表：visibleTorrents() 要对每个种子做一遍
       filter + sort，几百条时这一项就是轮询里最贵的一步，而 qB 大多数轮次
       只回 server_state（速度、剩余空间），跟列表无关。 */
    let changed = Boolean(sync.full_update)
      || Object.keys(sync.torrents || {}).length > 0
      || (sync.torrents_removed?.length || 0) > 0;
    if (sync.server_state) {
      // 增量响应里 server_state 只包含变化的字段，需要合并
      state.server = { ...state.server, ...sync.server_state };
    }
    if (sync.rid) state.rid = sync.rid;
    if (unknown || !state.list.length) { await refreshFullList(); changed = true; }
    if (state.pending.size) {
      const now = Date.now();
      for (const [h, p] of state.pending) {
        if (now > p.until) { state.pending.delete(h); continue; }
        const t = state.map.get(h);
        if (t) t.state = p.state;
      }
      changed = true; // 乐观更新的状态要落到 DOM 上
    }
    if (state.firstLoad) changed = true;
    // 预约表在服务端，别的设备 / 到点自动开始都会让它变化，这里顺带同步一次（内部限频）
    if (await loadSchedules()) changed = true;
    /* 本地先做一次「已经不用再预约」的清理：种子已经跑起来（到点开始 / 手动继续）时，
       不必等下一轮 15 秒的预约表刷新，徽标立刻消失，避免列表里挂着过期的时间。 */
    for (const h of state.schedules.keys()) {
      const t = state.map.get(h);
      // 只有「确实跑起来了」才清；error / checking 之类的状态仍可能有预约（服务端会按 7 天规则处理），
      // 这里清掉会和 15 秒一次的预约表刷新打架，徽标一闪一闪
      if (t && isRunningState(t)) { state.schedules.delete(h); changed = true; }
    }
    state.firstLoad = false;
    try {
      if (changed) renderRows();
      renderServer();
      paintSpark();      // 每轮把「此刻」的点接到曲线右端，线才会跟着实时速度走
      ensureKinds();
      if (state.detailHash) refreshDetailShell();
    } catch (err) {
      // 渲染层的 bug 不该被当成「连接断开」，打到控制台方便定位
      console.error('[render]', err);
    }
  } catch (err) {
    if (!err.unauthorized) {
      state.connected = false;
      const conn = $('#connText');
      conn.textContent = tr('连接断开');
      conn.className = 'is-offline';
    }
  } finally {
    polling = false;
    schedule();
  }
}

function schedule() {
  clearTimeout(pollTimer);
  if (state.pollMs <= 0) return;
  pollTimer = setTimeout(() => {
    if (document.hidden) { schedule(); return; }
    tick();
  }, state.pollMs);
  return pollTimer;
}

let boostTimer = null;
function refreshNow(boost = true) {
  clearTimeout(pollTimer);
  tick();
  if (boost) {
    // 状态切换在 qBittorrent 端是异步的，追加一次快速复查
    clearTimeout(boostTimer);
    boostTimer = setTimeout(() => { clearTimeout(pollTimer); tick(); }, 900);
  }
}

/* ══════════ 交互：列表事件 ══════════ */
rowsEl.addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (!row) return;
  const hash = row.dataset.hash;

  if (e.target.closest('.check-wrap')) return; // 交给 change
  if (e.target.closest('[data-act="menu"]')) { openTorrentMenu(hash); return; }
  if (e.target.closest('[data-act="cover"]')) { openCoverModal(hash); return; }
  openDetail(hash);
});

rowsEl.addEventListener('change', (e) => {
  const row = e.target.closest('.row');
  if (!row) return;
  const hash = row.dataset.hash;
  if (e.target.checked) state.selected.add(hash);
  else state.selected.delete(hash);
  const el = rowCache.get(hash);
  if (el) { el._v.sel = undefined; updateRow(el, state.map.get(hash)); }
  renderCounts();
});

$('#selectAll').addEventListener('change', (e) => {
  const list = visibleTorrents();
  if (e.target.checked) list.forEach((t) => state.selected.add(t.hash));
  else list.forEach((t) => state.selected.delete(t.hash));
  list.forEach((t) => {
    const el = rowCache.get(t.hash);
    if (el) { el._v.sel = undefined; updateRow(el, t); }
  });
  renderCounts();
});

$('#bulkbar').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-bulk]');
  if (!btn) return;
  const action = btn.dataset.bulk;
  const hashes = [...state.selected];
  if (!hashes.length) return;

  try {
    if (action === 'pause') { await setPaused(hashes, true); toast(tr('已暂停 {n} 项', { n: hashes.length })); }
    else if (action === 'resume') { await setPaused(hashes, false); toast(tr('已恢复 {n} 项', { n: hashes.length })); }
    else if (action === 'delete') {
      const r = await confirmDialog({
        title: tr('删除 {n} 个种子？', { n: hashes.length }),
        desc: tr('种子会从列表中移除，已下载的文件默认保留。'),
        okText: tr('仅删除种子'),
        extraText: tr('同时删除文件'),
      });
      if (!r) return;
      await torrentsAction('delete', hashes, { deleteFiles: r === 'extra' ? 'true' : 'false' });
      await cancelSchedules(hashes);
      hashes.forEach((h) => { state.selected.delete(h); });
      toast(tr('已删除 {n} 项', { n: hashes.length }), 'ok');
    } else if (action === 'clear') {
      state.selected.clear();
    }
    refreshNow();
  } catch (err) {
    toast(err.message || tr('操作失败'), 'err');
  }
});

/* 筛选 */
$('#filterNav').addEventListener('click', (e) => {
  const item = e.target.closest('[data-filter]');
  if (!item) return;
  setFilter(item.dataset.filter);
  if (isMobile()) closeSidebar();
});

$('#chips').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-chip]');
  if (chip) setFilter(chip.dataset.chip);
});

function setFilter(f) {
  state.filter = f;
  state.firstLoad = false;
  resetPaging();
  renderRows();
  $$('#filterNav .nav-item').forEach((el) => el.classList.toggle('is-active', el.dataset.filter === f));
}

$('#catList').addEventListener('click', (e) => {
  const row = e.target.closest('[data-cat]');
  if (!row) return;
  state.category = state.category === row.dataset.cat ? '' : row.dataset.cat;
  state.firstLoad = false;
  resetPaging();
  renderRows();
  if (isMobile()) closeSidebar();
});

$('#tagList').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-tag]');
  if (!chip) return;
  state.tag = state.tag === chip.dataset.tag ? '' : chip.dataset.tag;
  state.firstLoad = false;
  resetPaging();
  renderRows();
});

/* 新建分类 */
$('#newCatBtn').addEventListener('click', async (e) => {
  e.stopPropagation();
  const name = window.prompt(tr('新建分类名称'));
  if (!name || !name.trim()) return;
  try {
    await post('/torrents/createCategory', { category: name.trim() });
    state.categories = await apiJson('/torrents/categories');
    toast(tr('分类已创建'), 'ok');
    renderCounts();
  } catch (err) { toast(err.message, 'err'); }
});

/* 搜索 */
let searchTimer;
$('#searchInput').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const v = e.target.value;
  searchTimer = setTimeout(() => {
    state.q = v;
    state.firstLoad = false;
    resetPaging();
    renderRows();
  }, 120);
});

/* 排序 */
$('#listHead').addEventListener('click', (e) => {
  const col = e.target.closest('[data-sort]');
  if (!col) return;
  const key = col.dataset.sort;
  if (state.sort.key === key) state.sort.dir *= -1;
  else state.sort = { key, dir: key === 'name' || key === 'state' ? 1 : -1 };
  updateSortUI();
  resetPaging();
  renderRows();
});

function updateSortUI() {
  $$('#listHead .col').forEach((col) => {
    const active = col.dataset.sort === state.sort.key;
    col.classList.toggle('active', active);
    col.classList.toggle('desc', active && state.sort.dir === -1);
  });
}

/* ══════════ 详情面板 ══════════ */
const detailEl = $('#detail');
const detailScrim = $('#detailScrim');

async function openDetail(hash) {
  closeViewer(); // 换种子时别把上一个种子的预览留在屏幕上
  // 上一次下拉如果被打断（第二根手指、系统手势），这里把残留的内联位移/透明度清掉；
  // 顺便作废「滑出中」的那一轮关闭，避免刚点开又被自己关掉
  resetDrawer(null, detailEl, detailScrim);
  state.detailHash = hash;
  state.detailData = null;
  state.detailTab = 'files';
  state.fileEdit = false; // 换种子就退出编辑态
  detailEl.classList.add('is-open');
  detailEl.setAttribute('aria-hidden', 'false');
  detailScrim.classList.add('is-open');
  renderDetail();
  try {
    const [props, files, trackers, peak] = await Promise.all([
      apiJson(`/torrents/properties?hash=${hash}`),
      apiJson(`/torrents/files?hash=${hash}`),
      apiJson(`/torrents/trackers?hash=${hash}`),
      // 峰值只有本服务知道（qBittorrent 不存），拿不到就当没有
      localJson(`/__speed/peak?hash=${hash}`).catch(() => null),
    ]);
    state.detailData = { props, files, trackers, peak: peak?.peak || null };
    renderDetail();
  } catch (err) {
    if (!err.unauthorized) toast(err.message, 'err');
  }
}

function closeDetail() {
  state.detailHash = null;
  state.fileEdit = false;
  closeViewer(); // 详情关了，预览也不该留着
  resetDrawer(null, detailEl, detailScrim);
  detailEl.classList.remove('is-open');
  detailEl.setAttribute('aria-hidden', 'true');
  detailScrim.classList.remove('is-open');
}

$('#detailClose').addEventListener('click', closeDetail);
detailScrim.addEventListener('click', closeDetail);

function ringSvg(progress, key) {
  const r = 25;
  const c = 2 * Math.PI * r;
  const off = c * (1 - Math.min(1, Math.max(0, progress)));
  const color = key === 'seed' ? 'var(--up)' : key === 'pause' ? 'var(--text-mute)' : key === 'err' ? 'var(--danger)' : 'var(--accent)';
  return `<div class="ring">
    <svg viewBox="0 0 62 62">
      <circle class="ring-bg" cx="31" cy="31" r="${r}" fill="none" stroke-width="5"/>
      <circle class="ring-fg" cx="31" cy="31" r="${r}" fill="none" style="stroke:${color}" stroke-width="5"
        stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}"/>
    </svg>
    <span>${(progress * 100).toFixed(0)}%</span>
  </div>`;
}

/* ══════════ 媒体预览：详情页里直接看图 / 播视频音频 ══════════ */

const MEDIA_KIND_EXTS = {
  video: new Set(['.mp4', '.m4v', '.webm', '.mkv', '.mov', '.m2ts', '.ts', '.avi', '.wmv', '.flv', '.mpg', '.mpeg', '.3gp', '.3g2']),
  audio: new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.aiff', '.aif']),
  image: new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.bmp', '.svg', '.heic', '.heif']),
};

const MEDIA_LABEL = { image: '图片', video: '视频', audio: '音频' };

function mediaKindOf(name) {
  const ext = (String(name).match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  for (const [kind, set] of Object.entries(MEDIA_KIND_EXTS)) if (set.has(ext)) return kind;
  return '';
}

/** 当前种子里同一类型的文件（图片浏览 / 视频连播就在这个列表里前后翻） */
function mediaFiles(kind) {
  return (state.detailData?.files || []).filter((f) => mediaKindOf(f.name) === kind);
}

function mediaUrl(name, download = false) {
  const q = new URLSearchParams({ hash: state.detailHash || '', name });
  if (download) q.set('download', '1');
  return `/__cover/file?${q}`;
}

let viewerEl = null;
let viewerState = null; // { kind, files, idx, zoom, drag, touch, pinch, lastTap, ... }
const ZOOM_MAX = 6;

function openMediaViewer(kind, startName = '') {
  if (!kind || !state.detailHash) return;
  const files = mediaFiles(kind);
  if (!files.length) return;
  const idx = Math.max(0, files.findIndex((f) => f.name === startName));
  closeViewer();
  viewerState = { kind, files, idx, zoom: null, drag: null, touch: null, pinch: null, lastTap: 0, tapX: 0, tapY: 0, suppressClick: false };
  viewerEl = document.createElement('div');
  viewerEl.className = 'media-viewer';
  viewerEl.setAttribute('role', 'dialog');
  viewerEl.setAttribute('aria-modal', 'true');
  viewerEl.setAttribute('aria-label', tr('{label}预览', { label: tr(MEDIA_LABEL[kind] || '媒体') }));
  viewerEl.tabIndex = -1;
  viewerEl.innerHTML = `
    <div class="mv-bar">
      <div class="mv-title">
        <span class="mv-name"></span>
        <span class="mv-sub"></span>
      </div>
      <div class="mv-zoomctl" hidden>
        <button class="mv-btn mv-zoom-btn" type="button" data-zoom="out" aria-label="缩小" data-i18n-aria="缩小"><svg><use href="#i-zoom-out"/></svg></button>
        <button class="mv-zoomval" type="button" data-zoom="reset" title="恢复原始大小" data-i18n-title="恢复原始大小">100%</button>
        <button class="mv-btn mv-zoom-btn" type="button" data-zoom="in" aria-label="放大" data-i18n-aria="放大"><svg><use href="#i-zoom-in"/></svg></button>
      </div>
      <a class="mv-btn mv-dl" aria-label="下载原文件" data-i18n-aria="下载原文件" title="下载原文件" data-i18n-title="下载原文件"><svg><use href="#i-download"/></svg></a>
      <button class="mv-btn mv-close" type="button" aria-label="关闭" data-i18n-aria="关闭"><svg><use href="#i-x"/></svg></button>
    </div>
    <div class="mv-stage"></div>
    <button class="mv-nav mv-prev" type="button" aria-label="上一个" data-i18n-aria="上一个"><svg><use href="#i-chevron-right"/></svg></button>
    <button class="mv-nav mv-next" type="button" aria-label="下一个" data-i18n-aria="下一个"><svg><use href="#i-chevron-right"/></svg></button>`;
  applyDom(viewerEl);
  document.body.appendChild(viewerEl);
  document.body.classList.add('mv-open');
  const stage = viewerEl.querySelector('.mv-stage');
  viewerEl.addEventListener('click', viewerClick);
  stage.addEventListener('wheel', viewerWheel, { passive: false });
  stage.addEventListener('dblclick', viewerDblClick);
  stage.addEventListener('pointerdown', viewerPointerDown);
  stage.addEventListener('pointermove', viewerPointerMove);
  stage.addEventListener('pointerup', viewerPointerUp);
  stage.addEventListener('pointercancel', viewerPointerUp);
  viewerEl.addEventListener('touchstart', viewerTouchStart, { passive: false });
  viewerEl.addEventListener('touchmove', viewerTouchMove, { passive: false });
  viewerEl.addEventListener('touchend', viewerTouchEnd, { passive: false });
  document.addEventListener('keydown', viewerKey);
  window.addEventListener('resize', viewerResize);
  renderViewer();
  viewerEl.focus({ preventScroll: true });
}

/**
 * 预览失败自动重试一次。
 *
 * 外置盘睡着时，第一个请求要先把盘从停转唤醒，这一步常常比服务端愿意等的更久，
 * 浏览器于是拿到 504 —— 对 <img>/<video> 来说这只是「加载失败」。可盘一旦转起来，
 * 同一个请求几百毫秒就完成了。所以先悄悄重试一次，别急着告诉用户「放不了」。
 *
 * 返回 true 表示「重试已经排上了」，调用方不要再显示兜底提示。
 */
function withRetry(el, url) {
  if (el.dataset.retried === '1') return false;
  el.dataset.retried = '1';
  setTimeout(() => {
    if (!el.isConnected) return;
    // 带上时间戳，绕开浏览器可能对失败请求留下的缓存
    el.src = `${url}&t=${Date.now()}`;
  }, 1200);
  return true;
}

/**
 * 真正停掉一组播放器。只把元素从 DOM 里删掉是不够的。
 *
 * 桌面 Chromium / WebKit 移除播放中的 <video> 时会顺带暂停，但 iOS Safari
 * （含主屏 PWA）不保证：媒体元素离开文档后可以不播画面、却继续输出音频轨，
 * 音频会话和解码器也要等更久才释放 —— 表现就是「预览关了，声音还在响」。
 * 所以显式 pause() 并卸载源，把停播从浏览器实现手里拿回来。
 */
function stopMedia(root) {
  if (!root) return;
  for (const m of root.querySelectorAll('video, audio')) {
    try {
      m.pause();
      m.muted = true; // 兜底：就算音频设备还没释放，也先没有声音
      m.removeAttribute('src'); // 断开 HTTP Range 流
      m.load(); // 空源 load()：中止加载并释放解码器 / 音频会话
    } catch { /* 个别浏览器对已卸载元素调用会抛，忽略 */ }
  }
}

function renderViewer() {
  if (!viewerEl || !viewerState) return;
  const { kind, files, idx } = viewerState;
  const f = files[idx];
  if (!f) return;
  const multi = files.length > 1;
  const url = mediaUrl(f.name);
  const baseName = String(f.name).split('/').pop() || f.name;

  const nameEl = viewerEl.querySelector('.mv-name');
  nameEl.textContent = baseName;
  nameEl.title = f.name;
  const sub = [multi ? `${idx + 1} / ${files.length}` : '', fmtBytes(f.size)];
  if (f.progress != null && f.progress < 1) sub.push(tr('已下载 {n}%', { n: (f.progress * 100).toFixed(0) }));
  viewerEl.querySelector('.mv-sub').textContent = sub.filter(Boolean).join(' · ');
  const dl = viewerEl.querySelector('.mv-dl');
  dl.href = mediaUrl(f.name, true);
  dl.setAttribute('download', baseName);
  viewerEl.querySelector('.mv-prev').hidden = !multi;
  viewerEl.querySelector('.mv-next').hidden = !multi;
  viewerEl.querySelector('.mv-zoomctl').hidden = kind !== 'image';

  const stage = viewerEl.querySelector('.mv-stage');
  stopMedia(stage); // 换片时先把正在播的那个真正停掉（iOS 上仅删 DOM 不够）
  stage.innerHTML = '';
  stage.classList.remove('is-loading');
  viewerState.drag = null;
  viewerState.touch = null;
  viewerState.pinch = null;
  viewerState.zoom = kind === 'image' ? { s: 1, x: 0, y: 0 } : null;
  let el;

  if (kind === 'video') {
    el = document.createElement('video');
    el.controls = true;
    el.autoplay = true;
    el.playsInline = true;
    el.preload = 'metadata';
    el.src = url;
    // 缓冲提示：一开始就显示，能播后消失；中途卡顿再出现
    const buffering = document.createElement('div');
    buffering.className = 'mv-buffering is-on';
    buffering.innerHTML = `<i></i><span>${esc(tr('缓冲中…'))}</span>`;
    stage.appendChild(buffering);
    const showBuf = () => buffering.classList.add('is-on');
    const hideBuf = () => buffering.classList.remove('is-on');
    el.addEventListener('error', () => {
      if (!el.isConnected) return;
      if (withRetry(el, url)) {
        showBuf();
        return;
      }
      viewerFallback(tr('浏览器无法直接播放这个视频。MKV / HEVC / 杜比视界等格式通常需要转码，可以下载后用本地播放器打开。'));
    });
    el.addEventListener('canplay', hideBuf);
    el.addEventListener('playing', hideBuf);
    el.addEventListener('waiting', showBuf);
    el.addEventListener('stalled', showBuf);
  } else if (kind === 'audio') {
    el = document.createElement('audio');
    el.controls = true;
    el.autoplay = true;
    el.src = url;
    el.addEventListener('error', () => {
      if (!el.isConnected) return;
      if (withRetry(el, url)) return;
      viewerFallback(tr('浏览器无法播放这个音频，可能还没下载完成，或编码不受支持。'));
    });
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'mv-zoom';
    el = document.createElement('img');
    el.alt = f.name;
    el.decoding = 'async';
    el.draggable = false;
    el.src = url;
    wrap.appendChild(el);
    stage.classList.add('is-loading');
    el.addEventListener('load', () => {
      stage.classList.remove('is-loading');
      if (viewerState?.zoom) { clampZoom(); applyZoom(); }
    });
    el.addEventListener('error', () => {
      if (!el.isConnected) return;
      if (withRetry(el, url)) {
        // 盘正在转起来：保持 loading 态，别先画一个「无法显示」出来
        stage.classList.add('is-loading');
        return;
      }
      viewerFallback(tr('这张图片无法显示：可能还没下载完，或浏览器不支持该格式（例如 HEIC）。可以下载后用本地应用打开。'));
    });
    stage.appendChild(wrap);
    applyZoom();
  }
  if (kind !== 'image') stage.appendChild(el);

  // 预加载前后两张，翻页时不用等
  if (kind === 'image' && multi) {
    for (const d of [-1, 1]) {
      const n = files[(idx + d + files.length) % files.length];
      if (n) { const im = new Image(); im.src = mediaUrl(n.name); }
    }
  }
}

/* ── 图片缩放 / 平移 ─────────────────────────────────── */

function applyZoom() {
  if (!viewerEl || !viewerState?.zoom) return;
  const z = viewerState.zoom;
  const wrap = viewerEl.querySelector('.mv-zoom');
  if (wrap) wrap.style.transform = `translate3d(${z.x.toFixed(1)}px, ${z.y.toFixed(1)}px, 0) scale(${z.s.toFixed(4)})`;
  viewerEl.classList.toggle('is-zoomed', z.s > 1.001);
  const val = viewerEl.querySelector('.mv-zoomval');
  if (val) val.textContent = `${Math.round(z.s * 100)}%`;
  for (const btn of viewerEl.querySelectorAll('[data-zoom]')) {
    if (btn.dataset.zoom === 'in') btn.disabled = z.s >= ZOOM_MAX - 0.001;
    else if (btn.dataset.zoom === 'out') btn.disabled = z.s <= 1.001;
  }
}

function clampZoom(z = viewerState?.zoom) {
  if (!z) return;
  z.s = Math.min(ZOOM_MAX, Math.max(1, z.s));
  if (z.s <= 1.001) {
    z.s = 1;
    z.x = 0;
    z.y = 0;
    return;
  }
  const stage = viewerEl?.querySelector('.mv-stage');
  const img = stage?.querySelector('.mv-zoom img');
  const maxX = stage && img ? Math.max(0, (img.offsetWidth * z.s - stage.clientWidth) / 2) : 0;
  const maxY = stage && img ? Math.max(0, (img.offsetHeight * z.s - stage.clientHeight) / 2) : 0;
  z.x = Math.min(maxX, Math.max(-maxX, z.x));
  z.y = Math.min(maxY, Math.max(-maxY, z.y));
}

function zoomAt(next, clientX, clientY) {
  if (!viewerEl || !viewerState?.zoom) return;
  const stage = viewerEl.querySelector('.mv-stage');
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  const mx = clientX - (rect.left + rect.width / 2);
  const my = clientY - (rect.top + rect.height / 2);
  const z = viewerState.zoom;
  const u = (mx - z.x) / z.s;
  const v = (my - z.y) / z.s;
  z.s = Math.min(ZOOM_MAX, Math.max(1, next));
  if (z.s <= 1.001) {
    z.s = 1;
    z.x = 0;
    z.y = 0;
  } else {
    z.x = mx - u * z.s;
    z.y = my - v * z.s;
    clampZoom(z);
  }
  applyZoom();
}

function zoomBy(factor) {
  if (!viewerEl || !viewerState?.zoom) return;
  const stage = viewerEl.querySelector('.mv-stage');
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  zoomAt(viewerState.zoom.s * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

function resetZoom() {
  if (!viewerState?.zoom) return;
  viewerState.zoom = { s: 1, x: 0, y: 0 };
  applyZoom();
}

function viewerResize() {
  if (!viewerState?.zoom) return;
  clampZoom();
  applyZoom();
}

/* ── 预览交互 ─────────────────────────────────────────── */

function viewerFallback(message) {
  if (!viewerEl || !viewerState) return;
  const f = viewerState.files[viewerState.idx];
  const stage = viewerEl.querySelector('.mv-stage');
  stopMedia(stage); // 播不了的媒体也别留着占解码器 / 音频会话
  stage.classList.remove('is-loading');
  stage.innerHTML = `
    <div class="mv-fallback">
      <svg><use href="#i-alert"/></svg>
      <p>${esc(message)}</p>
      <div class="mv-fallback-actions">
        <a class="btn btn-soft btn-sm" href="${mediaUrl(f.name, true)}" download>${esc(tr('下载文件'))}</a>
        <a class="btn btn-ghost btn-sm" href="${mediaUrl(f.name)}" target="_blank" rel="noopener">${esc(tr('新标签打开'))}</a>
      </div>
    </div>`;
}

function stepViewer(delta) {
  if (!viewerState || viewerState.files.length < 2) return;
  const n = viewerState.files.length;
  viewerState.idx = (viewerState.idx + delta + n) % n;
  renderViewer();
}

function suppressNextClick() {
  if (!viewerState) return;
  viewerState.suppressClick = true;
  clearTimeout(viewerState.suppressTimer);
  // 防止 preventDefault 没触发 click 时把后续真正的点击也吞掉
  viewerState.suppressTimer = setTimeout(() => { if (viewerState) viewerState.suppressClick = false; }, 500);
}

function viewerClick(ev) {
  if (viewerState?.suppressClick) { viewerState.suppressClick = false; return; }
  const zoomBtn = ev.target.closest('[data-zoom]');
  if (zoomBtn) {
    if (zoomBtn.dataset.zoom === 'in') zoomBy(1.5);
    else if (zoomBtn.dataset.zoom === 'out') zoomBy(1 / 1.5);
    else resetZoom();
    return;
  }
  if (ev.target.closest('.mv-close')) { closeViewer(); return; }
  if (ev.target.closest('.mv-prev')) { stepViewer(-1); return; }
  if (ev.target.closest('.mv-next')) { stepViewer(1); return; }
  if (ev.target === viewerEl || ev.target.classList.contains('mv-stage')) closeViewer();
}

function viewerKey(ev) {
  if (!viewerState) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    closeViewer();
    return;
  }
  if (viewerState.kind === 'image') {
    if (ev.key === '+' || ev.key === '=') { ev.preventDefault(); zoomBy(1.4); return; }
    if (ev.key === '-' || ev.key === '_') { ev.preventDefault(); zoomBy(1 / 1.4); return; }
    if (ev.key === '0') { ev.preventDefault(); resetZoom(); return; }
  }
  if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
    const tag = document.activeElement?.tagName;
    if (tag === 'VIDEO' || tag === 'AUDIO') return; // 让播放器自己快进 / 快退
    if (viewerState.files.length < 2) return;
    ev.preventDefault();
    stepViewer(ev.key === 'ArrowLeft' ? -1 : 1);
  }
}

function viewerWheel(ev) {
  if (!viewerState || viewerState.kind !== 'image') return;
  ev.preventDefault();
  const d = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 120 : ev.deltaY;
  if (!d) return;
  zoomAt(viewerState.zoom.s * Math.exp(-d * 0.0015), ev.clientX, ev.clientY);
}

function viewerDblClick(ev) {
  if (!viewerState || viewerState.kind !== 'image') return;
  if (viewerState.zoom.s > 1.001) resetZoom();
  else zoomAt(2.5, ev.clientX, ev.clientY);
}

function viewerPointerDown(ev) {
  if (!viewerState || viewerState.kind !== 'image' || viewerState.zoom.s <= 1.001) return;
  if (ev.pointerType && ev.pointerType !== 'mouse') return;
  if (ev.button != null && ev.button !== 0) return;
  viewerState.drag = { x: viewerState.zoom.x, y: viewerState.zoom.y, cx: ev.clientX, cy: ev.clientY, moved: false };
  try { ev.currentTarget.setPointerCapture?.(ev.pointerId); } catch { /* 合成事件或指针已释放 */ }
  viewerEl.classList.add('is-dragging');
  ev.preventDefault();
}

function viewerPointerMove(ev) {
  const d = viewerState?.drag;
  if (!d) return;
  const dx = ev.clientX - d.cx;
  const dy = ev.clientY - d.cy;
  if (Math.abs(dx) + Math.abs(dy) > 4) { d.moved = true; suppressNextClick(); }
  const z = viewerState.zoom;
  z.x = d.x + dx;
  z.y = d.y + dy;
  clampZoom(z);
  applyZoom();
  ev.preventDefault();
}

function viewerPointerUp(ev) {
  if (!viewerState?.drag) return;
  viewerState.drag = null;
  viewerEl.classList.remove('is-dragging');
  try { ev.currentTarget.releasePointerCapture?.(ev.pointerId); } catch { /* 已经释放 */ }
}

function viewerTouchStart(ev) {
  if (!viewerState || viewerState.kind !== 'image') return;
  if (ev.target.closest?.('.mv-bar, .mv-nav')) return;
  const z = viewerState.zoom;
  if (ev.touches.length === 2) {
    const [a, b] = ev.touches;
    const rect = viewerEl.querySelector('.mv-stage').getBoundingClientRect();
    viewerState.pinch = {
      d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
      s: z.s,
      x: z.x,
      y: z.y,
      cx: (a.clientX + b.clientX) / 2 - (rect.left + rect.width / 2),
      cy: (a.clientY + b.clientY) / 2 - (rect.top + rect.height / 2),
    };
    viewerState.touch = null;
    suppressNextClick();
    ev.preventDefault();
    return;
  }
  if (ev.touches.length !== 1) return;
  const t = ev.touches[0];
  viewerState.touch = { x: t.clientX, y: t.clientY, panX: z.x, panY: z.y, moved: false };
}

function viewerTouchMove(ev) {
  if (!viewerState || viewerState.kind !== 'image') return;
  if (ev.target.closest?.('.mv-bar, .mv-nav')) return;
  const z = viewerState.zoom;
  if (viewerState.pinch && ev.touches.length >= 2) {
    const [a, b] = ev.touches;
    const p = viewerState.pinch;
    const rect = viewerEl.querySelector('.mv-stage').getBoundingClientRect();
    const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
    const cx = (a.clientX + b.clientX) / 2 - (rect.left + rect.width / 2);
    const cy = (a.clientY + b.clientY) / 2 - (rect.top + rect.height / 2);
    const u = (p.cx - p.x) / p.s;
    const v = (p.cy - p.y) / p.s;
    z.s = Math.min(ZOOM_MAX, Math.max(1, p.s * d / p.d));
    z.x = cx - u * z.s;
    z.y = cy - v * z.s;
    clampZoom(z);
    applyZoom();
    ev.preventDefault();
    return;
  }
  const touch = viewerState.touch;
  if (!touch || ev.touches.length !== 1) return;
  const t = ev.touches[0];
  const dx = t.clientX - touch.x;
  const dy = t.clientY - touch.y;
  if (Math.abs(dx) + Math.abs(dy) > 6) touch.moved = true;
  if (z.s > 1.001) {
    z.x = touch.panX + dx;
    z.y = touch.panY + dy;
    clampZoom(z);
    applyZoom();
    suppressNextClick();
    ev.preventDefault();
  }
}

function viewerTouchEnd(ev) {
  if (!viewerState || viewerState.kind !== 'image') return;
  if (ev.target.closest?.('.mv-bar, .mv-nav')) return;
  if (viewerState.pinch) {
    if (ev.touches.length < 2) {
      viewerState.pinch = null;
      viewerState.lastTap = 0;
      suppressNextClick();
    }
    return;
  }
  const touch = viewerState.touch;
  if (!touch) return;
  const z = viewerState.zoom;
  const t = ev.changedTouches[0];
  const dx = t.clientX - touch.x;
  const dy = t.clientY - touch.y;
  const moved = touch.moved || Math.abs(dx) > 10 || Math.abs(dy) > 10;
  viewerState.touch = null;
  if (moved) {
    suppressNextClick();
    ev.preventDefault();
    if (z.s <= 1.001 && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.2) stepViewer(dx < 0 ? 1 : -1);
    return;
  }
  // 双击 / 双指之外的轻点：桌面用滚轮或按钮，手机用双击放大
  const now = Date.now();
  if (now - viewerState.lastTap < 300 && Math.hypot(t.clientX - viewerState.tapX, t.clientY - viewerState.tapY) < 40) {
    viewerState.lastTap = 0;
    suppressNextClick();
    if (z.s > 1.001) resetZoom();
    else zoomAt(2.5, t.clientX, t.clientY);
    return;
  }
  viewerState.lastTap = now;
  viewerState.tapX = t.clientX;
  viewerState.tapY = t.clientY;
}

function closeViewer() {
  if (!viewerEl) return;
  const el = viewerEl;
  viewerEl = null;
  viewerState = null;
  stopMedia(el); // 先显式停播：iOS Safari 上仅移除 DOM 会让声音继续
  el.remove();
  document.body.classList.remove('mv-open');
  document.removeEventListener('keydown', viewerKey);
  window.removeEventListener('resize', viewerResize);
}

/**
 * 文件页顶部的「预览图片 / 预览视频」入口。
 * 图片集里通常有几十上百张，只靠一个个点文件名翻太累，所以这里按类型做前一 / 后一。
 */
function mediaBarHtml(files) {
  const counts = { image: 0, video: 0, audio: 0 };
  for (const f of files) {
    const k = mediaKindOf(f.name);
    if (k) counts[k]++;
  }
  const btn = (kind, icon, label) => (counts[kind]
    ? `<button class="d-media-btn" type="button" data-browse="${kind}"><svg><use href="#${icon}"/></svg><span>${label}</span><b>${counts[kind]}</b></button>`
    : '');
  const html = btn('image', 'i-image', tr('预览图片')) + btn('video', 'i-play', tr('预览视频')) + btn('audio', 'i-music', tr('预览音频'));
  return html ? `<div class="d-media-bar">${html}</div>` : '';
}

/** 平均速度只存在于 /torrents/properties，切到「信息」页时顺手刷一遍，别拿打开面板那一刻的旧值 */
async function refreshDetailProps() {
  const hash = state.detailHash;
  try {
    const [props, peak] = await Promise.all([
      apiJson(`/torrents/properties?hash=${hash}`),
      localJson(`/__speed/peak?hash=${hash}`).catch(() => null),
    ]);
    if (hash !== state.detailHash || !state.detailData) return;
    state.detailData.props = props;
    state.detailData.peak = peak?.peak || null;
    renderDetail();
  } catch {
    // 拿不到就继续显示旧值，不打扰用户
  }
}

/** 详情页标题下的徽标：qB 状态 + 预约 + 分类 */
function detailBadgeHtml(t) {
  const st = statusOf(t);
  const sched = state.schedules.get(t.hash);
  const schedPill = sched && isPaused(t) ? `<span class="pill queue"><i></i>${esc(tr('预约'))}</span>` : '';
  return `<span class="pill ${st.key}"><i></i>${esc(st.label)}</span>${schedPill}${
    t.category ? `<span class="badge-cat">${esc(t.category)}</span>` : ''
  }`;
}

let detailBadgeKey = '';

/** 详情徽标按「状态 + 预约时间 + 分类 + 语言」做键，没变就不重写 DOM */
function paintDetailBadge(t) {
  const sched = state.schedules.get(t.hash);
  const key = `${t.state}|${t.category || ''}|${sched ? sched.startAt : 0}|${getLang()}`;
  if (key === detailBadgeKey) return;
  detailBadgeKey = key;
  $('#detailBadge').innerHTML = detailBadgeHtml(t);
}

function refreshDetailShell() {
  const t = state.map.get(state.detailHash);
  if (!t) return;
  const el = $('#detailBody');
  if (!el) return;
  // 状态 / 预约徽标变化（到点自动开始、别的设备改了预约）要能反映出来
  paintDetailBadge(t);
  // 只更新速度/进度文字，避免整块重绘打断滚动
  const hero = el.querySelector('.d-hero');
  if (hero) {
    const p = t.progress;
    const ringFg = hero.querySelector('.ring-fg');
    if (ringFg) {
      const r = 25;
      const c = 2 * Math.PI * r;
      ringFg.setAttribute('stroke-dashoffset', (c * (1 - Math.min(1, Math.max(0, p)))).toFixed(1));
    }
    const pctEl = hero.querySelector('.ring span');
    if (pctEl) pctEl.textContent = `${(p * 100).toFixed(0)}%`;
    const dl = hero.querySelector('.v-dl');
    const up = hero.querySelector('.v-up');
    if (dl) dl.textContent = fmtSpeed(t.dlspeed);
    if (up) up.textContent = fmtSpeed(t.upspeed);
  }
}

function renderDetail() {
  const hash = state.detailHash;
  const t = state.map.get(hash);
  if (!t) return;
  const st = statusOf(t);
  const sched = state.schedules.get(hash);

  $('#detailName').textContent = t.name;
  detailBadgeKey = '';
  paintDetailBadge(t);

  const data = state.detailData;
  const body = $('#detailBody');
  const prevScroll = body.scrollTop;

  const files = data?.files || [];
  const trackers = (data?.trackers || []).filter((x) => x.url && !/^\*\*/.test(x.url));
  const props = data?.props || null;

  let tabsHtml = '';
  if (data) {
    tabsHtml = `
      <div class="d-tabs">
        <button class="d-tab ${state.detailTab === 'files' ? 'is-active' : ''}" data-tab="files">${esc(tr('文件 {n}', { n: files.length }))}</button>
        <button class="d-tab ${state.detailTab === 'trackers' ? 'is-active' : ''}" data-tab="trackers">Tracker ${trackers.length}</button>
        <button class="d-tab ${state.detailTab === 'info' ? 'is-active' : ''}" data-tab="info">${esc(tr('信息'))}</button>
      </div>`;
  }

  let tabContent = '';
  if (data) {
    if (state.detailTab === 'files') {
      // 勾选默认锁着：文件列表一排方框太容易被误点（尤其手机上）
      const editing = state.fileEdit;
      const skipped = files.filter((f) => f.priority === 0).length;
      const filesBar = files.length
        ? `<div class="d-files-bar">
            <span class="d-files-sum">${esc(tr('{n} 个文件', { n: files.length }))}${skipped ? esc(tr('已跳过 {n}', { n: skipped })) : ''}</span>
            <button class="btn btn-ghost btn-sm d-file-edit${editing ? ' is-on' : ''}" id="fileEditBtn" type="button">
              <svg><use href="#${editing ? 'i-check' : 'i-list'}"/></svg>${esc(editing ? tr('完成') : tr('修改下载列表'))}
            </button>
          </div>`
        : '';
      tabContent = files.length
        ? mediaBarHtml(files) + filesBar + files.map((f, i) => {
          const kind = mediaKindOf(f.name);
          const done = f.progress >= 1;
          return `
          <div class="file-row${done ? '' : ' is-partial'}${f.priority === 0 ? ' is-skip' : ''}">
            <button class="f-toggle ${f.priority > 0 ? 'on' : ''}" data-file="${i}" data-priority="${f.priority}" type="button"
              ${editing ? '' : 'disabled'} aria-label="${f.priority > 0 ? tr('跳过该文件') : tr('恢复该文件')}">
              <svg><use href="#i-check"/></svg>
            </button>
            <span class="f-name ${f.priority === 0 ? 'is-skip' : ''} ${kind ? 'is-media' : ''}" ${kind ? `data-media="${i}" title="${esc(tr('点击预览'))}"` : ''}>${esc(f.name)}</span>
            <span class="f-size">${fmtBytes(f.size)}</span>
            <span class="f-prog">${(f.progress * 100).toFixed(0)}%</span>
          </div>`;
        }).join('')
        : `<div class="d-empty">${esc(tr('暂无文件信息'))}</div>`;
    } else if (state.detailTab === 'trackers') {
      tabContent = trackers.length
        ? trackers.map((tk) => {
          // 注意：这里不能把循环变量叫 tr —— 会遮住上面 import 进来的翻译函数 tr()
          const s = tk.status;
          const cls = s === 2 ? 'tr-ok' : s === 1 || s === 0 ? 'tr-warn' : 'tr-err';
          const txt = s === 2 ? tr('工作中') : s === 1 ? tr('未联系') : s === 0 ? tr('已禁用') : tr('错误');
          return `<div class="tr-row"><span class="tr-status ${cls}">●</span><span class="tr-url" title="${esc(tk.url)}">${esc(tk.url)}</span><span class="tr-status ${cls}">${txt}</span></div>`;
        }).join('')
        : `<div class="d-empty">${esc(tr('暂无 Tracker'))}</div>`;
    } else {
      tabContent = `
        <div class="kv-grid">
          <div class="kv"><span>${esc(tr('保存路径'))}</span><b>${esc(t.save_path || t.download_path || '—')}</b></div>
          <div class="kv"><span>${esc(tr('种子大小'))}</span><b>${fmtBytes(t.size)}</b></div>
          <div class="kv"><span>${esc(tr('已下载'))}</span><b>${fmtBytes(t.downloaded)}</b></div>
          <div class="kv"><span>${esc(tr('已上传'))}</span><b>${fmtBytes(t.uploaded)}</b></div>
          ${props ? `<div class="kv"><span title="${esc(tr('qBittorrent 统计：累计下载量 / 有效活跃时长'))}">${esc(tr('平均下载'))}</span><b>${fmtSpeed(props.dl_speed_avg)}</b></div>
          <div class="kv"><span title="${esc(tr('qBittorrent 统计：累计上传量 / 有效活跃时长'))}">${esc(tr('平均上传'))}</span><b>${fmtSpeed(props.up_speed_avg)}</b></div>` : ''}
          ${data ? `<div class="kv"><span title="${esc(tr('本服务每 5 秒采样一次取最大值，真实瞬时峰值只会更高；从没跑过的种子显示 —'))}">${esc(tr('峰值下载'))}</span><b>${fmtSpeed(data.peak?.dl || 0)}</b></div>
          <div class="kv"><span title="${esc(tr('本服务每 5 秒采样一次取最大值，真实瞬时峰值只会更高；从没跑过的种子显示 —'))}">${esc(tr('峰值上传'))}</span><b>${fmtSpeed(data.peak?.up || 0)}</b></div>` : ''}
          <div class="kv"><span>${esc(tr('分享率'))}</span><b>${(t.ratio || 0).toFixed(2)}</b></div>
          <div class="kv"><span>${esc(tr('可用性'))}</span><b>${(t.availability ?? 0).toFixed(2)}</b></div>
          <div class="kv"><span>${esc(tr('做种 / 用户'))}</span><b>${t.num_seeds} / ${t.num_leechs}</b></div>
          <div class="kv"><span>${esc(tr('已连接'))}</span><b>${props ? esc(tr('{s} 做种 · {p} 下载', { s: props.seeds, p: props.peers })) : '—'}</b></div>
          <div class="kv"><span>${esc(tr('添加时间'))}</span><b>${fmtDate(t.added_on)}</b></div>
          ${sched ? `<div class="kv"><span>${esc(tr('预约开始'))}</span><b class="v-sched">${esc(fmtSchedule(sched.startAt))}</b></div>` : ''}
          <div class="kv"><span>${esc(tr('完成时间'))}</span><b>${isComplete(t) ? fmtDate(t.completion_on) : '—'}</b></div>
          <div class="kv"><span>${esc(tr('活跃时间'))}</span><b>${fmtDuration(t.time_active)}</b></div>
          <div class="kv"><span>${esc(tr('做种时间'))}</span><b>${fmtDuration(t.seeding_time)}</b></div>
          <div class="kv"><span>${esc(tr('下载 / 上传限速'))}</span><b>${t.dl_limit ? fmtBytes(t.dl_limit) + '/s' : esc(tr('不限'))} / ${t.up_limit ? fmtBytes(t.up_limit) + '/s' : esc(tr('不限'))}</b></div>
          <div class="kv"><span>${esc(tr('哈希'))}</span><b>${t.hash.slice(0, 16)}…</b></div>
          ${props ? `<div class="kv"><span>${esc(tr('分块'))}</span><b>${props.pieces_have} / ${props.pieces_num} · ${fmtBytes(props.piece_size)}</b></div>` : ''}
          ${t.comment ? `<div class="kv"><span>${esc(tr('备注'))}</span><b>${esc(t.comment)}</b></div>` : ''}
        </div>`;
    }
  } else {
    tabContent = '<div class="sk-row"></div><div class="sk-row"></div><div class="sk-row"></div>';
  }

  body.innerHTML = `
    <div class="d-hero">
      <div class="d-cover" data-detail="cover" title="${esc(tr('封面•刮削'))}"><img alt="" loading="lazy" decoding="async" /><svg><use href="#i-inbox"/></svg></div>
      ${ringSvg(t.progress, st.key)}
      <div class="d-hero-info">
        <div class="d-speed">
          <span><svg><use href="#i-download"/></svg><i class="v-dl">${fmtSpeed(t.dlspeed)}</i></span>
          <span><svg><use href="#i-upload"/></svg><i class="v-up">${fmtSpeed(t.upspeed)}</i></span>
        </div>
        <div class="d-speed" style="color:var(--text-mute);font-size:11.5px">
          <span>${fmtBytes(t.downloaded || 0)} / ${fmtBytes(t.size)}</span>
          <span>${isComplete(t) ? esc(tr('分享率 {v}', { v: (t.ratio || 0).toFixed(2) })) : esc(tr('剩余 {eta}', { eta: fmtEta(t.eta) }))}</span>
        </div>
      </div>
    </div>
    ${tabsHtml}
    ${tabContent}
  `;
  const dCover = body.querySelector('.d-cover');
  if (dCover) {
    const k = coverKind(t);
    dCover.className = `d-cover k-${k.cls}${state.coverOn ? '' : ' is-off'}`;
    dCover.querySelector('use').setAttribute('href', `#${k.icon}`);
    const img = dCover.querySelector('img');
    img.addEventListener('load', () => dCover.classList.add('has-img'));
    img.addEventListener('error', () => dCover.classList.remove('has-img'));
    const mode = state.coverMode.get(hash);
    const forced = mode === 'custom' || mode === 'tvdb';
    if (state.coverOn && mode !== 'icon' && (forced || state.coverFlag.get(hash) === 1)) img.src = coverUrl(hash);
  }
  body.scrollTop = prevScroll;

  // 底部操作
  const paused = isPaused(t);
  $('#detailFoot').innerHTML = `
    <button class="btn btn-soft" data-detail="toggle">${paused ? `<svg><use href="#i-play"/></svg>${esc(tr('继续'))}` : `<svg><use href="#i-pause"/></svg>${esc(tr('暂停'))}`}</button>
    <button class="btn btn-ghost" data-detail="cover"><svg><use href="#i-photo"/></svg>${esc(tr('封面•刮削'))}</button>
    <button class="btn btn-ghost" data-detail="menu"><svg><use href="#i-more"/></svg>${esc(tr('更多'))}</button>
    <button class="btn btn-ghost danger" data-detail="delete"><svg><use href="#i-trash"/></svg>${esc(tr('删除'))}</button>
  `;
}

$('#detailBody').addEventListener('click', async (e) => {
  const browseBtn = e.target.closest('[data-browse]');
  if (browseBtn) {
    openMediaViewer(browseBtn.dataset.browse);
    return;
  }
  const mediaEl = e.target.closest('[data-media]');
  if (mediaEl) {
    const f = (state.detailData?.files || [])[Number(mediaEl.dataset.media)];
    if (f) openMediaViewer(mediaKindOf(f.name), f.name);
    return;
  }
  if (e.target.closest('[data-detail="cover"]')) { openCoverModal(state.detailHash); return; }
  const editBtn = e.target.closest('#fileEditBtn');
  if (editBtn) {
    state.fileEdit = !state.fileEdit;
    renderDetail();
    return;
  }
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    state.detailTab = tab.dataset.tab;
    renderDetail();
    if (state.detailTab === 'info') refreshDetailProps();
    return;
  }
  const fileBtn = e.target.closest('[data-file]');
  if (fileBtn) {
    const idx = Number(fileBtn.dataset.file);
    const nextPrio = Number(fileBtn.dataset.priority) === 0 ? 1 : 0;
    try {
      await post('/torrents/filePrio', { hash: state.detailHash, id: idx, priority: nextPrio });
      const files = await apiJson(`/torrents/files?hash=${state.detailHash}`);
      if (state.detailData) state.detailData.files = files;
      renderDetail();
    } catch (err) { toast(err.message, 'err'); }
  }
});

$('#detailFoot').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-detail]');
  if (!btn) return;
  const t = state.map.get(state.detailHash);
  if (!t) return;
  const act = btn.dataset.detail;
  try {
    if (act === 'toggle') {
      await setPaused([t.hash], !isPaused(t));
      toast(isPaused(t) ? tr('已继续') : tr('已暂停'), 'ok');
      refreshNow();
    } else if (act === 'delete') {
      const r = await confirmDialog({
        title: tr('删除这个种子？'),
        desc: t.name,
        okText: tr('仅删除种子'),
        extraText: tr('同时删除文件'),
      });
      if (!r) return;
      await torrentsAction('delete', [t.hash], { deleteFiles: r === 'extra' ? 'true' : 'false' });
      await cancelSchedules([t.hash]);
      closeDetail();
      toast(tr('已删除'), 'ok');
      refreshNow();
    } else if (act === 'menu') {
      openTorrentMenu(t.hash);
    } else if (act === 'cover') {
      openCoverModal(t.hash);
    }
  } catch (err) { toast(err.message, 'err'); }
});

/* ══════════ 操作菜单 ══════════ */
function openSheet(html, title = '') {
  $('#actionList').innerHTML = html;
  const head = $('#sheetTitle');
  head.textContent = title;
  head.title = title;
  openModal('actionModal');
}

function openTorrentMenu(hash) {
  const t = state.map.get(hash);
  if (!t) return;
  const paused = isPaused(t);
  const sched = state.schedules.get(hash);
  openSheet(`
    <button class="action-item" data-menu="toggle"><svg><use href="#${paused ? 'i-play' : 'i-pause'}"/></svg>${esc(paused ? (sched ? tr('立即开始') : tr('继续下载')) : tr('暂停'))}</button>
    ${sched ? `<button class="action-item" data-menu="unschedule"><svg><use href="#i-clock"/></svg>${esc(tr('取消预约'))}<small>${esc(tr('预约 {time}', { time: fmtSchedule(sched.startAt) }))}</small></button>` : ''}
    <button class="action-item" data-menu="force"><svg><use href="#i-activity"/></svg>${esc(t.force_start ? tr('取消强制开始') : tr('强制开始'))}</button>
    <button class="action-item" data-menu="seq"><svg><use href="#i-list"/></svg>${esc(t.seq_dl ? tr('关闭顺序下载') : tr('顺序下载'))}</button>
    <button class="action-item" data-menu="cat"><svg><use href="#i-folder"/></svg>${esc(tr('设置分类'))}<small>${esc(t.category || tr('未分类'))}</small></button>
    <button class="action-item" data-menu="cover"><svg><use href="#i-photo"/></svg>${esc(tr('封面•刮削'))}<small>${esc(tr('自定义 / 目录 / TVDB'))}</small></button>
    <button class="action-item" data-menu="recheck"><svg><use href="#i-refresh"/></svg>${esc(tr('重新校验'))}</button>
    <button class="action-item" data-menu="reannounce"><svg><use href="#i-wifi"/></svg>${esc(tr('重新通告 Tracker'))}</button>
    <button class="action-item danger" data-menu="delete"><svg><use href="#i-trash"/></svg>${esc(tr('删除种子'))}</button>
  `, t.name);
  $('#actionList')._hash = hash;
}

$('#actionList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-menu]');
  if (!btn) return;
  const hash = $('#actionList')._hash;
  const t = state.map.get(hash);
  if (!t) return;
  const act = btn.dataset.menu;

  if (act === 'cat') { openCategorySheet(hash); return; }
  if (act === 'cover') { closeModal('actionModal'); openCoverModal(hash); return; }
  if (act === 'unschedule') {
    closeModal('actionModal');
    try {
      const n = await cancelSchedules([hash]);
      toast(n ? tr('已取消预约') : tr('该种子没有预约'), n ? 'ok' : '');
      renderRows();
    } catch (err) { toast(err.message, 'err'); }
    return;
  }

  closeModal('actionModal');
  try {
    if (act === 'toggle') await setPaused([hash], !isPaused(t));
    else if (act === 'force') await post('/torrents/setForceStart', { hashes: hash, value: t.force_start ? 'false' : 'true' });
    else if (act === 'seq') await post('/torrents/toggleSequentialDownload', { hashes: hash });
    else if (act === 'recheck') await post('/torrents/recheck', { hashes: hash });
    else if (act === 'reannounce') await post('/torrents/reannounce', { hashes: hash });
    else if (act === 'delete') {
      const r = await confirmDialog({
        title: tr('删除这个种子？'), desc: t.name, okText: tr('仅删除种子'), extraText: tr('同时删除文件'),
      });
      if (!r) return;
      await torrentsAction('delete', [hash], { deleteFiles: r === 'extra' ? 'true' : 'false' });
      await cancelSchedules([hash]);
      if (state.detailHash === hash) closeDetail();
      toast(tr('已删除'), 'ok');
    }
    refreshNow();
  } catch (err) { toast(err.message, 'err'); }
});

function openCategorySheet(hash) {
  const t = state.map.get(hash);
  const list = Object.keys(state.categories || {}).sort((a, b) => a.localeCompare(b, localeTag()));
  openSheet(`
    <button class="action-item" data-setcat=""><svg><use href="#i-inbox"/></svg>${esc(tr('未分类'))}</button>
    ${list.map((c) => `<button class="action-item" data-setcat="${esc(c)}"><svg><use href="#i-folder"/></svg>${esc(c)}${t.category === c ? `<small>${esc(tr('当前'))}</small>` : ''}</button>`).join('')}
  `, t.name);
  $('#actionList')._hash = hash;
}

$('#actionList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-setcat]');
  if (!btn) return;
  const hash = $('#actionList')._hash;
  closeModal('actionModal');
  try {
    await post('/torrents/setCategory', { hashes: hash, category: btn.dataset.setcat });
    toast(tr('分类已更新'), 'ok');
    refreshNow();
  } catch (err) { toast(err.message, 'err'); }
});

/* ══════════ 封面：上传 / 挑选 / 图标 ══════════ */
let coverHash = null;

async function coverPost(path, body, hash = coverHash) {
  const res = await fetch(`${path}?hash=${hash}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || tr('操作失败'));
  return data;
}

async function uploadCoverFile(hash, file, quiet = false) {
  if (!/^image\//.test(file.type)) { toast(tr('请选择图片文件'), 'err'); return false; }
  if (file.size > 8 * 1024 * 1024) { toast(tr('图片请控制在 8MB 以内'), 'err'); return false; }
  try {
    const res = await fetch(`/__cover/upload?hash=${hash}`, { method: 'POST', body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || tr('上传失败'));
    state.coverMode.set(hash, 'custom');
    bumpCover(hash);
    if (coverHash === hash) afterCoverChange(hash);
    else if (!quiet) toast(tr('封面已设置'), 'ok');
    return true;
  } catch (err) {
    toast(err.message || tr('封面上传失败'), 'err');
    return false;
  }
}

/** 后端按文件权重视定的类型回填；变了就重画这一行 */
function setCoverKind(hash, kind) {
  if (!kind || state.coverKind.get(hash) === kind) return;
  state.coverKind.set(hash, kind);
  state.kindAsked.add(hash);
  const el = rowCache.get(hash);
  if (el) el._v.coverKey = null;
  renderRows();
  if (coverHash === hash) paintCoverBig();
}

/** 弹窗里把判定依据摆出来，方便看出「为什么是这个图标」 */
function showCoverKind(hash, weights) {
  const el = $('#coverKind');
  if (!el) return;
  const meta = KIND_META[state.coverKind.get(hash) || 'other'] || KIND_META.other;
  const w = weights || {};
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  let detail = '';
  if (total > 0) {
    const top = Object.entries(w).sort((a, b) => b[1] - a[1])[0];
    detail = tr(' · 体积占 {n}%', { n: Math.round((top[1] / total) * 100) });
  }
  el.textContent = tr('判定类型：{label}', { label: tr(meta.label) }) + detail;
}

function paintCoverBig() {
  const t = state.map.get(coverHash);
  if (!t) return;
  const k = coverKind(t);
  const box = $('#coverBig');
  box.className = `cover-big k-${k.cls}`;
  box.innerHTML = `<img alt="" /><svg><use href="#${k.icon}"/></svg>`;
  const img = box.querySelector('img');
  img.addEventListener('load', () => box.classList.add('has-img'));
  img.addEventListener('error', () => box.classList.remove('has-img'));
  if (state.coverMode.get(coverHash) === 'icon') img.removeAttribute('src');
  else img.src = coverUrl(coverHash);
}

/**
 * 「刮削信息 → 媒体目录」状态行。
 * 写盘是**手动**动作：只有用户点按钮时才会去碰媒体盘，这样盘在休眠、或者服务
 * 没有卷权限时，用户能明确看到失败原因，而不是靠后台悄悄重试。
 */
function renderMeta(meta) {
  const bar = $('#metaBar');
  const apply = $('#coverApply');
  const remove = $('#coverMetaRemove');
  const text = $('#metaText');
  if (!meta) { bar.hidden = true; remove.hidden = true; return; }
  bar.hidden = false;
  const n = meta.count || 0;
  text.className = `meta-text ${{ written: 'is-ok', stale: 'is-warn', error: 'is-err' }[meta.status] || ''}`.trim();
  let label = meta.message ? tr(meta.message) : tr('尚未写入媒体目录');
  if (meta.status === 'written' && n) label += tr('（{n} 个文件）', { n });
  text.textContent = label;
  text.title = meta.dir ? shortPath(meta.dir) : label;
  // 换成自定义图 / 图标后不再有可生成的 NFO，只留「移除」
  apply.hidden = meta.canApply === false;
  remove.hidden = !(n > 0);
}

function afterCoverChange(hash = coverHash) {
  bumpCover(hash);
  paintCoverBig();
  loadCoverCandidates(hash);
  refreshMediaTitles(); // 刮削 / 放弃都可能改媒体名，列表标题跟着变
}

async function loadCoverCandidates(hash, opts = {}) {
  let data = null;
  try {
    data = await fetch(`/__cover/candidates?hash=${hash}${opts.refresh ? '&refresh=1' : ''}`).then((r) => r.json());
  } catch { /* 下面统一处理 */ }
  if (coverHash !== hash) return; // 已经切到别的种子
  renderMeta(data?.meta || null);
  // 重扫之后封面可能换了（后端已作废旧缓存）：顶一下版本号让 <img> 重新取
  if (opts.refresh) { bumpCover(hash); paintCoverBig(); }
  const grid = $('#coverGrid');
  if (!data || data.error) {
    $('#coverMode').textContent = tr('目录不可用');
    $('#coverDir').textContent = '';
    $('#coverCount').textContent = '';
    grid.innerHTML = `<div class="cover-empty">${esc(tr('读取不到这个种子的目录'))}</div>`;
    return;
  }
  state.coverMode.set(hash, data.mode);
  if (data.kind) setCoverKind(hash, data.kind);
  showCoverKind(hash, data.weights);
  if (data.readError) {
    // 读盘失败（超时 / 没有磁盘权限）：说清楚原因，别显示成「目录里没图」
    $('#coverCount').textContent = tr('读取失败');
    grid.innerHTML = `<div class="cover-empty">${esc(tr('读取这个目录失败（超时或没有磁盘访问权限）。缓存里的封面不受影响；需要重新扫描时可稍后再试。'))}</div>`;
    paintCoverBig();
    return;
  }
  if (!data.dir) {
    // 单文件种子直接躺在共享下载目录里：不去扫别人的图，直接引导上传
    $('#coverMode').textContent = data.mode === 'custom' ? tr('当前：自定义图片') : tr('当前：类型图标');
    $('#coverDir').textContent = tr('没有独立目录');
    $('#coverCount').textContent = '';
    grid.innerHTML = `<div class="cover-empty">${tr('这个种子没有独立目录，为避免误用同目录下别人的图片，目录匹配已跳过。<br>可以自己上传一张。')}</div>`;
    paintCoverBig();
    return;
  }
  $('#coverMode').textContent =
    data.mode === 'custom' ? tr('当前：自定义图片')
      : data.mode === 'tvdb' ? tr('当前：TheTVDB 刮削') + (data.tvdb?.year ? ` (${data.tvdb.year})` : '')
        : data.mode === 'icon' ? tr('当前：类型图标')
          : tr('当前：自动（目录图片 → 类型图标）');
  $('#coverDir').textContent = shortPath(data.dir);
  $('#coverCount').textContent = data.count ? tr('{n} 张', { n: data.count }) : tr('目录里没找到图片');
  grid.innerHTML = data.items.length
    ? data.items.map((it) => `
      <button class="cover-item" data-rel="${esc(it.rel)}" title="${esc(it.name)}">
        <img src="/__cover/raw?hash=${hash}&rel=${encodeURIComponent(it.rel)}" alt="" loading="lazy" decoding="async" />
        <span>${esc(it.name)}</span>
      </button>`).join('')
    : `<div class="cover-empty">${esc(tr('这个种子的目录里没有可用图片，可以自己上传一张'))}</div>`;
  paintCoverBig();
}

async function openCoverModal(hash) {
  const t = state.map.get(hash);
  if (!t) return;
  coverHash = hash;
  $('#coverName').textContent = t.name;
  $('#coverName').title = t.name;
  $('#coverMode').textContent = tr('读取中…');
  $('#coverDir').textContent = '';
  $('#coverCount').textContent = '';
  $('#coverGrid').innerHTML = '<div class="cover-skel"></div><div class="cover-skel"></div><div class="cover-skel"></div><div class="cover-skel"></div>';
  $('#tvdbQuery').value = '';
  $('#tvdbType').value = '';
  $('#tvdbGrid').innerHTML = '';
  $('#coverTvdbName').textContent = '';
  tvdbSetHint('—');
  $('#metaBar').hidden = true; // 先收起，等这个种子的状态回来再显示
  paintCoverBig();
  openModal('coverModal');
  loadCoverCandidates(hash);
  loadTvdbPanel(hash);
}

$('#coverUpload').addEventListener('click', () => $('#coverFile').click());
$('#coverFile').addEventListener('change', async (e) => {
  const file = (e.target.files || [])[0];
  e.target.value = '';
  if (!file || !coverHash) return;
  await uploadCoverFile(coverHash, file);
});

$('#coverIcon').addEventListener('click', async () => {
  if (!coverHash) return;
  try {
    await coverPost('/__cover/mode', { mode: 'icon' });
    state.coverMode.set(coverHash, 'icon');
    afterCoverChange();
    toast(tr('已改成类型图标'), 'ok');
  } catch (err) { toast(err.message, 'err'); }
});

$('#coverAuto').addEventListener('click', async () => {
  if (!coverHash) return;
  try {
    await coverPost('/__cover/mode', { mode: 'auto' });
    state.coverMode.set(coverHash, 'auto');
    afterCoverChange();
    toast(tr('已恢复自动封面'), 'ok');
  } catch (err) { toast(err.message, 'err'); }
});

/**
 * 重新扫描目录。平时封面 / 类型全走缓存，一次盘都不碰；只有这里会真的去读。
 * 后端扫完会作废这个种子的自动封面缓存，前端再顶一下版本号让 <img> 重取。
 */
$('#coverRescan').addEventListener('click', async (e) => {
  if (!coverHash) return;
  const btn = e.currentTarget;
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await loadCoverCandidates(coverHash, { refresh: true });
    toast(tr('已重新扫描目录'), 'ok');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

/**
 * 手动「应用到媒体目录」：把当前刮削到的海报 + NFO 写进种子自己的目录。
 * 只有点这一下才会去读写媒体盘（盘休眠 / 没有卷权限都会把原因直接弹出来），
 * 刮削本身只落本机缓存，不动用户的媒体库。
 */
$('#coverApply').addEventListener('click', async (e) => {
  if (!coverHash) return;
  const btn = e.currentTarget;
  if (btn.disabled) return;
  btn.disabled = true;
  $('#metaText').textContent = tr('正在写入媒体目录…');
  let out = null;
  try {
    out = await coverPost('/__cover/meta/apply', {});
    if (out.ok) toast(tr('已写入媒体目录（{n} 个文件）', { n: (out.files || []).length }), 'ok');
    else toast(tr(out.message || '写入失败'), 'err');
  } catch (err) {
    toast(err.message || tr('写入失败'), 'err');
  } finally {
    btn.disabled = false;
    // 用接口返回的状态直接刷状态行，不再拉一次 candidates：省一次请求，也不去碰盘
    if (out?.meta) renderMeta(out.meta);
  }
});

$('#coverMetaRemove').addEventListener('click', async (e) => {
  if (!coverHash) return;
  if (!window.confirm(tr('从媒体目录删除这个种子的海报和 NFO？'))) return;
  const btn = e.currentTarget;
  if (btn.disabled) return;
  btn.disabled = true;
  let out = null;
  try {
    out = await coverPost('/__cover/meta/remove', {});
    toast(tr(out.message || '已从媒体目录移除'), out.ok ? 'ok' : 'err');
  } catch (err) {
    toast(err.message || tr('移除失败'), 'err');
  } finally {
    btn.disabled = false;
    if (out?.meta) renderMeta(out.meta);
  }
});

$('#coverGrid').addEventListener('click', async (e) => {
  const item = e.target.closest('[data-rel]');
  if (!item || !coverHash) return;
  try {
    await coverPost('/__cover/from-dir', { rel: item.dataset.rel });
    state.coverMode.set(coverHash, 'custom');
    afterCoverChange();
    toast(tr('封面已更换'), 'ok');
  } catch (err) { toast(err.message, 'err'); }
});

/* ══════════ 封面：TheTVDB 刮削 ══════════ */
/* 两段式：先搜作品（带一张默认海报），点进去再挑具体哪张海报 */

let tvdbStage = 'cand'; // cand = 搜索结果；art = 某部作品的海报列表
let tvdbLast = null;    // 当前展开的作品 { id, type, name, year }
let tvdbItems = [];     // 上一次的搜索结果：从海报页返回时直接用，不再重新联网烧额度
let tvdbSel = -1;       // 列表里选中的第几条（右边简介跟着它走）
let tvdbCandHint = '';  // 搜索完成时的那句提示，返回列表时原样恢复

function tvdbSetHint(text, busy = false) {
  const el = $('#coverTvdbHint');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-busy', busy);
}

/** 切换「列表+简介」/「海报网格」两块，顺带把弹窗拉宽一点给双栏腾地方 */
function tvdbShowStage(stage) {
  const card = $('#tvdbGrid').closest('.cover-card');
  if (card) card.classList.toggle('is-wide', stage === 'cand');
  $('#tvdbSplit').hidden = stage !== 'cand';
  $('#tvdbGrid').hidden = stage !== 'art';
}

function tvdbSkeleton(n = 5, stage = 'cand') {
  tvdbStage = stage;
  if (stage === 'cand') {
    tvdbSel = -1;
    tvdbItems = [];
    $('#tvdbList').innerHTML = Array.from({ length: n }, () => '<div class="tvdb-row-skel"></div>').join('');
    $('#tvdbSide').innerHTML = '<div class="tvdb-side-skel"></div>';
    $('#tvdbSide').hidden = false; // 骨架屏也保持两栏，别让列表宽度跳一下
    tvdbShowStage('cand');
    return;
  }
  $('#tvdbGrid').innerHTML = Array.from({ length: n }, () => '<div class="cover-skel"></div>').join('');
  tvdbShowStage('art');
}

function tvdbDisabled(text) {
  tvdbSetHint(text);
  tvdbShowStage('cand');
  $('#tvdbSide').hidden = true;
  $('#tvdbSide').innerHTML = '';
  $('#tvdbList').innerHTML = `<div class="cover-empty">${esc(text)}<br>${esc(tr('到「设置 → TheTVDB 刮削」里填上自己的 API Key 就能用。'))}</div>`;
}

/** 右边那块：大海报 + 片名 + 年份类型 + 简介 + 两个动作 */
function tvdbRenderSide(it) {
  const side = $('#tvdbSide');
  if (!it) {
    side.hidden = true;
    side.innerHTML = '';
    return;
  }
  const meta = [
    it.type === 'movie' ? tr('电影') : tr('剧集'),
    it.year || '',
    it.nameEn && it.nameEn !== it.name ? it.nameEn : '',
  ].filter(Boolean).join(' · ');
  side.hidden = false;
  side.innerHTML = `
    <div class="tvdb-side-pic">${it.image
      ? `<img src="${esc(it.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
      : '<svg><use href="#i-image"/></svg>'}</div>
    <div class="tvdb-side-body">
      <h3 class="tvdb-side-title">${esc(it.name)}</h3>
      <p class="tvdb-side-meta">${esc(meta)}</p>
      <p class="tvdb-side-desc${it.overview ? '' : ' is-empty'}">${it.overview
        ? esc(it.overview)
        : esc(tr('TheTVDB 上没有简介，点开海报看看对不对得上也一样。'))}</p>
      <div class="tvdb-side-acts">
        <button class="btn btn-primary btn-sm" data-act="posters"><svg><use href="#i-image"/></svg>${esc(tr('看它的海报'))}</button>
        <button class="btn btn-soft btn-sm" data-act="apply"><svg><use href="#i-check"/></svg>${esc(tr('直接套用第一张'))}</button>
      </div>
    </div>`;
}

/** 选中列表里的某一条：高亮 + 右边换成它的简介。选中的那条再点一次就进海报页 */
function tvdbSelect(i) {
  const it = tvdbItems[i];
  tvdbSel = it ? i : -1;
  for (const row of $$('#tvdbList .tvdb-row')) {
    const on = Number(row.dataset.i) === tvdbSel;
    row.classList.toggle('is-on', on);
    row.setAttribute('aria-selected', String(on));
  }
  tvdbRenderSide(it || null);
  // 窄屏是上下堆叠的，点了列表得把简介带进视野，不然像没反应
  if (it && window.matchMedia('(max-width: 900px)').matches) {
    $('#tvdbSide').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function renderTvdbCandidates(items, { select = 0, hint = '' } = {}) {
  tvdbStage = 'cand';
  tvdbLast = null;
  tvdbItems = items;
  $('#tvdbBack').hidden = true;
  tvdbShowStage('cand');
  if (hint) tvdbCandHint = hint;
  if (!items.length) {
    tvdbSel = -1;
    $('#tvdbSide').hidden = true;
    $('#tvdbSide').innerHTML = '';
    $('#tvdbList').innerHTML = `<div class="cover-empty">${esc(tr('TheTVDB 上没搜到，换个名字试试（可以只填英文主标题）'))}</div>`;
    return;
  }
  $('#tvdbList').innerHTML = items.map((it, i) => `
    <button class="tvdb-row" role="option" aria-selected="false" data-i="${i}">
      <span class="tvdb-row-pic">${it.image
        ? `<img src="${esc(it.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
        : '<svg><use href="#i-image"/></svg>'}</span>
      <span class="tvdb-row-txt">
        <b>${esc(it.name)}</b>
        <small>${esc(it.type === 'movie' ? tr('电影') : tr('剧集'))}${it.year ? ` · ${esc(it.year)}` : ''}${it.nameEn && it.nameEn !== it.name ? ` · ${esc(it.nameEn)}` : ''}</small>
      </span>
    </button>`).join('');
  tvdbSelect(items[select] ? select : 0);
}

function renderTvdbPosters(items, meta, { back = true } = {}) {
  tvdbStage = 'art';
  tvdbLast = meta;
  $('#tvdbBack').hidden = !back;
  tvdbShowStage('art');
  if (!items.length) {
    $('#tvdbGrid').innerHTML = `<div class="cover-empty">${esc(tr('这部作品在 TheTVDB 上还没有海报'))}</div>`;
    return;
  }
  $('#tvdbGrid').innerHTML = items.map((a, i) => `
    <button class="cover-item tvdb-item" data-image="${esc(a.image)}" title="${esc(tr('海报 {n}', { n: i + 1 }))}${a.kind === 'backdrop' ? esc(tr('（背景图）')) : ''}">
      <img src="${esc(a.thumb || a.image)}" data-full="${esc(a.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
      <span class="tvdb-cap"><small>${esc(a.kind === 'backdrop' ? tr('背景图') : tr('海报'))} · ${a.lang || '—'}</small></span>
    </button>`).join('');
  // 有些作品只有原图、没有缩略图（缩略图 URL 会 404/403），加载失败就退回原图
  for (const img of $$('#tvdbGrid img[data-full]')) {
    img.addEventListener('error', () => {
      if (img.dataset.full && img.src !== img.dataset.full) img.src = img.dataset.full;
    }, { once: true });
  }
}

async function tvdbSearchNow() {
  if (!coverHash) return;
  const h = coverHash;
  const q = $('#tvdbQuery').value.trim();
  const type = $('#tvdbType').value;
  tvdbSkeleton();
  tvdbSetHint(tr('搜索中…'), true);
  try {
    const res = await fetch(`/__cover/tvdb/search?hash=${h}&q=${encodeURIComponent(q)}&type=${encodeURIComponent(type)}`);
    const data = await res.json().catch(() => ({}));
    if (coverHash !== h) return; // 弹窗已经切到别的种子
    if (!res.ok) throw new Error(data.message || tr('搜索失败'));
    if (!q && data.parsed?.title && $('#tvdbQuery').value.trim() === '') $('#tvdbQuery').value = data.parsed.title;
    // 中英混排的名字会被拆成多个查询词逐个试，说清楚最后是按哪个词搜到的
    const used = data.query && data.query !== (q || data.parsed?.title || '') ? tr(' · 按「{q}」搜到', { q: data.query }) : '';
    const listHint = tr('识别为「{title}」', { title: data.parsed?.title || '—' })
      + (data.parsed?.year ? ` ${data.parsed.year}` : '')
      + (data.parsed?.season ? tr(' 第{n}季', { n: data.parsed.season }) : '')
      + used + ' ' + tr('{n} 个结果', { n: (data.items || []).length });
    renderTvdbCandidates(data.items || [], { hint: listHint });
    tvdbSetHint(listHint);
  } catch (err) {
    tvdbSetHint(tr('搜索失败'));
    tvdbShowStage('cand');
    $('#tvdbSide').hidden = true;
    $('#tvdbSide').innerHTML = '';
    $('#tvdbList').innerHTML = `<div class="cover-empty">${esc(err.message)}</div>`;
  }
}

async function tvdbOpenArt(id, type, name, year, nameEn = '') {
  tvdbSkeleton(6, 'art');
  tvdbSetHint(tr('读取《{name}》的海报…', { name }), true);
  try {
    const res = await fetch(`/__cover/tvdb/art?hash=${coverHash}&id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || tr('读取失败'));
    renderTvdbPosters(data.items || [], { id, type, name, nameEn, year });
    tvdbSetHint(tr('《{name}》· {n} 张可选，点一张套用', { name, n: (data.items || []).length }));
  } catch (err) {
    tvdbSetHint(tr('读取失败'));
    tvdbShowStage('art');
    $('#tvdbGrid').innerHTML = `<div class="cover-empty">${esc(err.message)}</div>`;
  }
}

/** 从海报页返回搜索结果：直接用上次的列表，不再联网重搜（TVDB 额度按请求算） */
function tvdbBackToCandidates() {
  if (!tvdbItems.length) { tvdbSearchNow(); return; }
  renderTvdbCandidates(tvdbItems, { select: tvdbSel < 0 ? 0 : tvdbSel });
  if (tvdbCandHint) tvdbSetHint(tvdbCandHint);
}

/** 右栏「直接套用第一张」：省掉进海报页那一步，取第一张非背景图的海报就套 */
async function tvdbApplyFirst(it, btn) {
  if (!coverHash || !it) return;
  const h = coverHash;
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<svg><use href="#i-refresh"/></svg>${esc(tr('套用中…'))}`;
  try {
    const res = await fetch(`/__cover/tvdb/art?hash=${h}&id=${encodeURIComponent(it.id)}&type=${encodeURIComponent(it.type)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || tr('读取海报失败'));
    const arts = data.items || [];
    const first = arts.find((a) => a.kind !== 'backdrop') || arts[0];
    if (!first) throw new Error(tr('这部作品在 TheTVDB 上还没有海报'));
    await tvdbApply({ id: it.id, type: it.type, image: first.image, name: it.name, nameEn: it.nameEn || '', year: it.year });
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    if (coverHash === h) { btn.disabled = false; btn.innerHTML = old; }
  }
}

async function tvdbApply(meta) {
  if (!coverHash) return;
  try {
    const res = await fetch(`/__cover/tvdb/apply?hash=${coverHash}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(meta),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || tr('套用失败'));
    state.coverMode.set(coverHash, 'tvdb');
    afterCoverChange();
    $('#coverTvdbName').textContent = meta.name ? titled(meta.name) : '';
    tvdbSetHint(meta.name ? tr('已套用《{name}》', { name: meta.name }) + (meta.year ? ` (${meta.year})` : '') : tr('已套用海报'));
    toast(tr('封面已从 TheTVDB 刮削'), 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

$('#tvdbSearch').addEventListener('click', () => tvdbSearchNow());
$('#tvdbQuery').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); tvdbSearchNow(); }
});
$('#tvdbType').addEventListener('change', () => { if ($('#tvdbQuery').value.trim()) tvdbSearchNow(); });
$('#tvdbBack').addEventListener('click', () => tvdbBackToCandidates());

// 列表：点一下看简介，再点一下（或按右边按钮）进海报页
$('#tvdbList').addEventListener('click', (e) => {
  const row = e.target.closest('.tvdb-row');
  if (!row || !coverHash) return;
  const i = Number(row.dataset.i);
  const it = tvdbItems[i];
  if (!it) return;
  if (i === tvdbSel) { tvdbOpenArt(it.id, it.type, it.name, it.year, it.nameEn); return; }
  tvdbSelect(i);
});

$('#tvdbSide').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn || !coverHash) return;
  const it = tvdbItems[tvdbSel];
  if (!it) return;
  if (btn.dataset.act === 'posters') tvdbOpenArt(it.id, it.type, it.name, it.year, it.nameEn);
  else tvdbApplyFirst(it, btn);
});

/**
 * 自动匹配：只要匹配到「够像」的作品，就把它的第一张海报直接套上，不再要求人选。
 * 没把握（分数太低 / 搜不到）时才把候选摆出来让人挑。
 */
let tvdbAutoBusy = false;
async function tvdbAutoMatch({ silent = false } = {}) {
  if (!coverHash || tvdbAutoBusy) return false;
  const h = coverHash;
  tvdbAutoBusy = true;
  if (!silent) { tvdbSkeleton(); tvdbSetHint(tr('自动匹配中…'), true); }
  try {
    const res = await fetch('/__cover/tvdb/auto', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash: h }),
    });
    const data = await res.json().catch(() => ({}));
    if (coverHash !== h) return false; // 弹窗已经切到别的种子
    if (!res.ok) throw new Error(data.message || tr('匹配失败'));
    const r = (data.results || {})[h] || {};
    if (r.ok) {
      state.coverMode.set(h, 'tvdb');
      afterCoverChange(h);
      $('#coverTvdbName').textContent = titled(r.name);
      const label = titled(r.name) + (r.year ? ` (${r.year})` : '');
      // 第一张已经套上了，海报列表也铺出来——想换一张直接点，不用再搜一次
      if (r.arts?.length) renderTvdbPosters(r.arts, { id: r.id, type: r.type, name: r.name, nameEn: r.nameEn || '', year: r.year }, { back: false });
      tvdbSetHint(tr('已套用{label}的第一张海报', { label }) + (r.arts?.length > 1 ? tr('，另有 {n} 张可点选', { n: r.arts.length - 1 }) : ''));
      toast(tr('已套用{label}的海报', { label }), 'ok');
      return true;
    }
    // 没把握就别硬套，把候选摆出来让用户自己点
    const named = r.parsed?.title ? `「${r.parsed.title}」` : '';
    const namedFrom = r.nameFrom === 'file' ? tr('（按种子里的正片文件名）') : '';
    const listHint = r.items?.length
      ? tr('识别为{name}{from}，不敢确定是哪一部，挑一个看看简介', { name: named, from: namedFrom })
      : tr('TheTVDB 上没找到{name}{from}，换个关键词试试（中英混排的名字可以只填英文）', { name: named, from: namedFrom });
    renderTvdbCandidates(r.items || [], { select: 0, hint: listHint });
    tvdbSetHint(listHint);
    return false;
  } catch (err) {
    tvdbSetHint(tr('匹配失败'));
    tvdbShowStage('cand');
    $('#tvdbSide').hidden = true;
    $('#tvdbSide').innerHTML = '';
    $('#tvdbList').innerHTML = `<div class="cover-empty">${esc(err.message)}</div>`;
    return false;
  } finally {
    tvdbAutoBusy = false;
  }
}

$('#tvdbPick').addEventListener('click', () => { tvdbAutoMatch(); });

$('#tvdbGrid').addEventListener('click', async (e) => {
  const item = e.target.closest('.tvdb-item');
  if (!item || !coverHash || tvdbStage !== 'art') return;
  const base = tvdbLast || {};
  await tvdbApply({
    id: base.id,
    type: base.type,
    image: item.dataset.image,
    name: base.name,
    nameEn: base.nameEn || '',
    year: base.year,
  });
});

/** 打开封面弹窗时把 TVDB 区恢复成初始状态，并顺手按种子名预填片名 */
async function loadTvdbPanel(hash) {
  const t = state.map.get(hash);
  $('#coverTvdbName').textContent = '';
  $('#tvdbGrid').innerHTML = '';
  $('#tvdbList').innerHTML = '';
  $('#tvdbSide').innerHTML = '';
  $('#tvdbSide').hidden = true;
  $('#tvdbBack').hidden = true;
  tvdbStage = 'cand';
  tvdbLast = null;
  tvdbItems = [];
  tvdbSel = -1;
  tvdbCandHint = '';
  tvdbShowStage('cand');
  const h = hash;
  try {
    const st = await fetch(`/__cover/tvdb/status?hash=${hash}`).then((r) => r.json());
    if (coverHash !== h) return;
    Object.assign(state.tvdb, {
      enabled: Boolean(st.enabled), configured: Boolean(st.configured), auto: st.auto || 'off', lang: st.lang || 'eng',
    });
    if (!st.configured) { tvdbDisabled(tr('还没配置 TheTVDB')); return; }
    if (!st.enabled) { tvdbDisabled(tr('TheTVDB 刮削已关闭')); return; }
    $('#tvdbQuery').value = st.parsed?.title || t?.name || '';
    $('#tvdbType').value = st.parsed?.isSeries ? 'series' : '';
    if (st.current?.name) {
      $('#coverTvdbName').textContent = titled(st.current.name);
      tvdbSetHint(tr('当前：TheTVDB · {type}{year}', {
        type: st.current.type === 'movie' ? tr('电影') : tr('剧集'),
        year: st.current.year ? ` ${st.current.year}` : '',
      }));
    } else if (st.mode === 'custom' || st.mode === 'icon') {
      // 用户自己设过图（上传 / 粘贴 / 用图标）：打开弹窗别再拿自动匹配把它盖掉
      $('#coverTvdbName').textContent = '';
      tvdbSetHint(st.mode === 'custom' ? tr('当前是自定义图片，想换成刮削海报点「自动匹配」') : tr('当前用的是类型图标，想换海报点「自动匹配」'));
    } else {
      const fromLabel = st.nameFrom === 'file' ? tr('（按种子里的正片文件名）') : '';
      tvdbSetHint(st.parsed?.title
        ? tr('识别为「{title}」{year}{from}，正在自动匹配…', {
          title: st.parsed.title,
          year: st.parsed.year ? ` ${st.parsed.year}` : '',
          from: fromLabel,
        })
        : '—');
      // 还没刮过的种子：打开就把自动匹配跑掉，命中直接套第一张海报，不命中才留候选给人挑
      tvdbAutoMatch({ silent: true });
    }
  } catch { tvdbSetHint('—'); }
}

/* ══════════ 弹窗基础 ══════════ */
/* 下拉手势被打断时可能留下内联样式（卡片停在半路、遮罩停在半透明）。
   开和关都先清一遍，等于自带兜底：手势层万一再出岔子，下次打开也是干净的。 */
function resetDrawer(host, card, scrim) {
  if (host) host.classList.remove('is-dragging');
  if (card) {
    card.classList.remove('is-dragging');
    card.style.removeProperty('transition');
    card.style.removeProperty('transform');
    // 作废这一轮关闭：滑出动画跑到一半又被重新打开时，收尾回调据此放手
    card._closeToken = null;
  }
  if (scrim) {
    scrim.classList.remove('is-dragging');
    scrim.style.removeProperty('opacity');
  }
}

function resetModalDrawer(el) {
  resetDrawer(el, el.querySelector('.modal-card, .sheet-card'), el.querySelector('.modal-scrim'));
}

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  resetModalDrawer(el);
  el.hidden = false;
  document.body.dataset.modal = id;
}
function closeModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  resetModalDrawer(el);
  el.hidden = true;
  if (id === 'addModal') closePathMenu();
  delete document.body.dataset.modal;
}

document.addEventListener('click', (e) => {
  const closer = e.target.closest('[data-close]');
  if (closer) { closeModal(closer.dataset.close); return; }
  if (e.target.classList.contains('modal')) {
    if (e.target.id !== 'loginModal' && e.target.id !== 'confirmModal') closeModal(e.target.id);
  }
});

/* ══════════ 抽屉下拉关闭（窄屏） ══════════ */
/* 手机上所有从底部上弹的抽屉（详情 / 操作菜单 / 概览 / 各弹窗）都能按住顶部往下拽关闭：
   · 卡片顶部 64px（拖拽条 + 标题栏）直接接管，不跟内层滚动打架
   · 内容已经滚到顶时继续往下拽也接管（iOS 那套手感），往上推则照常滚动
   · 拽过 88px 或者甩得够快就关，否则弹回去
   登录框不参与（关了就没法用），确认框下拉等同「取消」，Promise 正常结束

   几条踩过坑才补上的硬规矩：
   1. 位移每帧只写一次（rAF）。touchmove 一帧能来好几次、120Hz 机型更密，
      每次 touchmove 都写一遍 style 等于一帧重排好几遍，越拖越沉。
   2. 遮罩是独立图层，只改 opacity（纯合成）；拖拽期间把它的 transition 和
      全屏模糊一起关掉，否则每写一次都会重启过渡 + 重算高斯，遮罩永远慢半拍。
   3. 任何「中途放弃」都必须走同一条收尾路径把内联样式清干净。以前第二根手指
      一落下就直接 `drawerDrag = null` 丢掉引用：卡片停在半路、遮罩停在半透明，
      而 drawerEnd 已经拿不到它，谁也救不回来——「有概率遮罩不消失」就是这个。 */
const DRAWER_TOP_ZONE = 64;   // 顶部这个范围内按住就接管
const DRAWER_DISMISS = 88;    // 拽过这么远就关
const DRAWER_FLICK = 0.55;    // px/ms，甩得够快也关
const DRAWER_DEAD = 6;        // 起手死区，手指抖一下不算
let drawerDrag = null;
let drawerRaf = 0;

function drawerCardOf(target) {
  const card = target.closest?.('.modal-card, .sheet-card, .detail');
  if (!card) return null;
  const modal = card.closest('.modal');
  if (modal && modal.hidden) return null;
  if (modal && modal.id === 'loginModal') return null;
  if (card.classList.contains('detail') && !card.classList.contains('is-open')) return null;
  return card;
}

/** 卡片对应的遮罩：详情是独立的 scrim，弹窗是 .modal 里那层 .modal-scrim */
function drawerScrimOf(card) {
  if (card.classList.contains('detail')) return detailScrim;
  return card.closest('.modal')?.querySelector('.modal-scrim') || null;
}

/** 遮罩跟着手指走：p = 0 全黑，1 全透明；null 表示清掉内联样式回到 CSS 值 */
function drawerFade(g, p) {
  if (!g.scrim) return;
  if (p == null) g.scrim.style.removeProperty('opacity');
  else g.scrim.style.opacity = String(Math.max(0, 1 - p));
}

/** 过渡结束回调：以 transitionend 为准（系统降级动画时长会变），定时器兜底防漏 */
function drawerAfter(el, ms, fn) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    el.removeEventListener('transitionend', onEnd);
    clearTimeout(timer);
    fn();
  };
  const onEnd = (e) => { if (e.target === el && e.propertyName === 'transform') finish(); };
  el.addEventListener('transitionend', onEnd);
  const timer = setTimeout(finish, ms + 120);
}

/** 一帧一次：把累计位移和遮罩透明度写下去 */
function drawerFrame() {
  drawerRaf = 0;
  const g = drawerDrag;
  if (!g || !g.active) return;
  // 越拖越沉：过了卡片高度之后基本拉不动，手感上「拽到底了」
  const y = g.dy <= g.h ? g.dy : g.h + (g.dy - g.h) * 0.25;
  g.y = y;
  g.card.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
  drawerFade(g, Math.min(1, g.dy / (g.h * 1.1)));
  g.trail.push({ y, t: performance.now() });
  if (g.trail.length > 6) g.trail.shift();
}

function drawerClose(card) {
  const modal = card.closest('.modal');
  if (card.classList.contains('detail')) { closeDetail(); return; }
  if (!modal) return;
  // 确认框走「取消」按钮，让它自己的 Promise 正常结束，不是直接 hidden
  const cancel = modal.id === 'confirmModal' ? modal.querySelector('#confirmCancel') : null;
  if (cancel) { cancel.click(); return; }
  closeModal(modal.id);
}

document.addEventListener('touchstart', (e) => {
  // 上一次手势要是没等到 touchend / touchcancel（系统手势抢走、页面被切走之类），
  // 这里把它当成「取消」收掉，免得整套下拉手势永久失效
  if (drawerDrag && performance.now() - drawerDrag.t0 > 5000) drawerEnd(true);
  if (drawerDrag || e.touches.length !== 1) return;
  if (!window.matchMedia('(max-width: 900px)').matches) return;
  const card = drawerCardOf(e.target);
  if (!card) return;
  // 入场动画还在跑的时候别抢：那会儿 transform 归 keyframes 管，拖了也不跟手
  if (card.getAnimations?.().some((a) => a.playState === 'running')) return;

  const scroller = card.querySelector('.modal-body, .detail-body, .action-list');
  const t = e.touches[0];
  const inTop = t.clientY - card.getBoundingClientRect().top <= DRAWER_TOP_ZONE;
  // 表单控件上往下拽多半是想选中文字，只在滚到顶的空白区域才接管
  if (!inTop && (!scroller || scroller.scrollTop > 0)) return;
  if (!inTop && e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;

  const now = performance.now();
  drawerDrag = {
    card, scroller,
    host: card.closest('.modal'),          // 弹窗本体：模糊在它身上，拖拽期间要摘掉
    scrim: drawerScrimOf(card),
    x0: t.clientX, y0: t.clientY, dx: 0, dy: 0, y: 0,
    active: false, inTop,
    t0: now, trail: [{ y: 0, t: now }],
    h: card.offsetHeight || 320,
  };
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  const g = drawerDrag;
  if (!g) return;

  // 多指（另一只手搭上来 / 系统手势抢走）：这次不拉了，按「取消」弹回去。
  // 绝不能只把 drawerDrag 置空——那样卡片和遮罩就永远停在半路
  if (e.touches.length !== 1) { drawerEnd(true); return; }

  const t = e.touches[0];
  g.dy = t.clientY - g.y0;
  g.dx = t.clientX - g.x0;

  if (!g.active) {
    // 还没进入拖拽，此时没有任何内联样式，直接放手是安全的
    if (g.dy < -DRAWER_DEAD) { drawerDrag = null; return; }        // 往上推 → 交给滚动
    if (g.dy < DRAWER_DEAD) return;                                // 还没走够，先不动
    if (Math.abs(g.dx) > g.dy) { drawerDrag = null; return; }      // 横向手势
    if (!g.inTop && g.scroller && g.scroller.scrollTop > 0) { drawerDrag = null; return; }
    g.active = true;
    g.card.classList.add('is-dragging');
    g.scrim?.classList.add('is-dragging');
    g.host?.classList.add('is-dragging');
  }

  e.preventDefault();
  // 一次 touchmove 只记数字，真正写样式留到下一帧（多次合并成一次）
  if (!drawerRaf) drawerRaf = requestAnimationFrame(drawerFrame);
}, { passive: false });

function drawerEnd(canceled = false) {
  const g = drawerDrag;
  drawerDrag = null;
  if (drawerRaf) { cancelAnimationFrame(drawerRaf); drawerRaf = 0; }
  if (!g) return;

  const card = g.card;
  // 只是点了一下、没真正进入拖拽：没有内联样式要回滚
  if (!g.active) { g.scrim?.classList.remove('is-dragging'); return; }

  // 速度只看最近 90ms：先按住停一会儿再甩，整段平均下来会被算成龟速
  const now = performance.now();
  // 抬得比一帧还快时 drawerFrame 可能还没跑过，用当前位移兜底
  if (!g.y) g.y = Math.min(g.dy, g.h);
  while (g.trail.length > 1 && now - g.trail[0].t > 90) g.trail.shift();
  const tail = g.trail[0];
  const v = (g.y - tail.y) / Math.max(16, now - tail.t);
  const close = !canceled && (g.dy > DRAWER_DISMISS || (g.dy > 32 && v > DRAWER_FLICK));

  // 先摘 is-dragging（它带 transition:none !important），再写内联过渡：
  // 这一帧的起点就是手指当前的位置，动作不会跳
  card.classList.remove('is-dragging');
  g.scrim?.classList.remove('is-dragging');
  g.host?.classList.remove('is-dragging');
  card.style.transition = `transform ${close ? 200 : 240}ms cubic-bezier(.32,.72,0,1)`;

  if (close) {
    card.style.transform = `translate3d(0, ${g.h}px, 0)`;
    drawerFade(g, 1);
  } else {
    card.style.transform = '';
    drawerFade(g, 0);           // 遮罩回到全黑（走它自己的过渡）
  }

  const epoch = {};
  // 给这张卡打上「这一轮关闭」的标记：200ms 内被重新打开时 resetDrawer 会把它抹掉
  card._closeToken = epoch;
  drawerAfter(card, close ? 200 : 240, () => {
    if (card._closeToken !== epoch) return;      // 期间被重新打开了，样式已经归新的那次管
    card._closeToken = null;
    if (drawerDrag && drawerDrag.card === card) return; // 期间又开始拖它了
    if (close) drawerClose(card);
    resetDrawer(g.host, card, g.scrim);
  });
}
document.addEventListener('touchend', () => drawerEnd());
document.addEventListener('touchcancel', () => drawerEnd(true));

function confirmDialog({ title, desc, okText, extraText, danger = true }) {
  return new Promise((resolve) => {
    $('#confirmTitle').textContent = title;
    $('#confirmDesc').textContent = desc || '';
    const ok = $('#confirmOk');
    ok.textContent = okText || tr('确定');
    ok.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    const foot = ok.parentElement;
    $$('[data-extra]', foot).forEach((n) => n.remove());
    if (extraText) {
      const b = document.createElement('button');
      b.className = 'btn btn-ghost';
      b.dataset.extra = '1';
      b.textContent = extraText;
      foot.insertBefore(b, ok);
    }
    openModal('confirmModal');

    const done = (v) => {
      closeModal('confirmModal');
      $('#confirmModal').removeEventListener('click', onClick);
      resolve(v);
    };
    const onClick = (e) => {
      if (e.target.id === 'confirmOk') done('ok');
      else if (e.target.id === 'confirmCancel') done(null);
      else if (e.target.closest('[data-extra]')) done('extra');
    };
    $('#confirmModal').addEventListener('click', onClick);
  });
}

/* ══════════ Toast ══════════ */
function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<i></i><span></span>`;
  el.querySelector('span').textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => {
    el.classList.add('is-out');
    setTimeout(() => el.remove(), 220);
  }, 2400);
}

/* ══════════ 添加种子 ══════════ */
/* 添加方式：file = 种子文件（默认），link = 链接 / Magnet。可在设置里改默认 */
let addMode = localStorage.getItem(LS.addMode) === 'link' ? 'link' : 'file';
let addFiles = [];

$('#addBtn').addEventListener('click', openAddModal);
$('#fabAdd').addEventListener('click', openAddModal);
$('#emptyAddBtn').addEventListener('click', openAddModal);

async function loadPrefs() {
  if (state.prefs) return state.prefs;
  try { state.prefs = await apiJson('/app/preferences'); } catch { state.prefs = {}; }
  return state.prefs;
}

/* ── 保存路径：历史下拉 ───────────────────────────────── */
const PATH_LS = 'qb.paths';
const PATH_MAX = 12;
const pathMenuState = { open: false, items: [], active: -1, filtering: false };

const trimPath = (p) => String(p ?? '').trim().replace(/(.)\/+$/, '$1');

function readPathHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(PATH_LS) || '[]');
    return Array.isArray(raw)
      ? raw.map(trimPath).filter((p, i, a) => p && a.indexOf(p) === i).slice(0, PATH_MAX)
      : [];
  } catch { return []; }
}

function rememberPath(p) {
  const path = trimPath(p);
  if (!path) return;
  localStorage.setItem(PATH_LS, JSON.stringify([path, ...readPathHistory().filter((x) => x !== path)].slice(0, PATH_MAX)));
}

/* 汇总现有种子用过的目录，按使用量排序 */
function pathStats() {
  const map = new Map();
  for (const t of state.list) {
    const p = trimPath(t.save_path);
    if (!p) continue;
    const e = map.get(p) || { path: p, count: 0, last: 0 };
    e.count += 1;
    if ((t.added_on || 0) > e.last) e.last = t.added_on || 0;
    map.set(p, e);
  }
  return map;
}

function pathOptions() {
  const stats = pathStats();
  const def = trimPath(state.prefs?.save_path);
  const opts = [];
  const seen = new Set();
  const push = (path, group, badge, accent = false) => {
    const p = trimPath(path);
    if (!p || seen.has(p)) return;
    seen.add(p);
    opts.push({ path: p, group, badge, accent });
  };

  // 默认路径置顶，其次是最近用过的，最后是种子库里常用的目录
  push(def, tr('默认路径'), tr('默认'), true);
  readPathHistory().forEach((p) => push(p, tr('最近使用'), stats.get(p)?.count ? `${stats.get(p).count}` : ''));
  [...stats.values()]
    .filter((e) => !seen.has(e.path))
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, 8)
    .forEach((e) => push(e.path, tr('常用目录'), `${e.count}`));

  return opts;
}

const pathBase = (p) => {
  const parts = String(p).split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '/';
};

function pathHighlight(text, q) {
  const s = String(text ?? '');
  if (!q) return esc(s);
  const i = s.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return esc(s);
  return esc(s.slice(0, i)) + '<mark>' + esc(s.slice(i, i + q.length)) + '</mark>' + esc(s.slice(i + q.length));
}

function updatePathHint() {
  const hint = $('#pathHint');
  if (!hint) return;
  const p = trimPath($('#addPath').value);
  if (!p) { hint.textContent = ''; return; }
  const def = trimPath(state.prefs?.save_path);
  const st = pathStats().get(p);
  hint.textContent = def && p === def ? tr('默认路径') : st ? tr('已存 {n} 个种子', { n: st.count }) : tr('新目录');
}

function positionPathMenu() {
  const menu = $('#pathMenu');
  const wrap = $('.path-input');
  if (menu.hidden || !wrap) return;
  const r = wrap.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.visualViewport?.height || window.innerHeight;
  const width = Math.min(Math.max(r.width, 280), Math.min(520, vw - 24));
  const left = Math.max(12, Math.min(r.left, vw - 12 - width));
  const below = vh - r.bottom - 12;
  const above = r.top - 12;
  const flip = below < 190 && above > below;
  menu.style.width = `${width}px`;
  menu.style.left = `${left}px`;
  if (flip) {
    menu.style.top = 'auto';
    menu.style.bottom = `${vh - r.top + 6}px`;
    menu.style.maxHeight = `${Math.min(330, Math.max(140, above))}px`;
  } else {
    menu.style.bottom = 'auto';
    menu.style.top = `${r.bottom + 6}px`;
    menu.style.maxHeight = `${Math.min(330, Math.max(140, below))}px`;
  }
}

function setPathActive(i, scroll = true) {
  const items = $$('#pathMenu .path-item');
  if (!items.length) { pathMenuState.active = -1; return; }
  pathMenuState.active = Math.max(0, Math.min(items.length - 1, i));
  items.forEach((el, k) => el.classList.toggle('is-active', k === pathMenuState.active));
  const el = items[pathMenuState.active];
  if (scroll && el) el.scrollIntoView({ block: 'nearest' });
}

function renderPathMenu() {
  const listEl = $('#pathList');
  const footEl = $('#pathFoot');
  if (!listEl || !footEl) return;
  // 打开时展示完整历史；只有用户主动输入后才按关键词过滤
  const q = pathMenuState.filtering ? $('#addPath').value.trim().toLowerCase() : '';
  const all = pathOptions();
  const list = q ? all.filter((o) => o.path.toLowerCase().includes(q)) : all;
  pathMenuState.items = list;

  if (!list.length) {
    const typed = trimPath($('#addPath').value);
    listEl.innerHTML = `<div class="path-empty">
      <span>${esc(all.length ? tr('没有匹配的历史目录') : tr('还没有历史目录'))}</span>
      ${typed ? `<button class="path-use" type="button" data-path="${esc(typed)}">
        <svg><use href="#i-folder"/></svg>${esc(tr('使用该路径'))}
      </button><small>${esc(typed)}</small>` : ''}
    </div>`;
    footEl.innerHTML = typed ? `<span>${tr('按 <kbd>↵</kbd> 直接使用当前路径')}</span>` : '';
    pathMenuState.active = -1;
    return;
  }

  let html = '';
  let group = '';
  list.forEach((o, i) => {
    if (o.group !== group) {
      group = o.group;
      html += `<div class="path-group">${esc(group)}</div>`;
    }
    html += `<div class="path-item ${i === pathMenuState.active ? 'is-active' : ''}" role="option" data-i="${i}" data-path="${esc(o.path)}">
      <svg class="path-item-ico"><use href="#i-folder"/></svg>
      <span class="path-item-main">
        <span class="path-item-name">${pathHighlight(pathBase(o.path), q)}</span>
        <span class="path-item-path">${pathHighlight(o.path, q)}</span>
      </span>
      ${o.badge ? `<em class="path-item-badge ${o.accent ? 'is-accent' : ''}">${esc(o.badge)}</em>` : ''}
    </div>`;
  });
  listEl.innerHTML = html;

  footEl.innerHTML =
    `<span class="path-kbd">${tr('<kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>↵</kbd> 确认')}</span>` +
    (readPathHistory().length
      ? `<button class="path-clear" type="button" id="pathClear"><svg><use href="#i-trash"/></svg>${esc(tr('清除最近'))}</button>`
      : '<span></span>');

  requestAnimationFrame(() => {
    listEl.classList.toggle('is-scroll', listEl.scrollHeight > listEl.clientHeight + 2);
  });
}

function openPathMenu(fromTyping = false) {
  if (document.body.dataset.modal !== 'addModal') return;
  const menu = $('#pathMenu');
  if (pathMenuState.open && !fromTyping) { positionPathMenu(); return; }
  // 主动点开/聚焦时展示完整历史，输入触发的打开则保留过滤词
  if (!fromTyping) pathMenuState.filtering = false;
  pathMenuState.open = true;
  menu.hidden = false;
  $('.path-input').classList.add('is-open');
  $('#addPath').setAttribute('aria-expanded', 'true');
  const cur = trimPath($('#addPath').value);
  pathMenuState.active = -1;
  renderPathMenu();
  // 打开时把当前值所在项设为高亮，无则不高亮（回车直接提交输入内容）
  const idx = pathMenuState.items.findIndex((o) => o.path === cur);
  setPathActive(idx, false);
  positionPathMenu();
  loadPrefs().then(() => {
    if (!pathMenuState.open) return;
    const typed = trimPath($('#addPath').value);
    renderPathMenu();
    setPathActive(pathMenuState.items.findIndex((o) => o.path === typed), false);
    positionPathMenu();
  });
}

function closePathMenu() {
  const menu = $('#pathMenu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  pathMenuState.open = false;
  pathMenuState.active = -1;
  $('.path-input')?.classList.remove('is-open');
  $('#addPath')?.setAttribute('aria-expanded', 'false');
}

/* 程序自己 focus 时别让 focus 监听把刚关掉的菜单又顶开 */
let quietFocus = false;

function applyPath(p) {
  const path = trimPath(p);
  if (!path) return;
  const input = $('#addPath');
  input.value = path;
  rememberPath(path);
  updatePathHint();
  closePathMenu();
  // 桌面：选完把焦点还给输入框，键盘流可以接着改；手机：绝不能 focus，
  // 否则点一下历史目录就弹软键盘——键盘只在用户主动点编辑框时才该出现
  if (hasSoftKeyboard()) return;
  quietFocus = true;
  input.focus();
  requestAnimationFrame(() => { quietFocus = false; });
}

$('#addPath').addEventListener('focus', () => { if (!quietFocus) openPathMenu(); });
$('#addPath').addEventListener('click', () => openPathMenu());
$('#pathToggle').addEventListener('mousedown', (e) => e.preventDefault());
$('#pathToggle').addEventListener('click', () => {
  if (pathMenuState.open) { closePathMenu(); return; }
  openPathMenu();
  if (pathMenuState.open) setPathActive(0, false);
});
$('#addPath').addEventListener('input', () => {
  pathMenuState.active = -1;
  pathMenuState.filtering = true;
  if (!pathMenuState.open) openPathMenu(true);
  else { renderPathMenu(); positionPathMenu(); }
  updatePathHint();
});

$('#addPath').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!pathMenuState.open) { openPathMenu(); return; }
    const step = e.key === 'ArrowDown' ? 1 : -1;
    const next = pathMenuState.active < 0 ? (step > 0 ? 0 : pathMenuState.items.length - 1) : pathMenuState.active + step;
    setPathActive((next + pathMenuState.items.length) % Math.max(1, pathMenuState.items.length));
  } else if (e.key === 'Backspace' || e.key === 'Delete') {
    pathMenuState.filtering = true;
  } else if (e.key === 'Enter') {
    if (pathMenuState.open && pathMenuState.active >= 0) {
      e.preventDefault();
      const item = pathMenuState.items[pathMenuState.active];
      if (item) applyPath(item.path);
    } else {
      closePathMenu();
      $('#addSubmit').click();
    }
  } else if (e.key === 'Escape') {
    if (pathMenuState.open) { e.preventDefault(); e.stopPropagation(); closePathMenu(); }
  } else if (e.key === 'Tab') {
    closePathMenu();
  }
});

$('#pathMenu').addEventListener('mousedown', (e) => {
  if (e.target.closest('.path-item')) e.preventDefault(); // 保持输入框焦点
});
$('#pathMenu').addEventListener('click', (e) => {
  const clear = e.target.closest('#pathClear');
  if (clear) {
    localStorage.removeItem(PATH_LS);
    renderPathMenu();
    positionPathMenu();
    updatePathHint();
    toast(tr('已清除路径历史'));
    return;
  }
  const use = e.target.closest('.path-use');
  if (use) { applyPath(use.dataset.path); return; }
  const item = e.target.closest('.path-item');
  if (item) applyPath(item.dataset.path);
});

document.addEventListener('mousedown', (e) => {
  if (!pathMenuState.open) return;
  if (e.target.closest('#pathMenu') || e.target.closest('.path-input')) return;
  closePathMenu();
});
window.addEventListener('resize', () => { if (pathMenuState.open) positionPathMenu(); });
document.addEventListener('scroll', () => { if (pathMenuState.open) positionPathMenu(); }, true);
window.visualViewport?.addEventListener('resize', () => { if (pathMenuState.open) positionPathMenu(); });
window.visualViewport?.addEventListener('scroll', () => { if (pathMenuState.open) positionPathMenu(); });

async function openAddModal() {
  fillCategorySelect();
  resetAddCover();
  resetAddSchedule();
  addKwAuto = '';
  addKwDirty = false;
  $('#addKw').value = '';
  applyAddMode(addMode);
  openModal('addModal');
  // 只有「链接 / Magnet」这页才需要弹键盘
  setTimeout(() => { if (addMode === 'link' && !isMobile()) $('#addUrls').focus(); }, 120);
  if (!$('#addPath').value) $('#addPath').value = (await loadPrefs()).save_path || '';
  updatePathHint();
}

/* ── 预约下载：添加框里的时间选择 ─────────────────────── */
/* <input type="datetime-local"> 的 value 是「本地时间」字符串（不带时区），
   这里手工拼，别用 toISOString —— 那是 UTC，东八区会差 8 小时。 */
function toLocalInput(d) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 默认时间：下一个整点（离现在不到 5 分钟就再往后一小时） */
function defaultStartValue() {
  const t = new Date(Date.now() + 60 * 60 * 1000);
  t.setSeconds(0, 0);
  t.setMinutes(0);
  if (t.getTime() - Date.now() < 5 * 60 * 1000) t.setHours(t.getHours() + 1);
  return toLocalInput(t);
}

/** 读时间输入框 → 毫秒时间戳；非法 / 空返回 0 */
function readScheduleInput() {
  const v = $('#addStartAt')?.value || '';
  if (!v) return 0;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function resetAddSchedule() {
  const box = $('#addSchedule');
  if (!box) return;
  box.checked = false;
  const paused = $('#addPaused');
  // 「添加后暂停」是用户自己的选择，跨次打开要保留；预约模式只是临时把它锁成勾上
  const manual = paused._schedWas !== undefined ? paused._schedWas : paused.checked;
  paused.disabled = false;
  paused.checked = manual;
  paused.title = '';
  delete paused._schedWas;
  $('#addStartAt').value = '';
  syncAddScheduleUI();
}

/** 勾选「预约开始时间」后的联动：显示时间输入、锁住「添加后暂停」、改主按钮文案 */
function syncAddScheduleUI() {
  const panel = $('#addSchedPanel');
  if (!panel) return; // 新旧 index.html / app.js 混用的那一小段窗口（?v= 已经错开，这里只做兜底）
  const on = Boolean($('#addSchedule')?.checked);
  panel.hidden = !on;
  const paused = $('#addPaused');
  if (on) {
    if (paused._schedWas === undefined) paused._schedWas = paused.checked;
    paused.checked = true;
    paused.disabled = true;
    paused.title = tr('预约模式下种子会先以暂停状态加入');
  } else {
    paused.disabled = false;
    paused.title = '';
    if (paused._schedWas !== undefined) {
      paused.checked = paused._schedWas;
      delete paused._schedWas;
    }
  }
  const input = $('#addStartAt');
  input.min = toLocalInput(new Date(Date.now() + 60 * 1000));
  if (on && !input.value) input.value = defaultStartValue();
  const hint = $('#addSchedHint');
  if (hint) hint.textContent = on ? fmtSchedule(readScheduleInput()) : '';
  const btn = $('#addSubmit');
  if (btn && !btn.disabled) btn.textContent = on ? tr('预约下载') : tr('开始下载');
}

$('#addSchedule')?.addEventListener('change', () => {
  syncAddScheduleUI();
  // 时间选择区在弹窗底部，勾上后滚过去，别让用户自己在长表单里找
  if ($('#addSchedule').checked) {
    setTimeout(() => $('#addSchedPanel')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 80);
  }
});
$('#addStartAt')?.addEventListener('input', () => {
  const hint = $('#addSchedHint');
  if (hint) hint.textContent = fmtSchedule(readScheduleInput());
});
$('#addStartAt')?.addEventListener('change', () => {
  const hint = $('#addSchedHint');
  if (hint) hint.textContent = fmtSchedule(readScheduleInput());
});

/** 切到某一页：段控高亮 + 面板显隐，都走这里，避免两边状态不一致 */
function applyAddMode(mode) {
  addMode = mode === 'link' ? 'link' : 'file';
  $$('#addSeg .seg-item').forEach((el) => el.classList.toggle('is-active', el.dataset.seg === addMode));
  $$('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== addMode; });
  syncAddKeyword(); // 两种方式各自猜一个关键词，用户改过的就不动
}

$('#addSeg').addEventListener('click', (e) => {
  const item = e.target.closest('[data-seg]');
  if (!item) return;
  applyAddMode(item.dataset.seg);
});

/**
 * 文件名截断：种子名经常又长又多语言，原样铺进拖拽框会把框撑破、把按钮顶走。
 * 中间省略而不是结尾省略——开头是片名，结尾是 .torrent 后缀，两头都是有效信息。
 * 完整名字挂在 title 上，鼠标悬停还能看全。
 */
function shortName(name, max = 40) {
  const s = String(name || '');
  if (s.length <= max) return s;
  const tail = Math.min(12, Math.floor(max / 3)); // 留住后缀 + 少量结尾
  return `${s.slice(0, max - tail - 1)}…${s.slice(-tail)}`;
}

/** 已选文件的提示文案：多选只报第一个名字，个数由前缀说明，全名留在 title 里 */
function dropHintOf(files) {
  if (!files.length) return tr('点击选择或拖入 .torrent 文件'); // 取消选择也要回到初始态
  // 多选时再压短一点，免得「已选择 N 个文件：」加名字之后尾巴孤零零折一行
  const first = shortName(files[0].name, files.length > 1 ? 30 : 40);
  return tr('已选择 {n} 个文件：{name}', { n: files.length, name: first });
}

/** 把已选文件写进拖拽框：文案截断，title 里放全名 */
function renderDropText(files) {
  const el = $('#dropText');
  el.textContent = dropHintOf(files);
  el.title = files.length ? files.map((f) => f.name).join('\n') : '';
}

/** 封面那行的说明文字：短标签清掉旧 title，长文件名才挂全名 */
function setCoverHint(text, title = '') {
  const el = $('#addCoverHint');
  if (!el) return;
  el.textContent = text;
  if (title) el.title = title;
  else el.removeAttribute('title');
}

$('#addFile').addEventListener('change', (e) => {
  addFiles = Array.from(e.target.files || []);
  renderDropText(addFiles);
  syncAddKeyword(true);
  // 有种子名就顺手刮一次海报，用户什么都不用点
  if (addFiles.length) scrapeAddCover({ auto: true });
});

const dz = $('#dropzone');
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('is-over'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('is-over'); }));
dz.addEventListener('drop', (e) => {
  const files = Array.from(e.dataTransfer.files || []).filter((f) => f.name.endsWith('.torrent'));
  if (files.length) {
    addFiles = files;
    renderDropText(addFiles);
    syncAddKeyword(true);
    scrapeAddCover({ auto: true });
  }
});

// magnet 粘进来就试着刮（有 dn 才有片名，拿不到就等用户点按钮）
$('#addUrls').addEventListener('paste', () => {
  setTimeout(() => {
    const v = ($('#addUrls').value || '').trim();
    if (!/^magnet:\?/i.test(v) && !/^https?:\/\//i.test(v)) return;
    syncAddKeyword(true);
    if (!addCoverFile) scrapeAddCover({ auto: true });
  }, 100);
});

/** 添加后轮询一会儿，找出新出现的种子哈希（qBittorrent 的 add 接口不返回 hash） */
async function waitNewHashes(before, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const list = await apiJson('/torrents/info');
      if (!Array.isArray(list)) continue;
      state.list = list;
      state.map = new Map(list.map((t) => [t.hash, t]));
      const fresh = list.filter((t) => !before.has(t.hash)).map((t) => t.hash);
      if (fresh.length) return fresh;
    } catch { /* 继续等 */ }
  }
  return [];
}

/* ── 添加时的封面 ─────────────────────────────────────── */
let addCoverFile = null;
let addCoverUrl = null;
/* 添加框里刮到的海报：此时种子还没进 qBittorrent，没有 hash，等添加完再按 hash 落盘 */
let addTvdb = null;
let addCands = [];    // 不敢确定是哪一部时列出来的候选作品（和详情页那列一样）
let addCandSel = -1;  // 候选里选中的第几条（右边简介跟着它走）
let addTvdbBusy = false;
let addScrapeSeq = 0; // 每发起一次刮削 +1，回来的旧结果直接丢掉

function resetAddCover() {
  // 清空的瞬间把还在飞的刮削也作废，否则「移除」之后旧结果回来又把海报贴上了
  addScrapeSeq++;
  addCoverFile = null;
  addTvdb = null;
  addCands = [];
  addCandSel = -1;
  if (addCoverUrl) URL.revokeObjectURL(addCoverUrl);
  addCoverUrl = null;
  const box = $('#addCoverBox');
  box.classList.remove('has-img');
  box.innerHTML = '<svg><use href="#i-image"/></svg>';
  $('#addCoverClear').hidden = true;
  setCoverHint(tr('可选'));
  $('#addCoverTitle').textContent = tr('不设置也可以');
  $('#addCoverDesc').textContent = tr('默认用种子目录里的图片，没有就显示类型图标；也可以在下面直接粘一张');
  $('#addScrapeLabel').textContent = tr('刮削封面');
  $('#addArts').hidden = true;
  $('#addArts').innerHTML = '';
  $('#addSplit').hidden = true;
  $('#addSplit').closest('.modal-card')?.classList.remove('is-wide');
  $('#addCands').innerHTML = '';
  $('#addSide').hidden = true;
  $('#addSide').innerHTML = '';
  const hint = $('#addCandsHint');
  if (hint) { hint.hidden = true; hint.textContent = ''; }
  clearAddKwHint();
  const input = $('#addCoverFile');
  if (input) input.value = '';
}

/* ── 添加时直接刮削：种子名 → TheTVDB 匹配 → 选海报 → 添加后自动套用 ── */

/** 从待添加的内容里猜片名：.torrent 去掉后缀；magnet 取 dn，拿不到就退回网址最后一段 */
function addNameGuess() {
  if (addMode === 'link') {
    const first = (($('#addUrls').value || '').split('\n').map((s) => s.trim()).filter(Boolean)[0]) || '';
    if (!first) return '';
    const m = /[?&]dn=([^&]*)/.exec(first);
    if (m) {
      try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim(); } catch { return m[1].trim(); }
    }
    const tail = (first.split('/').pop() || '').replace(/\.torrent$/i, '');
    return /^[0-9a-f]{32,40}$/i.test(tail) ? '' : tail; // 纯哈希搜不出东西
  }
  return (addFiles[0]?.name || '').replace(/\.torrent$/i, '');
}

/**
 * 关键词：默认填种子文件名（magnet 取 dn），但它是**可编辑**的——
 * 种子名里带一堆发布组 / 压制参数时，用户改成「Obsession」这种干净片名往往一次就中。
 * addKwAuto 记住上次自动填的值，用来判断用户是不是真改过；改回自动值就继续跟着走。
 *
 * 和详情页一样先把文件名解析成片名（剥掉 1080p / x264 / 制作组 / S01E02），
 * 解析结果在 addParsed 里存着：关键词跟着变干净，发请求时还能把年份 / 影视类型带上，
 * 不然「The.Matrix.1999」被剥成「The Matrix」之后再猜年份就猜不出来了。
 */
let addKwAuto = '';
let addKwDirty = false;
let addParsed = null;    // 解析结果 { title, year, season, isSeries }
let addNameFrom = '';    // 'file' = 种子里的正片文件名；'torrent' = 种子名兜底
let addParseSeq = 0;     // 每解析一次 +1，回来的旧结果直接丢掉
let addParse$ = null;    // 当前解析请求，刮削前等它，别拿脏名先搜一遍
let addTorrentSeen = null; // 上次解过的 .torrent，同一份文件别重复上传

function syncAddKeyword(force = false) {
  const raw = addNameGuess();
  addKwAuto = raw;
  addParsed = null;
  addNameFrom = '';
  if (force) addKwDirty = false;
  if (!addKwDirty) $('#addKw').value = raw;
  clearAddKwHint();
  addParse$ = raw || addFiles[0] ? resolveAddName(raw) : null;
}

/**
 * 关键词该取哪个名字，按可靠程度排：
 *   1. .torrent 里的正片文件名 —— 发布名是发布组堆出来的，正片文件名通常干净得多
 *   2. 种子名（magnet 的 dn / .torrent 的文件名）—— 拿不到文件清单时兜底
 * 两条都走服务端同一套 parseTitle，剥掉 1080p / x264 / 制作组 / S01E02 这些噪音。
 */
async function resolveAddName(raw) {
  const my = ++addParseSeq;
  let got = null;
  try {
    if (addMode !== 'link' && addFiles[0]) got = await torrentInnerName(addFiles[0]);
    if (!got?.name && raw) got = await parseSeedName(raw);
  } catch { /* 两条路都不通就用原名，服务端 match 里还会再解析一次 */ }
  if (my !== addParseSeq) return; // 期间换了文件 / 又粘了别的链接
  const title = got?.parsed?.title || '';
  if (!title) return;
  addParsed = got.parsed;
  addNameFrom = got.from || '';
  if (!addKwDirty) {
    addKwAuto = title;
    $('#addKw').value = title;
  }
  // 名字没变、又没有年份这类额外信息，就别唠叨
  const worthTelling = got.from === 'file' ? title !== raw || Boolean(got.parsed.year) : title !== raw;
  if (worthTelling) renderAddKwHint(got);
}

/** 还没添加的 .torrent 里有什么文件：交给服务端解 bencode，同一份文件不重复上传 */
async function torrentInnerName(file) {
  const key = `${file.name}:${file.size}:${file.lastModified}`;
  if (addTorrentSeen?.key === key) return addTorrentSeen.res;
  const res = await fetch('/__cover/tvdb/torrent', { method: 'POST', body: file });
  const data = await res.json().catch(() => ({}));
  const out = res.ok && data?.name ? data : null;
  addTorrentSeen = { key, res: out };
  return out;
}

/** 兜底：把种子名丢给服务端解析（纯本地计算，不联网、不耗额度） */
async function parseSeedName(raw) {
  const res = await fetch(`/__cover/tvdb/parse?name=${encodeURIComponent(raw)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.parsed?.title) return null;
  return { name: raw, from: 'torrent', parsed: data.parsed };
}

function renderAddKwHint(got) {
  const hint = $('#addKwHint');
  if (!hint) return;
  const p = got.parsed || {};
  const extra = `${p.year ? ` ${p.year}` : ''}${p.season ? tr(' 第{n}季', { n: p.season }) : ''}`;
  const title = `<b>${esc(p.title)}</b>${esc(extra)}`;
  hint.innerHTML = got.from === 'file'
    ? tr('按种子里的 {file} 认作 {title}，不对可以直接改', { file: `<b>${esc(clipLabel(got.name, 34))}</b>`, title })
    : tr('已从种子名识别为 {title}，不对可以直接改', { title });
  hint.hidden = false;
}

/** 名字太长就截一段，够认出是哪个文件就行 */
function clipLabel(s, n) {
  const t = String(s || '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function clearAddKwHint() {
  const hint = $('#addKwHint');
  if (!hint) return;
  hint.hidden = true;
  hint.textContent = '';
}

function addKeyword() {
  return ($('#addKw').value || '').trim() || addNameGuess();
}

$('#addKw').addEventListener('input', () => {
  addKwDirty = $('#addKw').value.trim() !== addKwAuto;
  if (addKwDirty) clearAddKwHint(); // 用户自己动了关键词，就别再念叨解析结果
});
$('#addKw').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  scrapeAddCover();
});

function showAddPoster(image) {
  const box = $('#addCoverBox');
  box.innerHTML = `<img src="${esc(image)}" alt="" referrerpolicy="no-referrer" />`;
  box.classList.add('has-img');
}

/* 候选海报：和详情页「TheTVDB 刮削」共用 .cover-grid / .cover-item / .tvdb-cap，
   两边看到的是同一种卡片（同样的圆角、悬浮、底部「海报 · 语言」标签）。
   唯一多出来的是 is-on：添加时还没落盘，得让人看出当前选的是哪一张。 */
function renderAddArts(arts, current) {
  const wrap = $('#addArts');
  if (!arts.length) { wrap.hidden = true; wrap.innerHTML = ''; return; }
  wrap.innerHTML = arts.map((a, i) => `
    <button class="cover-item tvdb-item cover-add-item ${a.image === current ? 'is-on' : ''}" type="button" data-image="${esc(a.image)}"
      title="${esc(tr('海报 {n}', { n: i + 1 }))}${a.kind === 'backdrop' ? esc(tr('（背景图）')) : ''}">
      <img src="${esc(a.thumb || a.image)}" data-full="${esc(a.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
      <span class="tvdb-cap"><small>${esc(a.kind === 'backdrop' ? tr('背景图') : tr('海报'))} · ${esc(a.lang || '—')}</small></span>
    </button>`).join('');
  wrap.hidden = false;
  for (const img of $$('#addArts img[data-full]')) {
    img.addEventListener('error', () => {
      if (img.dataset.full && img.src !== img.dataset.full) img.src = img.dataset.full;
    }, { once: true });
  }
}

/**
 * 不敢确定是哪一部时，摆成和封面弹窗一模一样的双栏：
 * 左边 .tvdb-row 逐条列片名 / 年份 / 类型，右边是选中那条的**.tvdb-side**（大海报 +
 * 片名 + 类型年份 + 简介 + 两个动作）。看简介挑片子比认缩略图靠谱，这也是详情页当初
 * 把海报格子改成双栏的原因，添加弹窗没必要再走一遍回头路。
 * 与详情页唯一的差别：那里两次才出结果（先看简介、再点「看它的海报」展开网格），
 * 这里两个按钮直接给结论——一个把它的全部海报铺到下面慢慢挑，一个就用搜索结果这张。
 */
function renderAddCands(items, hint = '') {
  addCands = items || [];
  const list = $('#addCands');
  const split = $('#addSplit');
  const hintEl = $('#addCandsHint');
  if (hintEl) {
    hintEl.textContent = addCands.length ? hint : '';
    hintEl.hidden = !hint || !addCands.length;
  }
  if (!addCands.length) { addCandClose(); return; }
  list.innerHTML = addCands.map((it, i) => `
    <button class="tvdb-row" type="button" role="option" aria-selected="false" data-i="${i}">
      <span class="tvdb-row-pic">${it.image
        ? `<img src="${esc(it.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
        : '<svg><use href="#i-image"/></svg>'}</span>
      <span class="tvdb-row-txt">
        <b>${esc(it.name)}</b>
        <small>${esc(it.type === 'movie' ? tr('电影') : tr('剧集'))}${it.year ? ` · ${esc(it.year)}` : ''}${it.nameEn && it.nameEn !== it.name ? ` · ${esc(it.nameEn)}` : ''}</small>
      </span>
    </button>`).join('');
  split.hidden = false;
  // 双栏要横向空间：候选期间把添加弹窗临时加宽，收起时再还原
  split.closest('.modal-card')?.classList.add('is-wide');
  addCandSelect(addCands[addCandSel] ? addCandSel : 0);
}

/** 收起候选双栏，顺便把临时加宽的宽度还原 */
function addCandClose() {
  addCands = [];
  addCandSel = -1;
  const split = $('#addSplit');
  if (split) {
    split.hidden = true;
    split.closest('.modal-card')?.classList.remove('is-wide');
  }
  $('#addCands').innerHTML = '';
  $('#addSide').hidden = true;
  $('#addSide').innerHTML = '';
}

/** 选中列表里的某一条：高亮 + 右边换成它的简介 */
function addCandSelect(i) {
  const it = addCands[i];
  addCandSel = it ? i : -1;
  for (const row of $$('#addCands .tvdb-row')) {
    const on = Number(row.dataset.i) === addCandSel;
    row.classList.toggle('is-on', on);
    row.setAttribute('aria-selected', String(on));
  }
  addRenderSide(it || null);
}

/** 右栏：大海报 + 片名 + 类型年份 + 简介 + 两个动作（与详情页 tvdbRenderSide 同一套类名） */
function addRenderSide(it) {
  const side = $('#addSide');
  if (!it) { side.hidden = true; side.innerHTML = ''; return; }
  const meta = [
    it.type === 'movie' ? tr('电影') : tr('剧集'),
    it.year || '',
    it.nameEn && it.nameEn !== it.name ? it.nameEn : '',
  ].filter(Boolean).join(' · ');
  side.hidden = false;
  side.innerHTML = `
    <div class="tvdb-side-pic">${it.image
      ? `<img src="${esc(it.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
      : '<svg><use href="#i-image"/></svg>'}</div>
    <div class="tvdb-side-body">
      <h3 class="tvdb-side-title">${esc(it.name)}</h3>
      <p class="tvdb-side-meta">${esc(meta)}</p>
      <p class="tvdb-side-desc${it.overview ? '' : ' is-empty'}">${it.overview
        ? esc(it.overview)
        : esc(tr('TheTVDB 上没有简介，点开海报看看对不对得上也一样。'))}</p>
      <div class="tvdb-side-acts">
        <button class="btn btn-primary btn-sm" data-act="posters"><svg><use href="#i-image"/></svg>${esc(tr('看它的海报'))}</button>
        <button class="btn btn-soft btn-sm" data-act="apply"><svg><use href="#i-check"/></svg>${esc(tr('就用这张'))}</button>
      </div>
    </div>`;
}

/** 拉过的海报列表留一份：同一部作品来回点不再联网（TVDB 按请求计额度） */
const addArtsCache = new Map();

async function addArtsFor(it) {
  const key = `${it.type}:${it.id}`;
  if (addArtsCache.has(key)) return addArtsCache.get(key);
  const res = await fetch(`/__cover/tvdb/art?id=${encodeURIComponent(it.id)}&type=${encodeURIComponent(it.type)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || tr('读取失败'));
  const arts = (data.items || []).filter((a) => a.image);
  addArtsCache.set(key, arts);
  return arts;
}

/** 选定一部作品当「添加后的封面」；art=true 时把它的全部海报也铺进网格供挑选 */
async function addUseTitle(it, { art = false } = {}) {
  const my = addScrapeSeq; // 拉海报期间又发起了一次刮削，这次的结果就别覆盖上去了
  addCoverFile = null; // 选定作品就作废之前手动选的图
  addTvdb = { id: it.id, type: it.type, image: it.image || '', name: it.name, nameEn: it.nameEn || '', year: it.year || '' };
  if (it.image) showAddPoster(it.image);
  $('#addCoverTitle').textContent = titled(it.name) + (it.year ? ` (${it.year})` : '');
  $('#addCoverDesc').textContent = tr('来自 TheTVDB，添加后自动套用；想换一张点下面任意一张');
  $('#addCoverClear').hidden = false;
  renderAddArts([], '');
  setCoverHint(it.type === 'movie' ? tr('电影') : tr('剧集'), it.name);
  if (!art) return;
  setCoverHint(tr('读取《{name}》的海报…', { name: it.name }), it.name);
  try {
    const arts = await addArtsFor(it);
    if (my !== addScrapeSeq) return; // 已经按新的关键词重搜过了
    const image = (arts.find((a) => a.kind === 'poster') || arts[0])?.image || it.image || '';
    if (!image) throw new Error(tr('这部作品在 TheTVDB 上还没有海报'));
    addTvdb.image = image;
    showAddPoster(image);
    renderAddArts(arts, image);
  } catch (err) {
    if (my !== addScrapeSeq) return;
    renderAddArts([], '');
    setCoverHint(tr('读取失败'));
    toast(err.message, 'err');
  }
}

/** auto = 选了文件 / 粘了链接后顺手跑，失败不弹错 */
async function scrapeAddCover({ auto = false } = {}) {
  // 自动那次正在跑就别再自动跑；但手动点「刮削封面」不受限制——
  // 用户改完关键词就是想立刻按新词重搜，不该被上一次请求挡住（结果用序号丢弃旧的）
  if (auto && addTvdbBusy) return;
  if (auto && addCoverFile) return; // 已经手动选了图，别覆盖
  // 设置里选「仅手动」时，选文件 / 粘链接不自动联网，把主动权留给「刮削封面」按钮
  if (auto && state.tvdb.auto !== 'new') return;
  // 等文件名解析回来再搜：解析是纯本地计算（毫秒级），但关键词、年份、影视类型都靠它，
  // 抢在这之前发请求等于又按脏名搜一遍
  if (addParse$) { try { await addParse$; } catch { /* 解析失败就用原名 */ } }
  if (auto && addCoverFile) return;
  const name = addKeyword();
  if (!name) {
    if (!auto) toast(addMode === 'link' ? tr('先粘贴 magnet 或链接，或直接填个关键词') : tr('先选择 .torrent 文件，或直接填个关键词'), 'err');
    return;
  }
  if (!state.tvdb.enabled || !state.tvdb.configured) {
    if (!auto) toast(tr('先到「设置 → TheTVDB 刮削」里启用并填上 API Key'), 'err');
    return;
  }
  if (!auto && addCoverFile) resetAddCover(); // 手动点了刮削，就用刮削的替换掉自定义图
  const my = ++addScrapeSeq;
  renderAddCands([]); // 上一次的候选先收起来，免得和新结果混在一起
  addTvdbBusy = true;
  const btn = $('#addScrapeBtn');
  btn.classList.add('is-busy');
  $('#addScrapeLabel').textContent = tr('刮削中…');
  setCoverHint(tr('搜索「{name}」…', { name: shortName(name, 24) }), name);
  try {
    const qs = new URLSearchParams({ name });
    // 关键词还是解析出来那个时，把年份 / 类型一起带上——名字洗干净的同时别把 1999、S02 这些信息弄丢
    if (addParsed && !addKwDirty && name === addParsed.title) {
      if (addParsed.year) qs.set('year', addParsed.year);
      if (typeof addParsed.isSeries === 'boolean') qs.set('type', addParsed.isSeries ? 'series' : 'movie');
    }
    const res = await fetch(`/__cover/tvdb/match?${qs}`);
    const data = await res.json().catch(() => ({}));
    if (my !== addScrapeSeq) return; // 期间又搜了一次，这次结果作废
    if (addCoverFile) return; // 刮削期间用户改用手动选图了
    if (!res.ok) throw new Error(data.message || tr('刮削失败'));
    if (!data.ok) {
      // 没把握是哪一部：和详情页一样把候选摆出来让人挑，而不是丢一句「没匹配到」了事
      const items = data.items || [];
      renderAddCands(items, items.length ? tr('不敢确定是哪一部，看简介挑一部') : '');
      setCoverHint(tr('没匹配到'));
      if (!auto && !items.length) {
        toast(data.reason === 'low-score'
          ? tr('没把握是哪一部，把关键词改得更准一点再试，也可以点「选择图片」手动设')
          : tr('TheTVDB 上没找到这部作品，换个关键词再试，也可以点「选择图片」手动设'), 'err');
      }
      return;
    }
    renderAddCands([]);
    const pick = data.pick || {};
    const arts = (data.arts || []).filter((a) => a.image);
    const image = (arts.find((a) => a.kind === 'poster') || arts[0])?.image || pick.image || '';
    if (!image) throw new Error(tr('这部作品在 TheTVDB 上没有可用海报'));
    addTvdb = {
      id: pick.id, type: pick.type, image,
      name: pick.name || '', nameEn: pick.nameEn || '', year: pick.year || '',
    };
    showAddPoster(image);
    renderAddArts(arts, image);
    $('#addCoverTitle').textContent = titled(pick.name) + (pick.year ? ` (${pick.year})` : '');
    $('#addCoverDesc').textContent = tr('来自 TheTVDB，添加后自动套用；想换一张点下面任意一张');
    setCoverHint(pick.type === 'movie' ? tr('电影') : tr('剧集'));
    $('#addCoverClear').hidden = false;
    toast(tr('已匹配《{name}》，添加后自动套用海报', { name: pick.name }), 'ok');
  } catch (err) {
    if (my !== addScrapeSeq) return;
    setCoverHint(tr('刮削失败'));
    if (!auto) toast(err.message, 'err');
  } finally {
    if (my === addScrapeSeq) {
      addTvdbBusy = false;
      btn.classList.remove('is-busy');
      $('#addScrapeLabel').textContent = tr('刮削封面');
    }
  }
}

$('#addScrapeBtn').addEventListener('click', () => scrapeAddCover());
/* 候选列表：先选中看简介，再点一次（或点右栏按钮）才出海报 —— 与详情页同一套手感 */
$('#addCands').addEventListener('click', (e) => {
  const row = e.target.closest('.tvdb-row');
  if (!row) return;
  const i = Number(row.dataset.i);
  const it = addCands[i];
  if (!it) return;
  if (i === addCandSel) addUseTitle(it, { art: true });
  else addCandSelect(i);
});

$('#addSide').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const it = addCands[addCandSel];
  if (!it) return;
  // 「看它的海报」把这部作品的海报全铺到下面慢慢挑；「就用这张」直接用搜索结果里那张，不再联网
  addUseTitle(it, { art: btn.dataset.act === 'posters' });
});

$('#addArts').addEventListener('click', (e) => {
  const item = e.target.closest('[data-image]');
  if (!item) return;
  const image = item.dataset.image;
  if (addTvdb) addTvdb.image = image;
  showAddPoster(image);
  $$('#addArts .cover-item').forEach((el) => el.classList.toggle('is-on', el === item));
});

$('#addCoverBtn').addEventListener('click', () => $('#addCoverFile').click());
$('#addCoverFile').addEventListener('change', (e) => {
  const file = (e.target.files || [])[0];
  e.target.value = '';
  setAddCoverFile(file);
});

/** 设置「添加后要用的自定义封面」：选文件、粘贴、拖进来都走这里 */
function setAddCoverFile(file) {
  if (!file) return false;
  if (!/^image\//.test(file.type)) { toast(tr('请选择图片文件'), 'err'); return false; }
  if (file.size > 8 * 1024 * 1024) { toast(tr('图片请控制在 8MB 以内'), 'err'); return false; }
  // 自定义图优先：还在飞的刮削作废（体会回头又把海报盖上来），结果区一并收起
  addScrapeSeq++;
  addCoverFile = file;
  addTvdb = null;
  if (addCoverUrl) URL.revokeObjectURL(addCoverUrl);
  addCoverUrl = URL.createObjectURL(file);
  const box = $('#addCoverBox');
  box.innerHTML = `<img src="${addCoverUrl}" alt="" />`;
  box.classList.add('has-img');
  $('#addCoverClear').hidden = false;
  setCoverHint(shortName(file.name, 24) || tr('已粘贴的图片'), file.name || '');
  $('#addCoverTitle').textContent = tr('自定义图片');
  $('#addCoverDesc').textContent = tr('添加后按这张设置；想换回刮削的海报点「刮削封面」');
  addScrapeSeq++;
  addCandClose();
  $('#addArts').hidden = true;
  $('#addArts').innerHTML = '';
  return true;
}

/**
 * 剪贴板里的图片。截图工具（⌘⇧4）、网页右键「复制图片」、本地图片复制都会进 items 的
 * image/* 里；老浏览器只给 files，一起兜住。
 */
function clipboardImage(e) {
  const dt = e.clipboardData;
  if (!dt) return null;
  for (const item of dt.items || []) {
    if (item.kind === 'file' && /^image\//.test(item.type)) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  for (const file of dt.files || []) {
    if (/^image\//.test(file.type)) return file;
  }
  return null;
}

/** 正在输入框里打字时，粘贴该走浏览器的默认行为（比如往关键词框里粘文字） */
function isTypingTarget(node) {
  const check = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  return check(node) || check(document.activeElement);
}

// ⌘/Ctrl+V 直接贴一张图当封面：封面弹窗立刻落盘；添加弹窗先预览，添加成功后落盘；
// 开着详情面板时也认，省得为了换个封面再点进「封面•刮削」
document.addEventListener('paste', async (e) => {
  if (isTypingTarget(e.target)) return;
  const file = clipboardImage(e);
  if (!file) return;
  if (!$('#coverModal').hidden && coverHash) {
    e.preventDefault();
    const ok = await uploadCoverFile(coverHash, file);
    if (ok) toast('已粘贴封面', 'ok');
    return;
  }
  if ($('#detail').classList.contains('is-open') && state.detailHash) {
    e.preventDefault();
    const hash = state.detailHash;
    const ok = await uploadCoverFile(hash, file, true); // 提示统一走下面这句
    if (ok) {
      // 详情面板不会因为封面变了整块重画，直接把 hero 里的图换掉（load 事件会补 has-img）
      const img = document.querySelector('#detail .d-cover img');
      if (img) img.src = coverUrl(hash);
      toast('已粘贴封面', 'ok');
    }
    return;
  }
  if (!$('#addModal').hidden) {
    e.preventDefault();
    if (setAddCoverFile(file)) toast('已粘贴封面，添加后自动套用', 'ok');
  }
});

/* ── 内联粘贴框：手机长按走系统「粘贴」菜单，桌面直接 Ctrl+V，也可以把图拖进去 ── */
// 系统不让网页直接读图片剪贴板（iOS 基本必拒），所以借 contenteditable 让系统自己弹「粘贴」；
// 两个弹窗里各有一个这样的框，粘上来立刻生效，不再「点按钮 → 再进一个面板」。

/** 有些浏览器粘贴过来的是 <img src="data:|blob:">，把地址上的图捞回来 */
async function fileFromSrc(src) {
  if (!src) return null;
  try {
    const res = await fetch(src);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!/^image\//.test(blob.type)) return null;
    const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    return new File([blob], `pasted.${ext}`, { type: blob.type });
  } catch { return null; }
}

function bindPasteBox(el, apply) {
  if (!el) return;
  const take = (file) => {
    if (!file) return false;
    el.innerHTML = ''; // 图取走后清空，占位文字回来
    apply(file);
    return true;
  };

  el.addEventListener('paste', async (e) => {
    const file = clipboardImage(e);
    if (file) { e.preventDefault(); take(file); return; }
    // iOS 有时只给 text/html，里面是 <img src="blob:|data:">
    const html = e.clipboardData?.getData('text/html') || '';
    const src = /<img[^>]+src\s*=\s*["']([^"']+)["']/i.exec(html)?.[1];
    const fromHtml = await fileFromSrc(src);
    if (fromHtml) { e.preventDefault(); take(fromHtml); return; }
    // 都没拿到就别拦，让系统把图插进框里，下面的 input 事件接着处理
  });

  // 系统插进来的图 → 取走用掉；有人往里打字 → 直接清掉（这个框只收图）
  el.addEventListener('input', async () => {
    const img = el.querySelector('img');
    if (img) {
      const src = img.currentSrc || img.src;
      el.innerHTML = `<span class="paste-busy">${esc(tr('正在读取图片…'))}</span>`;
      const file = await fileFromSrc(src);
      if (!take(file)) el.innerHTML = '';
      return;
    }
    if ((el.textContent || '').trim()) el.innerHTML = '';
  });

  el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('is-over'); });
  el.addEventListener('dragleave', () => el.classList.remove('is-over'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('is-over');
    take(Array.from(e.dataTransfer?.files || []).find((f) => /^image\//.test(f.type)));
  });
  // 离开时把残留内容清掉，免得下次粘的图插到旧位置
  el.addEventListener('blur', () => { if (!el.querySelector('img')) el.innerHTML = ''; });
}

bindPasteBox($('#coverPasteInput'), (file) => {
  if (!coverHash) { toast(tr('先选中一个种子'), 'err'); return; }
  uploadCoverFile(coverHash, file).then((ok) => { if (ok) toast('已粘贴封面', 'ok'); });
});
bindPasteBox($('#addPasteInput'), (file) => {
  if (setAddCoverFile(file)) toast('已粘贴封面，添加后自动套用', 'ok');
});

$('#addCoverClear').addEventListener('click', resetAddCover);

function fillCategorySelect() {
  const sel = $('#addCategory');
  const cats = Object.keys(state.categories || {}).sort((a, b) => a.localeCompare(b, localeTag()));
  sel.innerHTML = `<option value="">${esc(tr('默认分类'))}</option>` + cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
}

$('#addSubmit').addEventListener('click', async () => {
  const btn = $('#addSubmit');
  const fd = new FormData();
  const urls = $('#addUrls').value.trim();
  const schedMode = Boolean($('#addSchedule').checked);
  const startAt = schedMode ? readScheduleInput() : 0;

  if (addMode === 'link' && !urls) { toast(tr('请粘贴 magnet 或链接'), 'err'); return; }
  if (addMode === 'file' && !addFiles.length) { toast(tr('请选择 .torrent 文件'), 'err'); return; }
  if (schedMode) {
    const t = Date.now();
    if (!startAt) { toast(tr('请选择开始下载时间'), 'err'); return; }
    if (startAt < t + 30_000) { toast(tr('开始时间需要晚于当前时间'), 'err'); return; }
    if (startAt > t + 30 * 86400_000) { toast(tr('最多只能预约到 30 天后'), 'err'); return; }
  }

  if (addMode === 'link') fd.append('urls', urls);
  else addFiles.forEach((f) => fd.append('torrents', f, f.name));

  const path = trimPath($('#addPath').value);
  if (path) fd.append('savepath', path);
  const cat = $('#addCategory').value;
  if (cat) fd.append('category', cat);
  const tags = $('#addTags').value.trim();
  if (tags) fd.append('tags', tags);
  // 「添加后暂停」：qBittorrent 4.x 的参数名是 paused，5.x（WebAPI 2.11+）改名 stopped。
  // 两个都发，旧版忽略不认识的 stopped，新版忽略 paused。
  // 预约模式必须暂停：种子先进队列，到点由服务端开始（客户端会显式把 paused 锁上）。
  const addStopped = schedMode || $('#addPaused').checked ? 'true' : 'false';
  fd.append('paused', addStopped);
  fd.append('stopped', addStopped);
  fd.append('sequentialDownload', $('#addSeq').checked ? 'true' : 'false');

  btn.disabled = true;
  btn.textContent = tr('添加中…');
  const before = new Set(state.map.keys());
  // 种子名先留一份：添加成功后列表里才有真名，这里先用它给类型兜底
  const hintName = addMode === 'link' ? (urls.split('\n')[0] || '').trim() : (addFiles[0]?.name || '');
  try {
    // 预约模式把整个 multipart 交给服务端：转发 + 认领 hash + 落盘预约一次完成，
    // 就算紧接着关掉页面，种子也不会停在「加了但没人开始」的状态
    const add = schedMode ? await addScheduledTorrents(fd, startAt) : await addTorrents(fd);
    if (!add.ok) throw new Error(add.message || tr('qBittorrent 拒绝了该种子'));
    closeModal('addModal');
    if (path) rememberPath(path);
    $('#addUrls').value = '';
    $('#addTags').value = '';
    addFiles = [];
    renderDropText(addFiles);
    // 多链接 / 多文件时 qBittorrent 可能只收下一部分：进去的照常处理，被拒的说清个数
    if (schedMode) {
      if (add.failure > 0) {
        toast(tr('已添加 {n} 个，{f} 个被拒绝', { n: add.success + add.pending, f: add.failure }), 'err');
      } else if (add.scheduled) {
        toast(tr('已预约 {n} 个种子，将于 {time} 自动开始', { n: add.scheduled, time: fmtSchedule(startAt) }), 'ok');
      } else {
        toast(tr('种子已添加，正在登记预约…'));
      }
      loadSchedules(true);
      if (add.unbound > 0) registerSchedulesLater(before, startAt);
    } else if (add.failure > 0) {
      toast(tr('已添加 {n} 个，{f} 个被拒绝', { n: add.success + add.pending, f: add.failure }), 'err');
    } else {
      toast(tr('已添加到下载队列'), 'ok');
    }
    refreshNow();
    // 服务端在预约添加时已经认出新增 hash，不必再等列表；普通添加仍走增量对比
    const freshHashes = Array.isArray(add.hashes) && add.hashes.length ? add.hashes.map(String) : null;
    const waitFresh = () => (freshHashes ? Promise.resolve(freshHashes) : waitNewHashes(before));
    // 新种子一出现就把类型写进缓存（后台跑，不挡界面）；带封面时顺便等它拿到新 hash
    const wantTvdb = addCoverFile ? null : addTvdb; // 手动选的图优先于刮削
    const pending = (state.coverOn || addCoverFile || wantTvdb)
      ? waitFresh().then(async (fresh) => {
        const out = await seedKinds(fresh, { name: hintName, category: cat });
        // 添加框里已经挑好海报了，就别再让「自动刮削」把它覆盖掉
        if (!wantTvdb) autoScrapeNew(fresh);
        return out;
      })
      : null;
    if (addCoverFile) {
      const fresh = pending ? await pending : await waitFresh();
      if (!fresh.length) {
        toast(tr('没找到刚添加的种子，封面未设置'), 'err');
      } else {
        const file = addCoverFile;
        const done = await Promise.all(fresh.map((h) => uploadCoverFile(h, file, true)));
        if (done.some(Boolean)) toast(tr('封面已设置'), 'ok');
        renderRows();
      }
      resetAddCover();
    } else if (wantTvdb) {
      const fresh = pending ? await pending : await waitFresh();
      if (!fresh.length) {
        toast(tr('没找到刚添加的种子，海报未套用'), 'err');
      } else {
        let done = 0;
        for (const h of fresh) {
          try {
            const res = await fetch(`/__cover/tvdb/apply?hash=${h}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(wantTvdb),
            });
            if (!res.ok) continue;
            done++;
            state.coverMode.set(h, 'tvdb');
            state.coverV.set(h, Date.now());
            const el = rowCache.get(h);
            if (el) el._v.coverKey = null;
          } catch { /* 一个失败不影响其它 */ }
        }
        if (done) {
          toast(tr('已刮削《{name}》的海报', { name: wantTvdb.name }), 'ok');
          renderRows();
          refreshMediaTitles();
        } else {
          toast(tr('海报套用失败'), 'err');
        }
      }
      resetAddCover();
    } else if (pending) {
      pending.catch(() => {});
    }
  } catch (err) {
    // 401 时 api() 已经弹了登录框，别再补一句 "unauthorized"
    if (!err.unauthorized) toast(err.message || tr('添加失败'), 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = $('#addSchedule')?.checked ? tr('预约下载') : tr('开始下载');
  }
});

/* ══════════ 设置 ══════════ */
$('#settingsBtn').addEventListener('click', openSettings);

async function openSettings() {
  openModal('settingsModal');
  try {
    const p = await loadPrefs();
    $('#setDlLimit').value = Math.round((p.dl_limit || 0) / 1024);
    $('#setUpLimit').value = Math.round((p.up_limit || 0) / 1024);
    $('#setAltSpeed').checked = Boolean(p.use_alt_speed_limits);
    const s = state.server;
    $('#setTotalDl').textContent = fmtBytes(s.alltime_dl || 0);
    $('#setTotalUp').textContent = fmtBytes(s.alltime_ul || 0);
    $('#setGlobalRatio').textContent = Number(s.global_ratio || 0).toFixed(2);
  } catch (err) { /* 忽略 */ }
  $('#setTheme').value = localStorage.getItem(LS.theme) || 'system';
  const langSel = $('#setLang');
  if (langSel) {
    let savedLang = '';
    try { savedLang = localStorage.getItem('qb.lang') || ''; } catch { /* 忽略 */ }
    langSel.value = savedLang === 'zh' || savedLang === 'en' ? savedLang : '';
  }
  $('#setInterval').value = String(state.pollMs);
  $('#setThumbs').checked = state.coverOn;
  const am = $('#setAddMode');
  if (am) am.value = addMode;
  const lt = $('#setListTitle');
  if (lt) lt.value = state.listTitleMode;
  refreshCacheInfo();
  refreshTvdbInfo();
  refreshPushState();
  // 真机视口/安全区读数：iOS 适配排障用，平时就是一行小字
  const vp = $('#setViewportInfo');
  if (vp) {
    window.__syncSafeArea?.();
    const d = window.__iosDebug;
    const cssV = (document.querySelector('link[rel="stylesheet"]')?.href.match(/[?&]v=([^&]+)/) || [])[1] || 'base';
    vp.textContent = d
      ? tr('样式 {v} · {mode} · 视口 {inner} · 屏幕 {screen} · 安全区 上{top}/下{bottom}', {
        v: cssV,
        mode: d.standalone ? 'PWA' : tr('浏览器'),
        inner: d.inner,
        screen: d.screen,
        top: d.safeTop,
        bottom: d.safeBottom,
      }) + (d.deficit > 0 ? tr(' · 缺口{n}px已补偿', { n: d.deficit }) : tr(' · 无缺口'))
      : '';
  }
}

/** 缓存概况：扫描了多少个种子、缩略图占了多少空间 */
async function refreshCacheInfo() {
  const el = $('#setCacheInfo');
  if (!el) return;
  el.textContent = tr('读取中…');
  try {
    const s = await fetch('/__cover/cache').then((r) => r.json());
    el.textContent = tr('目录扫描结果 {n} 个种子 · TVDB 海报 {t} 张 / {tb} · 目录图片 {d} 张 / {db}', {
      n: s.scan,
      t: s.tvdb?.count || 0,
      tb: fmtBytes(s.tvdb?.bytes || 0),
      d: s.dirImages ?? s.images,
      db: fmtBytes(s.dirBytes ?? s.bytes),
    });
  } catch { el.textContent = tr('读取失败'); }
}

/** 拉一次全量媒体名（TVDB 刮削结果，供列表标题显示），体积极小随便刷 */
async function refreshMediaTitles() {
  try {
    const data = await fetch('/__cover/titles').then((r) => r.json());
    state.mediaTitles = new Map(Object.entries(data || {}));
    renderRows(); // mKey 变化的行会自动重算标题
  } catch { /* 拉不到就先用原始名 */ }
}

/* ══════════ 设置：TheTVDB 刮削 ══════════ */

/** 拉一次服务端状态：密钥在服务端，页面只拿到「配好没有」 */
async function refreshTvdbInfo() {
  const info = $('#setTvdbInfo');
  if (!info) return;
  info.textContent = tr('读取中…');
  try {
    const st = await fetch('/__cover/tvdb/status').then((r) => r.json());
    Object.assign(state.tvdb, {
      enabled: Boolean(st.enabled), configured: Boolean(st.configured), auto: st.auto || 'off', lang: st.lang || 'eng',
    });
    $('#setTvdbEnabled').checked = Boolean(st.enabled);
    $('#setTvdbLang').value = st.lang || 'zho';
    $('#setTvdbAuto').value = st.auto || 'off';
    if (!$('#setTvdbKey').value) $('#setTvdbKey').value = '';
    $('#setTvdbKey').placeholder = st.keyHint ? tr('已保存：{k}', { k: st.keyHint }) : 'thetvdb.com → Dashboard → API Keys';
    $('#setTvdbKeyHint').textContent = st.hasEnvKey ? tr('来自环境变量') : st.configured ? tr('已配置') : tr('未配置');
    const u = st.usage || {};
    const usageTxt = u.blockedUntil
      ? tr(' · 已限流，{time} 后恢复', { time: new Date(u.blockedUntil).toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' }) })
      : tr(' · 今日已调用 {n} 次', { n: u.calls || 0 });
    info.textContent = st.configured
      ? tr('已配置 · 海报语言 {lang} · 自动刮削{auto}', {
        lang: st.lang || tr('不限'),
        auto: st.auto === 'new' ? tr('：新加入的影视种子') : tr('：仅手动'),
      }) + usageTxt
      : tr('还没填 API Key：去 thetvdb.com 登录 → Dashboard → API Keys 申请一个（免费的）');
  } catch { info.textContent = tr('读取失败'); }
}

$('#setTvdbSave').addEventListener('click', async () => {
  const btn = $('#setTvdbSave');
  btn.disabled = true;
  btn.textContent = tr('测试中…');
  try {
    const res = await fetch('/__cover/tvdb/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKey: $('#setTvdbKey').value.trim() || undefined,
        pin: $('#setTvdbPin').value.trim(),
        lang: $('#setTvdbLang').value,
        auto: $('#setTvdbAuto').value,
        enabled: $('#setTvdbEnabled').checked,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || tr('保存失败'));
    const t2 = await fetch('/__cover/tvdb/test', { method: 'POST' }).then((r) => r.json());
    if (t2.ok) toast(tr('TheTVDB 连接正常（{ms}ms）', { ms: t2.ms }), 'ok');
    else toast(t2.message || tr('连接失败，检查 API Key'), 'err');
    $('#setTvdbKey').value = '';
    $('#setTvdbPin').value = '';
    refreshTvdbInfo();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = tr('保存并测试');
  }
});

/** 批量刮削：用 SSE 进度流，界面实时显示「第几个 / 正在刮谁 / 成功多少」 */
let tvdbScanEs = null;

function scrapeStopped(finished = false) {
  if (tvdbScanEs) { tvdbScanEs.close(); tvdbScanEs = null; }
  const btn = $('#setTvdbScan');
  btn.disabled = false;
  btn.innerHTML = `<svg><use href="#i-refresh"/></svg>${esc(tr('刮削全部影视种子'))}`;
  if (!finished) $('#tvdbScanBox').hidden = true;
}

function scrapeUpdate(s) {
  const box = $('#tvdbScanBox');
  box.hidden = false;
  const pct = s.total ? Math.min(100, Math.round((s.i / s.total) * 100)) : 0;
  $('#tvdbScanBar').style.width = `${pct}%`;
  $('#tvdbScanCount').textContent = `${s.i} / ${s.total}`;
  $('#tvdbScanNow').textContent = s.name ? tr('正在刮：{name}', { name: s.name }) : tr('准备中…');
  const bits = [];
  if (s.done) bits.push(tr('成功 {n}', { n: s.done }));
  if (s.skipped) bits.push(tr('跳过 {n}', { n: s.skipped }));
  if (s.failed) bits.push(tr('没匹配 {n}', { n: s.failed }));
  $('#tvdbScanStat').textContent = bits.join(' · ') || '—';
}

function startTvdbScan() {
  if (tvdbScanEs) return;
  const btn = $('#setTvdbScan');
  btn.disabled = true;
  btn.innerHTML = `<svg><use href="#i-refresh"/></svg>${esc(tr('刮削中…'))}`;
  const agg = { done: 0, skipped: 0, failed: 0, i: 0, total: 0 };
  const es = new EventSource('/__cover/tvdb/scan/stream');
  tvdbScanEs = es;
  es.addEventListener('start', (e) => {
    const d = JSON.parse(e.data || '{}');
    agg.total = d.total || 0;
    scrapeUpdate(agg);
    if (!agg.total) { toast(tr('没有可刮削的种子'), 'err'); scrapeStopped(); }
  });
  es.addEventListener('item', (e) => {
    const d = JSON.parse(e.data || '{}');
    agg.i = d.i || agg.i + 1;
    agg.total = d.total || agg.total;
    if (d.status === 'ok') agg.done++;
    else if (d.status === 'skip') agg.skipped++;
    else agg.failed++;
    if (d.status === 'ok') { state.coverMode.set(d.hash, 'tvdb'); state.coverV.set(d.hash, Date.now()); }
    scrapeUpdate({ ...agg, name: d.name });
  });
  es.addEventListener('done', (e) => {
    const d = JSON.parse(e.data || '{}');
    es.close();
    tvdbScanEs = null;
    refreshAllCovers();
    refreshMediaTitles();
    refreshCacheInfo();
    $('#tvdbScanNow').textContent = d.cancelled ? tr('已停止') : tr('刮削完成');
    $('#tvdbScanBar').style.width = '100%';
    toast(d.cancelled
      ? tr('已停止：完成 {d} 个，跳过 {s} 个，没匹配 {f} 个', { d: d.done, s: d.skipped, f: d.failed })
      : tr('刮削完成：成功 {d} 个，跳过 {s} 个，没匹配上 {f} 个', { d: d.done, s: d.skipped, f: d.failed }), d.cancelled ? '' : 'ok');
    btn.disabled = false;
    btn.innerHTML = `<svg><use href="#i-refresh"/></svg>${esc(tr('刮削全部影视种子'))}`;
    setTimeout(() => { $('#tvdbScanBox').hidden = true; }, 2500);
  });
  es.addEventListener('busy', () => {
    es.close();
    tvdbScanEs = null;
    toast(tr('已经有一个刮削任务在跑了'), 'err');
    btn.disabled = false;
    btn.innerHTML = `<svg><use href="#i-refresh"/></svg>${esc(tr('刮削全部影视种子'))}`;
  });
  es.addEventListener('error', (e) => {
    // 服务端推的 error 事件带 message；连接断开时 e.data 为空，交给 onerror 处理
    const msg = e.data ? (JSON.parse(e.data || '{}').message || tr('刮削失败')) : null;
    if (msg) { toast(msg, 'err'); scrapeStopped(); }
  });
  es.onerror = () => { if (tvdbScanEs) { toast(tr('刮削中断（连接已断开）'), 'err'); scrapeStopped(); } };
}

$('#setTvdbScan').addEventListener('click', async () => {
  if (tvdbScanEs) return;
  const ok = await confirmDialog({
    title: tr('刮削全部影视种子？'),
    desc: tr('会给列表里每个影视类种子去 TheTVDB 查一次并下载海报，种子多的时候会花点时间，也消耗 API 额度。已经刮过的会跳过，过程中可以随时点「停止」。'),
    okText: tr('开始刮削'),
  });
  if (!ok) return;
  startTvdbScan();
});

$('#tvdbScanCancel').addEventListener('click', () => {
  if (!tvdbScanEs) return;
  tvdbScanEs.close();
  tvdbScanEs = null;
  toast(tr('已停止刮削'));
  refreshAllCovers();
  refreshMediaTitles();
  refreshCacheInfo();
  scrapeStopped();
});

/** 新种子加进来后按设置自动刮一次（后台跑，失败也不打扰） */
async function autoScrapeNew(hashes) {
  if (!hashes?.length || state.tvdb.auto !== 'new' || !state.tvdb.enabled) return;
  try {
    const res = await fetch('/__cover/tvdb/auto', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hashes }),
    });
    const data = await res.json().catch(() => ({}));
    const results = data.results || {};
    const hits = Object.entries(results).filter(([, r]) => r.ok);
    if (!hits.length) return;
    const now = Date.now();
    for (const [h] of hits) {
      state.coverMode.set(h, 'tvdb');
      state.coverV.set(h, now);
      const el = rowCache.get(h);
      if (el) el._v.coverKey = null;
    }
    renderRows();
    refreshMediaTitles();
  } catch { /* 联网刮削失败不影响下载 */ }
}

/** 清空后让所有行重新取一次图（服务端缓存没了，版本号也要跟着换） */
function refreshAllCovers() {
  const now = Date.now();
  for (const t of state.list) state.coverV.set(t.hash, now);
  state.kindAsked.clear();
  for (const el of rowCache.values()) el._v.coverKey = null;
  renderRows();
  if (state.detailHash) refreshDetailShell();
}

$('#setCacheScan').addEventListener('click', async () => {
  const btn = $('#setCacheScan');
  btn.disabled = true;
  try {
    const res = await fetch('/__cover/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'scan' }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || tr('清空失败'));
    refreshAllCovers();
    toast(tr('扫描缓存已清空，下次会重新扫描目录'), 'ok');
    refreshCacheInfo();
  } catch (err) { toast(err.message, 'err'); } finally { btn.disabled = false; }
});

$('#setCacheTvdb').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: tr('清空 TheTVDB 缓存？'),
    desc: tr('会删除已下载的 TVDB 海报和搜索 / 作品图缓存。之后打开封面或重新刮削时会再次联网查询，消耗 API 额度。不影响目录缩略图和你上传的封面。'),
    okText: tr('清空'),
  });
  if (!ok) return;
  const btn = $('#setCacheTvdb');
  btn.disabled = true;
  try {
    const res = await fetch('/__cover/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'tvdb' }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || tr('清空失败'));
    for (const [h, m] of state.coverMode) if (m === 'tvdb') state.coverMode.delete(h);
    state.mediaTitles.clear();
    refreshAllCovers();
    toast(tr('TheTVDB 缓存已清空，下次会重新联网刮削'), 'ok');
    refreshCacheInfo();
  } catch (err) { toast(err.message, 'err'); } finally { btn.disabled = false; }
});

$('#setCacheImages').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: tr('清空目录图片缓存？'),
    desc: tr('会删除自动生成的目录缩略图，之后按目录内容重新生成。不影响 TVDB 海报和你上传 / 挑选过的封面。'),
    okText: tr('清空'),
  });
  if (!ok) return;
  const btn = $('#setCacheImages');
  btn.disabled = true;
  try {
    const res = await fetch('/__cover/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'images' }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || tr('清空失败'));
    refreshAllCovers();
    toast(tr('目录图片缓存已清空，之后会按目录内容重新生成'), 'ok');
    refreshCacheInfo();
  } catch (err) { toast(err.message, 'err'); } finally { btn.disabled = false; }
});

$('#setLimitSave').addEventListener('click', async () => {
  try {
    const dl = Number($('#setDlLimit').value || 0) * 1024;
    const up = Number($('#setUpLimit').value || 0) * 1024;
    await post(`/transfer/setDownloadLimit?limit=${dl}`);
    await post(`/transfer/setUploadLimit?limit=${up}`);
    const altNow = Boolean(state.server.use_alt_speed_limits);
    if (altNow !== $('#setAltSpeed').checked) await post('/transfer/toggleSpeedLimitsMode');
    state.prefs = null;
    toast(tr('限速已应用'), 'ok');
    refreshNow();
  } catch (err) { toast(err.message, 'err'); }
});

$('#setTheme').addEventListener('change', (e) => {
  applyTheme(e.target.value);
});

$('#setInterval').addEventListener('change', (e) => {
  state.pollMs = Number(e.target.value);
  localStorage.setItem(LS.interval, String(state.pollMs));
  schedule();
  toast(state.pollMs ? tr('刷新频率 {n}s', { n: state.pollMs / 1000 }) : tr('已切换为手动刷新'));
});

$('#setThumbs').addEventListener('change', (e) => {
  setCoverOn(e.target.checked);
  toast(e.target.checked ? tr('列表已显示缩略图') : tr('列表已隐藏缩略图'));
});

$('#setLang').addEventListener('change', (e) => {
  setLang(e.target.value || null);
});

$('#setAddMode').addEventListener('change', (e) => {
  applyAddMode(e.target.value);
  localStorage.setItem(LS.addMode, addMode);
  toast(addMode === 'file' ? tr('添加种子默认用 .torrent 文件') : tr('添加种子默认用链接 / Magnet'));
});

$('#setListTitle').addEventListener('change', (e) => {
  state.listTitleMode = e.target.value;
  localStorage.setItem(LS.listTitle, state.listTitleMode);
  renderRows(); // 标题缓存键里有 mode，直接重算
});

$('#setLogout').addEventListener('click', async () => {
  await fetch('/__logout', { method: 'POST' });
  localStorage.removeItem(LS.creds);
  closeModal('settingsModal');
  $('#loginModal').hidden = false;
  toast(tr('已退出登录'));
});

/* ══════════ 概览（移动） ══════════ */
function openStats() {
  const s = state.server;
  const counts = { dl: 0, seed: 0, pause: 0, err: 0 };
  state.list.forEach((t) => {
    if (matchFilter(t, 'downloading')) counts.dl++;
    if (matchFilter(t, 'seeding')) counts.seed++;
    if (isPaused(t)) counts.pause++;
    if (matchFilter(t, 'error')) counts.err++;
  });
  $('#statsBody').innerHTML = `
    <div class="mini-stats">
      <div><small>${esc(tr('下载速度'))}</small><b style="color:var(--dl)">${fmtSpeed(s.dl_info_speed || 0)}</b></div>
      <div><small>${esc(tr('上传速度'))}</small><b style="color:var(--up)">${fmtSpeed(s.up_info_speed || 0)}</b></div>
      <div><small>${esc(tr('剩余空间'))}</small><b>${fmtBytes(s.free_space_on_disk || 0)}</b></div>
    </div>
    <div class="mini-stats">
      <div><small>${esc(tr('下载中'))}</small><b>${counts.dl}</b></div>
      <div><small>${esc(tr('做种中'))}</small><b>${counts.seed}</b></div>
      <div><small>${esc(tr('已暂停'))}</small><b>${counts.pause}</b></div>
    </div>
    <div class="card-block">
      <div class="block-title"><svg><use href="#i-activity"/></svg>${esc(tr('速度趋势'))}<small class="block-sub" id="statsSparkRange">${esc(tr('近 5 分钟'))}</small></div>
      <div class="spark-range" role="group" aria-label="${esc(tr('统计区间'))}">
        <button type="button" data-spark-win="300">${esc(tr('5 分钟'))}</button>
        <button type="button" data-spark-win="1800">${esc(tr('30 分钟'))}</button>
        <button type="button" data-spark-win="3600">${esc(tr('1 小时'))}</button>
        <button type="button" data-spark-win="86400">${esc(tr('24 小时'))}</button>
      </div>
      <div class="spark spark-lg" id="statsSpark"></div>
      <div class="spark-foot">
        <span class="lg lg-dl">${esc(tr('下载'))}</span>
        <span class="lg lg-up">${esc(tr('上传'))}</span>
        <b id="statsSparkPeak">—</b>
      </div>
      <div class="mini-stats spark-stats">
        <div><small>${esc(tr('下载量'))}</small><b id="statsSparkDl">—</b></div>
        <div><small>${esc(tr('上传量'))}</small><b id="statsSparkUp">—</b></div>
        <div><small>${esc(tr('平均下载'))}</small><b id="statsSparkAvgDl">—</b></div>
        <div><small>${esc(tr('平均上传'))}</small><b id="statsSparkAvgUp">—</b></div>
      </div>
    </div>
    <div class="card-block">
      <div class="block-title"><svg><use href="#i-activity"/></svg>${esc(tr('累计流量'))}</div>
      <div class="mini-stats">
        <div><small>${esc(tr('下载'))}</small><b>${fmtBytes(s.alltime_dl || 0)}</b></div>
        <div><small>${esc(tr('上传'))}</small><b>${fmtBytes(s.alltime_ul || 0)}</b></div>
        <div><small>${esc(tr('分享率'))}</small><b>${Number(s.global_ratio || 0).toFixed(2)}</b></div>
      </div>
    </div>
    <div class="card-block">
      <div class="block-title"><svg><use href="#i-wifi"/></svg>${esc(tr('连接状态'))}</div>
      <div class="kv" style="border:0"><span>${esc(tr('DHT 节点'))}</span><b>${s.dht_nodes ?? 0}</b></div>
      <div class="kv" style="border:0"><span>${esc(tr('已连接 Peers'))}</span><b>${s.total_peer_connections ?? 0}</b></div>
      <div class="kv" style="border:0"><span>${esc(tr('备用速度'))}</span><b>${s.use_alt_speed_limits ? esc(tr('已开启')) : esc(tr('已关闭'))}</b></div>
      <button class="btn btn-soft" id="statsAltBtn">${esc(tr('切换备用速度限制'))}</button>
    </div>
  `;
  openModal('statsModal');
  paintSpark();      // 先用缓存的采样画一版，别让抽屉空着
  loadSpark(true);   // 再拿最新的
  const altBtn = $('#statsAltBtn');
  if (altBtn) altBtn.addEventListener('click', toggleAltSpeed);
}

async function toggleAltSpeed() {
  try {
    await post('/transfer/toggleSpeedLimitsMode');
    toast(tr('已切换限速模式'), 'ok');
    refreshNow();
  } catch (err) { toast(err.message, 'err'); }
}

/* ══════════ 移动端导航 ══════════ */
$$('[data-mnav]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const act = btn.dataset.mnav;
    if (act === 'filter') { openSidebar(); return; }
    if (act === 'stats') { openStats(); return; }
    if (act === 'settings') { openSettings(); return; }
    closeSidebar();
    closeDetail();
    window.scrollTo({ top: 0 });
  });
});

function openSidebar() {
  $('#sidebar').classList.add('is-open');
  $('#scrim').classList.add('is-open');
}
function closeSidebar() {
  $('#sidebar').classList.remove('is-open');
  $('#scrim').classList.remove('is-open');
}
$('#menuBtn').addEventListener('click', openSidebar);
$('#sideClose').addEventListener('click', closeSidebar);
$('#scrim').addEventListener('click', closeSidebar);

/* ══════════ 桌面端侧边栏收起 ══════════
 * 宽度够的时候（>900px）桌面布局是「268px 侧栏 + 列表」，想要更宽的列表就把侧栏收起来。
 * 状态挂在 <html data-side="collapsed"> 上而不是 #app：head 里的内联脚本要能在首帧前
 * 就把它设好，避免先画一帧展开态再抽走（闪一下）。窄屏的抽屉逻辑完全不碰这个属性。
 */
function sideCollapsed() {
  return document.documentElement.dataset.side === 'collapsed';
}

function setSideCollapsed(collapsed, { save = true } = {}) {
  if (collapsed) document.documentElement.dataset.side = 'collapsed';
  else delete document.documentElement.dataset.side;
  const btn = $('#sideToggle');
  if (btn) {
    const label = collapsed ? tr('展开侧边栏') : tr('收起侧边栏');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-expanded', String(!collapsed));
    // is-on 表示「侧栏是开着的」，和缩略图、备用限速那两个按钮的语义保持一致
    btn.classList.toggle('is-on', !collapsed);
    btn.setAttribute('aria-pressed', String(!collapsed));
  }
  if (save) localStorage.setItem(LS.sidebar, collapsed ? '1' : '0');
}

$('#sideToggle').addEventListener('click', () => setSideCollapsed(!sideCollapsed()));
// 首帧的 data-side 由 head 内联脚本设好了，这里只同步按钮的 aria / 图标状态，别再写一次存储
setSideCollapsed(sideCollapsed(), { save: false });

/* ══════════ 主题 ══════════ */
function applyTheme(mode) {
  if (mode === 'system') {
    localStorage.removeItem(LS.theme);
    mode = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } else {
    localStorage.setItem(LS.theme, mode);
  }
  document.documentElement.dataset.theme = mode;
  /* 状态栏底色 = 页面实色（--bg），与 index.html 里的 __syncThemeColor 同一实现 */
  if (window.__syncThemeColor) window.__syncThemeColor();
}

$('#themeBtn').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem(LS.theme, next);
  applyTheme(next);
});

/* ══════════ 语言 ══════════ */
/* 静态文案由 i18n.js 的 applyDom 负责，这里只管那些由 JS 拼出来的文字：
   行内容、侧边栏、详情、概览。凡是带缓存的渲染都先把缓存键清掉，
   否则中文的「已完成」会一直留在 pill 里。 */
function relang() {
  for (const el of rowCache.values()) {
    el._v = {};
    applyDom(el);
  }
  const catList = $('#catList');
  if (catList) catList._sig = null;
  const tagList = $('#tagList');
  if (tagList) tagList._sig = null;
  const chips = $('#chips');
  if (chips) chips._sig = null;
  renderRows();
  renderServer();
  paintSpark();
  setSideCollapsed(sideCollapsed(), { save: false });
  if (state.detailHash) renderDetail();
  if (!$('#statsModal').hidden) openStats();
  // 「预约开始时间」的勾选状态会改主按钮文案，语言切换后要重新铺一次
  if (!$('#addModal').hidden) syncAddScheduleUI();
  const langBtn = $('#langBtn');
  if (langBtn) {
    const label = getLang() === 'zh' ? 'English' : '中文';
    langBtn.title = label;
    langBtn.setAttribute('aria-label', label);
  }
  // 设置面板里的语言下拉要跟着回来（auto 由 localStorage 是否为空决定）
  const sel = $('#setLang');
  if (sel && !$('#settingsModal').hidden) {
    let savedLang = '';
    try { savedLang = localStorage.getItem('qb.lang') || ''; } catch { /* 忽略 */ }
    sel.value = savedLang === 'zh' || savedLang === 'en' ? savedLang : '';
  }
}

onLangChange(relang);

$('#langBtn')?.addEventListener('click', () => {
  setLang(getLang() === 'zh' ? 'en' : 'zh');
});

// 首屏按目标语言刷一次按钮提示（静态文案已由 bootI18n 铺好）
(() => {
  const langBtn = $('#langBtn');
  if (!langBtn) return;
  const label = getLang() === 'zh' ? 'English' : '中文';
  langBtn.title = label;
  langBtn.setAttribute('aria-label', label);
})();

$('#altSpeedBtn').addEventListener('click', toggleAltSpeed);

$('#thumbBtn').addEventListener('click', () => {
  const next = !state.coverOn;
  setCoverOn(next);
  toast(next ? tr('已显示缩略图') : tr('已隐藏缩略图'));
});

/* ══════════ 登录 ══════════ */
let loginRetried = false;

function onUnauthorized() {
  state.loggedIn = false;
  if (!$('#loginModal').hidden) return;
  $('#loginTarget').textContent = config.target || location.origin;
  fetch('/__state').then((r) => r.json()).then((d) => {
    config.target = d.target;
    $('#loginTarget').textContent = d.target;
  }).catch(() => {});
  const creds = readCreds();
  if (creds && !loginRetried) {
    loginRetried = true;
    $('#loginRemember').checked = true;
    doLogin(creds.username, creds.password, true);
    return;
  }
  $('#loginUser').value = creds?.username || '';
  $('#loginModal').hidden = false;
  setTimeout(() => $('#loginUser').focus(), 200);
}

function readCreds() {
  try { return JSON.parse(localStorage.getItem(LS.creds) || 'null'); } catch { return null; }
}

async function doLogin(username, password, silent) {
  try {
    const res = await fetch('/api/v2/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password }),
    });
    const text = (await res.text()).trim();
    // qBittorrent 5.2（WebAPI 2.14+）登录成功返回 204 空 body；旧版是 200 + "Ok."。
    // 密码错误旧版给 200 + "Fails."、5.2 给 401，两者都不会被这里当成成功。
    if (res.ok && (text === '' || /^ok\b/i.test(text))) {
      state.loggedIn = true;
      loginRetried = false;
      $('#loginModal').hidden = true;
      $('#loginErr').hidden = true;
      if ($('#loginRemember').checked) {
        localStorage.setItem(LS.creds, JSON.stringify({ username, password }));
        // 双保险：服务端也存一份（iOS PWA 的 WebKit 会 7 天清一次 localStorage，
        // 但清不掉服务端 config.json —— 会话由服务端自动续）
        fetch('/__auth', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username, password }),
        }).catch(() => {});
      } else {
        localStorage.removeItem(LS.creds);
        fetch('/__auth', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clear: true }),
        }).catch(() => {});
      }
      if (!silent) toast(tr('登录成功'), 'ok');
      state.rid = 0;
      refreshNow();
      return true;
    }
    throw new Error(tr('用户名或密码错误'));
  } catch (err) {
    if (!silent) {
      $('#loginErr').textContent = err.message || tr('登录失败');
      $('#loginErr').hidden = false;
    }
    $('#loginModal').hidden = false;
    return false;
  }
}

$('#loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const btn = $('#loginSubmit');
  btn.disabled = true;
  btn.textContent = tr('登录中…');
  doLogin($('#loginUser').value, $('#loginPass').value, false).finally(() => {
    btn.disabled = false;
    btn.textContent = tr('登录');
  });
});

$('#pwEye').addEventListener('click', () => {
  const input = $('#loginPass');
  input.type = input.type === 'password' ? 'text' : 'password';
});

async function bootAuth() {
  try {
    await api('/app/version');
    state.loggedIn = true;
    $('#loginModal').hidden = true;
    tick();
  } catch (err) {
    if (!err.unauthorized) {
      toast(err.message || tr('无法连接 qBittorrent'), 'err');
    }
  }
}

/* ══════════ 快捷键 ══════════ */
document.addEventListener('keydown', (e) => {
  const typing = /input|textarea|select/i.test(document.activeElement?.tagName || '');
  if (e.key === 'Escape') {
    // 预览层在最上面：Escape 只关预览，不要把背后的详情抽屉一起关了
    if (viewerEl) { closeViewer(); return; }
    if (document.body.dataset.modal) {
      if (document.body.dataset.modal !== 'loginModal') closeModal(document.body.dataset.modal);
      return;
    }
    if (state.detailHash) return closeDetail();
    if (state.selected.size) { state.selected.clear(); renderRows(); return; }
    if (isMobile()) closeSidebar();
    return;
  }
  if (viewerEl || typing) return;

  if (e.key === '/' || (e.key === 'f' && (e.metaKey || e.ctrlKey))) {
    e.preventDefault();
    $('#searchInput').focus();
    $('#searchInput').select();
  } else if (e.key === 'a') {
    openAddModal();
  } else if (e.key === ' ' && !document.body.dataset.modal) {
    e.preventDefault();
    const list = visibleTorrents();
    const hashes = state.selected.size ? [...state.selected] : list.length ? [list[0].hash] : [];
    if (hashes.length) {
      const anyActive = hashes.some((h) => !isPaused(state.map.get(h)));
      setPaused(hashes, anyActive).then(() => refreshNow()).catch((err) => toast(err.message, 'err'));
    }
  }
});

/* ══════════ 启动 ══════════ */
async function boot() {
  applyTheme(localStorage.getItem(LS.theme) || 'system');
  loadKinds(); // 上次记住的类型，让第一帧就不空着
  setCoverOn(state.coverOn, false);
  registerServiceWorker();
  // 服务端才知道有没有配 TheTVDB，先问一次，添加种子时要按它决定要不要自动刮削
  fetch('/__cover/tvdb/status').then((r) => r.json()).then((st) => {
    Object.assign(state.tvdb, {
      enabled: Boolean(st.enabled), configured: Boolean(st.configured), auto: st.auto || 'off', lang: st.lang || 'eng',
    });
  }).catch(() => {});
  refreshMediaTitles(); // 列表标题要用刮削名，先拉一次全量
  updateSortUI();
  setFilter('all');
  try {
    state.categories = await apiJson('/torrents/categories');
  } catch { state.categories = {}; }
  await bootAuth();
  // 分类偶尔会新增，低频同步
  setInterval(async () => {
    try { state.categories = await apiJson('/torrents/categories'); } catch { /* noop */ }
  }, 60000);
  window.addEventListener('resize', () => {
    if (!isMobile()) closeSidebar();
  });

  // 速度折线：服务端一直在采样，这边只要在前台就每 5 秒取一次（约 1KB，独立于列表轮询）
  loadSpark(true);
  setInterval(() => { if (!document.hidden) loadSpark(); }, 5000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshNow();
});

/* ══════════ Service Worker（iOS PWA 秒开 / 离线壳 / 版本更新） ══════════ */

/** 手动检查界面更新：iOS PWA 的 SW 更新很懒，给个按钮兜底 */
$('#setCheckUpdate')?.addEventListener('click', async () => {
  const btn = $('#setCheckUpdate');
  btn.disabled = true;
  try {
    if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) {
      // 没有 SW（或首次），直接重载页面就能拿到最新
      location.reload();
      return;
    }
    const reg = await navigator.serviceWorker.getRegistration();
    const next = await reg?.update();
    const waiting = next?.waiting || next?.installing;
    if (waiting) {
      toast(tr('新版本已就绪，即将刷新'), 'ok');
      waiting.postMessage('SKIP_WAITING');
      setTimeout(() => location.reload(), 1200);
    } else {
      toast(tr('已是最新版本'), 'ok');
    }
  } catch (err) {
    toast(tr('检查失败：{msg}', { msg: err.message }), 'err');
  } finally {
    btn.disabled = false;
  }
});

/* ══════════ 下载完成通知（Web Push） ══════════
 *
 * 浏览器侧只做三件事：要权限、拿订阅、把订阅交给服务端。真正的「谁下完了」由
 * 服务端轮询判断 —— 页面关着的时候前端一行代码都不会执行，通知却必须照发。
 *
 * 安全上下文是硬门槛：PushManager 只在 https 或 localhost 下存在，用局域网
 * http:// 访问的手机根本拿不到这个 API。这里不假装降级，直接把原因写进状态行。
 */

const PUSH_KEY_LS = 'qb.pushkey'; // 当前这条订阅是用哪把 VAPID 公钥建的

const b64ToBytes = (s) => {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

const isIosDevice = () => /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches
  || navigator.standalone === true;

/** 返回不能启用推送的原因；空串表示可以 */
function pushBlockReason() {
  if (!window.isSecureContext) return 'insecure';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  // iOS 16.4+ 只在「添加到主屏幕」的独立应用里开放 Web Push
  if (isIosDevice() && !isStandalone()) return 'ios';
  return '';
}

function pushReasonText(reason) {
  if (reason === 'insecure') return tr('当前是 http 访问（{host}），浏览器只在安全上下文里提供推送；请用 https 反代，或改用 127.0.0.1 打开', { host: location.host });
  if (reason === 'unsupported') return tr('这个浏览器不支持 Web Push');
  if (reason === 'ios') return tr('iOS 需先「添加到主屏幕」，从主屏图标打开后才允许推送');
  return '';
}

/** 取到已激活的 SW；没注册就注册一个，8 秒还没 active 就当失败 */
async function ensureServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) await navigator.serviceWorker.register('/sw.js');
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
    ]);
  } catch {
    return null;
  }
}

async function bridgePush(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  let data = {};
  try { data = await res.json(); } catch { /* 空响应 */ }
  return { status: res.status, ok: res.ok, ...data };
}

async function currentPushSub() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return (await reg?.pushManager?.getSubscription()) || null;
  } catch {
    return null;
  }
}

let pushBusy = false;

/** 刷新状态行与按钮：本机是否订阅、服务端一共记了几台 */
async function refreshPushState() {
  const el = $('#pushState');
  if (!el) return;
  const btnOn = $('#pushEnable');
  const btnOff = $('#pushOff');
  const btnTest = $('#pushTest');
  if (!btnOn) return;

  el.className = 'hint push-state';
  const reason = pushBlockReason();
  const sub = reason ? null : await currentPushSub();
  const perm = 'Notification' in window ? Notification.permission : 'denied';
  let server = { count: 0 };
  let serverOk = true;
  try { server = await localJson('/__push/state'); } catch { serverOk = false; /* 服务端异常时只显示本机状态 */ }

  let text = '';
  let cls = '';
  if (reason) {
    text = pushReasonText(reason);
    cls = 'is-warn';
  } else if (perm === 'denied') {
    text = tr('通知权限已被系统拒绝，请到浏览器的站点设置里重新允许');
    cls = 'is-warn';
  } else if (sub) {
    if (serverOk && !server.count) {
      // 浏览器里有订阅、服务端却一条都没有：换过实例、删过 data/push.json，
      // 或者密钥被重置过。这种状态永远收不到推送，直接说清楚怎么修
      text = tr('本机已订阅，但服务端没有这条记录（换过实例或重置过密钥），请点「关闭通知」再重新启用');
      cls = 'is-warn';
    } else {
      text = server.count > 1
        ? tr('已启用 · 本机已订阅 · 服务端记录 {n} 台设备', { n: server.count })
        : tr('已启用 · 本机已订阅');
      cls = 'is-on';
    }
  } else {
    text = tr('未订阅 · 下完种子时给所有已订阅设备发一条系统通知');
  }
  el.textContent = text;
  if (cls) el.classList.add(cls);

  btnOn.hidden = Boolean(sub) && !reason;
  btnOff.hidden = !sub && !reason;
  btnTest.disabled = !sub;
  if (server.last?.at) {
    const d = new Date(server.last.at);
    el.textContent += ` · ${tr('上次通知 {t}', { t: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` })}`;
  }
}

$('#pushEnable')?.addEventListener('click', async () => {
  if (pushBusy) return;
  const reason = pushBlockReason();
  if (reason) { toast(pushReasonText(reason), 'err'); return; }
  const btn = $('#pushEnable');
  pushBusy = true;
  btn.disabled = true;
  try {
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm !== 'granted') { toast(tr('没有拿到通知权限，通知不会出现'), 'err'); return; }

    const reg = await ensureServiceWorker();
    if (!reg) { toast(tr('Service Worker 未就绪，刷新页面后再试'), 'err'); return; }

    const { publicKey } = await localJson('/__push/key');
    let sub = await reg.pushManager.getSubscription();

    // 服务端重生成过 VAPID 密钥（删过 data/push.json）时，旧订阅永远收不到推送：
    // endpoint 不变，但厂商会用新公钥校验签名并整条丢掉。这种情况必须重建订阅。
    let savedKey = '';
    try { savedKey = localStorage.getItem(PUSH_KEY_LS) || ''; } catch { /* 忽略 */ }
    if (sub && savedKey && savedKey !== publicKey) {
      const old = sub.endpoint;
      await sub.unsubscribe().catch(() => {});
      await bridgePush('/__push/unsubscribe', { endpoint: old }).catch(() => {});
      sub = null;
    }

    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToBytes(publicKey),
      });
    }
    try { localStorage.setItem(PUSH_KEY_LS, publicKey); } catch { /* 忽略 */ }

    const out = await bridgePush('/__push/subscribe', {
      subscription: sub.toJSON(),
      lang: getLang(),
      ua: navigator.userAgent,
    });
    if (!out.ok) { toast(tr('订阅失败：{msg}', { msg: out.message || `HTTP ${out.status}` }), 'err'); return; }
    toast(tr('已开启通知，下完种子会通知你'), 'ok');
  } catch (err) {
    toast(tr('订阅失败：{msg}', { msg: err.message }), 'err');
  } finally {
    pushBusy = false;
    btn.disabled = false;
    refreshPushState();
  }
});

$('#pushOff')?.addEventListener('click', async () => {
  if (pushBusy) return;
  pushBusy = true;
  try {
    const sub = await currentPushSub();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe().catch(() => {});
      await bridgePush('/__push/unsubscribe', { endpoint }).catch(() => {});
    }
    try { localStorage.removeItem(PUSH_KEY_LS); } catch { /* 忽略 */ }
    toast(tr('已关闭通知'), 'ok');
  } finally {
    pushBusy = false;
    refreshPushState();
  }
});

$('#pushTest')?.addEventListener('click', async () => {
  const btn = $('#pushTest');
  btn.disabled = true;
  try {
    // 走完整链路：真加密、真投递到厂商推送服务。能弹出来才说明真的通了
    const out = await bridgePush('/__push/test', {});
    if (out.message === 'no-subscription') toast(tr('还没有设备订阅，先点「启用通知」'), 'err');
    else if (out.message === 'too-fast') toast(tr('点太快了，稍等一下再发'), 'err');
    else if (out.sent > 0) toast(tr('已发往 {n} 台设备，通知应在一两秒内出现', { n: out.sent }), 'ok');
    else toast(tr('发送失败：{msg}', { msg: (out.errors && out.errors[0]) || `HTTP ${out.status}` }), 'err');
  } catch (err) {
    toast(tr('发送失败：{msg}', { msg: err.message }), 'err');
  } finally {
    btn.disabled = false;
    refreshPushState();
  }
});

/* 页面开着时收到推送：通知照弹（系统层面），这里顺手把列表刷一下，
   免得用户切回来看到的是两秒前的旧进度 */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'qb-push' && !document.hidden) refreshNow();
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol !== 'http:' && location.protocol !== 'https:') return;
  // 有新版本接管页面时刷新一次（首次安装的 controllerchange 不算）
  let hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) location.reload();
  });
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    // 打开应用时检查一次更新；iOS PWA 的 SW 更新很懒，回前台也补一次
    reg.update().catch(() => {});
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) reg.update().catch(() => {});
    });
  }).catch(() => {});
}

boot();

// 便于调试：控制台可访问 __qb
window.__qb = state;
