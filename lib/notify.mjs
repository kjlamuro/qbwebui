/**
 * 下载完成通知
 *
 * 两个职责：
 *   1. 保存浏览器的推送订阅（data/push.json，含服务端 VAPID 密钥对）
 *   2. 轮询 qBittorrent，把「刚刚下完」的种子推给所有订阅设备
 *
 * 判定「刚下完」用的是进度从 <1 跨到 >=1 的那一次跃变，而不是 `completion_on`：
 * 后者在暂停 / 重新校验后仍保持原值，重启服务后又会把历史完成的种子全推一遍。
 * 进程内维护一份 hash→是否完成 的基线，首次轮询只建立基线不发通知——否则每次
 * 重启服务都会把库里所有已完成的种子重新播报一次。
 *
 * 没有订阅者时完全不轮询 /torrents/info：这是一份随种子数量线性增长的全量列表，
 * 没人要听通知就不该为它付这份带宽。
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { generateVapidKeys, vapidFromJwk, sendPush } from './webpush.mjs';

const FILE = 'push.json';
const MAX_SUBS = 20; // 只做个人自用，别让人无限刷订阅把文件撑爆
const MAX_NAME = 70;

/* 各语言的通知文案。订阅时把 navigator.language 记下来，推送时按它渲染——
   Service Worker 里没有 i18n 字典，文案只能在服务端定。 */
const TEXT = {
  zh: {
    doneOne: '下载完成',
    doneMany: (n) => `${n} 个下载已完成`,
    joined: '、',
    more: (n) => ` 等 ${n} 项`,
    testTitle: '测试通知',
    testBody: '收到这条就说明通知已经通了 · qBWebUI',
  },
  en: {
    doneOne: 'Download complete',
    doneMany: (n) => `${n} downloads complete`,
    joined: ', ',
    more: (n) => ` and ${n} more`,
    testTitle: 'Test notification',
    testBody: 'If you can read this, notifications work · qBWebUI',
  },
};

const langOf = (sub) => (String(sub?.lang || '').toLowerCase().startsWith('en') ? 'en' : 'zh');
const clip = (s, n = MAX_NAME) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function createNotify({
  dataDir,
  qbFetch,
  readBody,
  onLog = () => {},
  subject = process.env.QBWEBUI_PUSH_SUBJECT || 'mailto:qbwebui@example.com',
  interval = Number(process.env.QBWEBUI_PUSH_MS) || 15000,
}) {
  const file = path.join(dataDir, FILE);

  let vapid = null; // { privateKey, publicKey }
  let subs = [];
  let lastEvent = null; // { at, type, count, ok, failed }
  let prev = null; // hash -> 是否已完成；null 表示还没建立基线
  let timer = null;
  let ticking = false;
  let testAt = 0;
  let dirty = false;
  let saver = null;

  /* ── 持久化 ────────────────────────────────────────── */

  async function save() {
    dirty = false;
    try {
      await mkdir(dataDir, { recursive: true });
      const data = {
        v: 1,
        subject,
        vapid: { publicKey: vapid.publicKey, jwk: vapid.jwk },
        subs: subs.map((s) => ({
          endpoint: s.endpoint,
          keys: s.keys,
          lang: s.lang,
          ua: s.ua,
          added: s.added,
        })),
      };
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
      await rename(tmp, file);
    } catch (err) {
      dirty = true;
      onLog(`写盘失败：${err.message}`);
    }
  }

  function saveSoon() {
    if (saver) return;
    saver = setTimeout(() => {
      saver = null;
      if (dirty) save();
    }, 300);
  }

  async function load() {
    let raw = null;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch { /* 首次运行 */ }

    const stored = raw?.vapid?.jwk;
    if (stored?.d && stored?.x && stored?.y) {
      try {
        vapid = { ...vapidFromJwk(stored), jwk: stored };
      } catch (err) {
        onLog(`VAPID 私钥无法解析，将重新生成：${err.message}`);
      }
    }
    if (!vapid) {
      const k = generateVapidKeys();
      vapid = { ...vapidFromJwk(k.jwk), jwk: k.jwk };
      dirty = true;
      onLog('已生成新的 VAPID 密钥对（data/push.json）');
    }

    subs = (Array.isArray(raw?.subs) ? raw.subs : [])
      .filter((s) => s && typeof s.endpoint === 'string' && s.keys?.p256dh && s.keys?.auth)
      .slice(0, MAX_SUBS);
    if (dirty) await save();
  }

  /* ── 订阅增删 ──────────────────────────────────────── */

  async function addSub(input, lang, ua) {
    let endpoint;
    try {
      const u = new URL(String(input?.endpoint || ''));
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('协议不支持');
      endpoint = u.toString();
    } catch {
      return { ok: false, message: 'invalid-endpoint' };
    }
    const p256dh = String(input?.keys?.p256dh || '');
    const auth = String(input?.keys?.auth || '');
    if (!p256dh || !auth) return { ok: false, message: 'missing-keys' };

    const at = subs.findIndex((s) => s.endpoint === endpoint);
    const entry = { endpoint, keys: { p256dh, auth }, lang, ua: clip(ua, 120), added: Date.now() };
    if (at >= 0) subs[at] = { ...subs[at], ...entry, added: subs[at].added || entry.added };
    else {
      // 从「没人订阅」恢复时必须重新建立基线：中间那段时间 prev 没跟着更新，
      // 直接沿用会把停机 / 无人订阅期间下完的种子当成刚完成，一次性播报一堆假通知
      if (!subs.length) prev = null;
      subs.unshift(entry);
      if (subs.length > MAX_SUBS) subs.length = MAX_SUBS;
    }
    dirty = true;
    await save();
    onLog(`新增订阅（${subs.length} 台设备）`);
    return { ok: true };
  }

  async function dropSub(endpoint) {
    const before = subs.length;
    subs = subs.filter((s) => s.endpoint !== endpoint);
    if (subs.length !== before) {
      if (!subs.length) prev = null;
      dirty = true;
      await save();
    }
    return before !== subs.length;
  }

  /* ── 推送 ──────────────────────────────────────────── */

  /** 按订阅的语言渲染一条完成通知 */
  function renderDone(names, hash) {
    return (sub) => {
      const t = TEXT[langOf(sub)];
      if (names.length === 1) {
        return {
          title: t.doneOne,
          body: clip(names[0]),
          tag: hash ? `qb-done-${hash}` : 'qb-done',
          url: '/',
          kind: 'done',
        };
      }
      const head = names.slice(0, 3).map((n) => clip(n, 40)).join(t.joined);
      return {
        title: t.doneMany(names.length),
        body: names.length > 3 ? head + t.more(names.length - 3) : head,
        tag: 'qb-done-batch',
        url: '/',
        kind: 'done',
      };
    };
  }

  async function broadcast(build) {
    const list = subs.slice();
    const out = await Promise.all(
      list.map(async (sub) => {
        const payload = build(sub);
        const r = await sendPush(sub, payload, { vapid, subject });
        return { sub, r };
      })
    );
    let sent = 0;
    let failed = 0;
    const errors = [];
    for (const { sub, r } of out) {
      if (r.ok) {
        sent += 1;
        continue;
      }
      failed += 1;
      if (errors.length < 3) errors.push(r.message);
      if (r.gone) {
        subs = subs.filter((s) => s.endpoint !== sub.endpoint);
        dirty = true;
        onLog('清理了一条失效订阅（410 / 404 表示已注销，401 / 403 表示 VAPID 密钥对不上）');
      }
    }
    if (dirty) await save();
    return { sent, failed, errors };
  }

  /* ── 完成检测 ──────────────────────────────────────── */

  async function tick() {
    if (!subs.length || ticking) return;
    ticking = true;
    try {
      const list = await qbFetch('/api/v2/torrents/info');
      const now = new Map();
      const done = [];
      for (const t of Array.isArray(list) ? list : []) {
        const finished = Number(t.progress) >= 0.9999;
        now.set(t.hash, finished);
        // 基线为 null（首轮）或该 hash 是新出现的，都不播报：新出现且已完成，
        // 说明是停机期间就下好了的（或者一添加就是完成态），不该打扰
        if (prev && prev.get(t.hash) === false && finished) done.push(t);
      }
      const first = prev === null;
      prev = now;
      if (first || !done.length) return;

      const names = done.map((t) => t.name || t.hash);
      const res = await broadcast(renderDone(names, done.length === 1 ? done[0].hash : ''));
      lastEvent = { at: Date.now(), type: 'done', count: names.length, ok: res.sent, failed: res.failed };
      if (res.sent) onLog(`已通知 ${res.sent} 台设备：${names[0]}${names.length > 1 ? ` 等 ${names.length} 项` : ''}`);
      if (res.failed) onLog(`推送失败 ${res.failed} 台：${res.errors.join(' | ')}`);
    } catch (err) {
      // 上游不通 / 会话失效时安静跳过，恢复后下一轮接着比
      if (String(err?.message || '').includes('upstream')) return;
      onLog(`检测失败：${err.message}`);
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer || !(interval > 0)) return;
    timer = setInterval(() => { tick(); }, Math.max(3000, interval));
    timer.unref?.();
  }

  /* ── HTTP ──────────────────────────────────────────── */

  const send = (res, status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/__push')) return false;
    await ready$;

    if (p === '/__push/state' || p === '/__push/key') {
      send(res, 200, {
        publicKey: vapid.publicKey,
        count: subs.length,
        last: lastEvent,
        interval: Math.max(3000, interval),
        watching: Boolean(timer),
      });
      return true;
    }

    if (p === '/__push/subscribe' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const out = await addSub(body.subscription, body.lang, body.ua);
      if (!out.ok) return send(res, 400, out), true;
      return send(res, 200, { ok: true, count: subs.length }), true;
    }

    if (p === '/__push/unsubscribe' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const removed = await dropSub(String(body.endpoint || ''));
      onLog(removed ? `已移除订阅（剩 ${subs.length} 台设备）` : '要移除的订阅不存在');
      return send(res, 200, { ok: true, count: subs.length }), true;
    }

    // 测试按钮：走的是和真实通知完全相同的链路（真加密、真发到厂商推送服务），
    // 能收到就说明整条路都通了，而不只是「服务端以为发出去了」
    if (p === '/__push/test' && req.method === 'POST') {
      if (!subs.length) return send(res, 409, { ok: false, sent: 0, failed: 0, message: 'no-subscription' }), true;
      if (Date.now() - testAt < 2000) return send(res, 429, { ok: false, sent: 0, failed: 0, message: 'too-fast' }), true;
      testAt = Date.now();
      const res2 = await broadcast((sub) => {
        const t = TEXT[langOf(sub)];
        return { title: t.testTitle, body: t.testBody, tag: 'qb-test', url: '/', kind: 'test' };
      });
      lastEvent = { at: Date.now(), type: 'test', count: 1, ok: res2.sent, failed: res2.failed };
      onLog(`测试推送：成功 ${res2.sent} · 失败 ${res2.failed}${res2.errors.length ? ` · ${res2.errors.join(' | ')}` : ''}`);
      return send(res, 200, { ok: res2.sent > 0, ...res2 }), true;
    }

    send(res, 404, { error: 'not-found' });
    return true;
  }

  const ready$ = load().then(() => {
    if (!subs.length) onLog('尚未有设备订阅，完成通知暂不轮询');
  });

  return {
    ready: () => ready$,
    start,
    handle,
    /** 调试 / 自检用：当前对外公钥与订阅数 */
    inspect: () => ({ publicKey: vapid?.publicKey || '', count: subs.length }),
    /** 自检用：立即跑一轮完成检测（正常由 start() 的定时器驱动） */
    pollOnce: () => tick(),
    async sendTest() {
      return broadcast((sub) => {
        const t = TEXT[langOf(sub)];
        return { title: t.testTitle, body: t.testBody, tag: 'qb-test', url: '/', kind: 'test' };
      });
    },
  };
}
