/**
 * 预约下载
 *
 * qBittorrent 本身没有「到点开始」的能力，只有「添加后暂停」。这个模块负责补齐：
 *
 *   1. 添加种子时先以暂停状态交给 qBittorrent，同时把「哪个 hash、几点开始」落盘
 *      （data/schedule.json）；浏览器关掉也不影响，定时器在服务端。
 *   2. 后台每 5 秒检查一次：到点的种子若仍是暂停态就调用 /torrents/start（旧版
 *      pause/resume 由调用方做兼容）。启不动的（qB 不可达）保留并重试，不会丢。
 *   3. 种子在到点前被删、被手动开始，或到点后已经在跑：预约视为失效，安静清掉。
 *      手动开始由前端撤销，这里兜的是「从别的客户端开始」和「已经删掉」。
 *
 * 为什么「添加」也放在服务端：如果先让浏览器加种子、再加完等它回传 hash 才登记预约，
 * 中间那段窗口页面一关（手机切后台被系统杀掉很常见），种子就永远停在暂停状态。
 * 所以预约模式下前端把整个 multipart 直接交给 /__schedule/add：服务端转发给
 * qBittorrent、拿到新增 hash、补一条 stop（防止上游没按 paused 处理）、落盘预约，
 * 一次请求内完成。qBittorrent 5.2 的 /torrents/add 会回 added_torrent_ids，直接可用；
 * 旧版只回 "Ok."，则对比添加前后的列表差集，等几秒等 qB 处理完。
 *
 * 状态判定不只看「暂停 / 没暂停」：torrents/info 在添加瞬间可能报 checkingResumeData /
 * allocating 之类的过渡态，把这些当成「用户已经开始了」会误删预约。只有明确处于运行态
 * （下载 / 做种 / 排队 / 强制 / metaDL / stalled）才判定为「已开始」，过渡态继续等。
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

const FILE = 'schedule.json';
const VERSION = 1;
const MAX_ITEMS = 200;        // 单实例自用，给个上限免得文件被写爆
const MAX_BATCH = 100;        // 一次请求最多登记多少个
const MAX_NAME = 100;
const MAX_AHEAD = 30 * 86400_000;  // 最远预约到 30 天后
const PAST_GRACE = 5 * 60_000;     // 服务端时钟比客户端慢一点也认
const NOT_FOUND_GRACE = 10 * 60_000; // 刚添加的种子可能还没出现在 /torrents/info
const LATE_DROP = 7 * 86400_000;   // 过了 7 天还启不动，就别再挂着占地方
const ADD_WAIT_MS = 6000;          // 旧版响应没有 hash 时，等列表出现新种子的上限
const MAX_START_TRIES = 12;        // start 发了仍不见效时的重试次数（约 1 分钟），之后放弃

const isPaused = (state) => /^(paused|stopped)/i.test(String(state || ''));
/** 明确的运行态：看到它就可以认定「已经被手动开始 / 预约已经生效」 */
const isRunning = (state) => /^(downloading|uploading|queued|forced|stalled|metaDL)/i.test(String(state || ''));
const shortHash = (h) => String(h || '').slice(0, 8);
const clip = (s, n = MAX_NAME) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const normHash = (h) => {
  const s = String(h || '').trim().toLowerCase();
  return /^[0-9a-f]{40,64}$/.test(s) ? s : '';
};

/**
 * @param {object} deps
 * @param {string} deps.dataDir       数据目录（schedule.json 落在这里）
 * @param {(p: string) => Promise<any>} deps.qbFetch   GET qBittorrent 并解析 JSON
 * @param {(hashes: string[]) => Promise<void>} deps.qbStart 开始 / 恢复
 * @param {(hashes: string[]) => Promise<void>} deps.qbStop  暂停 / 停止
 * @param {(raw: Buffer, contentType: string) => Promise<{status:number,text:string}>} deps.forwardAdd 转发 /torrents/add
 * @param {(req) => Promise<Buffer>} deps.readBody
 * @param {(m: string) => void} [deps.onLog]
 * @param {(v: number) => number} [deps.now] 方便自检注入假时钟；定时器里的等待仍用真实时间
 */
export function createSchedule({
  dataDir,
  qbFetch,
  qbStart,
  qbStop,
  forwardAdd,
  readBody,
  onLog = () => {},
  now = () => Date.now(),
  interval = Number(process.env.QBWEBUI_SCHEDULE_MS) || 5000,
}) {
  const file = path.join(dataDir, FILE);

  /** @type {{hash:string,name:string,startAt:number,createdAt:number,startedAt?:number,tries?:number}[]} */
  let items = [];
  let timer = null;
  let ticking = false;
  let save$ = Promise.resolve();
  const logged = new Map(); // 节流日志：key → 上次打印时间

  /* ── 持久化 ────────────────────────────────────────── */

  const serialize = (x) => ({ hash: x.hash, name: x.name || '', startAt: x.startAt, createdAt: x.createdAt });

  async function doSave() {
    try {
      await mkdir(dataDir, { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify({ v: VERSION, items: items.map(serialize) }, null, 2), 'utf8');
      await rename(tmp, file);
    } catch (err) {
      onLog(`写盘失败：${err.message}`);
    }
  }

  /** 串行写盘：并发写同一个 .tmp 会互相覆盖 */
  function save() {
    save$ = save$.catch(() => {}).then(doSave);
    return save$;
  }

  async function load() {
    let raw = null;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch { /* 首次运行 / 文件损坏：当成空表 */ }

    const t = now();
    const list = Array.isArray(raw?.items) ? raw.items : [];
    items = list
      .map((x) => ({
        hash: normHash(x?.hash),
        name: clip(x?.name),
        startAt: Number(x?.startAt),
        createdAt: Number(x?.createdAt) || t,
      }))
      .filter((x) => x.hash && Number.isFinite(x.startAt) && x.startAt > 0)
      // 过期太久的（服务停了很久）直接丢掉：再启动一个几周前的下载没有意义
      .filter((x) => x.startAt > t - 30 * 86400_000)
      .sort((a, b) => a.startAt - b.startAt) // 先排序再截断，超上限时保留最接近的一批
      .slice(0, MAX_ITEMS);
    // 文件里被修剪掉（格式不对 / 过期太久 / 超上限）的条目顺手写回去，别每次启动都遗留
    if (items.length !== list.length) await save();
    if (items.length) {
      const due = items.filter((x) => x.startAt <= t).length;
      onLog(`已载入 ${items.length} 条预约${due ? `（其中 ${due} 条已到点，马上开始）` : ''}`);
    }
  }

  /* ── 增删 / 查询 ────────────────────────────────────── */

  const validStartAt = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    const t = Math.round(n);
    const ref = now();
    if (t < ref - PAST_GRACE || t > ref + MAX_AHEAD) return 0;
    return t;
  };

  /** 登记 / 覆盖预约（同 hash 以最后一次为准）。返回实际写入的条目 */
  async function register(input) {
    const list = (Array.isArray(input) ? input : [input]).slice(0, MAX_BATCH);
    const out = [];
    const t = now();
    for (const raw of list) {
      const hash = normHash(raw?.hash);
      const startAt = validStartAt(raw?.startAt);
      if (!hash || !startAt) continue;
      const at = items.findIndex((x) => x.hash === hash);
      const item = {
        hash,
        name: clip(raw?.name),
        startAt,
        createdAt: at >= 0 ? items[at].createdAt : t,
      };
      if (at >= 0) items[at] = item;
      else items.push(item);
      out.push(item);
    }
    if (out.length) {
      items.sort((a, b) => a.startAt - b.startAt);
      if (items.length > MAX_ITEMS) items.length = MAX_ITEMS;
      // 超过上限时被截掉的那条不能谎报成功，调用方要按真实结果提示
      const kept = new Set(items.map((x) => x.hash));
      const keepCount = out.length;
      for (let i = out.length - 1; i >= 0; i -= 1) if (!kept.has(out[i].hash)) out.splice(i, 1);
      if (out.length < keepCount) onLog(`预约表已满（${MAX_ITEMS} 条），本次有 ${keepCount - out.length} 条没能登记`);
      await save();
      for (const x of out) {
        onLog(`预约 ${shortHash(x.hash)}${x.name ? `（${x.name}）` : ''} → ${new Date(x.startAt).toLocaleString('zh-CN', { hour12: false })}`);
      }
    }
    return out;
  }

  /** 撤销预约（用户手动继续 / 删除种子时前端会调） */
  async function cancel(hashes) {
    const want = new Set((Array.isArray(hashes) ? hashes : [hashes]).map(normHash).filter(Boolean));
    if (!want.size) return 0;
    const before = items.length;
    items = items.filter((x) => !want.has(x.hash));
    const removed = before - items.length;
    if (removed) await save();
    return removed;
  }

  const list = () => items.map((x) => ({ hash: x.hash, name: x.name, startAt: x.startAt, createdAt: x.createdAt }));

  /* ── 到点检查 ──────────────────────────────────────── */

  const logThrottled = (key, msg, ms = 60_000) => {
    const t = Date.now();
    if (t - (logged.get(key) || 0) < ms) return;
    if (logged.size > 200) logged.clear();
    logged.set(key, t);
    onLog(msg);
  };

  const infoOf = async (hashes) => {
    const r = await qbFetch(`/api/v2/torrents/info?hashes=${encodeURIComponent(hashes.join('|'))}`);
    if (Array.isArray(r)) return r;
    if (Array.isArray(r?.torrents)) return r.torrents; // 防御：个别代理会包一层
    return [];
  };

  async function tick() {
    if (ticking || !items.length) return;
    ticking = true;
    try {
      const t = now();
      let infoList;
      try {
        infoList = await infoOf(items.map((x) => x.hash));
      } catch (err) {
        if (err?.unauthorized) {
          // 服务端不保存密码（除非用户勾了「记住」），浏览器不登录时定时器没法查状态；
          // 很常见的暂时状态，节流记一句，登录后自然恢复
          logThrottled('auth', '预约检查暂停：需要登录 qBittorrent（浏览器重新登录后自动恢复）');
          return;
        }
        logThrottled('upstream', `qBittorrent 暂时不可达，预约检查稍后重试：${err?.message || err}`);
        return;
      }
      const byHash = new Map(infoList.map((x) => [normHash(x?.hash), x]));
      const start = [];
      const drop = [];

      for (const item of items) {
        const info = byHash.get(item.hash);
        if (!info) {
          if (t - item.createdAt > NOT_FOUND_GRACE) drop.push([item, '种子已不在 qBittorrent 中']);
          else logThrottled(`miss:${item.hash}`, `预约 ${shortHash(item.hash)} 的种子还没出现（可能在拉元数据），继续等`);
          continue;
        }

        if (isPaused(info.state)) {
          item.name = clip(info.name || item.name);
          if (t < item.startAt) continue;
          if (t - item.startAt > LATE_DROP) {
            drop.push([item, '超过 7 天仍未启动成功']);
            continue;
          }
          if (item.startedAt) {
            // 已经发过 start 但还停在暂停：qB 偶尔会晚一拍，重新发一次；
            // 但也不能无限重试——用户手动暂停后不该被每 5 秒拉起，重试上限约 1 分钟
            item.tries = (item.tries || 0) + 1;
            if (item.tries > MAX_START_TRIES) {
              drop.push([item, '多次启动仍未生效（可能被手动暂停）']);
              continue;
            }
            logThrottled(`retry:${item.hash}`, `预约 ${shortHash(item.hash)} 尚未启动，重试第 ${item.tries} 次`);
          }
          start.push(item);
          continue;
        }

        if (isRunning(info.state)) {
          if (item.startedAt) {
            // 我们发的 start 已生效
            drop.push([item, '已开始', true]);
          } else {
            // 到点前就被手动开始（或别的客户端放行）：预约视为取消
            drop.push([item, '种子已在运行，预约取消']);
          }
          continue;
        }

        // checking / allocating / moving / error 之类的过渡态：到点也先等它稳下来；
        // 但拖过 LATE_DROP 还没法开始（比如 error / missingFiles）就不要再挂着占地方了
        if (t >= item.startAt) {
          if (t - item.startAt > LATE_DROP) drop.push([item, `长期处于 ${info.state} 状态，无法启动`]);
          else logThrottled(`wait:${item.hash}`, `预约 ${shortHash(item.hash)} 到点，但种子处于 ${info.state}，稍后再试`);
        }
      }

      if (start.length) {
        const hashes = start.map((x) => x.hash);
        try {
          await qbStart(hashes);
          const at = now();
          for (const item of start) if (!item.startedAt) item.startedAt = at;
          onLog(`到点开始下载：${start.map((x) => x.name || shortHash(x.hash)).slice(0, 5).join('、')}${start.length > 5 ? ` 等 ${start.length} 项` : ''}`);
        } catch (err) {
          if (err?.unauthorized) {
            logThrottled('auth', '预约启动暂停：需要登录 qBittorrent（浏览器重新登录后自动恢复）');
            return;
          }
          logThrottled('start', `到点启动失败，稍后重试：${err?.message || err}`);
        }
      }

      if (drop.length) {
        const gone = new Set(drop.map(([x]) => x.hash));
        for (const [item, why, ok] of drop) {
          if (ok) onLog(`预约开始完成：${item.name || shortHash(item.hash)}`);
          else onLog(`预约 ${shortHash(item.hash)} ${why}，已从预约表移除`);
        }
        items = items.filter((x) => !gone.has(x.hash));
        // startedAt / tries 只是内存里的重试标记，不用落盘；列表本身变了才写
        await save();
      }
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer || !(interval > 0)) return;
    timer = setInterval(() => { tick(); }, Math.max(1000, interval));
    timer.unref?.();
  }

  /* ── 预约添加（multipart 直接转发给 qBittorrent） ─────── */

  /**
   * 把 /torrents/add 的响应归一化。和前端 parseAddResult 同一套判断，但这里需要
   * 「成功几个 / 还在 pending 几个 / 失败几个 / 新增的 hash」，以及「这条响应能不能
   * 给出准确条数」（5.2 的 JSON 摘要可以，旧版纯文本只能从请求体里数）。
   */
  function parseAddSummary(status, text) {
    const s = String(text ?? '').trim();
    if (s.startsWith('{')) {
      let r = null;
      try { r = JSON.parse(s); } catch { /* 不是 JSON 就当普通文本 */ }
      if (r && typeof r === 'object'
        && ('success_count' in r || 'failure_count' in r || 'pending_count' in r || 'added_torrent_ids' in r)) {
        const success = Number(r.success_count) || 0;
        const pending = Number(r.pending_count) || 0;
        const failure = Number(r.failure_count) || 0;
        const ids = Array.isArray(r.added_torrent_ids)
          ? r.added_torrent_ids.map(normHash).filter(Boolean)
          : [];
        return { ok: success + pending > 0, success, pending, failure, ids, message: '', summary: true };
      }
      if (r && typeof r === 'object') {
        return { ok: false, success: 0, pending: 0, failure: 1, ids: [], message: String(r.message || r.error || ''), summary: true };
      }
    }
    if (status >= 400 || /^fail/i.test(s) || /^conflict\.?$/i.test(s)) {
      const plain = /^(ok|fails?|conflict|unsupported media type)\.?$/i.test(s);
      return { ok: false, success: 0, pending: 0, failure: 1, ids: [], message: plain ? '' : s, summary: false };
    }
    // 旧版 200 + "Ok." / 空 body；旧版异步拉元数据也报 Ok.
    return { ok: true, success: 1, pending: 0, failure: 0, ids: [], message: '', summary: false };
  }

  /**
   * 从转发给 qB 的原始表单里数出这次提交了几个种子。
   * 旧版 qB 的响应只有 "Ok."，不告诉条数；不数请求的话，一次加多个只能按 1 个登记，
   * 剩下的会永远停在暂停状态——这正是预约功能最需要避免的结果。
   */
  function expectedAddCount(raw, contentType) {
    try {
      const type = String(contentType || '').toLowerCase();
      const text = raw.toString('latin1'); // 字段名 / 边界都是 ASCII，latin1 不破坏二进制种子体
      if (type.includes('application/x-www-form-urlencoded')) {
        const urls = new URLSearchParams(raw.toString('utf8')).get('urls') || '';
        return urls.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).length;
      }
      let n = 0;
      for (const m of text.matchAll(/name="urls"\r\n\r\n([\s\S]*?)\r\n--/g)) {
        n += m[1].split(/\r?\n/).map((x) => x.trim()).filter(Boolean).length;
      }
      for (const _ of text.matchAll(/name="torrents";\s*filename="[^"]*"/g)) n += 1;
      return n;
    } catch {
      return 0;
    }
  }

  /** 添加前后的列表差集：旧版 / 异步拉元数据时靠它找回新增的 hash */
  async function waitNewHashes(before, timeout = ADD_WAIT_MS) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const list = await qbFetch('/api/v2/torrents/info');
        if (!Array.isArray(list)) continue;
        const fresh = list.map((x) => normHash(x?.hash)).filter((h) => h && !before.has(h));
        if (fresh.length) return fresh;
      } catch { /* 再等一轮 */ }
    }
    return [];
  }

  /**
   * 认领并登记一批新增 hash。
   *
   * 旧版只能靠「添加前后的列表差集」找人，同期别的客户端也可能在加种子，所以先问一次
   * 状态：优先认领「暂停」的（正常情况就是刚加进来的），数量不够才把运行中的补进来并
   * 补一次 stop（兜上游忽略 paused 的版本）。这样不会把别人正在下载的种子误认领、
   * 误暂停、再按本请求的时间启动。
   */
  async function claimNewHashes(candidates, expected, startAt) {
    const uniq = [...new Set(candidates.map(normHash).filter(Boolean))];
    let info = [];
    if (uniq.length) {
      try {
        const r = await qbFetch(`/api/v2/torrents/info?hashes=${encodeURIComponent(uniq.join('|'))}`);
        info = Array.isArray(r) ? r : [];
      } catch { /* 状态拿不到就按差集顺序认领，宁可少登记也别丢 */ }
    }
    const known = new Map(info.map((x) => [normHash(x?.hash), x]));
    const paused = [];
    const other = [];
    const running = [];
    for (const h of uniq) {
      const x = known.get(h);
      if (!x) other.push(h);
      else if (isPaused(x.state)) paused.push(h);
      else if (isRunning(x.state)) running.push(h);
      else other.push(h);
    }
    // 只有「一个暂停/过渡的都没认领到」时才从运行中的里补位（兜上游忽略 paused 的版本）。
    // 一旦有 paused/other，就不该拿 running 填满 expected——那多半是同期别的客户端在下载，
    // 填进来会把它误暂停、再按本次时间启动。少掉的那部分交给 unbound 让前端补登记/提示。
    const pool = paused.length || other.length ? [...paused, ...other] : [...running];
    const claimed = pool.slice(0, Math.max(1, expected));
    const toStop = claimed.filter((h) => running.includes(h));
    if (toStop.length) {
      try {
        await qbStop(toStop);
        onLog(`预约添加：${toStop.map(shortHash).join('、')} 没有按暂停加入，已补一次暂停`);
      } catch (err) {
        onLog(`预约添加：补暂停失败（${err?.message || err}），预约仍会登记，到点再试`);
      }
    }
    const names = new Map(info.map((x) => [normHash(x?.hash), clip(x?.name)]));
    const registered = await register(claimed.map((hash) => ({ hash, startAt, name: names.get(hash) || '' })));
    return { claimed, registered };
  }

  const addSummary = ({ parsed, expected, startAt, hashes, registered }) => ({
    status: 200,
    body: {
      ok: true,
      success: parsed.success,
      pending: parsed.pending,
      failure: parsed.failure,
      hashes,
      scheduled: registered.length,
      unbound: Math.max(0, expected - registered.length),
      startAt,
      message: '',
    },
  });

  /* 同一时间只处理一个预约添加：旧版靠「添加前后列表差集」认领 hash，两个请求交错时
     A 的差集会混进 B 刚加的种子。qB 5.2 有 added_torrent_ids 不受影响，但排队对哪个
     版本都无害（预约添加本来就是低频操作），实现也简单。
     排队的是「已经读完 body」的任务：不能把 readBody 放进队列——客户端在排队期间关掉页面
     （这个功能恰恰经常发生在关页面/切后台的时候），请求流的事件早已发完，后面再挂监听
     永远等不到 end，整条队列就卡死了。任务再加一个超时兜底，任何一步异常都不会永久卡链。 */
  const ADD_TASK_TIMEOUT = 120_000;
  let addChain = Promise.resolve();
  function serializeAdd(task) {
    const run = addChain.then(task, task).then(
      (v) => v,
      () => ({ status: 500, body: { ok: false, message: 'internal' } })
    );
    let timer;
    const guarded = Promise.race([
      run,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          onLog('预约添加任务超时（仍在后台收尾），队列继续');
          resolve({ status: 500, body: { ok: false, message: 'timeout' } });
        }, ADD_TASK_TIMEOUT);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    addChain = guarded.then(() => {}, () => {});
    return guarded; // 正常情况下就是任务结果；真超时了也返回 500 让调用方拿到明确失败
  }

  async function doAddScheduled(job) {
    const { startAt, raw, contentType, requested } = job;
    let before = null;
    try {
      const old = await qbFetch('/api/v2/torrents/info');
      before = new Set((Array.isArray(old) ? old : []).map((x) => normHash(x?.hash)).filter(Boolean));
    } catch (err) {
      if (err?.unauthorized) return { status: 401, body: { ok: false, unauthorized: true, message: 'unauthorized' } };
      return { status: 200, body: { ok: false, success: 0, pending: 0, failure: 1, hashes: [], message: `无法连接 qBittorrent：${err?.message || err}` } };
    }

    let res;
    try {
      res = await forwardAdd(raw, contentType);
    } catch (err) {
      if (err?.unauthorized) return { status: 401, body: { ok: false, unauthorized: true, message: 'unauthorized' } };
      // 请求超时 / 连接被掐：qBittorrent 可能已经把种子收下了，只是响应没回来。
      // 短查一次，认领到新种子就照常登记，别让它永远停在暂停状态。
      const recovered = await waitNewHashes(before, 2500).catch(() => []);
      if (recovered.length) {
        const expected = Math.max(requested, recovered.length);
        const { claimed, registered } = await claimNewHashes(recovered, expected, startAt);
        onLog(`添加响应异常，但已从列表认领到 ${registered.length} 个新种子并登记预约`);
        return addSummary({
          parsed: { success: recovered.length, pending: 0, failure: 0 },
          expected,
          startAt,
          hashes: claimed,
          registered,
        });
      }
      return { status: 200, body: { ok: false, success: 0, pending: 0, failure: 1, hashes: [], message: `无法连接 qBittorrent：${err?.message || err}` } };
    }

    const parsed = parseAddSummary(res.status, res.text);
    if (!parsed.ok) {
      return {
        status: 200,
        body: { ok: false, success: parsed.success, pending: parsed.pending, failure: parsed.failure, hashes: [], startAt, message: parsed.message },
      };
    }

    // 5.2 的 JSON 摘要能给出准确条数；旧版 "Ok." 只能靠请求体里数出来的个数
    const expected = Math.max(
      1,
      parsed.summary ? parsed.success + parsed.pending : Math.max(requested, parsed.success + parsed.pending)
    );
    let candidates = parsed.ids.filter((h) => !before.has(h));
    if (!candidates.length) candidates = await waitNewHashes(before);
    const { claimed, registered } = await claimNewHashes(candidates, expected, startAt);
    return addSummary({ parsed, expected, startAt, hashes: claimed, registered });
  }

  async function addScheduled(req, url) {
    // 这几步必须在入队之前完成：读请求体最容易被客户端断线影响，绝不能让它挡住整条队列
    const startAt = validStartAt(url.searchParams.get('startAt'));
    if (!startAt) return { status: 400, body: { ok: false, message: 'invalid-start-at' } };
    let raw;
    try {
      raw = await readBody(req);
    } catch {
      return { status: 400, body: { ok: false, message: 'request-aborted' } };
    }
    if (!raw || !raw.length) return { status: 400, body: { ok: false, message: 'empty-body' } };
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType) return { status: 400, body: { ok: false, message: 'missing-content-type' } };
    const requested = expectedAddCount(raw, contentType);
    return serializeAdd(() => doAddScheduled({ startAt, raw, contentType, requested }));
  }

  /* ── HTTP ──────────────────────────────────────────── */

  const send = (res, status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/__schedule')) return false;
    await ready$;

    if (p === '/__schedule' && (req.method === 'GET' || req.method === 'HEAD')) {
      send(res, 200, { now: now(), interval: Math.max(1000, interval), items: list() });
      return true;
    }

    if (p === '/__schedule' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      } catch {
        return send(res, 400, { ok: false, message: 'invalid-json' }), true;
      }
      const added = await register(body?.items ?? body);
      if (!added.length) return send(res, 400, { ok: false, message: 'invalid-item', items: list() }), true;
      return send(res, 200, { ok: true, count: added.length, items: list() }), true;
    }

    if (p === '/__schedule/cancel' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      } catch {
        return send(res, 400, { ok: false, message: 'invalid-json' }), true;
      }
      const removed = await cancel(body?.hashes ?? body?.hash ?? []);
      return send(res, 200, { ok: true, removed, items: list() }), true;
    }

    if (p === '/__schedule/add' && req.method === 'POST') {
      const out = await addScheduled(req, url);
      return send(res, out.status, out.body), true;
    }

    send(res, 404, { error: 'not-found' });
    return true;
  }

  const ready$ = load();

  return {
    ready: () => ready$,
    start,
    handle,
    register,
    cancel,
    list,
    /** 自检用：立即跑一轮（正常由 start() 的定时器驱动） */
    tickOnce: () => tick(),
    inspect: () => ({ count: items.length, items: list(), interval }),
  };
}
