// cloudsync.mjs — 腾讯云托管（CloudBase Run）部署支持
//
// 两种运行模式：
//   DATA_MODE=local （默认） 全部数据读本地 导出结果/，行为与原来完全一致
//   DATA_MODE=cloud          启动时从 COS 拉取会员/订单数据与绑定表；
//                            微信密钥/管理口令/AI 配置改由环境变量注入；
//                            绑定表变更后自动写回 COS（容器重启不丢）
//
// 环境变量（cloud 模式）：
//   COS_BUCKET / COS_REGION / COS_SECRET_ID / COS_SECRET_KEY   COS 存储桶与密钥
//   WX_APPID / WX_APPSECRET / WX_TOKEN / WX_AESKEY             服务号配置
//   ADMIN_TOKEN                                                管理页/接口口令
//   SHOP_NAME / SHOP_PHONE                                     店铺信息
//   AI_ENABLED / AI_BASEURL / AI_APIKEY / AI_MODEL             大模型（可选）
//   EXPORT_DIR / DATA_DIR                                      本地缓存/运行目录（可选）
//
// 测试钩子：COS_MOCK_DIR 指向一个本地目录时，用文件拷贝模拟 COS（不联网、不装 SDK）
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';

export const CLOUD_MODE = process.env.DATA_MODE === 'cloud';

const BUCKET = process.env.COS_BUCKET || '';
const REGION = process.env.COS_REGION || '';
const SECRET_ID = process.env.COS_SECRET_ID || '';
const SECRET_KEY = process.env.COS_SECRET_KEY || '';
const MOCK_DIR = process.env.COS_MOCK_DIR || '';

export const KEYS = {
  members: 'wechat-ai/members.json',
  details: 'wechat-ai/details.json',
  orders: 'wechat-ai/orders.jsonl',
  bindings: 'wechat-ai/bindings.json',
};

const state = {
  lastPullAt: null, lastPullMs: null, lastPullFiles: {},
  lastUploadAt: null, lastUploadKey: null, lastUploadBytes: 0,
  lastError: null,
};

let _cos = null;
async function cosClient() {
  if (_cos) return _cos;
  if (MOCK_DIR) throw new Error('mock 模式不应调用 SDK');
  const mod = await import('cos-nodejs-sdk-v5');
  const COS = mod.default || mod;
  _cos = new COS({ SecretId: SECRET_ID, SecretKey: SECRET_KEY });
  return _cos;
}
function mockPath(key) { return path.join(MOCK_DIR, ...key.split('/')); }

// ---------- 基础操作：下载 / 上传 / 判断存在 ----------
export async function cosGetToFile(key, destPath) {
  const t0 = Date.now();
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (MOCK_DIR) {
    const src = mockPath(key);
    if (!fs.existsSync(src)) { const e = new Error('NoSuchKey'); e.code = 'NoSuchKey'; throw e; }
    await pipeline(fs.createReadStream(src), createWriteStream(destPath));
    const bytes = fs.statSync(destPath).size;
    state.lastPullAt = new Date().toISOString();
    return { key, bytes, ms: Date.now() - t0 };
  }
  // 真实 COS：优先预签名 URL 流式下载（大文件不进内存），失败回退 SDK Buffer 模式
  try {
    const cos = await cosClient();
    const auth = cos.getAuth({ Method: 'GET', Bucket: BUCKET, Region: REGION, Key: key, Expires: 600 });
    const url = `https://${BUCKET}.cos.${REGION}.myqcloud.com/${key}?${auth}`;
    const r = await fetch(url);
    if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
    await pipeline(r.body, createWriteStream(destPath));
  } catch (e) {
    const cos = await cosClient();
    await new Promise((resolve, reject) => {
      cos.getObject({ Bucket: BUCKET, Region: REGION, Key: key }, (err, data) => {
        if (err) return reject(err);
        fs.writeFileSync(destPath, data.Body);
        resolve();
      });
    });
  }
  const bytes = fs.statSync(destPath).size;
  state.lastPullAt = new Date().toISOString();
  return { key, bytes, ms: Date.now() - t0 };
}

export async function cosPutFile(key, srcPath) {
  const bytes = fs.statSync(srcPath).size;
  if (MOCK_DIR) {
    const dst = mockPath(key);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    await pipeline(fs.createReadStream(srcPath), createWriteStream(dst));
  } else {
    const cos = await cosClient();
    await new Promise((resolve, reject) => {
      cos.putObject({
        Bucket: BUCKET, Region: REGION, Key: key,
        Body: fs.createReadStream(srcPath), ContentLength: bytes,
      }, (err) => err ? reject(err) : resolve());
    });
  }
  state.lastUploadAt = new Date().toISOString();
  state.lastUploadKey = key;
  state.lastUploadBytes = bytes;
  return { key, bytes };
}

export async function cosExists(key) {
  if (MOCK_DIR) return fs.existsSync(mockPath(key));
  try {
    const cos = await cosClient();
    await new Promise((resolve, reject) => {
      cos.headObject({ Bucket: BUCKET, Region: REGION, Key: key }, (err) => err ? reject(err) : resolve());
    });
    return true;
  } catch { return false; }
}

// ---------- 数据同步：COS → 本地缓存目录 ----------
// 下载后使用 DataLayer 期望的文件名，缓存目录由 EXPORT_DIR 指定
export async function pullData(exportDir) {
  if (!CLOUD_MODE) throw new Error('非 cloud 模式');
  const t0 = Date.now();
  const files = {};
  const jobs = [
    [KEYS.members, path.join(exportDir, '会员导出_cloud.json')],
    [KEYS.details, path.join(exportDir, '会员详情_cloud.json')],
    [KEYS.orders, path.join(exportDir, '订单数据', '.orders_results.jsonl')],
  ];
  for (const [key, dest] of jobs) {
    try {
      const r = await cosGetToFile(key, dest);
      files[path.basename(dest)] = { key, bytes: r.bytes, ms: r.ms };
      console.log(`[cloud] 已下载 ${key} → ${path.basename(dest)}（${(r.bytes / 1048576).toFixed(1)}MB，${r.ms}ms）`);
    } catch (e) {
      if (String(e.code || e.message).includes('NoSuchKey') || e.statusCode === 404) {
        console.warn(`[cloud] COS 中暂无 ${key}（跳过，等待首次上传）`);
      } else {
        state.lastError = e.message;
        throw e;
      }
    }
  }
  state.lastPullMs = Date.now() - t0;
  state.lastPullFiles = files;
  return files;
}

// ---------- 绑定表：COS ↔ 本地 ----------
export async function pullBindings() {
  try {
    const tmp = path.join(process.env.DATA_DIR || '.', '.bindings.pull.json');
    await cosGetToFile(KEYS.bindings, tmp);
    const obj = JSON.parse(fs.readFileSync(tmp, 'utf-8'));
    fs.unlinkSync(tmp);
    console.log(`[cloud] 已从 COS 恢复绑定关系 ${Object.keys(obj).length} 条`);
    return obj;
  } catch (e) {
    if (String(e.code || e.message).includes('NoSuchKey') || e.statusCode === 404) return null;
    console.warn('[cloud] 拉取绑定表失败（按空表启动）:', e.message);
    return null;
  }
}

export async function pushBindings(bindingsObj) {
  const tmp = path.join(process.env.DATA_DIR || '.', '.bindings.push.json');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(bindingsObj, null, 2));
  try { await cosPutFile(KEYS.bindings, tmp); }
  catch (e) { state.lastError = e.message; console.error('[cloud] 绑定表写回 COS 失败:', e.message); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

// ---------- 管理端直传接收：HTTP 请求流 → COS ----------
// 本地电脑通过 curl -T 直接把最新导出文件推到云端，容器落库后触发热加载
export function receiveUpload(req, key, tmpDir, maxBytes = 1536 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `.upload_${Date.now()}_${path.basename(key)}`);
    const out = createWriteStream(tmp);
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { req.destroy(); out.destroy(); try { fs.unlinkSync(tmp); } catch {} reject(new Error('文件超过 1.5GB 上限')); }
    });
    req.on('error', (e) => { try { fs.unlinkSync(tmp); } catch {} reject(e); });
    out.on('error', reject);
    out.on('finish', async () => {
      try {
        if (size === 0) { fs.unlinkSync(tmp); return reject(new Error('空文件')); }
        const r = await cosPutFile(key, tmp);
        try { fs.unlinkSync(tmp); } catch {}
        resolve({ key, bytes: r.bytes, receivedBytes: size });
      } catch (e) { try { fs.unlinkSync(tmp); } catch {} reject(e); }
    });
    req.pipe(out);
  });
}

// ---------- 环境变量 → 运行配置 ----------
function mask(s) { return s ? s.slice(0, 4) + '****' + s.slice(-4) : ''; }
export function applyEnvOverrides(cfg) {
  const e = process.env;
  const applied = [];
  if (e.WX_APPID) { cfg.wechat.appid = e.WX_APPID; applied.push('WX_APPID=' + e.WX_APPID); }
  if (e.WX_APPSECRET) { cfg.wechat.appsecret = e.WX_APPSECRET; applied.push('WX_APPSECRET=' + mask(e.WX_APPSECRET)); }
  if (e.WX_TOKEN) { cfg.wechat.token = e.WX_TOKEN; applied.push('WX_TOKEN=' + e.WX_TOKEN); }
  if (e.WX_AESKEY) { cfg.wechat.aesKey = e.WX_AESKEY; applied.push('WX_AESKEY=' + mask(e.WX_AESKEY)); }
  if (e.ADMIN_TOKEN) { cfg.adminToken = e.ADMIN_TOKEN; applied.push('ADMIN_TOKEN=' + mask(e.ADMIN_TOKEN)); }
  if (e.SHOP_NAME) { cfg.shopName = e.SHOP_NAME; applied.push('SHOP_NAME=' + e.SHOP_NAME); }
  if (e.SHOP_PHONE) { cfg.shopPhone = e.SHOP_PHONE; applied.push('SHOP_PHONE=' + e.SHOP_PHONE); }
  if (e.AI_ENABLED) { cfg.ai.enabled = /^(1|true|yes)$/i.test(e.AI_ENABLED); applied.push('AI_ENABLED=' + cfg.ai.enabled); }
  if (e.AI_BASEURL) { cfg.ai.baseUrl = e.AI_BASEURL; applied.push('AI_BASEURL=' + e.AI_BASEURL); }
  if (e.AI_APIKEY) { cfg.ai.apiKey = e.AI_APIKEY; applied.push('AI_APIKEY=' + mask(e.AI_APIKEY)); }
  if (e.AI_MODEL) { cfg.ai.model = e.AI_MODEL; applied.push('AI_MODEL=' + e.AI_MODEL); }
  return applied;
}

export function cloudStatus() {
  return {
    mode: CLOUD_MODE ? 'cloud' : 'local',
    mock: !!MOCK_DIR,
    bucket: BUCKET || null, region: REGION || null,
    keys: KEYS,
    lastPullAt: state.lastPullAt, lastPullMs: state.lastPullMs, lastPullFiles: state.lastPullFiles,
    lastUploadAt: state.lastUploadAt, lastUploadKey: state.lastUploadKey, lastUploadBytes: state.lastUploadBytes,
    lastError: state.lastError,
  };
}
