// store.mjs — 配置 / 绑定关系 / 会话上下文 / 对话记录 的持久化
// 所有文件都放在 微信AI助手/data/ 下，不进入 git（见根 .gitignore）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = path.resolve(import.meta.dirname, '..');
// 云端模式：运行目录指向容器内可写路径（环境变量注入），本地模式不变
const DATA_DIR = process.env.DATA_DIR || path.join(DIR, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const BINDINGS_PATH = path.join(DATA_DIR, 'bindings.json');

function randomHex(n) { return crypto.randomBytes(n).toString('hex'); }

export const DEFAULT_CONFIG = {
  port: 8792,
  shopName: '星期衣精致洗衣',
  shopPhone: '',                 // 人工客服电话（转人工时告知客户）
  adminToken: randomHex(16),     // 管理页/接口口令，首次运行自动生成
  wechat: {
    appid: '',
    appsecret: '',
    token: 'xqylaundry',         // 服务号后台「服务器配置」里的 Token
    aesKey: '',                  // EncodingAESKey（43位）；为空则按明文/兼容模式运行
    encryptMode: 'auto',         // auto | plain | compatible | safe（推荐 safe）
  },
  ai: {
    enabled: false,              // 是否启用大模型（不启用则纯规则引擎，功能完整）
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    timeoutMs: 8000,
  },
};

export function loadConfig() {
  let cfg = structuredClone(DEFAULT_CONFIG);
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    cfg = { ...cfg, ...raw };
    cfg.wechat = { ...DEFAULT_CONFIG.wechat, ...(raw.wechat || {}) };
    cfg.ai = { ...DEFAULT_CONFIG.ai, ...(raw.ai || {}) };
  } catch { /* 首次运行：用默认值 */ }
  if (!cfg.adminToken) cfg.adminToken = randomHex(16);
  saveConfig(cfg);
  return cfg;
}

export function saveConfig(cfg) {
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_PATH);
}

// ---------- 绑定关系：openid ↔ 会员 ----------
let bindings = {};
try { bindings = JSON.parse(fs.readFileSync(BINDINGS_PATH, 'utf-8')); } catch {}
let bindingsDirty = false;
let _persister = null;      // 云端模式：绑定表写回持久化器（如 COS）
let _lastPush = 0;
export function replaceBindings(obj) {
  bindings = (obj && typeof obj === 'object') ? obj : {};
  bindingsDirty = true;
  flushBindings();
}
export function setBindingsPersister(fn) { _persister = fn; }
function flushBindings() {
  if (!bindingsDirty) return;
  const tmp = BINDINGS_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(bindings, null, 2));
  fs.renameSync(tmp, BINDINGS_PATH);
  bindingsDirty = false;
  if (_persister && Date.now() - _lastPush > 3000) {   // 最多 3 秒写回一次，绑定操作本身很稀疏
    _lastPush = Date.now();
    try { Promise.resolve(_persister(bindings)).catch(e => console.error('[store] 绑定表持久化失败:', e.message)); } catch {}
  }
}
setInterval(flushBindings, 2000).unref();

export function getBinding(openid) { return bindings[openid] || null; }
export function setBinding(openid, rec) { bindings[openid] = { ...rec, boundAt: new Date().toISOString() }; bindingsDirty = true; flushBindings(); return bindings[openid]; }
export function unbindOpenid(openid) { delete bindings[openid]; bindingsDirty = true; flushBindings(); }
export function allBindings() { return bindings; }
export function bindingCount() { return Object.keys(bindings).length; }
export function findOpenidsByUid(uid) { return Object.entries(bindings).filter(([, v]) => String(v.uid) === String(uid)).map(([k]) => k); }

// ---------- 会话上下文（内存，重启即忘；绑定关系不受影响） ----------
const sessions = new Map(); // openid -> {pendingIntent, pendingPhone, history:[{role,content}], updatedAt}
export function getSession(openid) {
  let s = sessions.get(openid);
  if (!s) { s = { pendingIntent: null, pendingPhone: null, history: [], updatedAt: Date.now() }; sessions.set(openid, s); }
  return s;
}
export function touchSession(openid, patch) {
  const s = getSession(openid);
  Object.assign(s, patch, { updatedAt: Date.now() });
  return s;
}
export function pushHistory(openid, role, content) {
  const s = getSession(openid);
  s.history.push({ role, content, t: Date.now() });
  if (s.history.length > 12) s.history.splice(0, s.history.length - 12);
}

// ---------- 对话记录（按天落盘，供管理页审计） ----------
function convFile() {
  const d = new Date();
  const name = `conversations-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.jsonl`;
  return path.join(DATA_DIR, name);
}
export function logConversation(rec) {
  try { fs.appendFileSync(convFile(), JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n'); } catch {}
}
export function readConversations(limit = 50) {
  const out = [];
  const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('conversations-') && f.endsWith('.jsonl')).sort().reverse();
  for (const f of files) {
    const lines = fs.readFileSync(path.join(DATA_DIR, f), 'utf-8').split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      try { out.push({ file: f, ...JSON.parse(l) }); } catch {}
    }
    if (out.length >= limit) break;
  }
  return out;
}
