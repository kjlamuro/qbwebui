#!/usr/bin/env node
/**
 * 静态资源自检：压缩与条件请求
 *
 *   node tools/static-check.mjs
 *
 * 起因：这里曾经只发 `cache-control: no-cache`，却没有 ETag / Last-Modified，
 * 也没有任何 content-encoding。浏览器于是每次导航都把 419KB 的文本原样重下，
 * 表现成「前端完全没有缓存」，而排查时又看不出哪里错——响应头是隐形的。
 *
 * 所以这里的断言只看两件事：字节有没有被压缩、条件请求能不能省掉重传。
 * 起一个真实的 server.mjs 子进程来测，不 mock，避免测的是另一份实现。
 *
 * 不联网，不碰 data/ 目录（用临时目录），跑完自己收拾进程。
 */

import http from 'node:http';
import zlib from 'node:zlib';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failed += 1;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
};

/** 让系统分配一个空闲端口，避免和正在跑的实例撞车 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function request(port, urlPath, headers = {}) {
  // 过滤 undefined：前置断言失败时（比如服务端没发 ETag）不能让 request 自己抛错，
  // 否则一条失败会连带崩掉进程，把后面本该报出来的问题全掩盖掉
  const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined && v !== null));
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers: clean }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

/* ── 起被测服务 ───────────────────────────────────────────── */

const port = await freePort();
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qbstatic-'));
// 上游故意指向一个没人监听的端口：静态资源不依赖 qBittorrent，正好顺带确认这点
const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, QB_URL: 'http://127.0.0.1:9', PORT: String(port), QBWEBUI_DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bootLog = '';
child.stdout.on('data', (d) => (bootLog += d));
child.stderr.on('data', (d) => (bootLog += d));

const cleanup = () => {
  child.kill();
  rmSync(dataDir, { recursive: true, force: true });
};
process.on('exit', cleanup);

async function waitReady() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await request(port, '/');
      if (r.status === 200) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`服务未能就绪：\n${bootLog}`);
}

await waitReady();

const FILES = ['index.html', 'app.js', 'styles.css', 'i18n.js'];

/* ── 1. 压缩确实发生，且解压后与磁盘原文一致 ───────────────── */

console.log('[static] 1. 压缩与内容完整性');
const decoders = { br: (b) => zlib.brotliDecompressSync(b), gzip: (b) => zlib.gunzipSync(b) };
for (const f of FILES) {
  const orig = readFileSync(path.join(ROOT, 'public', f));
  for (const enc of ['br', 'gzip']) {
    const r = await request(port, `/${f}`, { 'accept-encoding': enc });
    ok(`${f} 使用 ${enc}`, r.headers['content-encoding'] === enc, `实际 ${r.headers['content-encoding'] || '无'}`);
    let same = false;
    try {
      same = Buffer.compare(decoders[enc](r.body), orig) === 0;
    } catch { /* 解不开就是不一致 */ }
    ok(`${f} ${enc} 可还原且逐字节一致`, same);
    ok(`${f} ${enc} 比原文更小`, r.body.length < orig.length, `${r.body.length} vs ${orig.length}`);
  }
}

/* ── 2. 条件请求：命中就不该再传 body ─────────────────────── */

console.log('[static] 2. 条件请求');
const base = await request(port, '/app.js', { 'accept-encoding': 'br' });
ok('返回 ETag', typeof base.headers.etag === 'string' && base.headers.etag.length > 2, String(base.headers.etag));
ok('返回 Last-Modified', typeof base.headers['last-modified'] === 'string', String(base.headers['last-modified']));
ok('声明 Vary: accept-encoding', /accept-encoding/i.test(base.headers.vary || ''), String(base.headers.vary));

const imm = await request(port, '/app.js', { 'accept-encoding': 'br', 'if-none-match': base.headers.etag });
ok('If-None-Match 命中 → 304', imm.status === 304, `实际 ${imm.status}`);
ok('304 不携带 body', imm.body.length === 0, `${imm.body.length} 字节`);

const ims = await request(port, '/app.js', { 'accept-encoding': 'br', 'if-modified-since': base.headers['last-modified'] });
ok('If-Modified-Since 命中 → 304', ims.status === 304, `实际 ${ims.status}`);

const stale = await request(port, '/app.js', { 'accept-encoding': 'br', 'if-none-match': '"stale-old-etag"' });
ok('过期 ETag → 200 重传', stale.status === 200, `实际 ${stale.status}`);

// 表示不同就不能共用 ETag：同一 URL 的 br 版和明文版必须是两个标识，
// 否则中间缓存可能把压缩体发给不支持压缩的客户端
const plain = await request(port, '/app.js');
ok('br 与明文的 ETag 不同', plain.headers.etag !== base.headers.etag, `${plain.headers.etag} / ${base.headers.etag}`);

/* ── 3. 不能为了压缩而破坏既有约定 ───────────────────────── */

console.log('[static] 3. 例外与边界');
const sw = await request(port, '/sw.js', { 'accept-encoding': 'br,gzip' });
ok('sw.js 仍是 no-store', sw.headers['cache-control'] === 'no-store', String(sw.headers['cache-control']));
ok('sw.js 不被压缩', !sw.headers['content-encoding'], String(sw.headers['content-encoding']));
const swCond = await request(port, '/sw.js', { 'if-none-match': sw.headers.etag });
ok('sw.js 带条件头仍返回 200（SW 必须每次真取）', swCond.status === 200, `实际 ${swCond.status}`);

const png = await request(port, '/icon-512.png', { 'accept-encoding': 'br,gzip' });
ok('PNG 不被压缩', !png.headers['content-encoding'], String(png.headers['content-encoding']));
ok('PNG 内容完整', png.body.length > 0 && png.headers['content-length'] === String(png.body.length));

const withQuery = await request(port, '/app.js?v=test', { 'accept-encoding': 'br' });
ok('带 ?v= 查询串正常工作', withQuery.status === 200 && withQuery.headers['content-encoding'] === 'br');

const miss = await request(port, '/__no_such_file__.js');
ok('缺失文件返回 404', miss.status === 404, `实际 ${miss.status}`);

const trav = await request(port, '/../server.mjs');
ok('目录穿越被拦住', trav.status === 403 || trav.status === 404, `实际 ${trav.status}`);

// HEAD 必须与 GET 同头、无 body：SW 与部分代理会用 HEAD 探测
const head = await new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: '/styles.css', method: 'HEAD', headers: { 'accept-encoding': 'br' } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});
ok('HEAD 返回 200 且无 body', head.status === 200 && head.body.length === 0, `status=${head.status} body=${head.body.length}`);
ok('HEAD 带压缩头与长度', head.headers['content-encoding'] === 'br' && Number(head.headers['content-length']) > 0);

/* ── 4. 压缩缓存必须随文件内容失效 ───────────────────────── */

console.log('[static] 4. 压缩缓存失效');
const probe = path.join(ROOT, 'public', '__static_check__.txt');
try {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(probe, 'A'.repeat(2000));
  const first = await request(port, '/__static_check__.txt', { 'accept-encoding': 'br' });
  writeFileSync(probe, 'B'.repeat(3000));
  const second = await request(port, '/__static_check__.txt', { 'accept-encoding': 'br' });
  ok('文件变化后 ETag 变化', first.headers.etag !== second.headers.etag, `${first.headers.etag} / ${second.headers.etag}`);
  let text = '';
  try { text = zlib.brotliDecompressSync(second.body).toString(); } catch { /* 解不开 */ }
  ok('发的是新内容而不是缓存里的旧压缩块', text[0] === 'B' && text.length === 3000, `首字符 ${text[0]} 长度 ${text.length}`);
} finally {
  rmSync(probe, { force: true });
}

console.log(failed ? `\n✗ ${failed} 项未通过` : '\n✓ 静态资源自检全部通过');
cleanup();
process.exit(failed ? 1 : 0);
