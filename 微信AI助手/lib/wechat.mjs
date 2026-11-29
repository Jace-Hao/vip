// wechat.mjs — 微信公众号（服务号）接入层
// 实现：消息验签、AES-256-CBC 加解密（安全模式）、XML 解析/生成、
//       access_token 管理、客服消息主动推送、网页授权 code 换 openid。
// 不依赖任何第三方库。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const API_BASE = 'https://api.weixin.qq.com';
const DATA_DIR = process.env.DATA_DIR || path.resolve(import.meta.dirname, '..', 'data');
const TOKEN_CACHE = path.join(DATA_DIR, '.access_token.json');

// ---------- 签名 ----------
export function sha1Sign(arr) {
  return crypto.createHash('sha1').update([...arr].sort().join('')).digest('hex');
}
export function verifySignature({ token, timestamp, nonce, encrypt, signature }) {
  const parts = encrypt ? [token, timestamp, nonce, encrypt] : [token, timestamp, nonce];
  return sha1Sign(parts) === signature;
}

// ---------- 加解密（安全/兼容模式） ----------
function aesKeyFrom(aesKey) {
  return Buffer.from(aesKey + '=', 'base64'); // 43位 → 32字节
}
export function decryptMsg(aesKey, encrypt) {
  const key = aesKeyFrom(aesKey);
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  let buf = Buffer.concat([decipher.update(Buffer.from(encrypt, 'base64')), decipher.final()]);
  // PKCS#7 去pad
  const pad = buf[buf.length - 1];
  if (pad < 1 || pad > 32) throw new Error('bad pkcs7 pad');
  buf = buf.subarray(0, buf.length - pad);
  const msgLen = buf.readUInt32BE(16);
  const msg = buf.subarray(20, 20 + msgLen).toString('utf-8');
  const appid = buf.subarray(20 + msgLen).toString('utf-8');
  return { msg, appid };
}
export function encryptMsg(aesKey, msg, appid) {
  const key = aesKeyFrom(aesKey);
  const iv = key.subarray(0, 16);
  const random = crypto.randomBytes(16);
  const msgBuf = Buffer.from(msg, 'utf-8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const appidBuf = Buffer.from(appid, 'utf-8');
  let buf = Buffer.concat([random, lenBuf, msgBuf, appidBuf]);
  const padLen = 32 - (buf.length % 32);
  buf = Buffer.concat([buf, Buffer.alloc(padLen, padLen)]);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(buf), cipher.final()]).toString('base64');
}

// ---------- XML ----------
// 只匹配「叶子节点」（内容不含子标签），避免外层 <xml> 吞掉全部字段；
// 微信推送的消息均为扁平结构，够用。
export function parseXml(xml) {
  const out = {};
  const re = /<([\w:]+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>/g;
  let m;
  while ((m = re.exec(xml))) {
    out[m[1]] = (m[2] !== undefined ? m[2] : (m[3] || '')).trim();
  }
  return out;
}
function cdata(v) { return `<![CDATA[${String(v ?? '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`; }
export function buildTextReply({ toUser, fromUser, content }) {
  return `<xml><ToUserName>${cdata(toUser)}</ToUserName><FromUserName>${cdata(fromUser)}</FromUserName><CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime><MsgType>${cdata('text')}</MsgType><Content>${cdata(content)}</Content></xml>`;
}
export function buildEncryptedReply({ aesKey, appid, toUser, fromUser, content, token, timestamp, nonce }) {
  const plain = buildTextReply({ toUser, fromUser, content });
  const encrypt = encryptMsg(aesKey, plain, appid);
  const signature = sha1Sign([token, timestamp, nonce, encrypt]);
  return `<xml><Encrypt>${cdata(encrypt)}</Encrypt><MsgSignature>${cdata(signature)}</MsgSignature><TimeStamp>${timestamp}</TimeStamp><Nonce>${cdata(nonce)}</Nonce></xml>`;
}

// ---------- access_token ----------
let tokenCache = { token: '', expAt: 0 };
try {
  const c = JSON.parse(fs.readFileSync(TOKEN_CACHE, 'utf-8'));
  if (c.token && c.expAt > Date.now()) tokenCache = c;
} catch {}

async function fetchJson(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 10000);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    return await r.json();
  } finally { clearTimeout(timer); }
}

export async function getAccessToken(cfg) {
  const { appid, appsecret } = cfg.wechat;
  if (!appid || !appsecret) return null;
  if (tokenCache.token && tokenCache.expAt - Date.now() > 300000) return tokenCache.token;
  const r = await fetchJson(`${API_BASE}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appid)}&appsecret=${encodeURIComponent(appsecret)}`);
  if (r.access_token) {
    tokenCache = { token: r.access_token, expAt: Date.now() + (r.expires_in || 7200) * 1000 };
    fs.writeFileSync(TOKEN_CACHE, JSON.stringify(tokenCache));
    return tokenCache.token;
  }
  console.error('[wechat] 获取 access_token 失败:', r.errcode, r.errmsg);
  return null;
}
export function tokenStatus() {
  return { hasToken: !!tokenCache.token, expiresInSec: tokenCache.expAt ? Math.max(0, Math.round((tokenCache.expAt - Date.now()) / 1000)) : 0 };
}

// ---------- 客服消息（48小时互动窗口内主动推送） ----------
export async function sendCustomText(cfg, openid, content) {
  const token = await getAccessToken(cfg);
  if (!token) return { ok: false, error: 'appid/appsecret 未配置或获取 token 失败' };
  const r = await fetchJson(`${API_BASE}/cgi-bin/message/custom/send?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ touser: openid, msgtype: 'text', text: { content } }),
  });
  if (r.errcode && r.errcode !== 0) return { ok: false, error: `${r.errcode} ${r.errmsg}` };
  return { ok: true };
}

// ---------- 网页授权 ----------
export function buildAuthUrl(cfg, redirectUri, scope = 'snsapi_base', state = 'xqy') {
  const { appid } = cfg.wechat;
  return `${API_BASE}/open/oauth2/authorize?appid=${encodeURIComponent(appid)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}&state=${state}#wechat_redirect`;
}
export async function codeToOpenid(cfg, code) {
  const { appid, appsecret } = cfg.wechat;
  const r = await fetchJson(`${API_BASE}/sns/oauth2/access_token?appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(appsecret)}&code=${encodeURIComponent(code)}&grant_type=authorization_code`);
  return r.openid ? { ok: true, openid: r.openid } : { ok: false, error: `${r.errcode} ${r.errmsg}` };
}
