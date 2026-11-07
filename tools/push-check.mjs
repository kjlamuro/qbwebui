#!/usr/bin/env node
/**
 * Web Push 自检：用「假推送服务 + 真解密」把整条链路跑一遍。
 *
 *   node tools/push-check.mjs
 *
 * 检查的是「服务端发出去的东西，浏览器到底解不解得开」，所以模拟的是浏览器那一侧：
 *
 *   1. 生成一对 P-256 密钥当作浏览器的 p256dh / auth
 *   2. 起一个本地 HTTP 服务冒充 Apple / FCM / Mozilla 的 endpoint：
 *      · 校验 Authorization 里的 VAPID JWT（用 k= 给出的公钥验签，检查 aud / exp）
 *      · 按 RFC 8291 解密请求体，还原出明文
 *   3. 用真实的 createNotify 订阅、发测试推送、检测「下完了」
 *   4. 断言：首轮只建基线不播报、进度跨过 100% 才播报、410 的订阅被清掉
 *
 * 只要有一条不对就非零退出。这里不联网，也不碰 data/ 目录。
 */

import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { createNotify } from '../lib/notify.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

let failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failed += 1;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
};

/* ── 浏览器侧：一把密钥 + 一个能解密的 endpoint ───────────── */

function browserKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    ecdh,
    p256dh: b64u(ecdh.getPublicKey()),
    auth: b64u(crypto.randomBytes(16)),
  };
}

/** 按 RFC 8291 解密（aes128gcm 单记录） */
function decrypt(body, { ecdh, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const sealed = body.subarray(21 + idlen);
  const uaPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(asPublic);
  const ikm = hkdf(shared, fromB64u(auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  // 尾部是定界符 + 零填充：去掉尾部 0x00，最后一个字节应为 0x02
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end -= 1;
  if (plain[end] !== 2) throw new Error('缺少最后一条记录的定界符 0x02');
  return plain.subarray(0, end).toString('utf8');
}

/** 校验 VAPID：解析头、验 ES256 签名、检查 aud / exp */
function verifyVapid(header, expectOrigin) {
  const m = /^vapid t=([^,]+),\s*k=(.+)$/.exec(String(header || ''));
  if (!m) throw new Error('Authorization 头不是 vapid t=…, k=… 的形式');
  const [, token, k] = m;
  const [h, p, s] = token.split('.');
  const head = JSON.parse(fromB64u(h).toString('utf8'));
  const claim = JSON.parse(fromB64u(p).toString('utf8'));
  if (head.alg !== 'ES256') throw new Error(`alg 应为 ES256，实际 ${head.alg}`);
  const pub = fromB64u(k);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('k 不是 65 字节的未压缩 P-256 点');
  const key = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  const good = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, fromB64u(s));
  if (!good) throw new Error('JWT 签名验不过');
  if (claim.aud !== expectOrigin) throw new Error(`aud 应为 ${expectOrigin}，实际 ${claim.aud}`);
  if (!(claim.exp > Date.now() / 1000)) throw new Error('exp 已过期');
  return claim;
}

/** 冒充推送服务；status 可指定返回码（用来模拟 410 失效订阅） */
function fakePushService(keys, { status = 201 } = {}) {
  const got = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rec = { headers: req.headers, status };
      try {
        rec.claim = verifyVapid(req.headers.authorization, `http://127.0.0.1:${server.address().port}`);
        rec.plain = decrypt(Buffer.concat(chunks), keys);
      } catch (err) {
        rec.error = err.message;
      }
      got.push(rec);
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status < 300 ? '' : 'gone');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, got, port: server.address().port }));
  });
}

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});

/** 伪造一次 /__push/subscribe 请求，走 createNotify 的真实路由代码 */
function postTo(notify, p, body) {
  const req = { method: 'POST', on() {} };
  const payload = Buffer.from(JSON.stringify(body));
  req.on = (ev, cb) => { if (ev === 'end') cb(); if (ev === 'data') cb(payload); };
  return new Promise((resolve) => {
    const res = {
      writeHead(code, headers) { this._code = code; this._headers = headers; },
      end(text) { resolve({ status: this._code, body: JSON.parse(text || '{}') }); },
    };
    notify.handle(req, res, new URL(p, 'http://127.0.0.1'));
  });
}

/* ── 跑 ─────────────────────────────────────────────────── */

const tmp = await mkdtemp(path.join(os.tmpdir(), 'qbwebui-push-'));
const keys = browserKeys();
const svc = await fakePushService(keys);

const torrents = [{ hash: 'aaa', name: 'Some.Movie.2024.1080p.mkv', progress: 0.42 }];
const notify = createNotify({
  dataDir: tmp,
  qbFetch: async () => torrents.map((t) => ({ ...t })),
  readBody,
  subject: 'mailto:test@example.com',
  interval: 0, // 不要定时器，手动 pollOnce
  onLog: () => {},
});
await notify.ready();

console.log('[push] 1. 订阅与测试推送');
const sub = {
  endpoint: `http://127.0.0.1:${svc.port}/push/aaa`,
  keys: { p256dh: keys.p256dh, auth: keys.auth },
};
const added = await postTo(notify, '/__push/subscribe', { subscription: sub, lang: 'zh', ua: 'check' });
ok('订阅落库', added.status === 200 && added.body.count === 1, JSON.stringify(added.body));

const test = await notify.sendTest();
ok('测试推送投递成功', test.sent === 1 && test.failed === 0, JSON.stringify(test));
const first = svc.got[0] || {};
ok('VAPID JWT 通过校验（签名 / aud / exp）', Boolean(first.claim) && !first.error, first.error);
ok('载荷按 aes128gcm 解得开', typeof first.plain === 'string', first.error);
ok('测试通知标题正确', first.plain && JSON.parse(first.plain).title === '测试通知', first.plain);
ok('带了 content-encoding: aes128gcm', first.headers?.['content-encoding'] === 'aes128gcm');
ok('带了 TTL', Boolean(first.headers?.ttl));

console.log('[push] 2. 完成检测');
const before = svc.got.length;
await notify.pollOnce();
ok('首轮只建立基线，不播报已完成的种子', svc.got.length === before);

torrents[0].progress = 0.9999;
await notify.pollOnce();
ok('进度跨过 100% 后播报一次', svc.got.length === before + 1);
const done = svc.got.at(-1) || {};
const donePayload = done.plain ? JSON.parse(done.plain) : {};
ok('通知正文是种子名', donePayload.body === torrents[0].name, JSON.stringify(donePayload));
ok('同一 tag 便于替换旧通知', String(donePayload.tag || '').startsWith('qb-done'), donePayload.tag);

await notify.pollOnce();
ok('已完成状态不会重复播报', svc.got.length === before + 1);

console.log('[push] 3. 失效订阅清理');
const gone = await fakePushService(keys, { status: 410 });
await postTo(notify, '/__push/subscribe', {
  subscription: { endpoint: `http://127.0.0.1:${gone.port}/push/x`, keys: sub.keys },
  lang: 'zh',
  ua: 'check-gone',
});
ok('第二条订阅已加入', notify.inspect().count === 2);
await notify.sendTest();
ok('410 的订阅被清掉', notify.inspect().count === 1, `count=${notify.inspect().count}`);

console.log('[push] 4. 重启后不重播历史');
const again = createNotify({
  dataDir: tmp,
  qbFetch: async () => torrents.map((t) => ({ ...t })),
  readBody,
  interval: 0,
  onLog: () => {},
});
await again.ready();
const n = svc.got.length;
await again.pollOnce();
ok('新进程首轮不播报已完成的种子', svc.got.length === n);
ok('VAPID 密钥复用同一份（订阅不会失效）', again.inspect().publicKey === notify.inspect().publicKey);

/* ── 5. 取消订阅 → 期间下完 → 重新订阅 ───────────────────────
 * 无人订阅时检测是停摆的，prev 会停在旧状态。若重新订阅后直接沿用，
 * 就会把「没人听的时候下完的种子」当成刚完成，一次播报一串假通知。 */
console.log('[push] 5. 重新订阅不补齐停机期间的完成项');
torrents[0].progress = 0.5;
await notify.pollOnce(); // 回到未完成，建立 prev = false
const base = svc.got.length;
await postTo(notify, '/__push/unsubscribe', { endpoint: sub.endpoint });
ok('已取消订阅', notify.inspect().count === 0);
torrents[0].progress = 0.9999;
await notify.pollOnce(); // 无人订阅，不检测
ok('无人订阅期间不播报', svc.got.length === base);
await postTo(notify, '/__push/subscribe', { subscription: sub, lang: 'zh', ua: 'check-again' });
await notify.pollOnce();
ok('重新订阅后的首轮只建基线，不补播报', svc.got.length === base, `多发了 ${svc.got.length - base} 条`);
torrents[0].progress = 0.5;
await notify.pollOnce();
torrents[0].progress = 0.9999;
await notify.pollOnce();
ok('之后照常播报新的完成项', svc.got.length === base + 1);

svc.server.close();
gone.server.close();

console.log(failed ? `\n✗ ${failed} 项未通过` : '\n✓ Web Push 链路自检全部通过');
process.exit(failed ? 1 : 0);
