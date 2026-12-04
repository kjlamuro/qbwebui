/*
 * qBWebUI Service Worker
 *
 * 目标：iOS 加到主屏后秒开、弱网/离线也能看到界面骨架。
 * 策略：静态壳（页面 / css / js / 图标）用 stale-while-revalidate —— 先回缓存再后台更新；
 *       /api/* 与 /__* 动态接口一律直连不缓存（数据必须新鲜，封面图也会变）。
 * 版本：改任何壳文件后把 V 换个号，activate 时清掉旧缓存。
 */
const V = 'qbwebui-v87';
/* 与 index.html 里的 ?v= 保持一致：URL 变了旧缓存自然失效 */
const SHELL = ['/', '/styles.css?v=20261204sched', '/app.js?v=20261204sched', '/i18n.js?v=20261204sched','/icon-180.png?v=20261025ico', '/icon.svg?v=20261025ico', '/icon-512.png?v=20261025ico', '/icon-512-maskable.png?v=20261025ico', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k !== V) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__')) return;

  // 页面导航：网络优先，断网时回缓存的壳
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(V);
        cache.put('/', fresh.clone());
        return fresh;
      } catch {
        const cache = await caches.open(V);
        return (await cache.match('/')) || Response.error();
      }
    })());
    return;
  }

  // 其余静态资源：先缓存后更新
  e.respondWith((async () => {
    const cache = await caches.open(V);
    const cached = await cache.match(req);
    const fresh = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    return cached || (await fresh) || Response.error();
  })());
});

/* ══════════ Web Push ══════════
 * 服务端把标题 / 正文都渲染好了（它知道每台设备订阅时的语言），这里只负责显示。
 * 任何情况下都必须 showNotification：Chrome 对 userVisibleOnly 的订阅检查得很死，
 * 收到 push 却不弹通知，几次之后就把订阅判为滥用并吊销。
 */

const b64ToBytes = (s) => {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

self.addEventListener('push', (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch {
    // 非 JSON（或没带载荷）：至少弹一条通用通知，别让订阅被判为无效
    data = { body: e.data ? e.data.text() : '' };
  }

  e.waitUntil((async () => {
    const title = data.title || 'qBWebUI';
    try {
      await self.registration.showNotification(title, {
        body: data.body || '',
        icon: '/icon-180.png',
        badge: '/icon-180.png',
        // 同一 tag 的通知会互相替换：一个种子连发两次不会堆两条
        tag: data.tag || 'qbwebui',
        renotify: true,
        data: { url: data.url || '/', kind: data.kind || '' },
      });
    } catch { /* iOS 在非 PWA 环境下 showNotification 会抛错，忽略 */ }

    // 页面开着就顺手让它刷新一次列表，用户不用自己点刷新
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) c.postMessage({ type: 'qb-push', payload: data });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // 已经开着就聚焦，别为一条通知再开一个标签页
    for (const c of list) {
      if ('focus' in c) {
        await c.focus();
        c.postMessage({ type: 'qb-push-focus' });
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});

/* 浏览器可能在后台更换 endpoint（订阅过期 / 推送服务换地址）。
 * 网页此刻可能根本没开，所以这里自己重建订阅并回传服务端；失败就放弃，
 * 用户下次打开设置页时会看到「未启用」并重新点一次。 */
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    try {
      const old = e.oldSubscription || (await self.registration.pushManager.getSubscription());
      const res = await fetch('/__push/key', { cache: 'no-store' });
      const { publicKey } = await res.json();
      const next = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToBytes(publicKey),
      });
      await fetch('/__push/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subscription: next.toJSON(),
          lang: self.navigator?.language || 'zh',
          ua: self.navigator?.userAgent || '',
        }),
      });
      if (old && old.endpoint !== next.endpoint) {
        await fetch('/__push/unsubscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: old.endpoint }),
        });
      }
    } catch { /* 下次打开页面时用户在设置里重新启用即可 */ }
  })());
});


