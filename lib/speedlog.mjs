/**
 * 速度采样日志
 *
 * 浏览器只能看到「当前这一刻」的速度，关掉页面就断了。这里让服务端常驻采样：
 *   · 全局上下行速度 —— 画折线，跨刷新 / 跨重启都在
 *   · 每个种子的瞬时速度峰值 —— 详情页「峰值下载」用
 *
 * 采样走 /sync/maindata 的增量接口（和前端同一套），不会因为种子多就把整张
 * /torrents/info 一遍遍拉回来。只有增量里一条种子都没给的时候（比如仓库里的 mock），
 * 才退化成每分钟拉一次 /torrents/info 兜底。
 *
 * 数据落在 dataDir/speed-history.json：内存里留 2 小时的原始点（5 秒一个），
 * 另存一份 25 小时的分钟归档供「24 小时」窗口使用；文件每 60 秒写一次，
 * 退出时再补一次。峰值按 30 天过期清理。
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

const FILE = 'speed-history.json';
const KEEP_MS = 2 * 60 * 60 * 1000; // 内存里保留 2 小时的原始点
const MAX_POINTS = 1440; // 5 秒一个点正好 2 小时
/* 长窗口（24 小时）不能靠原始点：5 秒一个点一天就是 17280 个，既写不进文件也画不动。
   所以额外按分钟归档一份均值（附该分钟内的峰值）：25 小时 × 60 = 1500 条，文件也就几十 KB。 */
const BUCKET_MS = 60 * 1000;
const BUCKET_KEEP = 25 * 60 * 60 * 1000; // 留 25 小时，24 小时窗口跨半夜也够
const BUCKET_MAX = Math.ceil(BUCKET_KEEP / BUCKET_MS);
const MAX_WINDOW = 24 * 60 * 60;
const PEAK_TTL = 30 * 24 * 60 * 60 * 1000; // 峰值记录保留 30 天
const SAVE_MS = 60 * 1000;

/* 曲线点数：一条侧边栏里的曲线只有 200 多像素宽，超过这个数就是自己压自己。
   窗口越长，每个点覆盖的时间就越长 —— 24 小时不该把 1440 个点全塞进去。 */
const CURVE_POINTS = 120;
/* 可选的分段粒度（秒），都取整数便于人类阅读：5s / 10s / 15s / 30s / 1min / 2min / 5min / 10min / 15min / 30min / 1h */
const CURVE_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

/** 窗口 winSec 下，曲线点该按多少秒一段来聚合（不小于源数据的间隔） */
function curveStepSec(winSec, srcSec) {
  const want = winSec / CURVE_POINTS;
  for (const s of CURVE_STEPS) {
    if (s >= want && s >= srcSec) return s;
  }
  return Math.max(srcSec, CURVE_STEPS[CURVE_STEPS.length - 1]);
}

/**
 * 把细点按时段求平均。
 * 时间段对齐到绝对时间（13:00 / 13:15 …）而不是「从第一个点开始数」，
 * 这样每轮轮询拿到的是同一批桶，曲线不会因为窗口右移就整体抖动一次。
 */
function bucketize(src, stepMs) {
  const out = [];
  let key = null;
  let dl = 0;
  let up = 0;
  let n = 0;
  for (const p of src) {
    const k = Math.floor(p[0] / stepMs);
    if (k !== key) {
      if (key !== null && n > 0) out.push([key * stepMs, dl / n, up / n]);
      key = k;
      dl = 0;
      up = 0;
      n = 0;
    }
    dl += p[1];
    up += p[2];
    n++;
  }
  if (key !== null && n > 0) out.push([key * stepMs, dl / n, up / n]);
  return out;
}

/**
 * 从原始点补一份分钟归档。
 *
 * 老版本的存档里只有 points、没有 mins（分钟归档是后加的）。升级后第一次启动如果
 * 不管它，「24 小时」这一档要空到攒满一天才画得出东西——看着跟功能坏了一样。
 * 原始点最多覆盖 2 小时，补出来的归档也就 2 小时，右端有内容、左端慢慢长出来。
 */
function backfillBuckets(src) {
  const out = [];
  let key = null;
  let dl = 0;
  let up = 0;
  let n = 0;
  let dlMax = 0;
  let upMax = 0;
  for (const p of src) {
    const k = Math.floor(p[0] / BUCKET_MS) * BUCKET_MS;
    if (k !== key) {
      if (key !== null && n > 0) out.push([key, dl / n, up / n, dlMax, upMax]);
      key = k;
      dl = 0;
      up = 0;
      n = 0;
      dlMax = 0;
      upMax = 0;
    }
    dl += p[1];
    up += p[2];
    n++;
    if (p[1] > dlMax) dlMax = p[1];
    if (p[2] > upMax) upMax = p[2];
  }
  if (key !== null && n > 0) out.push([key, dl / n, up / n, dlMax, upMax]);
  return out;
}

export function createSpeedLog({ dataDir, qbFetch, interval = 5000, onLog = () => {} }) {
  const file = path.join(dataDir, FILE);
  const step = Math.min(60000, Math.max(1000, Number(interval) || 5000));

  let points = []; // [[ts, dl, up], ...]
  let buckets = []; // 分钟归档：[[ts, dlAvg, upAvg, dlMax, upMax], ...]
  let cur = null; // 当前这一分钟还没归档的累计（不写进快照，丢了最多损失一分钟）
  let peaks = new Map(); // hash -> { dl, up, at }
  let server = {}; // 合并后的 server_state（增量响应只带变化的字段）
  let torrents = new Map(); // hash -> { dl, up }
  let rid = 0;
  let lastSeed = 0;
  let dirty = false;
  let timer = null;
  let saver = null;
  let lastOk = 0; // 最后一次成功采样——用于判断「是不是连不上了」
  let warned = 0;

  const snapshot = () => {
    const now = Date.now();
    const pk = {};
    for (const [hash, v] of peaks) {
      if (now - v.at <= PEAK_TTL && (v.dl > 0 || v.up > 0)) pk[hash] = [v.dl, v.up, v.at];
    }
    return { v: 1, interval: step, updated: now, points, mins: buckets, peaks: pk };
  };

  async function save() {
    if (!dirty) return;
    dirty = false;
    try {
      await mkdir(dataDir, { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot()), 'utf8');
      await rename(tmp, file);
    } catch (err) {
      dirty = true;
      onLog(`写盘失败：${err.message}`);
    }
  }

  /**
   * 退出前补一次落盘，然后用 SIGKILL 收尾。
   *
   * 这条路踩过两个坑，都记在这里免得以后又改回去：
   *   1. 原来用 writeFileSync：文件系统一旦卡死，同步写会把信号处理器自己也挂住。
   *   2. 光换成异步也不够 —— process.exit() 在关闭阶段会等 libuv 线程池 join，
   *      线程卡在系统调用里就永远回不来。实测：线程池卡死后调 process.exit(0)，
   *      进程照样活着。而且此时主线程被困在关闭流程里，定时器也不会再触发，
   *      所以「超时就退出」这种兜底在主线程里做不到。
   *
   * 结论：先异步落盘（最多等 800ms），再用 SIGKILL 打掉自己。SIGKILL 是唯一
   * 能保证退出的手段。代价是最多丢一个保存周期，换来 SIGTERM / Ctrl+C 一定有效。
   * launchd 用 KeepAlive 托管时，bootout 会正常卸载，不受影响。
   */
  function shutdown() {
    let done = false;
    const bye = () => {
      if (done) return;
      done = true;
      try {
        process.kill(process.pid, 'SIGKILL');
      } catch {
        process.exit(0);
      }
    };
    setTimeout(bye, 800).unref();
    if (!dirty) return bye();
    save().then(bye, bye);
  }

  async function load() {
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      const now = Date.now();
      points = (Array.isArray(raw.points) ? raw.points : [])
        .filter((p) => Array.isArray(p) && p.length >= 3 && now - p[0] <= KEEP_MS && now - p[0] >= -60000)
        .map((p) => [Number(p[0]), Number(p[1]) || 0, Number(p[2]) || 0])
        .slice(-MAX_POINTS);
      buckets = (Array.isArray(raw.mins) ? raw.mins : [])
        .filter((b) => Array.isArray(b) && b.length >= 3 && now - b[0] <= BUCKET_KEEP && now - b[0] >= -BUCKET_MS * 2)
        .map((b) => [
          Number(b[0]),
          Math.max(0, Number(b[1]) || 0),
          Math.max(0, Number(b[2]) || 0),
          Math.max(0, Number(b[3]) || 0),
          Math.max(0, Number(b[4]) || 0),
        ])
        .slice(-BUCKET_MAX);
      for (const [hash, v] of Object.entries(raw.peaks || {})) {
        if (!Array.isArray(v) || v.length < 3) continue;
        if (now - Number(v[2]) > PEAK_TTL) continue;
        peaks.set(hash, { dl: Number(v[0]) || 0, up: Number(v[1]) || 0, at: Number(v[2]) || now });
      }
    } catch {
      /* 第一次跑没有文件，或者上次写坏了：当作空历史重新开始 */
    }
    // 老存档没有分钟归档：拿还在内存里的原始点补一份，别让「24 小时」空一整天
    if (!buckets.length && points.length >= 2) buckets = backfillBuckets(points);
  }

  let ticking = false;

  /**
   * 分钟归档：把这一分钟的采样攒起来，跨分钟时压成一条 [ts, 均值, 均值, 峰值, 峰值]。
   *
   * 之所以不直接对原始点做抽样：一旦服务端重启、或者某几分钟没采到，原始点会缺一块，
   * 「这段时间跑了多少流量」就没法算了。按分钟聚合后，缺口就是缺口（不补假点），
   * 有数据的分钟仍旧拿得出均值和峰值。
   */
  function flushBucket(next = null) {
    if (cur && cur.n > 0) {
      buckets.push([cur.t, cur.dlSum / cur.n, cur.upSum / cur.n, cur.dlMax, cur.upMax]);
      if (buckets.length > BUCKET_MAX) buckets.splice(0, buckets.length - BUCKET_MAX);
    }
    cur = next;
  }

  function accumulate(now, dl, up) {
    const t = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    if (!cur || cur.t !== t) flushBucket({ t, dlSum: 0, upSum: 0, n: 0, dlMax: 0, upMax: 0 });
    cur.dlSum += dl;
    cur.upSum += up;
    cur.n += 1;
    if (dl > cur.dlMax) cur.dlMax = dl;
    if (up > cur.upMax) cur.upMax = up;
  }

  /** 上一轮还没回来就跳过这一轮：上游卡住时别每 5 秒再叠一个请求上去 */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try { await tickOnce(); } finally { ticking = false; }
  }

  async function tickOnce() {
    let sync;
    try {
      sync = await qbFetch(`/api/v2/sync/maindata?rid=${rid}`);
    } catch (err) {
      // 只跳过这一轮，定时器还在，下一轮照常重试——不是「暂停」。
      // 偶发抖一次别反复刷屏：同样的话一分钟说一次；一旦成功就重置计数。
      if (Date.now() - warned > 60000) {
        warned = Date.now();
        onLog(`采样失败（${err.message}），下轮自动重试`);
      }
      return;
    }
    if (!sync || typeof sync !== 'object') return;
    warned = 0; // 恢复成功，下次出错要能立刻说

    if (sync.server_state) server = { ...server, ...sync.server_state };
    if (sync.rid != null) rid = sync.rid;

    if (sync.full_update) torrents.clear();
    for (const hash of sync.torrents_removed || []) torrents.delete(String(hash));
    const patch = sync.torrents || {};
    for (const hash of Object.keys(patch)) {
      const p = patch[hash] || {};
      const prev = torrents.get(hash);
      torrents.set(hash, {
        dl: p.dlspeed != null ? p.dlspeed : prev ? prev.dl : 0,
        up: p.upspeed != null ? p.upspeed : prev ? prev.up : 0,
      });
    }

    // 增量一条种子都没回（mock 就是这样）：一分钟用 /torrents/info 兜一次底
    if (!torrents.size && Date.now() - lastSeed > 60000) {
      lastSeed = Date.now();
      try {
        const list = await qbFetch('/api/v2/torrents/info');
        if (Array.isArray(list)) {
          for (const t of list) torrents.set(t.hash, { dl: t.dlspeed || 0, up: t.upspeed || 0 });
        }
      } catch { /* 兜底失败不影响全局速度采样 */ }
    }

    const now = Date.now();
    const dl = Number(server.dl_info_speed) || 0;
    const up = Number(server.up_info_speed) || 0;
    points.push([now, dl, up]);
    if (points.length > MAX_POINTS) points.splice(0, points.length - MAX_POINTS);
    accumulate(now, dl, up);

    for (const [hash, v] of torrents) {
      if (!v || (v.dl <= 0 && v.up <= 0)) continue;
      const prev = peaks.get(hash);
      const dlPeak = Math.max(v.dl, prev?.dl || 0);
      const upPeak = Math.max(v.up, prev?.up || 0);
      if (!prev || dlPeak !== prev.dl || upPeak !== prev.up) {
        peaks.set(hash, { dl: dlPeak, up: upPeak, at: now });
      }
    }

    lastOk = now;
    dirty = true;
  }

  return {
    interval: step,
    async ready() {
      await load();
    },
    start() {
      if (timer) return;
      // 从「现在」开始计时而不是 0：上游一直连不上（qB 还没起来 / 已经关了）
      // 时 lastOk 永远不会被赋值，用 0 会被误判成「没断」，干脆以启动时刻为基准。
      if (!lastOk) lastOk = Date.now();
      tick().catch(() => {});
      timer = setInterval(() => { tick().catch(() => {}); }, step);
      timer.unref?.(); // 别因为采样定时器把进程吊着
      saver = setInterval(() => { save().catch(() => {}); }, SAVE_MS);
      saver.unref?.();
      for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, shutdown);
    },
    stop() {
      clearInterval(timer);
      clearInterval(saver);
      timer = null;
      saver = null;
    },
    flush: () => save(),

    /**
     * 最近 winSec 秒的点 + 这段期间的峰值与流量。
     *
     * 分两层：
     *   · 源数据 —— 2 小时以内用 5 秒原始点，再长换成分钟归档（否则一天要回 17280 个点）。
     *   · 曲线点 —— 再按 curveStepSec() 聚合一遍，点数始终压在一百来个。
     *     24 小时的 1440 个点塞进 200 多像素宽的图，只会糊成一整块，看不出走势。
     *
     * 流量和跨度都用**源数据**算，不用聚合后的点：聚合会把断档抹平、把积分算粗。
     * 流量用梯形积分：相邻两点的均值 × 间隔，遇到断档（间隔远大于采样周期）就跳过
     * —— 不知道那段时间的速度，宁可少算也不编。
     */
    history(winSec = 300) {
      const now = Date.now();
      const win = Math.round(Math.max(10, Math.min(MAX_WINDOW, Number(winSec) || 300)));
      const from = now - win * 1000;
      const useRaw = win <= KEEP_MS / 1000;

      const src = []; // 窗口内最细的可用点
      let maxDl = 0;
      let maxUp = 0;
      const push = (ts, dl, up, dMax, uMax) => {
        src.push([ts, dl, up]);
        if (dMax > maxDl) maxDl = dMax;
        if (uMax > maxUp) maxUp = uMax;
      };

      let srcMs = step;
      if (useRaw) {
        for (const p of points) {
          if (p[0] < from) continue;
          push(p[0], p[1], p[2], p[1], p[2]);
        }
      } else {
        srcMs = BUCKET_MS;
        for (const b of buckets) {
          if (b[0] < from) continue;
          push(b[0], b[1], b[2], b[3], b[4]);
        }
        // 这一分钟还没归档，补一个实时点让曲线右端接得上「现在」
        if (cur && cur.n > 0 && cur.t >= from) {
          push(cur.t, cur.dlSum / cur.n, cur.upSum / cur.n, cur.dlMax, cur.upMax);
        }
      }

      const gapMs = Math.max(srcMs * 3, 15000);
      let dlBytes = 0;
      let upBytes = 0;
      /* 两种源数据要用两种积分法：
         · 5 秒原始点 —— 梯形法。采样本身就是瞬时值，相邻两点连起来最贴近真实曲线。
         · 分钟归档   —— 每个桶存的已经是那一分钟的平均速度，是一次积分的结果了。
           再套梯形会系统性地少算：0 → 峰值的那个跳变被削掉一半，只有零星几分钟有流量
           的窗口里尤其明显（1 小时档 11.8 GB，切到 24 小时档只剩 11.2 GB，
           档位来回切数字对不上）。所以这里直接 值 × 桶宽。 */
      const useRect = !useRaw;
      if (useRect && src.length) {
        // 第一个桶也要算：它自己覆盖的那一分钟是真的跑过流量的
        dlBytes += src[0][1] * (srcMs / 1000);
        upBytes += src[0][2] * (srcMs / 1000);
      }
      for (let i = 1; i < src.length; i++) {
        const dt = (src[i][0] - src[i - 1][0]) / 1000;
        if (dt <= 0 || dt * 1000 > gapMs) continue;
        if (useRect) {
          dlBytes += src[i][1] * dt;
          upBytes += src[i][2] * dt;
        } else {
          dlBytes += ((src[i][1] + src[i - 1][1]) / 2) * dt;
          upBytes += ((src[i][2] + src[i - 1][2]) / 2) * dt;
        }
      }
      // 真正有数据覆盖的跨度：刚装上还没攒满窗口时，算平均速度不能拿整个窗口当分母
      const span = src.length > 1 ? (src[src.length - 1][0] - src[0][0]) / 1000 : 0;

      // 曲线：粒度跟着窗口走，窗口越长每个点覆盖的时间越久
      const curveSec = curveStepSec(win, srcMs / 1000);
      const curveMs = curveSec * 1000;
      let curve = curveMs > srcMs ? bucketize(src, curveMs) : src;
      // 桶太少（数据还没攒满 / 窗口很短）就退回源点，别把走势画成两三段的折线
      if (curve.length < 2 && src.length > curve.length) curve = src;

      // stale：连续好几轮都拿不到上游数据（qB 关了 / 登出 / 网络断了）。
      // 这时候曲线会停在过去某一刻却毫无提示，跟「卡住了」看不出区别，前端得明说。
      const stale = lastOk > 0 && now - lastOk > step * 4;
      return {
        interval: curve === src ? srcMs : curveMs,
        // sampleMs 是源采样间隔，用来判断「采样还活着吗」；
        // interval 是画出来的点间距，用来判断曲线该不该断开——两者不是一回事
        sampleMs: srcMs,
        bucket: curveSec,
        window: win,
        now,
        from,
        points: curve,
        max: { dl: maxDl, up: maxUp },
        bytes: { dl: Math.round(dlBytes), up: Math.round(upBytes) },
        span: Math.round(span),
        samples: src.length,
        stale,
      };
    },

    peakOf(hash) {
      const v = peaks.get(String(hash || '').toLowerCase());
      return v ? { dl: v.dl, up: v.up, at: v.at } : null;
    },
  };
}
