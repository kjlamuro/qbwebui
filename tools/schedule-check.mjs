#!/usr/bin/env node
/**
 * 预约下载自检
 *
 *   node tools/schedule-check.mjs
 *
 * 直接驱动 lib/schedule.mjs，用一个假 qBittorrent（内存里的种子表）跑完整流程，
 * 覆盖「到点才启动」这条路上最容易出错的几处：
 *
 *   1. 登记：非法 hash / 过去时间 / 30 天以外要被拒；同一 hash 覆盖而不是重复登记
 *   2. 到点：没到点绝不 start；到点后才 start；start 后要确认真的跑起来才移出预约表
 *   3. 失效：到点前被手动开始 → 预约自动取消；种子被删 → 预约自动清理（留出刚添加的宽限）
 *   4. 容错：qBittorrent 临时不可达 → 预约保留、恢复后继续；start 没生效 → 下一轮重试
 *   5. 预约添加：5.2 的 JSON ids / 旧版 "Ok." 靠列表差集、上游没按 paused 处理时补一次 stop
 *   6. 持久化：重启后从 data/schedule.json 恢复，过点的预约立刻补启动
 *
 * 用假时钟推进时间（不真的等），不联网，不碰 data/ 目录。
 */

import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createSchedule } from '../lib/schedule.mjs';

let failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failed += 1;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
};
const H = (c) => c.repeat(20); // 40 位 hash

/* ── 假 qBittorrent ─────────────────────────────────────── */

function makeWorld() {
  const torrents = new Map();
  const started = [];
  const stopped = [];
  const world = {
    torrents,
    started,
    stopped,
    failInfo: 0,
    startEffect: true, // false = 假装 start 请求发了但状态没变（测试重试）
    add(hash, state = 'stoppedDL', name = '') {
      torrents.set(hash, { hash, state, name: name || `torrent-${hash.slice(0, 6)}` });
      return torrents.get(hash);
    },
    set(hash, patch) { Object.assign(torrents.get(hash), patch); },
    async fetch(p) {
      if (!p.startsWith('/api/v2/torrents/info')) throw new Error(`unexpected GET ${p}`);
      if (world.failInfo > 0) {
        world.failInfo -= 1;
        throw new Error('upstream 503');
      }
      const want = new URL(p, 'http://x').searchParams.get('hashes');
      const list = [...torrents.values()];
      const out = want ? list.filter((t) => want.split('|').includes(t.hash)) : list;
      return out.map((t) => ({ ...t }));
    },
    async start(hashes) {
      for (const h of hashes) {
        started.push(h);
        const t = torrents.get(h);
        if (t && world.startEffect) t.state = t.progress >= 0.9999 ? 'uploading' : 'downloading';
      }
    },
    async stop(hashes) {
      for (const h of hashes) {
        stopped.push(h);
        const t = torrents.get(h);
        if (t) t.state = 'stoppedDL';
      }
    },
  };
  return world;
}

function makeSched(world, dataDir, clock, extra = {}) {
  return createSchedule({
    dataDir,
    readBody: extra.readBody || (async (req) => req._body || Buffer.alloc(0)),
    qbFetch: (p) => world.fetch(p),
    qbStart: (hashes) => world.start(hashes),
    qbStop: (hashes) => world.stop(hashes),
    forwardAdd: extra.forwardAdd || (async () => ({ status: 409, text: 'Conflict' })),
    onLog: () => {},
    now: () => clock.t,
    interval: 0,
  });
}

/** 造一份和浏览器 FormData 同形的 multipart，给预约添加用（服务端要从里面数提交了几个种子） */
function multipart(urls, files = []) {
  const b = '----qbwebui-check';
  let out = '';
  for (const u of urls) {
    out += `--${b}\r\nContent-Disposition: form-data; name="urls"\r\n\r\n${u}\r\n`;
  }
  for (const f of files) {
    out += `--${b}\r\nContent-Disposition: form-data; name="torrents"; filename="${f}"\r\nContent-Type: application/x-bittorrent\r\n\r\n<binary>\r\n`;
  }
  return `${out}--${b}--\r\n`;
}

/** 伪造一次 HTTP 请求，走 createSchedule 的真实路由代码 */
async function call(sched, method, urlPath, body, contentType = 'application/x-www-form-urlencoded') {
  const req = { method, headers: { 'content-type': contentType }, _body: body === undefined ? undefined : Buffer.from(body) };
  const res = {
    status: 0,
    body: null,
    writeHead(code) { this.status = code; },
    end(text) { this.body = JSON.parse(text || '{}'); },
  };
  await sched.handle(req, res, new URL(urlPath, 'http://127.0.0.1'));
  return res;
}

const clock = { t: 1_800_000_000_000 };
const fresh = async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const sched = makeSched(world, dir, clock);
  await sched.ready();
  return { dir, world, sched };
};
const store = (dir) => readFile(path.join(dir, 'schedule.json'), 'utf8').then(JSON.parse);

/* ── 1. 登记与校验 ─────────────────────────────────────── */

console.log('[schedule] 1. 登记与校验');
{
  const { dir, sched } = await fresh();
  const good = await sched.register([{ hash: H('a1'), name: 'Movie A', startAt: clock.t + 3_600_000 }]);
  ok('合法预约写入成功', good.length === 1 && sched.list().length === 1);

  const bad = await sched.register([
    { hash: 'not-a-hash', startAt: clock.t + 3_600_000 },
    { hash: H('b2'), startAt: clock.t - 3_600_000 },          // 过去
    { hash: H('c3'), startAt: clock.t + 40 * 86400_000 },      // 30 天以外
    { hash: H('d4'), startAt: 'abc' },                         // 非数字
  ]);
  ok('非法 hash / 过去时间 / 超远时间被拒', bad.length === 0 && sched.list().length === 1);

  const again = await sched.register([{ hash: H('a1'), startAt: clock.t + 7_200_000 }]);
  const item = sched.list()[0];
  ok('同一 hash 覆盖而不是重复登记', again.length === 1 && sched.list().length === 1 && item.startAt === clock.t + 7_200_000);

  const raw = await store(dir);
  ok('落盘结构正确', raw.v === 1 && raw.items.length === 1 && raw.items[0].hash === H('a1'), JSON.stringify(raw).slice(0, 120));

  const get = await call(sched, 'GET', '/__schedule');
  ok('GET /__schedule 返回 now 与条目', get.status === 200 && get.body.now === clock.t && get.body.items.length === 1);

  const badPost = await call(sched, 'POST', '/__schedule', JSON.stringify({ items: [{ hash: 'x' }] }), 'application/json');
  ok('POST 非法条目回 400', badPost.status === 400 && badPost.body.ok === false);

  const edit = await call(sched, 'POST', '/__schedule', JSON.stringify({ items: [{ hash: H('a1'), startAt: clock.t + 600_000 }] }), 'application/json');
  ok('POST /__schedule 可改时间', edit.status === 200 && edit.body.ok && sched.list()[0].startAt === clock.t + 600_000);

  await rm(dir, { recursive: true, force: true });
}

/* ── 2. 到点才启动 ─────────────────────────────────────── */

console.log('[schedule] 2. 到点才启动');
{
  const { dir, world, sched } = await fresh();
  world.add(H('e5'));
  await sched.register([{ hash: H('e5'), name: 'Later', startAt: clock.t + 60_000 }]);

  await sched.tickOnce();
  ok('没到点不启动', world.started.length === 0 && sched.list().length === 1);

  clock.t += 61_000;
  await sched.tickOnce();
  ok('到点调用 start', world.started.length === 1 && world.started[0] === H('e5'));
  ok('start 后先保留一条等确认', sched.list().length === 1);

  // 假世界按真实行为把状态切成了 downloading；下一轮确认后才移出预约表
  await sched.tickOnce();
  ok('确认已开始后移出预约表', sched.list().length === 0, JSON.stringify(sched.list()));
  const raw = await store(dir);
  ok('启动成功后预约表落盘为空', raw.items.length === 0);

  await rm(dir, { recursive: true, force: true });
}

/* ── 3. 失效清理 ───────────────────────────────────────── */

console.log('[schedule] 3. 失效清理');
{
  // 到点前被手动开始
  const a = await fresh();
  a.world.add(H('f6'), 'downloading');
  await a.sched.register([{ hash: H('f6'), startAt: clock.t + 3_600_000 }]);
  await a.sched.tickOnce();
  ok('到点前已在运行 → 预约自动移除且不 start', a.sched.list().length === 0 && a.world.started.length === 0);
  await rm(a.dir, { recursive: true, force: true });

  // 种子刚添加还没出现（宽限期内保留）
  const b = await fresh();
  await b.sched.register([{ hash: H('07'), startAt: clock.t + 3_600_000 }]);
  await b.sched.tickOnce();
  ok('刚登记但种子还没入库时保留预约', b.sched.list().length === 1);

  // 超过宽限期仍找不到 → 清理
  clock.t += 11 * 60_000;
  await b.sched.tickOnce();
  ok('种子已不存在 → 预约清理', b.sched.list().length === 0);
  await rm(b.dir, { recursive: true, force: true });

  // 到点 7 天后仍启不动 → 放弃
  const c = await fresh();
  c.world.add(H('18'));
  c.world.startEffect = false;
  await c.sched.register([{ hash: H('18'), startAt: clock.t + 60_000 }]);
  clock.t += 8 * 86400_000;
  await c.sched.tickOnce();
  ok('到点 7 天仍启动不了 → 移除预约', c.sched.list().length === 0, JSON.stringify(c.sched.list()));
  await rm(c.dir, { recursive: true, force: true });
}

/* ── 4. 容错重试 ───────────────────────────────────────── */

console.log('[schedule] 4. 容错重试');
{
  const { dir, world, sched } = await fresh();
  world.add(H('29'));
  await sched.register([{ hash: H('29'), startAt: clock.t + 60_000 }]);
  clock.t += 61_000;

  world.failInfo = 1;
  await sched.tickOnce();
  ok('qBittorrent 不可达时保留预约、不误启动', sched.list().length === 1 && world.started.length === 0);

  // start 请求发了但状态没变：下一轮重试，不会把预约丢掉
  world.startEffect = false;
  await sched.tickOnce();
  ok('start 未生效时保留预约', sched.list().length === 1 && world.started.length === 1);
  await sched.tickOnce();
  ok('下一轮继续重试 start', sched.list().length === 1 && world.started.length === 2);

  world.startEffect = true;
  await sched.tickOnce();
  ok('恢复后 start 生效', world.started.length === 3 && sched.list().length === 1);

  await sched.tickOnce();
  ok('确认生效后清理预约', sched.list().length === 0);
  await rm(dir, { recursive: true, force: true });
}

/* ── 5. 撤销 ───────────────────────────────────────────── */

console.log('[schedule] 5. 撤销');
{
  const { dir, world, sched } = await fresh();
  world.add(H('3a'));
  world.add(H('4b'));
  await sched.register([
    { hash: H('3a'), startAt: clock.t + 3_600_000 },
    { hash: H('4b'), startAt: clock.t + 3_600_000 },
  ]);
  const res = await call(sched, 'POST', '/__schedule/cancel', JSON.stringify({ hashes: [H('3a')] }), 'application/json');
  ok('撤销一条', res.status === 200 && res.body.removed === 1 && sched.list().length === 1);
  const res2 = await call(sched, 'POST', '/__schedule/cancel', JSON.stringify({ hashes: [H('ffff')] }), 'application/json');
  ok('撤销不存在的条目返回 0', res2.body.removed === 0);
  await rm(dir, { recursive: true, force: true });
}

/* ── 6. 预约添加：5.2 JSON ids ─────────────────────────── */

console.log('[schedule] 6. 预约添加（qBittorrent 5.2 JSON ids）');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const hash = H('5c');
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async () => {
      world.add(hash, 'stoppedDL', 'Scheduled.Movie.2024');
      return {
        status: 200,
        text: JSON.stringify({ success_count: 1, failure_count: 0, pending_count: 0, added_torrent_ids: [hash] }),
      };
    },
  });
  await sched.ready();
  const startAt = clock.t + 3_600_000;
  const res = await call(sched, 'POST', `/__schedule/add?startAt=${startAt}`, 'fake-multipart-body', 'multipart/form-data; boundary=x');
  ok('添加并当场登记预约', res.status === 200 && res.body.ok && res.body.scheduled === 1 && res.body.hashes[0] === hash, JSON.stringify(res.body));
  ok('服务端认领到新增 hash 并写进预约表', sched.list().length === 1 && sched.list()[0].hash === hash);
  ok('种子保持暂停（没被提前开始）', world.started.length === 0 && world.torrents.get(hash).state === 'stoppedDL');

  const badTime = await call(sched, 'POST', '/__schedule/add?startAt=123', 'x', 'multipart/form-data; boundary=x');
  ok('非法 startAt 回 400', badTime.status === 400);

  await rm(dir, { recursive: true, force: true });
}

/* ── 7. 预约添加：旧版 Ok. + 上游没按 paused 处理 ─────── */

console.log('[schedule] 7. 预约添加（旧版 Ok. 响应 / 补暂停）');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const hash = H('6d');
  let addCalls = 0;
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async () => {
      addCalls += 1;
      // 旧版响应没有 hash，且这里故意让种子以「运行中」出现：既要靠列表差集找回来，
      // 又要触发服务端补一次 stop（模拟上游忽略了 paused 参数）
      setTimeout(() => world.add(hash, 'downloading', 'Legacy.Torrent'), 200);
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched.ready();
  const startAt = clock.t + 3_600_000;
  const res = await call(sched, 'POST', `/__schedule/add?startAt=${startAt}`, 'fake-multipart-body', 'multipart/form-data; boundary=x');
  ok('旧版响应靠列表差集认出新增 hash', res.body.ok && res.body.hashes.length === 1 && res.body.hashes[0] === hash, JSON.stringify(res.body));
  ok('上游没按 paused 处理时补一次暂停', world.stopped.includes(hash) && world.torrents.get(hash).state === 'stoppedDL');
  ok('补暂停后预约仍已登记', sched.list().length === 1 && res.body.scheduled === 1);
  ok('只转发了一次 add', addCalls === 1);

  // 全部失败（409 Conflict）：不登记、ok=false
  const world2 = makeWorld();
  const sched2 = makeSched(world2, dir, clock, { forwardAdd: async () => ({ status: 409, text: 'Conflict' }) });
  await sched2.ready();
  const fail = await call(sched2, 'POST', `/__schedule/add?startAt=${startAt}`, 'x', 'multipart/form-data; boundary=x');
  ok('qBittorrent 全部拒绝时 ok=false 且不登记', fail.body.ok === false && fail.body.hashes.length === 0);

  await rm(dir, { recursive: true, force: true });
}

/* ── 8. 旧版多选添加：一次加多个也要全部登记 ────────────── */

console.log('[schedule] 8. 旧版多选添加');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const h1 = H('8f');
  const h2 = H('90');
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async () => {
      // ≤ 5.1 的响应只有 "Ok."，条数只能靠服务端从请求体里数
      setTimeout(() => {
        world.add(h1, 'stoppedDL', 'Legacy.Batch.One');
        world.add(h2, 'stoppedDL', 'Legacy.Batch.Two');
      }, 100);
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched.ready();
  const startAt = clock.t + 3_600_000;
  const body = multipart([
    `magnet:?xt=urn:btih:${h1}&dn=Legacy.Batch.One`,
    `magnet:?xt=urn:btih:${h2}&dn=Legacy.Batch.Two`,
  ]);
  const res = await call(sched, 'POST', `/__schedule/add?startAt=${startAt}`, body, 'multipart/form-data; boundary=----qbwebui-check');
  ok('旧版多选：两个种子都登记了预约', res.body.ok && res.body.scheduled === 2 && res.body.unbound === 0, JSON.stringify(res.body));
  ok('旧版多选：预约表里两条都在', sched.list().length === 2, JSON.stringify(sched.list().map((x) => x.hash)));

  // .torrent 多文件：条数从 multipart 的 filename 数出来
  const world2 = makeWorld();
  const dir2 = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const h3 = H('91');
  const sched2 = makeSched(world2, dir2, clock, {
    forwardAdd: async () => {
      setTimeout(() => world2.add(h3, 'stoppedDL', 'Legacy.File'), 100);
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched2.ready();
  const r2 = await call(sched2, 'POST', `/__schedule/add?startAt=${startAt}`, multipart([], ['a.torrent', 'b.torrent']), 'multipart/form-data; boundary=----qbwebui-check');
  ok('旧版多文件：按文件数认领（这里只出现 1 个新种子 → unbound=1 交给前端补登记）', r2.body.ok && r2.body.hashes.length === 1 && r2.body.unbound === 1, JSON.stringify(r2.body));

  await rm(dir, { recursive: true, force: true });
  await rm(dir2, { recursive: true, force: true });
}

/* ── 9. 旧版并发添加：不误认领别的种子 ─────────────────── */

console.log('[schedule] 9. 旧版并发添加');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const otherHash = H('92'); // 另一个客户端正在下载的种子
  const mine = H('93');      // 本次预约添加的种子
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async () => {
      // 差集里先出现别人的「下载中」种子，再出现本次要预约的「暂停」种子
      world.add(otherHash, 'downloading', 'Someone.Else.Download');
      setTimeout(() => world.add(mine, 'stoppedDL', 'My.Scheduled'), 120);
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched.ready();
  const startAt = clock.t + 3_600_000;
  const body = multipart([`magnet:?xt=urn:btih:${mine}&dn=My.Scheduled`]);
  const res = await call(sched, 'POST', `/__schedule/add?startAt=${startAt}`, body, 'multipart/form-data; boundary=----qbwebui-check');
  ok('只认领本次添加的暂停种子', res.body.ok && res.body.hashes.length === 1 && res.body.hashes[0] === mine, JSON.stringify(res.body.hashes));
  ok('没有把别人正在下载的种子暂停', !world.stopped.includes(otherHash) && world.torrents.get(otherHash).state === 'downloading');
  ok('预约表里是本次的种子', sched.list().length === 1 && sched.list()[0].hash === mine);

  await rm(dir, { recursive: true, force: true });
}

/* ── 10. 添加响应丢失时从列表兜回 ──────────────────────── */

console.log('[schedule] 10. 添加响应丢失');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const hash = H('94');
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async () => {
      world.add(hash, 'stoppedDL', 'Lost.Response'); // qB 已收下，但响应在网络上丢了
      throw new Error('fetch failed');
    },
  });
  await sched.ready();
  const startAt = clock.t + 3_600_000;
  const body = multipart([`magnet:?xt=urn:btih:${hash}&dn=Lost.Response`]);
  const res = await call(sched, 'POST', `/__schedule/add?startAt=${startAt}`, body, 'multipart/form-data; boundary=----qbwebui-check');
  ok('响应丢失也能认领并登记预约', res.body.ok && res.body.scheduled === 1 && res.body.hashes[0] === hash, JSON.stringify(res.body));
  ok('预约表里有一条', sched.list().length === 1);

  await rm(dir, { recursive: true, force: true });
}

/* ── 11. 异常状态 / 重试上限 ───────────────────────────── */

console.log('[schedule] 11. 异常状态与重试上限');
{
  // error 状态拖过 7 天 → 清理，不再每 5 秒白查
  const a = await fresh();
  a.world.add(H('95'), 'error');
  await a.sched.register([{ hash: H('95'), startAt: clock.t + 60_000 }]);
  clock.t += 8 * 86400_000;
  await a.sched.tickOnce();
  ok('长期 error 状态的预约会被清理', a.sched.list().length === 0, JSON.stringify(a.sched.list()));
  await rm(a.dir, { recursive: true, force: true });

  // start 一直不生效：重试上限后放弃，避免和手动暂停打架
  const b = await fresh();
  b.world.add(H('96'));
  b.world.startEffect = false;
  await b.sched.register([{ hash: H('96'), startAt: clock.t + 60_000 }]);
  clock.t += 61_000;
  for (let i = 0; i < 14; i += 1) await b.sched.tickOnce();
  ok('start 多次不生效后放弃（不再无限重试）', b.sched.list().length === 0, JSON.stringify(b.sched.list()));
  await rm(b.dir, { recursive: true, force: true });
}

/* ── 13. 队列与请求体容错 ──────────────────────────────── */

console.log('[schedule] 13. 队列与请求体容错');
{
  // 浏览器真实形状：一个 urls part、值里内嵌多行
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const line1 = H('97');
  const line2 = H('98');
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async () => {
      setTimeout(() => {
        world.add(line1, 'stoppedDL', 'Line.One');
        world.add(line2, 'stoppedDL', 'Line.Two');
      }, 80);
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched.ready();
  const startAt = clock.t + 3_600_000;
  const body = multipart([`magnet:?xt=urn:btih:${line1}&dn=Line.One\nmagnet:?xt=urn:btih:${line2}&dn=Line.Two`]);
  const res = await call(sched, 'POST', `/__schedule/add?startAt=${startAt}`, body, 'multipart/form-data; boundary=----qbwebui-check');
  ok('单 part 内嵌多行 urls 也按 2 个登记', res.body.ok && res.body.scheduled === 2 && res.body.unbound === 0, JSON.stringify(res.body));
  await rm(dir, { recursive: true, force: true });
}

{
  // 两个预约添加并发：服务端串行处理，legacy 差集不能互相串号
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const a1 = H('99');
  const a2 = H('9a');
  // 按请求体里的 hash 造种子（模拟 qB 收下后 80ms 才出现在列表里），响应故意慢
  const sched = makeSched(world, dir, clock, {
    forwardAdd: async (raw) => {
      const hash = /xt=urn:btih:([0-9a-f]{40})/i.exec(raw.toString('latin1'))?.[1];
      setTimeout(() => { if (hash) world.add(hash.toLowerCase(), 'stoppedDL', hash.slice(0, 8)); }, 80);
      await new Promise((r) => setTimeout(r, 120));
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched.ready();
  const url = `/__schedule/add?startAt=${clock.t + 3_600_000}`;
  const ct = 'multipart/form-data; boundary=----qbwebui-check';
  const p1 = call(sched, 'POST', url, multipart([`magnet:?xt=urn:btih:${a1}&dn=Concurrent.One`]), ct);
  await new Promise((r) => setTimeout(r, 25));
  const p2 = call(sched, 'POST', url, multipart([`magnet:?xt=urn:btih:${a2}&dn=Concurrent.Two`]), ct);
  const [r1, r2] = await Promise.all([p1, p2]);
  ok('并发预约添加各自拿到自己的 hash（不串号）',
    r1.body.ok && r2.body.ok && r1.body.hashes[0] === a1 && r2.body.hashes[0] === a2,
    JSON.stringify([r1.body.hashes, r2.body.hashes]));
  ok('两条预约都在表里', sched.list().length === 2, JSON.stringify(sched.list().map((x) => x.hash)));
  await rm(dir, { recursive: true, force: true });
}

{
  // 客户端在排队/读 body 期间断线：不能把整条队列卡死，后续请求要照常
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qbsched-'));
  const world = makeWorld();
  const hash = H('9b');
  let reads = 0;
  const sched = makeSched(world, dir, clock, {
    readBody: async (req) => {
      reads += 1;
      if (reads === 1) throw new Error('request aborted'); // 模拟连接已断、事件收不到
      return req._body || Buffer.alloc(0);
    },
    forwardAdd: async () => {
      setTimeout(() => world.add(hash, 'stoppedDL', 'After.Abort'), 60);
      return { status: 200, text: 'Ok.' };
    },
  });
  await sched.ready();
  const url = `/__schedule/add?startAt=${clock.t + 3_600_000}`;
  const ct = 'multipart/form-data; boundary=----qbwebui-check';
  const bad = await call(sched, 'POST', url, multipart([`magnet:?xt=urn:btih:${H('9c')}&dn=Aborted`]), ct);
  ok('读请求体失败时返回 400，不进入队列', bad.status === 400 && bad.body.ok === false, JSON.stringify(bad.body));
  const good = await call(sched, 'POST', url, multipart([`magnet:?xt=urn:btih:${hash}&dn=After.Abort`]), ct);
  ok('断线请求之后的预约添加照常成功', good.body.ok && good.body.scheduled === 1, JSON.stringify(good.body));
  ok('预约表里只有成功的那一条', sched.list().length === 1 && sched.list()[0].hash === hash);
  await rm(dir, { recursive: true, force: true });
}

/* ── 14. 重启恢复 ──────────────────────────────────────── */

console.log('[schedule] 14. 重启恢复');
{
  const { dir, world, sched } = await fresh();
  world.add(H('7e'));
  const startAt = clock.t + 3_600_000;
  await sched.register([{ hash: H('7e'), name: 'After Restart', startAt }]);

  // 新实例（模拟服务重启）从同一份文件恢复；此时已过点
  clock.t = startAt + 5_000;
  const world2 = makeWorld();
  world2.add(H('7e'));
  const sched2 = makeSched(world2, dir, clock);
  await sched2.ready();
  ok('重启后从磁盘恢复预约', sched2.list().length === 1 && sched2.list()[0].hash === H('7e'));
  await sched2.tickOnce();
  ok('重启后已过点的预约立刻启动', world2.started.length === 1 && world2.started[0] === H('7e'));

  await rm(dir, { recursive: true, force: true });
}

console.log(failed ? `\n✗ ${failed} 项未通过` : '\n✓ 预约下载自检全部通过');
process.exit(failed ? 1 : 0);
