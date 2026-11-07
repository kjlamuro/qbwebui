/**
 * Web Push：RFC 8030（协议）/ RFC 8291（消息加密）/ RFC 8292（VAPID 鉴权）
 *
 * 项目坚持零运行时依赖，所以这里不引 web-push 之类的包，全部用 node:crypto 手写。
 * 三块内容各自独立：
 *
 *   1. VAPID  —— 一对 P-256 密钥，服务端私钥签 ES256 JWT 放在 Authorization 头，
 *                公钥（65 字节未压缩点）交给浏览器做 applicationServerKey。
 *                Apple / FCM / Mozilla 都靠它认「这条推送是谁发的」。
 *   2. 加密   —— 每次推送临时生成一对 ECDH 密钥，与浏览器的 p256dh 协商出共享
 *                密钥，再用 HKDF 派生 CEK / NONCE，AES-128-GCM 加密；载荷整体按
 *                aes128gcm 的帧格式拼装（salt | rs | idlen | 临时公钥 | 密文）。
 *   3. 发送   —— POST 到浏览器给定的 endpoint，TTL / Urgency 按需设置。
 *
 * 安全边界：私钥只存在本机 data/push.json（已在 .gitignore 里），不出服务端。
 */

import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');

/** 一条推送最多塞多少明文（各家 push 服务上限普遍 4KB，留出帧头开销） */
export const MAX_PAYLOAD = 3800;

/** 生成 VAPID 密钥对；publicKey 为浏览器需要的 base64url(0x04||X||Y) */
export function generateVapidKeys() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  return {
    publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])),
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
  };
}

/** 从存储的 JWK 还原出签名用的私钥对象 + 对外公钥串 */
export function vapidFromJwk(jwk) {
  const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const publicKey = b64u(
    Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])
  );
  return { privateKey, publicKey };
}

/* ── VAPID JWT ──────────────────────────────────────────────── */

const jwtCache = new Map(); // audience -> { token, exp }

/**
 * 按 endpoint 的 origin 签一个 ES256 JWT。
 * exp 取 12 小时（规范上限 24 小时），同一 origin 内复用，避免每条推送都签一次。
 */
export function vapidAuthHeader({ endpoint, privateKey, publicKey, subject, force = false }) {
  const aud = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  const hit = jwtCache.get(aud);
  if (!force && hit && hit.exp - now > 3600) {
    return `vapid t=${hit.token}, k=${publicKey}`;
  }
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64u(JSON.stringify({ aud, exp: now + 12 * 3600, sub: subject }));
  const body = `${header}.${payload}`;
  // JWT 的 ES256 签名是 r||s 的裸格式（64 字节），不是 DER
  const sig = crypto.sign('sha256', Buffer.from(body), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  const token = `${body}.${b64u(sig)}`;
  jwtCache.set(aud, { token, exp: now + 12 * 3600 });
  return `vapid t=${token}, k=${publicKey}`;
}

/* ── 载荷加密（RFC 8291, aes128gcm） ────────────────────────── */

const hkdf = (ikm, salt, info, len) =>
  Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

/**
 * 把明文封成 aes128gcm 记录。返回可直接作为请求体的 Buffer。
 *
 * 派生链（沿用 RFC 的命名）：
 *   ecdh_secret = ECDH(临时私钥, 浏览器 p256dh)
 *   IKM         = HKDF(salt=auth_secret, info="WebPush: info\0"||ua_pub||as_pub, ecdh_secret)
 *   CEK/NONCE   = HKDF(salt=随机 salt, info="Content-Encoding: aes128gcm\0" / "nonce\0", IKM)
 */
export function encryptPayload(plaintext, p256dh, auth, { recordSize = 4096 } = {}) {
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('p256dh 不是合法的 P-256 公钥');
  if (authSecret.length !== 16) throw new Error('auth 长度应为 16 字节');

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(); // 65 字节未压缩点
  const shared = ecdh.computeSecret(uaPublic);

  const ikm = hkdf(
    shared,
    authSecret,
    Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]),
    32
  );
  const salt = crypto.randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  const msg = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  // 最后一条记录的定界符是 0x02（0x01 表示后面还有记录）。这里不分片，永远单条。
  const padded = Buffer.concat([msg, Buffer.from([2])]);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const sealed = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // 帧头：salt(16) | rs(4) | idlen(1) | keyid(idlen，这里是临时公钥)
  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(recordSize, 0);
  return Buffer.concat([salt, rsBuf, Buffer.from([asPublic.length]), asPublic, sealed]);
}

/* ── 发送 ───────────────────────────────────────────────────── */

/**
 * 向一条订阅推送。不抛异常：把结果归一成 { ok, status, gone, message }，
 * gone=true 表示订阅已失效（404 / 410），调用方应把它删掉。
 */
export async function sendPush(subscription, payload, opts = {}) {
  const {
    vapid, // { privateKey, publicKey }
    subject,
    ttl = 3600,
    urgency = 'normal',
    timeout = 10000,
  } = opts;

  let body = null;
  try {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    if (Buffer.byteLength(text) > MAX_PAYLOAD) throw new Error('payload-too-large');
    body = encryptPayload(text, subscription.keys.p256dh, subscription.keys.auth);
  } catch (err) {
    return { ok: false, status: 0, gone: false, message: `加密失败：${err.message}` };
  }

  const headers = {
    authorization: vapidAuthHeader({
      endpoint: subscription.endpoint,
      privateKey: vapid.privateKey,
      publicKey: vapid.publicKey,
      subject,
    }),
    ttl: String(ttl),
    urgency,
    'content-encoding': 'aes128gcm',
    'content-type': 'application/octet-stream',
  };

  let res;
  try {
    res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    return { ok: false, status: 0, gone: false, message: `无法连接推送服务：${err.message}` };
  }

  if (res.ok) return { ok: true, status: res.status, gone: false, message: '' };
  let detail = '';
  try {
    detail = (await res.text()).slice(0, 200);
  } catch { /* 有些服务错误响应体为空 */ }
  return {
    ok: false,
    status: res.status,
    // 404 / 410：订阅被浏览器侧注销或过期，删掉即可，不必再重试。
    // 401 / 403：VAPID 密钥对不上（data/push.json 被删过、换了实例），这条订阅
    // 在这台服务上永远不会成功，同样清掉——留着只会让「已订阅」永远收不到通知。
    gone: res.status === 404 || res.status === 410 || res.status === 401 || res.status === 403,
    message: `HTTP ${res.status}${detail ? ` · ${detail}` : ''}`,
  };
}
