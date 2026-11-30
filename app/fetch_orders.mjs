#!/usr/bin/env node
/* ============================================================
 * 洗衣管家 · 会员订单数据抓取
 * ------------------------------------------------------------
 * 拉取指定会员的全部订单列表（基础信息：订单号/状态/金额/时间/架号），
 * 不再逐单拉取衣物明细/照片/支付等详情，输出：
 *   - 订单_<姓名>_<uid>_<时间>.json        完整数据（只读抓取）
 *   - 订单试点预览_<姓名>_<uid>_<时间>.html 可视化预览页（双击打开）
 *
 * 只读操作：仅调用查询接口，不修改任何数据。
 * 用法：node fetch_orders.mjs --uid=25190368 [--out=目录] [--no-html]
 *       node fetch_orders.mjs --sample=50   （批量抽样：均匀抽取 N 个有订单的会员）
 *       node fetch_orders.mjs --all         （全量：所有有订单的会员）
 *       [--min-interval=1500] [--jitter=700]
 *       [--retry=2] [--retry-base-sec=60] [--retry-speed=0]（失败重试：60s→120s；retry-speed=1 供测试加速）
 *
 * 限速（重要）：
 *   洗衣管家服务端有风控，短时间大量请求会导致接口「冷却」甚至直接踢掉登录账号。
 *   所有接口调用统一在 callApi() 内经 app/rate_limit.mjs 限速，参数可用命令行或环境变量覆盖：
 *     --min-interval=<毫秒>   相邻请求最小间隔（默认 1500）
 *     --jitter=<毫秒>         额外随机抖动上限（默认 700）
 *     LAUNDRY_MIN_INTERVAL_MS / LAUNDRY_JITTER_MS
 *   夜间慢速跑示例：
 *     set LAUNDRY_MIN_INTERVAL_MS=4000 & node fetch_orders.mjs --all
 *
 * 节奏：抓取全程不停顿——默认不做周期性长休息（原「每 10 人休息 60 秒」已取消），
 *   相邻请求间隔是唯一节奏；如需恢复长休息用 --rest-every=10 --rest-sec=60。
 * ============================================================ */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { RateLimiter, pickNum, backoffSeconds } from './rate_limit.mjs';
import { isTargetGroup, TARGET_GROUP } from './group_filter.mjs';
import {
  statusOf, orderStatusMap, statusMapEqual,
  hasInflightStatus, isAllFinalStatus, isInflightStatus,
  computeContentSig,
} from './inflight.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CDP_BASE = 'http://127.0.0.1:9222';
const ARGV = process.argv.slice(2);

/* ---------------- 限速配置（防止触发服务端风控被踢下线） ---------------- */
const MIN_INTERVAL_MS = pickNum({ argv: ARGV, arg: 'min-interval', env: 'LAUNDRY_MIN_INTERVAL_MS', def: 1500 });
const JITTER_MS = pickNum({ argv: ARGV, arg: 'jitter', env: 'LAUNDRY_JITTER_MS', def: 700 });
/* 每完成 REST_EVERY 个会员长休息一次，连续失败时指数退避；
   默认 0 = 关闭长休息（全程不停顿，仅按请求间隔限速），--rest-every=10 可显式开启 */
const REST_EVERY = pickNum({ argv: ARGV, arg: 'rest-every', env: 'LAUNDRY_ORDER_REST_EVERY', def: 0 });
const REST_BASE_SEC = pickNum({ argv: ARGV, arg: 'rest-sec', env: 'LAUNDRY_ORDER_REST_SEC', def: 60 });
const REST_MAX_SEC = pickNum({ argv: ARGV, arg: 'rest-max', env: 'LAUNDRY_ORDER_REST_MAX', def: 900 });
/* 单个会员整体失败后的等待：60 → 120 → 240 … 秒（保留原有配置，作为重试退避的兼容基线） */
const FAIL_BASE_SEC = pickNum({ argv: ARGV, arg: 'fail-sec', env: 'LAUNDRY_ORDER_FAIL_SEC', def: 60 });
const FAIL_MAX_SEC = pickNum({ argv: ARGV, arg: 'fail-max', env: 'LAUNDRY_ORDER_FAIL_MAX', def: 600 });
/* 抓取失败后的等待重试：
   --retry / LAUNDRY_RETRY_MAX                最大重试次数（不含首次尝试），默认 2 → 共 3 次尝试
   --retry-base-sec / LAUNDRY_RETRY_BASE_SEC  首次重试等待秒数，默认复用 FAIL_BASE_SEC（60）
   第 N 次重试等待 = base × 2^(N-1)，封顶 FAIL_MAX_SEC，即 60s → 120s → …
   --retry-speed / LAUNDRY_RETRY_SPEED        测试加速：>0 时把“秒”按“秒×该值 毫秒”等待（=1 即 60s→60ms）；
                                              默认 0，正式运行按真实秒等待，仅作用于重试/补抓等待。 */
const RETRY_MAX = pickNum({ argv: ARGV, arg: 'retry', env: 'LAUNDRY_RETRY_MAX', def: 2 });
const RETRY_BASE_SEC = pickNum({ argv: ARGV, arg: 'retry-base-sec', env: 'LAUNDRY_RETRY_BASE_SEC', def: FAIL_BASE_SEC });
const RETRY_SPEED = pickNum({ argv: ARGV, arg: 'retry-speed', env: 'LAUNDRY_RETRY_SPEED', def: 0 });

/* ---------------- 详情抓取范围 ----------------
   按店主要求：只抓【最近 N 笔】订单的完整详情（衣物/照片/支付），
   更早的订单只保留列表里已有的订单信息（订单号/状态/金额/时间/架号）。
   原因：老订单状态多为终态、详情不会再变；逐单抓详情是订单抓取最贵的一步
   （占全部请求的 94%），限制范围可把每轮耗时从 7.5 小时压到约 3 小时。
   注意：订单列表本身仍然【全量拉取】，所以所有订单的状态(含 wstatus)都会更新，
   状态同步不受影响 —— 省掉的只是老订单的 getorderdetail。
   可用 --detail-limit=N / LAUNDRY_ORDER_DETAIL_LIMIT 调整，0 表示不限制（全抓）。 */
const DETAIL_LIMIT = pickNum({ argv: ARGV, arg: 'detail-limit', env: 'LAUNDRY_ORDER_DETAIL_LIMIT', def: 10 });

/** 全局限速器：所有对洗衣管家的接口调用都必须先 acquire() */
const limiter = new RateLimiter({
  name: '订单抓取',
  minIntervalMs: MIN_INTERVAL_MS,
  jitterMs: JITTER_MS,
  log: (line) => console.log(line),
});

let UID = '';
let SAMPLE = 0;
let OUT_DIR = path.join(ROOT, '导出结果', '订单数据');
let MAKE_HTML = true;
for (const a of ARGV) {
  if (a.startsWith('--uid=')) UID = String(a.slice('--uid='.length)).trim();
  else if (a.startsWith('--sample=')) SAMPLE = Math.max(1, parseInt(a.slice('--sample='.length), 10) || 0);
  else if (a === '--all') SAMPLE = 1000000000;
  else if (a.startsWith('--out=')) OUT_DIR = path.resolve(a.slice('--out='.length));
  else if (a === '--no-html') MAKE_HTML = false;
}
if (!UID && SAMPLE <= 0) { console.error('用法: node fetch_orders.mjs --uid=<会员ID> 或 --sample=<N> [--out=目录] [--no-html]'); process.exit(1); }

/* 单实例锁 */
const LOCK_PATH = path.join(OUT_DIR, '.orders_run.lock');

/* ---------------- 轻量订单状态索引 ----------------
   .orders_results.jsonl 有 474MB，不适合每轮扫描它来判断"订单状态有没有变"。
   这里单独维护一个小索引（uid → { orderid: wstatus }）：
     - 增量判定时用它决定"这个会员要不要重抓"（见下方 statusAllFinal / statusHasInflight）
     - 每抓完一个会员就把该会员的状态并入内存索引，节流落盘
   终态(330已自取/340已完成/101已取消)的订单不会再变，据此可以安全跳过（0 请求）。 */
const STATUS_INDEX_PATH = path.join(OUT_DIR, '.order_status_index.json');
const STATUS_FLUSH_EVERY = 20;   /* 每抓 20 个会员落盘一次 */
const STATUS_FLUSH_MS = 30000;   /* 或距上次落盘超过 30 秒落盘一次 */

/* uid → { orderid: wstatus } */
const STATUS_INDEX = new Map();
let statusDirty = false;
let statusSinceFlush = 0;
let statusLastFlush = Date.now();

function loadStatusIndex() {
  try {
    if (!fs.existsSync(STATUS_INDEX_PATH)) return new Map();
    const o = JSON.parse(fs.readFileSync(STATUS_INDEX_PATH, 'utf8'));
    const idx = new Map();
    for (const uid of Object.keys(o || {})) {
      const m = o[uid];
      if (!m || typeof m !== 'object') continue;
      const clean = {};
      for (const oid of Object.keys(m)) {
        const w = Number(m[oid]);
        if (Number.isFinite(w)) clean[oid] = w;
      }
      idx.set(String(uid), clean);
    }
    return idx;
  } catch (e) {
    console.log(`  [提示] 订单状态索引读取失败（按空索引处理）：${(e && e.message) || e}`);
    return new Map();
  }
}

function saveStatusIndex() {
  try {
    const o = {};
    for (const [uid, m] of STATUS_INDEX) o[uid] = m;
    const tmp = STATUS_INDEX_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(o), 'utf8');
    fs.renameSync(tmp, STATUS_INDEX_PATH);
    statusDirty = false;
    statusSinceFlush = 0;
    statusLastFlush = Date.now();
  } catch (e) {
    console.log(`  [提示] 订单状态索引写入失败：${(e && e.message) || e}`);
  }
}

/* 落盘节流：太频繁写盘没意义，进程退出时还会再写一次 */
function flushStatusIndex(force) {
  if (!statusDirty) return;
  if (!force && statusSinceFlush < STATUS_FLUSH_EVERY && (Date.now() - statusLastFlush) < STATUS_FLUSH_MS) return;
  saveStatusIndex();
}

/* 状态读不出来的订单记成 ST_UNKNOWN（-1）：
   它既不在终态集合里，也不在在途集合里 —— 于是"是否可跳过"的判定会把它算作"状态还会变"，
   该会员下一轮必然重抓。宁可多发请求，也不能漏抓订单状态。 */
const ST_UNKNOWN = -1;

/* 从抓取结果里提取 { orderid: wstatus }。
   result.orders 里每项是 { orderid, sncode, summary, detail }：
   summary 可能被 optimize_jsonl 剥离过（变 undefined），而 detail.data.wstatus 一定有值，
   所以两个来源都要看。 */
function extractStatus(rows) {
  const out = {};
  for (const o of (rows || [])) {
    if (!o) continue;
    const id = String(o.orderid || (o.summary && o.summary.orderid) || '');
    if (!id || id === 'undefined') continue;
    const w = statusOf(o);   /* 平铺 / summary / detail.data 三种形态统一由 inflight.mjs 处理 */
    out[id] = (w != null) ? w : ST_UNKNOWN;
  }
  return out;
}

/* 会员这一轮的完整状态映射：优先用 searchwashorders 列表行（行内自带 wstatus，
   且包含详情抓取失败的订单，状态覆盖最全），再用详情里的 wstatus 兜底。 */
function memberStatusMap(result) {
  const map = orderStatusMap((result && result.rows) || []);
  const fromDetail = extractStatus((result && result.orders) || []);
  for (const k of Object.keys(fromDetail)) { if (map[k] == null) map[k] = fromDetail[k]; }
  const rows = (result && result.rows) || [];
  for (const r of rows) {
    const id = String(r && r.orderid != null ? r.orderid : '');
    if (!id || id === 'undefined') continue;
    if (map[id] == null) map[id] = ST_UNKNOWN;
  }
  return map;
}

/* 从 jsonl 里已存的某会员那一行回填状态基线。
   只认"完整"的那一行（complete !== false），否则行里的 orders 缺了抓失败的订单，
   回填出来的基线会漏订单，不能作为"可以跳过"的依据。状态读不全也返回 null。 */
function statusMapFromRow(row) {
  if (!row || row.complete === false) return null;
  const orders = Array.isArray(row.orders) ? row.orders : [];
  if (!orders.length) return null;
  const map = extractStatus(orders);
  for (const o of orders) {
    const id = String((o && o.orderid != null ? o.orderid : '') || '');
    if (!id || id === 'undefined') return null;
    if (map[id] == null || map[id] === ST_UNKNOWN) return null;
  }
  return map;
}

/* ---- 订单内容签名（写盘闸门用）----
   实现放在 inflight.mjs（与判定逻辑同处，便于离线自测）。
   .orders_results.jsonl 是只增不改的追加文件，一行约 145KB。修复后每轮会重抓
   约 850 个"还有在途订单"的会员，若无条件追加，每轮会给 jsonl 增加约 420MB。
   所以要用一个签名判断"内容是否真的变了"，没变就不写盘。 */
/* 状态映射 → inflight.mjs 认的 { order: { list: [...] } } 结构，复用它的"在途"定义 */
function statusList(map) {
  return Object.keys(map || {}).map((orderid) => ({ orderid, wstatus: Number(map[orderid]) }));
}
/* 基线里是否还有在途订单(210/310；320已配送算终态)：直接用 inflight.mjs 的判定，不自己另写一套 */
function statusHasInflight(map) {
  return hasInflightStatus(map);
}
/* 基线里在途订单的笔数（210/310 各算一笔；320已配送算终态，状态读不出来的 -1 不算） */
function statusInflightCount(map) {
  return statusList(map).filter((r) => isInflightStatus(Number(r.wstatus))).length;
}
/* 全部订单都是终态(330已自取/340已完成/101已取消) → 状态不会再变，可以安全跳过（0 请求）。
   空映射不算"全终态"（无从判断），要抓。 */
function statusAllFinal(map) {
  return isAllFinalStatus(map);
}

function acquireLock() {
  try {
    if (fs.existsSync(LOCK_PATH)) {
      const pid = parseInt(fs.readFileSync(LOCK_PATH, 'utf8').trim(), 10);
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = false; }
      if (alive) { console.error('[错误] 已有订单抓取任务在运行（PID ' + pid + '）。可在操作台点击"暂停"停止后重试。'); return false; }
    }
    fs.writeFileSync(LOCK_PATH, String(process.pid));
    return true;
  } catch (e) { console.error('[错误] 锁处理失败：' + (e && e.message)); return false; }
}
process.on('exit', function () {
  try { if (fs.existsSync(LOCK_PATH) && fs.readFileSync(LOCK_PATH, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCK_PATH); } catch (e) { /* ignore */ }
  try { flushStatusIndex(true); } catch (e) { /* ignore */ }
});

function memberSig(m) {
  const o = {};
  for (const k of Object.keys(m).sort()) {
    if (k === 'ip') continue;
    o[k] = m[k];
  }
  return createHash('md5').update(JSON.stringify(o)).digest('hex');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 重试/补抓专用等待：RETRY_SPEED>0 时把“秒”按“秒×RETRY_SPEED 毫秒”等待（=1 即 60 秒→60 毫秒），
   便于 QA 用 mock 快速验证重试时序；默认按真实秒等待，正式运行不受影响。
   只作用于重试退避与订单补抓等待，不改变统一限速器的请求间隔。 */
function retrySleep(seconds) {
  const ms = RETRY_SPEED > 0 ? seconds * RETRY_SPEED : seconds * 1000;
  return sleep(Math.max(0, ms));
}

async function waitLong(seconds, reason) {
  console.log(`      [提示] ${reason}；等待 ${seconds} 秒后自动继续...`);
  const step = 10;
  for (let waited = 0; waited < seconds; waited += step) {
    await retrySleep(Math.min(step, seconds - waited));
    const elapsed = waited + step;
    const remain = seconds - elapsed;
    if (remain > 0) console.log(`        ⏳ 剩余约 ${remain} 秒 ...`);
  }
  console.log(`        ✅ 等待结束，继续执行`);
}

/* 登录失效检测：true=仍有效，false=已失效。
   复用主循环既有的 localStorage code 判定口径；检测本身异常时保守视为有效，避免误停整个抓取。 */
async function isLoginAlive(cdp) {
  try {
    const ok = await cdp.evaluate('(function(){ try { return !!((localStorage.getItem("code")||"").length); } catch(e){ return true; } })()', 5000);
    return ok !== false;
  } catch (e) {
    return true;
  }
}

/* 对单个会员执行“首次尝试 + 最多 RETRY_MAX 次重试”：
   - 失败后按 60s → 120s → …（指数退避，封顶 FAIL_MAX_SEC）等待，再对【同一会员】重新抓取；
   - 每次重试前检测登录，失效则立即返回 loginExpired，由主循环 break 停止整个抓取；
   - 全部尝试都失败才返回 ok:false，交给主循环计入 failCount / 靠续传处理。
   返回 { ok, result, lastErr, loginExpired, attempts }。 */
async function fetchMemberWithRetry(cdp, m, rackMap, prevOrders, label) {
  let lastErr = null;
  const totalTry = Math.max(1, 1 + RETRY_MAX);
  for (let n = 0; n < totalTry; n++) {
    let result = null;
    try {
      result = await fetchMemberOrders(cdp, m, rackMap, prevOrders);
    } catch (e) {
      lastErr = e;
    }
    if (result) return { ok: true, result, lastErr: null, loginExpired: false, attempts: n + 1 };
    if (n + 1 < totalTry) {
      const retryNo = n + 1;
      const waitSec = backoffSeconds(retryNo, RETRY_BASE_SEC, FAIL_MAX_SEC);
      /* 兜底：避免错误消息里的“[错误]”字样被 orders_server.parseLine 误判为错误状态 */
      const errText = String((lastErr && lastErr.message) || '').replace(/\[错误\]/g, '(错误)');
      console.log(`  [重试] ${label} 第 ${retryNo}/${RETRY_MAX} 次重试，等待 ${waitSec} 秒后重新抓取（上次失败：${errText}）`);
      await waitLong(waitSec, `${label} 抓取失败，准备第 ${retryNo}/${RETRY_MAX} 次重试`);
      /* 等待期间登录可能失效：重试前再检测一次，失效就不再重试 */
      if (!(await isLoginAlive(cdp))) {
        console.log('  [重要] 登录状态已失效，停止重试（已抓数据均保留，重新登录后重跑可续传）。');
        return { ok: false, result: null, lastErr, loginExpired: true, attempts: n + 1 };
      }
    }
  }
  return { ok: false, result: null, lastErr, loginExpired: false, attempts: totalTry };
}

/* 追加写入 jsonl 并强制刷盘，确保 kill/断电等异常退出不丢已抓数据 */
function appendJsonlSync(filePath, content) {
  fs.appendFileSync(filePath, content, 'utf8');
  try { const fd = fs.openSync(filePath, 'r'); fs.fsyncSync(fd); fs.closeSync(fd); } catch (e) { /* fsync 失败不阻塞 */ }
}

/* 订单列表签名（含架号） */
function listSig(rows, rackMap) {
  const mini = rows.map((r) => [r.orderid, r.wstatus, r.trmb, r.ctime, (rackMap && rackMap.get(String(r.orderid))) || '', r.gtime, r.pctime]);
  return createHash('md5').update(JSON.stringify(mini)).digest('hex');
}

function stamp() { const d = new Date(), p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; }
function fmtYuan(cents) { const n = Number(cents); return isFinite(n) ? (n / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* ---------------- CDP ---------------- */
async function findTarget() {
  let list;
  try {
    const r = await fetch(CDP_BASE + '/json/list', { signal: AbortSignal.timeout(6000) });
    list = await r.json();
  } catch (e) {
    console.error('[错误] 无法连接洗衣管家调试端口(127.0.0.1:9222)，请确认软件正在运行且已登录。');
    process.exit(1);
  }
  const pages = (list || []).filter((t) => t.type === 'page' && typeof t.url === 'string');
  const app = pages.find((t) => t.url.startsWith('xy://') && t.url.includes('/main/')) || pages.find((t) => t.url.startsWith('xy://'));
  if (!app) { console.error('[错误] 未找到洗衣管家页面。'); process.exit(1); }
  return app;
}

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const onErr = (e) => reject(new Error('调试端口连接失败: ' + ((e && e.message) || e)));
      ws.addEventListener('open', () => { ws.removeEventListener('error', onErr); resolve(); });
      ws.addEventListener('error', onErr, { once: true });
      ws.addEventListener('message', (ev) => {
        let obj; try { obj = JSON.parse(ev.data); } catch (e) { return; }
        if (obj.id && this.pending.has(obj.id)) { const p = this.pending.get(obj.id); this.pending.delete(obj.id); p.resolve(obj); }
      });
    });
  }
  send(method, params = {}) {
    return new Promise((resolve) => { const id = ++this.id; this.pending.set(id, { resolve }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async evaluate(expression, timeoutMs = 30000) {
    let timer = null;
    try {
      const res = await Promise.race([
        this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('页面执行超时')), timeoutMs); }),
      ]);
      const r = res.result || {};
      if (r.exceptionDetails) throw new Error('页面脚本异常: ' + String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || '').slice(0, 200));
      const payload = r.result || {};
      return payload.value;
    } finally { if (timer) clearTimeout(timer); }
  }
  close() { try { this.ws && this.ws.close(); } catch (e) { /* ignore */ } }
}

/* ---------------- 页面内接口调用 ---------------- */
function callExpr(params, tmo) {
  return `new Promise(function(resolve){
    var root = document.querySelector('.app').__vue__;
    if (!root || !root.$request) { resolve('{"__err":"no-root"}'); return; }
    var t = setTimeout(function(){ resolve('{"__timeout":true}'); }, ${tmo});
    try { root.$request(${JSON.stringify(params)}, function(r){ clearTimeout(t); resolve(JSON.stringify({ ok: true, res: r })); }); }
    catch (e) { clearTimeout(t); resolve(JSON.stringify({ __throw: String(e) })); }
  })`;
}
async function callApi(cdp, params, tmo = 20000) {
  /* 统一入口限速：所有接口调用（searchwashorders / getorderdetail / getposcodenew）都在此排队 */
  await limiter.acquire();
  const raw = await cdp.evaluate(callExpr(params, tmo), tmo + 15000);
  if (typeof raw !== 'string') throw new Error('页面返回异常');
  const parsed = JSON.parse(raw);
  if (parsed.__timeout) throw new Error('请求超时（可能是网络或登录状态问题）');
  if (parsed.__throw) throw new Error('页面脚本异常: ' + parsed.__throw);
  if (parsed.__err) throw new Error(parsed.__err);
  const r = parsed.res;
  if (!r || r.ret !== 'succ') throw new Error('接口返回异常: ' + JSON.stringify(r).slice(0, 120));
  return r;
}

/* ---------------- 批量模式（抽样/全量） ---------------- */
function loadMembersFromExport() {
  const dir = path.join(ROOT, '导出结果');
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('会员导出_') && f.endsWith('.json')).sort();
  if (!files.length) throw new Error('未找到会员导出数据（会员导出_*.json），请先在工具里完成一次导出。');
  const j = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
  const keys = (j.fullHeaders || []).map((h) => { const m = /（([^（）]+)）\s*$/.exec(h); return m ? m[1] : h; });
  const list = [];
  for (const r of (j.fullRows || [])) {
    const o = {}; keys.forEach((k, i) => { o[k] = r[i]; });
    if (o.uid == null) continue;
    /* 与导出口径一致：默认纳入所有会员；如需仅抓取某一组别，设置 LAUNDRY_VIP_GROUP=XXX */
    if (!isTargetGroup(o)) continue;
    list.push(o);
  }
  return list;
}

/* 分页拉取订单列表（仅基础信息，不拉详情） */
async function fetchOrderList(cdp, m) {
  const uid = Number(m.uid);
  const size = 100;
  let start = 0, orders = [], total = null;
  for (;;) {
    const r = await callApi(cdp, { act: 'searchwashorders', uid, start, size, currentPage: Math.floor(start / size) + 1, currenQuantity: size });
    if (total === null) total = Number(r.total) || 0;
    const rows = r.data || [];
    orders = orders.concat(rows);
    if (orders.length >= total || rows.length < size) break;
    start += size;
    await sleep(350);
  }
  return orders;
}

/* 构造「只要订单信息、不要完整详情」的平铺行：
   直接把 searchwashorders 列表行摊到订单对象上（含 wstatus/ctime/trmb/sncode）。
   不能只存 {summary: row} —— optimize_jsonl.mjs 会剥离 summary，状态就丢了。
   平铺结构是该项目原有的「降级订单」形态（旧版本就有 2113 笔），查询页与
   statusOf()/computeContentSig() 都已支持，属于复用既有契约。 */
function summaryOrder(row) {
  const o = {};
  for (const k of Object.keys(row || {})) o[k] = row[k];
  if (o.detail !== undefined) delete o.detail;   /* 明确标记为「无完整详情」 */
  return o;
}

/* 对一批失败订单补抓一轮：成功则【原位替换】details 里对应的降级行，绝不追加，避免订单重复。
   failedPos 记录降级行在 details 中的位置；若记录位置已无效（理论上不会）则安全追加并补记位置。
   返回仍失败的订单数组；单笔失败不影响同批其它订单。 */
async function redoFailedOrders(cdp, rows, details, failedPos) {
  const still = [];
  for (const row of rows) {
    let ok = false;
    try {
      const r = await callApi(cdp, { act: 'getorderdetail', orderid: row.orderid }, 25000);
      const fresh = { orderid: row.orderid, sncode: row.sncode, summary: row, detail: r };
      const pos = failedPos.get(String(row.orderid));
      if (pos != null && pos < details.length) details[pos] = fresh;   /* 原位替换降级行，订单数不变 */
      else { failedPos.set(String(row.orderid), details.length); details.push(fresh); }
      ok = true;
    } catch (e) { /* 单笔超时/失败留到下一轮补抓，不阻塞同批其它订单 */ }
    if (!ok) still.push(row);
  }
  return still;
}

async function fetchMemberOrders(cdp, m, rackMap, prevOrders) {
  const orders = await fetchOrderList(cdp, m);
  /* 注入架号 */
  if (rackMap && rackMap.size) {
    for (const o of orders) { const pc = rackMap.get(String(o.orderid)) || o.poscode || ''; if (pc) o.poscode = pc; }
  }
  /* 上一轮已抓到的完整详情，按订单号索引：老订单沿用旧详情，绝不因本轮不抓而丢失衣物/照片 */
  const prevDetail = new Map();
  for (const o of (prevOrders || [])) {
    if (o && o.orderid != null && o.detail) prevDetail.set(String(o.orderid), o.detail);
  }
  /* 订单列表是新→旧排序（实测 300/300 会员均如此），前 N 笔即最近 N 笔 */
  const fullN = DETAIL_LIMIT > 0 ? Math.min(DETAIL_LIMIT, orders.length) : orders.length;
  const details = [];
  const failedRows = [];
  const failedPos = new Map();  /* 失败行在 details 里的位置，补抓成功后原位替换（不能追加，否则订单重复） */
  const uid = m.name || m.uid;
  const degradedOrder = (row) => {
    const old = prevDetail.get(String(row.orderid));
    return old ? Object.assign(summaryOrder(row), { detail: old }) : summaryOrder(row);
  };
  for (let i = 0; i < orders.length; i++) {
    const row = orders[i];
    if (i >= fullN) {
      /* 老订单：只留订单信息；若上一轮已有完整详情则原样沿用（按最新列表行刷新订单信息字段） */
      details.push(degradedOrder(row));
      continue;
    }
    let ok = false;
    try {
      const r = await callApi(cdp, { act: 'getorderdetail', orderid: row.orderid }, 25000);
      details.push({ orderid: row.orderid, sncode: row.sncode, summary: row, detail: r });
      ok = true;
    } catch (e) {
      /* 超时/失败不重试，先放降级行，下面统一补抓；补到就原位替换 */
      failedPos.set(String(row.orderid), details.length);
      details.push(degradedOrder(row));
    }
    if (!ok) failedRows.push(row);
    /* 相邻订单详情的间隔由统一限速器（limiter，最小间隔 + 抖动）保证，此处不再单独 sleep */
  }
  /* 失败的订单：暂停后统一补抓；补抓一轮仍失败的，再等一个退避周期补抓一次（仍失败才降级） */
  if (failedRows.length) {
    const redoWait = Math.min(FAIL_MAX_SEC, Math.max(FAIL_BASE_SEC, failedRows.length * 10));
    console.log(`  ${uid}：${failedRows.length} 笔订单取数失败，暂停 ${redoWait} 秒后统一补抓...`);
    await retrySleep(redoWait);
    let still = await redoFailedOrders(cdp, failedRows, details, failedPos);
    /* 第二轮补抓仍失败的订单：等待 120 秒（base×2）后再补抓一次；登录已失效则直接降级，不再空等 */
    if (still.length) {
      if (!(await isLoginAlive(cdp))) {
        console.log(`  ${uid}：登录状态已失效，跳过订单补抓重试（后续运行会自动补抓）`);
      } else {
        const redoRetryWait = backoffSeconds(2, RETRY_BASE_SEC, FAIL_MAX_SEC);
        console.log(`  [重试] ${uid}：仍有 ${still.length} 笔订单补抓失败，等待 ${redoRetryWait} 秒后再补抓一次`);
        await retrySleep(redoRetryWait);
        still = await redoFailedOrders(cdp, still, details, failedPos);
      }
    }
    if (still.length) console.log(`  ${uid}：仍有 ${still.length} 笔订单失败（已跳过，后续运行会自动补抓）`);
    return { orders: details, rows: orders, failedOrders: still.length, complete: still.length === 0, listSig: listSig(orders, rackMap) };
  }
  return { orders: details, rows: orders, failedOrders: 0, complete: true, listSig: listSig(orders, rackMap) };
}

/* 流式逐行读取订单主库 jsonl，按 uid 保留最后一行。
   背景：.orders_results.jsonl 已涨到 577MB，一处 readFileSync(path,'utf8') 会一次性构造
   超过 V8 单字符串上限（0x1fffffe8 字符）的字符串而崩溃；改为 readline 逐行读取，
   内存只驻留单行文本 + 结果 Map，不再构造整文件字符串。
   语义与原实现完全一致：空行跳过、JSON.parse 失败行忽略、o.uid != null 时以 String(o.uid)
   为 key，Map.set 覆盖保证每个 uid 只保留最后一行（顺序无关）。
   函数声明提升，runBatch 在 main() 运行时可直接调用。 */
async function readJsonlLastByUid(jsonlPath) {
  const byUid = new Map();
  const rl = readline.createInterface({
    input: fs.createReadStream(jsonlPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const ln of rl) {
    if (!ln) continue;
    try {
      const o = JSON.parse(ln);
      if (o && o.uid != null) byUid.set(String(o.uid), o);
    } catch (e) { /* ignore：与原一次性读取逻辑一致，坏行直接跳过 */ }
  }
  return byUid;
}

async function runBatch(cdp, sample) {
  const members = loadMembersFromExport().filter((m) => Number(m.onum) > 0);
  const stride = Math.max(1, Math.floor(members.length / sample));
  const picked = [];
  for (let i = 0; i < members.length && picked.length < sample; i += stride) picked.push(members[i]);

  const jsonlPath = path.join(OUT_DIR, '.orders_results.jsonl');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const doneUids = new Set();
  const sigMap = new Map();
  const lastRowMap = new Map();
  const incompleteUids = new Set();
  if (fs.existsSync(jsonlPath)) {
    const age = Date.now() - fs.statSync(jsonlPath).mtimeMs;
    if (age > 7 * 24 * 3600 * 1000) fs.unlinkSync(jsonlPath);
    else {
      const lastByUid = await readJsonlLastByUid(jsonlPath);
      for (const [u, o] of lastByUid) {
        doneUids.add(u);
        lastRowMap.set(u, o);
        if (o.sig) sigMap.set(u, o.sig);
        if (o.complete === false) incompleteUids.add(u);
      }
    }
  }
  // 恢复架号索引
  let rackMap = new Map();
  try {
    const posResult = await callApi(cdp, { act: 'getposcodenew' }, 25000);
    if (posResult && posResult.data) {
      for (const item of posResult.data) {
        if (item && item.orderid) rackMap.set(String(item.orderid), item.poscode || '');
      }
    }
    console.log(`      架号索引：已加载 ${rackMap.size} 条`);
  } catch (e) {
    console.log(`      架号索引加载失败：${e.message}（不影响抓取）`);
  }

  /* ---- 轻量订单状态索引：读文件 + 用 jsonl 里已有的数据回填基线 ----
     .orders_results.jsonl 有 474MB，每轮扫描它来判断"订单状态有没有变"代价太大，
     所以单独维护一个小索引（.order_status_index.json，uid → { orderid: wstatus }）。

     首次启用索引文件时，这里用 jsonl 里已抓到的订单状态回填基线，
     避免"第一次跑就把所有会员重抓一遍"。
     jsonl 记的是每个会员最后一轮的结果（按 uid 去重取最新），比索引文件更贴近当前，
     所以以 jsonl 为准；jsonl 里读不出完整状态的行不建基线（该会员会被重抓）。 */
  for (const [uid, m] of loadStatusIndex()) STATUS_INDEX.set(uid, m);
  let seeded = 0, seedSkip = 0;
  for (const [uid, row] of lastRowMap) {
    const st = statusMapFromRow(row);
    if (!st) { seedSkip++; continue; }
    STATUS_INDEX.set(uid, st);
    seeded++;
  }
  if (seeded || seedSkip) console.log(`      订单状态基线：${STATUS_INDEX.size} 人可用（jsonl 回填 ${seeded} 人，${seedSkip} 人状态不全将重抓）`);

/* 增量比对：memberSig 判断会员列表字段变化，订单状态基线判断订单状态是否还在流转。
   注意 memberSig 的 62 个字段里【没有订单状态】，所以只看 memberSig 会漏抓
   「210门店已分拣 → 310已上架」这类状态流转（这正是本次要修的 Bug）。

   状态基线的判定口径（比 inflight.mjs 的 210/310 更保守、更安全）：
     - 全部订单都落在终态(320已配送/330已自取/340已完成/101已取消) → 状态不会再变 → 0 请求跳过
     - 只要还有任意一笔订单不在终态（含 200待收衣/210/220清洗中/300待上架/310）→ 必须重抓
   用"全终态"而不是"非在途"作为跳过条件，是为了不漏掉 200/220/300 这些同样会流转的状态。 */
  const todo = [];
  let skipN = 0, newN = 0, chgN = 0, redoN = 0, pendN = 0, inflightN = 0, noIdxN = 0;
  let inflightOrders = 0; /* 待刷新的在途订单笔数（210/310；320已配送算终态） */
  for (const m of picked) {
    const u = String(m.uid);
    if (doneUids.has(u) && incompleteUids.has(u)) { redoN++; todo.push(m); continue; }
    if (!doneUids.has(u)) { newN++; todo.push(m); continue; }
    if (sigMap.get(u) !== memberSig(m)) { chgN++; todo.push(m); continue; }
    /* 会员字段没变：再看订单状态基线（本地判定，不发请求） */
    const st = STATUS_INDEX.get(u);
    if (!st) { noIdxN++; todo.push(m); continue; }                  /* 没有状态基线 → 抓一次建立基线 */
    if (!statusAllFinal(st)) {                                     /* 还有非终态订单 → 必须重抓 */
      pendN++;
      const inf = statusInflightCount(st);
      /* inflight.mjs 的在途口径(210/310)命中 → 属于"在途"，订单随时会流转（320已终态） */
      if (inf || statusHasInflight(st)) { inflightN++; inflightOrders += inf; }
      todo.push(m); continue;
    }
    /* 订单全是终态，状态不会再变 → 安全跳过，0 请求 */
    skipN++;
  }
  const mode = picked.length >= members.length ? '全量' : '抽样';
  console.log(`  ${mode} ${picked.length} 人（含订单会员共 ${members.length} 人）；数据比对：订单已终态跳过 ${skipN} 人（0 请求），需抓取 ${todo.length} 人（新增 ${newN}、内容有变化 ${chgN}、订单状态待刷新 ${pendN}[其中在途 ${inflightN} 人 / ${inflightOrders} 笔]、无状态基线 ${noIdxN}、补抓失败 ${redoN}）`);
  /* 请求数估算：每个需抓取的会员 = 1 次 searchwashorders + min(N, DETAIL_LIMIT) 次详情。
     跳过的会员 0 请求。基线里能查到订单数的用基线估算，查不到的（新会员）不计入。 */
  let estOrders = 0, estKnown = 0;
  for (const m of todo) {
    const st = STATUS_INDEX.get(String(m.uid));
    if (!st) continue;
    const n = Object.keys(st).length;
    if (!n) continue;
    estOrders += DETAIL_LIMIT > 0 ? Math.min(n, DETAIL_LIMIT) : n;
    estKnown++;
  }
  if (estKnown) {
    const estReq = todo.length + estOrders;
    console.log(`  详情范围：每个会员只抓最近 ${DETAIL_LIMIT || '全部'} 笔订单的完整详情，更早的订单只保留订单信息${DETAIL_LIMIT > 0 ? '（状态仍全量更新）' : ''}`);
    console.log(`  请求数估算：约 ${estReq} 次（searchwashorders ${todo.length} + getorderdetail 约 ${estOrders}；${estKnown} 人按基线订单数估算，其余为新会员无法预估）；跳过的 ${skipN} 人 0 请求`);
  }
  console.log('');  console.log('');

  console.log(`  限速设置：最小间隔 ${MIN_INTERVAL_MS}ms + 抖动 0~${JITTER_MS}ms（全程不停顿，仅按请求限速${REST_EVERY > 0 ? `；每 ${REST_EVERY} 人长休息 ${REST_BASE_SEC}s` : ''}）`);
  console.log(`  初始状态：${limiter.usage()}`);
  const t0 = Date.now();
  let okCount = 0, failCount = 0, orderTotal = 0, consecutiveFail = 0, doneSinceRest = 0;
  let restSec = REST_BASE_SEC; /* 长休息时长，连续失败时指数退避，成功后回落 */
  let stChangedN = 0, stSameN = 0; /* 订单状态：有变化 / 未变（仅统计本轮抓过的会员） */
  let writtenN = 0, skippedSameN = 0; /* 写盘闸门：内容变了才写 / 内容未变跳过写 */
  for (let i = 0; i < todo.length; i++) {
    const m = todo[i];
    const uid = String(m.uid);
    /* 每个会员开抓前检测登录：失效立即停止整个抓取（已抓数据保留，可续传） */
    if (!(await isLoginAlive(cdp))) {
      console.log('  [重要] 登录状态已失效，停止（已抓数据均保留，重新登录后重跑可续传）。');
      break;
    }
    const mStart = Date.now();
    /* 带上上一轮的订单：老订单沿用已抓到的详情，避免只抓最近 N 单时丢失衣物/照片。
       提前取出供下面写盘闸门复用（同一轮同一 uid 只抓一次）。 */
    const prevRow = lastRowMap.get(uid);
    /* 失败后等待重试：60s → 120s，对同一会员重新抓取；重试期间同样检测登录，失效即停。
       只有经过完整重试仍失败，才计入 failCount / consecutiveFail（靠续传处理）。 */
    const attempt = await fetchMemberWithRetry(cdp, m, rackMap, prevRow && prevRow.orders, m.name || uid);
    if (attempt.loginExpired) break;   /* 重试期间登录失效：立即停止整个抓取 */
    const result = attempt.result;
    const lastErr = attempt.lastErr;
    if (!result) {
      failCount++; consecutiveFail++;
      /* 连续失败：抬高长休息时长（指数退避），避免在已触发风控时继续加压 */
      restSec = Math.min(REST_MAX_SEC, backoffSeconds(consecutiveFail, REST_BASE_SEC, REST_MAX_SEC));
      console.log(`  [${i + 1}/${todo.length}] ${m.name || uid} 抓取失败（已重试 ${RETRY_MAX} 次）：${String((lastErr && lastErr.message) || '').replace(/\[错误\]/g, '(错误)')}`);
      if (consecutiveFail >= 4) { console.log('  连续失败过多，提前停止（稍后重跑可续传）。'); break; }
      continue;
    }
    consecutiveFail = 0; restSec = REST_BASE_SEC; okCount++; orderTotal += result.orders.length;
    const mSec = Math.round((Date.now() - mStart) / 1000);
    const lsig = (result.listSig != null) ? result.listSig : '';

    /* ---- 写盘闸门：内容真的变了才追加一行 ----
       .orders_results.jsonl 是只增不改的追加文件，一行约 145KB。
       修复后每轮会重抓约 850 个"还有在途订单"的会员，如果无条件追加，
       每轮就会给 jsonl 增加约 420MB（实测），几天就把磁盘撑爆。
       所以这里用【订单内容签名】判断：与上一轮存的内容一致 → 不写盘。
       签名由"上一轮已存的那一行"现算得出，所以升级后的第一轮就立即生效。 */
    const contentSig = computeContentSig(result.orders, result.orders.length, memberSig(m));
    const prevSig = prevRow ? computeContentSig(prevRow.orders, prevRow.orderCount, prevRow.sig) : null;
    const contentChanged = !prevSig || prevSig !== contentSig;

    if (contentChanged) {
      appendJsonlSync(jsonlPath, JSON.stringify({ uid: m.uid, name: m.name || '', phone: m.phone || '', sig: memberSig(m), listSig: lsig, contentSig, fetchedAt: new Date().toISOString(), orderCount: result.orders.length, failedOrders: result.failedOrders, complete: result.complete, orders: result.orders }) + '\n');
      /* 同一轮里同一 uid 只会抓一次，但保险起见同步更新 lastRowMap，
         让"上一轮内容"的参照始终是最新落盘的那一行 */
      lastRowMap.set(uid, { uid: m.uid, name: m.name || '', phone: m.phone || '', sig: memberSig(m), listSig: lsig, contentSig, fetchedAt: new Date().toISOString(), orderCount: result.orders.length, failedOrders: result.failedOrders, complete: result.complete, orders: result.orders });
      writtenN++;
    } else {
      skippedSameN++;
    }

    /* 更新订单状态基线：与上一轮的状态映射对比，统计"有变化/未变"，
       并把新状态并入内存索引（节流落盘）。
       注意：即使状态没变也要更新索引 —— 基线要反映服务端最新的状态值，
       否则下一轮会一直按旧状态判断，把已经变终态的订单当成还在途。 */
    const newStatus = memberStatusMap(result);
    const oldStatus = STATUS_INDEX.get(uid);
    if (oldStatus) {
      if (statusMapEqual(oldStatus, newStatus)) stSameN++;
      else stChangedN++;
    }
    STATUS_INDEX.set(uid, newStatus);
    statusDirty = true;
    statusSinceFlush++;
    flushStatusIndex(false);

    const stNote = oldStatus ? (statusMapEqual(oldStatus, newStatus) ? '状态未变' : '状态有变化') : '';
    console.log(`  [${i + 1}/${todo.length}] ${m.name || uid}：${result.orders.length} 单抓取完成（${mSec}s${mSec > 90 ? '，较慢' : ''}${stNote ? '，' + stNote : ''}${contentChanged ? '' : '，内容未变未写盘'}）`);
    await sleep(400);
    doneSinceRest++;
    if (REST_EVERY > 0 && doneSinceRest >= REST_EVERY && i < todo.length - 1) {
      doneSinceRest = 0;
      await waitLong(restSec, `已连续抓取 ${REST_EVERY} 人，休息 ${restSec} 秒后继续（${limiter.usage()}）`);
    }
  }

  const byUid = fs.existsSync(jsonlPath) ? await readJsonlLastByUid(jsonlPath) : new Map();
  const all = Array.from(byUid.values());
  const ts = stamp();
  const label = picked.length >= members.length ? '全量' : `抽样${sample}`;
  const outPath = path.join(OUT_DIR, `会员订单_${label}_${ts}.json`);
  const totalOrders = all.reduce((a, x) => a + (x.orders ? x.orders.length : 0), 0);
  fs.writeFileSync(outPath, JSON.stringify({ tool: '洗衣管家订单抓取(批量)', fetchedAt: new Date().toISOString(), memberCount: all.length, orderCount: totalOrders, members: all }), 'utf8');

  const elapsed = (Date.now() - t0) / 1000;
  /* 收尾：把订单状态索引完整落盘（下次增量比对的依据） */
  flushStatusIndex(true);
  console.log('');
  console.log(`  本次成功 ${okCount} 人 / 失败 ${failCount} 人；累计已抓 ${all.length} 人、${totalOrders} 单`);
  console.log(`  订单状态：状态有变化 ${stChangedN} 人、状态未变 ${stSameN} 人（仅统计本轮抓过的会员）；状态索引 ${STATUS_INDEX.size} 人已落盘`);
  console.log(`  写盘闸门：内容有变化写盘 ${writtenN} 人、内容未变跳过写盘 ${skippedSameN} 人（jsonl 只增不改，跳过可避免每轮暴涨数百 MB）`);
  console.log(`  本次耗时 ${Math.round(elapsed)} 秒；合并文件：${outPath}`);
  const remaining = members.length - all.length;
  if (okCount > 0 && remaining > 0) {
    const per = elapsed / okCount;
    console.log(`  按本次速率估算：剩余 ${remaining} 人约需 ${Math.round(remaining * per / 60)} 分钟`);
  }
}

/* ---------------- 主流程 ---------------- */
async function main() {
  console.log('==================================================');
  console.log('   洗衣管家 · 会员订单数据抓取');
  console.log('==================================================');
  if (!acquireLock()) { setTimeout(() => process.exit(1), 200); return; }
  if (UID) console.log('会员ID:', UID); else console.log(SAMPLE >= 1000000 ? '模式：全量抓取（全部有订单的会员）' : `抽样数量: ${SAMPLE}`);

  const target = await findTarget();
  const cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.connect();

  const envRaw = await cdp.evaluate(`(function(){ var u = {}; try { u = JSON.parse(localStorage.getItem('user')||'{}'); } catch(e){} return JSON.stringify({ uid: u.uid||0, href: location.href }); })()`, 10000);
  const env = JSON.parse(envRaw);
  if (!env.uid || /#\/(login|loginucc)/.test(env.href)) { console.error('[错误] 洗衣管家当前未登录，请先登录后再试。'); process.exit(1); }

  if (!UID) {
    await runBatch(cdp, SAMPLE);
    cdp.close();
    setTimeout(() => process.exit(0), 300);
    return;
  }

  /* 单会员模式 */
  const size = 100;
  let start = 0, orders = [], total = null;
  for (;;) {
    const r = await callApi(cdp, { act: 'searchwashorders', uid: Number(UID), start, size, currentPage: Math.floor(start / size) + 1, currenQuantity: size });
    if (total === null) total = Number(r.total) || 0;
    const rows = r.data || [];
    orders = orders.concat(rows);
    console.log(`  订单列表：已获取 ${orders.length} / ${total}`);
    if (orders.length >= total || rows.length < size) break;
    start += size;
    await sleep(400);
  }
  if (!orders.length) { console.log('  该会员没有订单。'); cdp.close(); setTimeout(() => process.exit(0), 200); return; }

  const anyRow = orders[0] || {};
  const member = { uid: Number(UID), name: anyRow.name || '', phone: anyRow.phone || '' };

  /* 2) 逐单详情：同样只抓最近 N 笔，更早的订单只留订单信息 */
  const singleFullN = DETAIL_LIMIT > 0 ? Math.min(DETAIL_LIMIT, orders.length) : orders.length;
  console.log(`  共 ${orders.length} 笔订单；正在抓取最近 ${singleFullN} 笔的完整详情${orders.length > singleFullN ? `（更早 ${orders.length - singleFullN} 笔只保留订单信息）` : ''} ...`);
  const detailMap = new Map();
  let failCount = 0;
  for (let i = 0; i < singleFullN; i++) {
    const row = orders[i];
    const oid = row.orderid;
    let ok = false;
    for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
      try {
        const r = await callApi(cdp, { act: 'getorderdetail', orderid: oid }, 25000);
        detailMap.set(String(oid), r);
        ok = true;
        const gN = (r.detail || []).length;
        const pN = Object.keys(r.imgarr || {}).length;
        console.log(`    订单 ${row.sncode} 抓取成功（衣物 ${gN} 件，照片组 ${pN}）`);
      } catch (e) {
        console.log(`    订单 ${row.sncode} 第 ${attempt} 次失败：${e.message}`);
        if (attempt < 3) await sleep(2000 * attempt);
      }
    }
    if (!ok) failCount++;
    await sleep(350);
  }

  /* 3) 保存 JSON */
  const ts = stamp();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const payload = {
    tool: '洗衣管家订单抓取',
    fetchedAt: new Date().toISOString(),
    member,
    orderCount: orders.length,
    fetchedCount: detailMap.size,
    failCount,
    /* 最近 N 笔带完整详情（{summary,detail}）；更早的订单只平铺订单信息（含 wstatus），
       避免 optimize_jsonl 剥离 summary 后丢状态，也避免与查询页的降级订单契约不一致。 */
    orders: orders.map((row, i) => {
      const d = detailMap.get(String(row.orderid));
      if (d) return { orderid: row.orderid, sncode: row.sncode, summary: row, detail: d };
      return i < singleFullN ? { orderid: row.orderid, sncode: row.sncode, summary: row, detail: null } : summaryOrder(row);
    }),
  };
  const jsonPath = path.join(OUT_DIR, `订单_${member.name || member.uid}_${UID}_${ts}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(payload), 'utf8');
  console.log('');
  console.log('  数据文件：', jsonPath);

  /* 4) HTML 预览 */
  if (MAKE_HTML) {
    const htmlPath = path.join(OUT_DIR, `订单预览_${member.name || member.uid}_${UID}_${ts}.html`);
    fs.writeFileSync(htmlPath, buildHtml(payload, path.basename(jsonPath)), 'utf8');
    console.log('  预览页面：', htmlPath);
  }
  console.log('');
  console.log('完成。');

  cdp.close();
  setTimeout(() => process.exit(0), 300);
}

/* ---------------- HTML 预览页（含衣物/照片/支付详情） ---------------- */
function buildHtml(p, jsonName) {
  const orders = p.orders;
  let totalRmb = 0, totalCloth = 0, totalPhotos = 0;
  const sections = [];
  for (const o of orders) {
    const d = (o.detail && o.detail.data) || {};
    const garments = (o.detail && o.detail.detail) || [];
    const imgarr = (o.detail && o.detail.imgarr) || {};
    const plist = (o.detail && o.detail.plist) || {};
    totalRmb += Number(d.trmb) || 0;
    totalCloth += garments.length;

    // 衣物表
    let gtable = '';
    if (garments.length) {
      const rows = garments.map((g) => `<tr><td>${esc(g.clothname || '—')}</td><td>${esc(g.barcode || '—')}</td><td class="num">¥${fmtYuan(g.trmb)}</td><td class="num">¥${fmtYuan(g.cutrmb)}</td></tr>`).join('');
      gtable = `<table><thead><tr><th>衣物</th><th>条码</th><th class="num">洗涤价</th><th class="num">实收</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
    // 照片（按衣物 join）
    const usedKeys = new Set();
    const figs = [];
    for (const g of garments) {
      const key = String(g.washid);
      const imgs = imgarr[key] || [];
      usedKeys.add(key);
      for (const im of imgs) {
        totalPhotos++;
        figs.push(`<figure><a href="${esc(im.url || im.vurl || im.iurl)}" target="_blank"><img loading="lazy" src="${esc(im.iurl || im.url)}" alt="${esc(g.clothname || '')}"></a><figcaption>${esc(g.clothname || '')}</figcaption></figure>`);
      }
    }
    for (const k of Object.keys(imgarr)) {
      if (usedKeys.has(k)) continue;
      for (const im of (imgarr[k] || [])) {
        totalPhotos++;
        figs.push(`<figure><a href="${esc(im.url || im.vurl || im.iurl)}" target="_blank"><img loading="lazy" src="${esc(im.iurl || im.url)}" alt="订单照片"></a><figcaption>其他照片</figcaption></figure>`);
      }
    }
    const photos = figs.length ? `<div class="photos">${figs.join('')}</div>` : '';
    // 支付
    const pays = [];
    for (const k of Object.keys(plist)) {
      for (const item of (plist[k] || [])) pays.push(`${esc(item.name || ('类型' + item.ptype))} ¥${fmtYuan(item.rmb)}${item.time ? '（' + esc(item.time) + '）' : ''}`);
    }
    if (!pays.length && d.bbalance != null && d.ebalance != null && Number(d.bbalance) > Number(d.ebalance)) {
      const diff = Number(d.bbalance) - Number(d.ebalance);
      pays.push(`余额支付 ¥${fmtYuan(diff)}（账户余额 ${fmtYuan(d.bbalance)} → ${fmtYuan(d.ebalance)}）`);
    }
    const payLine = pays.length ? `<div class="pays">支付：${pays.join('；')}</div>` : '';

    const st = d.wstatus_name || ('状态码 ' + (d.wstatus != null ? d.wstatus : '—'));
    sections.push(`<section class="order">
  <div class="o-head">
    <span class="o-sn">单号 ${esc(o.sncode)}<small>订单ID ${esc(o.orderid)}</small></span>
    <span class="o-status">${esc(st)}</span>
    <span class="o-amt">¥${fmtYuan(d.trmb)}</span>
    <span class="o-time">${esc(d.ctime || '')}</span>
  </div>
  ${gtable}
  ${photos}
  ${payLine}
</section>`);
  }

  const css = `
  :root { --ink:#1c2430; --sub:#5b6675; --line:#e2e6ee; --accent:#2b54a8; }
  * { box-sizing:border-box; }
  body { margin:0; background:#f6f7f9; color:var(--ink); font:14px/1.75 "Microsoft YaHei","微软雅黑",sans-serif; }
  .page { max-width:920px; margin:0 auto; padding:36px 22px 70px; }
  h1 { font-size:22px; margin:0 0 6px; letter-spacing:.4px; }
  .meta { color:var(--sub); font-size:13px; }
  .stats { margin:18px 0 4px; padding:12px 0; border-top:1px solid var(--line); border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:6px 30px; font-size:13.5px; }
  .stats b { color:var(--accent); font-variant-numeric:tabular-nums; font-weight:700; }
  .order { padding:18px 0 20px; border-bottom:1px solid var(--line); }
  .o-head { display:flex; flex-wrap:wrap; gap:8px 16px; align-items:baseline; }
  .o-sn { font-weight:700; font-variant-numeric:tabular-nums; }
  .o-sn small { color:var(--sub); font-weight:400; margin-left:8px; font-size:12px; }
  .o-status { font-size:12.5px; border:1px solid var(--line); padding:1px 8px; border-radius:3px; color:var(--sub); }
  .o-amt { color:var(--accent); font-weight:700; font-variant-numeric:tabular-nums; margin-left:auto; }
  .o-time { color:var(--sub); font-size:12.5px; font-variant-numeric:tabular-nums; }
  table { border-collapse:collapse; width:100%; margin:10px 0 2px; font-size:13px; }
  th { text-align:left; color:var(--sub); font-weight:600; border-bottom:1px solid var(--line); padding:5px 8px 5px 0; }
  td { border-bottom:1px solid #eef1f5; padding:5px 8px 5px 0; font-variant-numeric:tabular-nums; }
  th.num, td.num { text-align:right; padding-right:0; }
  .photos { display:flex; flex-wrap:wrap; gap:10px; margin:10px 0 2px; }
  figure { margin:0; }
  figure img { width:110px; height:110px; object-fit:cover; border:1px solid var(--line); border-radius:3px; background:#eceff3; display:block; }
  figcaption { font-size:11.5px; color:var(--sub); margin-top:3px; max-width:110px; }
  .pays { font-size:12.5px; color:var(--sub); margin-top:6px; }
  .note { margin-top:26px; font-size:12.5px; color:var(--sub); border-top:1px solid var(--line); padding-top:12px; }
  a { color:var(--accent); text-decoration:none; } a:hover { text-decoration:underline; }
  @media (max-width:520px){ figure img { width:86px; height:86px; } .o-amt { margin-left:0; } }`;

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>会员订单数据 · 预览</title><style>${css}</style></head>
<body><div class="page">
<header>
  <h1>会员订单数据 · 预览</h1>
  <div class="meta">${esc(p.member.name || '（未登记姓名）')} ｜ ${esc(p.member.phone)} ｜ 会员ID ${esc(p.member.uid)} ｜ 抓取时间 ${esc(new Date(p.fetchedAt).toLocaleString('zh-CN'))}</div>
</header>
<div class="stats">
  <span>订单 <b>${orders.length}</b> 笔</span>
  <span>合计消费 <b>¥${fmtYuan(totalRmb)}</b></span>
  <span>衣物 <b>${totalCloth}</b> 件</span>
  <span>照片 <b>${totalPhotos}</b> 张</span>
  <span>抓取成功 <b>${p.fetchedCount}</b> / ${p.orderCount}</span>
</div>
${sections.join('\n')}
<div class="note">
  数据来自洗衣管家只读抓取，含每笔订单的衣物明细与照片链接（照片存于云端，需联网查看；点击缩略图可看原图）。<br>
  完整原始数据：同目录下的 <a href="./${esc(jsonName)}">${esc(jsonName)}</a>
</div>
</div></body></html>`;
}

main().catch((e) => { console.error('[错误]', (e && e.message) || e); process.exit(1); });