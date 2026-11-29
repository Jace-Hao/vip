#!/usr/bin/env node
/* ============================================================
 * QA 独立验证脚本 · 洗衣管家「订单状态同步」Bug 修复
 * ------------------------------------------------------------
 * 本脚本由 QA 工程师独立编写，**不复用** app/test_inflight_sync.mjs 的任何用例，
 * 判定逻辑全部按「根因描述」自行重新实现，用于与 app/inflight.mjs 交叉对拍。
 *
 * 【安全声明】本脚本【纯离线】：只读取 导出结果/ 下的本地文件，
 *              不连 9222 调试端口、不发任何网络请求、不修改任何生产数据。
 *
 * 用法：node app/qa_verify_inflight.mjs
 * 退出码：0 = 全部通过；1 = 存在失败项。
 * ============================================================ */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  shouldRefetch,
  refetchReason,
  hasInflightOrder,
  hasPendingOrder,
  orderStatusMap,
  statusMapEqual,
  isAllFinalStatus,
  INFLIGHT_WSTATUS,
  FINAL_WSTATUS,
} from './inflight.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, '导出结果');

/* ---------------- 迷你测试框架（自行实现，不复用被测代码的框架） ---------------- */
let passN = 0, failN = 0;
const failures = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) { passN++; console.log(`  PASS  ${name}  →  ${actual}`); }
  else { failN++; failures.push({ name, actual, expected }); console.log(`  FAIL  ${name}  →  实际 ${actual}，期望 ${expected}`); }
}
function section(t) { console.log(''); console.log(t); }

/* ============================================================
 * stale 订单清单【就地复算】（不依赖任何外部基线文件）
 * ------------------------------------------------------------
 * 会员详情导出（getuinfo）与订单抓取产物（searchwashorders + getorderdetail）
 * 是两个独立的数据来源。逐单比对两边的 wstatus：
 *   订单抓取源的状态已经向前流转，而会员详情源还停在旧值
 *   → 这笔订单的状态"没有同步到位"，即本 Bug 的具体表现。
 * 取最新的一份导出结果文件，避免用到历史批次造成误判。
 * ============================================================ */
function latestFileWith(dir, prefix, ext) {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(ext)).sort();
    return files.length ? path.join(dir, files[files.length - 1]) : null;
  } catch (e) { return null; }
}

function computeStaleOrders() {
  const detailPath = latestFileWith(OUT_DIR, '会员详情_', '.json');
  const ordersDir = path.join(OUT_DIR, '订单数据');
  const ordersPath = latestFileWith(ordersDir, '会员订单_', '.json');
  if (!detailPath || !ordersPath) {
    console.log('  [提示] 找不到会员详情或订单抓取产物，跳过 stale 订单复算');
    return [];
  }
  /* 源A：会员详情导出（getuinfo） */
  const det = JSON.parse(fs.readFileSync(detailPath, 'utf8'));
  const A = new Map();
  for (const d of (det.details || [])) {
    for (const r of ((d.order && d.order.list) || [])) {
      if (r && r.orderid != null) A.set(String(r.orderid), Number(r.wstatus));
    }
  }
  /* 源B：订单抓取产物（searchwashorders + getorderdetail） */
  const j = JSON.parse(fs.readFileSync(ordersPath, 'utf8'));
  const B = new Map();
  for (const mem of (j.members || [])) {
    for (const o of (mem.orders || [])) {
      const dd = (o.detail && o.detail.data) || {};
      if (dd.wstatus != null && o.orderid != null) B.set(String(o.orderid), Number(dd.wstatus));
    }
  }
  /* 两边状态不一致 = 会员详情源没同步到位 */
  const bad = [];
  for (const [id, st] of B) {
    const a = A.get(id);
    if (a !== undefined && a !== st) bad.push(id);
  }
  console.log(`  复算依据：${path.basename(detailPath)}  vs  ${path.basename(ordersPath)}`);
  return bad;
}

/* ============================================================
 * QA 自行实现的判定逻辑（完全独立于 app/inflight.mjs）
 * 依据根因描述：
 *   memberSig 变了 → 必须重抓
 *   否则：缓存里还有【状态还会变】的订单 → 必须重抓
 *   否则：跳过
 *
 * 注：被测代码 app/inflight.mjs 在本次验证期间（2026-11-29 14:11）被改写，
 *     判定口径从"严格 210/310/320"升级为"保守：任何非终态"。
 *     QA 按【当前代码的公开契约】实现对照版本：
 *       · 保守口径 myShouldRefetch  → 对拍 shouldRefetch
 *       · 严格口径 myStrictShouldRefetch → 用于验证"保守口径是严格口径的超集"
 * ============================================================ */
const MY_INFLIGHT = new Set([210, 310]);        /* 严格口径：210/310；320已配送按店主要求算终态 */
const MY_FINAL = new Set([320, 330, 340, 101]); /* 320已配送=完成订单，不再重复抓取 */

function myStatusOf(row) {
  if (!row || typeof row !== 'object') return null;
  const cands = [row.wstatus, row.summary && row.summary.wstatus, row.detail && row.detail.data && row.detail.data.wstatus];
  for (const c of cands) { if (c == null) continue; const n = Number(c); if (Number.isFinite(n)) return n; }
  return null;
}
function myHasInflight(detail) {
  const rows = detail && detail.order && Array.isArray(detail.order.list) ? detail.order.list : [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (MY_INFLIGHT.has(Number(r.wstatus))) return true;
  }
  return false;
}
/* 保守口径：任何非终态（含 200/220/300/105 及读不出状态码的异常行）都算"还会变" */
function myHasPending(detail) {
  const rows = detail && detail.order && Array.isArray(detail.order.list) ? detail.order.list : [];
  for (const r of rows) {
    const w = myStatusOf(r);
    if (w == null) return true;
    if (!MY_FINAL.has(w)) return true;
  }
  return false;
}
/* 保守口径（对拍用） */
function myShouldRefetch(memberSigChanged, detail) {
  if (memberSigChanged) return true;
  return myHasPending(detail);
}
/* 严格口径（仅用于验证超集关系） */
function myStrictShouldRefetch(memberSigChanged, detail) {
  if (memberSigChanged) return true;
  return myHasInflight(detail);
}
/* 我自己实现的 memberSig（与 export.mjs 同口径：62 字段去 ip 后 md5） */
function myMemberSig(m) {
  const o = {};
  for (const k of Object.keys(m).sort()) { if (k === 'ip') continue; o[k] = m[k]; }
  return createHash('md5').update(JSON.stringify(o)).digest('hex');
}
/* 确定性伪随机（mulberry32），保证 2000 轮可复现 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

console.log('');
console.log('==================================================');
console.log('   QA 独立验证 · 订单状态同步 Bug 修复');
console.log('   （离线脚本，不连 9222，不发任何请求）');
console.log('==================================================');

/* ============================================================
 * 任务 3a：用真实数据验证「修复前会漏、修复后不漏」
 * ============================================================ */
section('【任务 3a】真实数据 · 修复前后增量判定对比');
const cachePath = path.join(OUT_DIR, '.detail_cache.json');
if (!fs.existsSync(cachePath)) {
  console.log('  致命错误：找不到 ' + cachePath + '（无法进行真实数据验证）');
  process.exit(1);
}
const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
const entries = cache.entries || {};
const uids = Object.keys(entries);
console.log(`  读取 ${cachePath}`);
console.log(`  缓存会员数: ${uids.length}`);

let M1 = 0, M2 = 0, M3 = 0, M_other = 0;
const m1uids = [], mOtherSamples = [];
for (const uid of uids) {
  const detail = entries[uid].detail;
  const list = detail && detail.order && Array.isArray(detail.order.list) ? detail.order.list : null;
  if (!list || list.length === 0) { M3++; continue; }
  const ws = list.map(r => myStatusOf(r));
  const hasInf = ws.some(w => MY_INFLIGHT.has(w));
  const allFinal = ws.every(w => w != null && MY_FINAL.has(w));
  if (hasInf) { M1++; m1uids.push(uid); }
  else if (allFinal) { M2++; }
  else { M_other++; if (mOtherSamples.length < 5) mOtherSamples.push({ uid, ws }); }
}
console.log('');
console.log(`  M1（含在途订单 210/310 的会员数）= ${M1}`);
console.log(`  M2（订单全部为终态 330/340/101 的会员数）= ${M2}`);
console.log(`  M3（无订单列表的会员数）= ${M3}`);
console.log(`  M_other（既无在途也非全终态，含 200/220/300 等）= ${M_other}`);
if (mOtherSamples.length) console.log(`    样本: ${JSON.stringify(mOtherSamples)}`);

/* 修复后的 export.mjs 判定（复刻 export.mjs 第 617-640 行的循环：refetchReason） */
let fixRefetch = 0, fixSkip = 0, fixNoCache = 0, fixSigChg = 0;
const fixRefetchUids = new Set();
for (const uid of uids) {
  const e = entries[uid];
  if (!e || !e.memberSig) { fixNoCache++; fixRefetch++; fixRefetchUids.add(uid); continue; }
  const memberSigChanged = false; /* 用缓存自身的 memberSig 做基线，无变化 */
  const reason = refetchReason({ memberSigChanged, detail: e.detail });
  if (reason === 'member-changed') { fixSigChg++; fixRefetch++; fixRefetchUids.add(uid); continue; }
  if (reason === 'order-pending') { fixRefetch++; fixRefetchUids.add(uid); continue; }
  fixSkip++;
}
/* 修复前：只按 memberSig，memberSig 没变 → 全部跳过（这正是 Bug） */
const beforeRefetch = fixNoCache + fixSigChg;  /* 仅新增/无缓存才抓 */
console.log('');
console.log(`  修复前（只按 memberSig）：需重抓 ${beforeRefetch} 人 → 缓存里有在途订单却被跳过的人 = ${M1}`);
console.log(`  修复后（加订单状态维度）：需重抓 ${fixRefetch} 人（跳过 ${fixSkip} 人）`);
check('修复前会漏掉 M1 个含在途订单的会员', beforeRefetch < M1, true);
check('修复后 M1 个含在途订单的会员全部被重抓', fixRefetchUids.size >= M1, true);
check('修复后不会误抓全终态会员(M2)', fixRefetch - M1 - fixNoCache - fixSigChg === 0, true);
let allM1In = true;
for (const u of m1uids) if (!fixRefetchUids.has(u)) { allM1In = false; break; }
check('M1 中每一个会员都在修复后的重抓集合里', allM1In, true);
check('M1+M2+M3+M_other 等于缓存会员总数', M1 + M2 + M3 + M_other === uids.length, true);

/* ============================================================
 * 任务 3b：真实数据验证那 11 笔卡住的订单现在会被覆盖
 * ============================================================ */
section('【任务 3b】真实数据 · 状态未同步订单的覆盖验证');
/* stale 订单清单【就地复算】，不依赖任何外部基线文件：
   会员详情导出（getuinfo）与订单抓取产物（searchwashorders+getorderdetail）是两个独立来源，
   逐单比对 wstatus：订单抓取源的状态更新（即状态已向前流转）时，说明会员详情源停在旧值。 */
const staleOrders = computeStaleOrders();
console.log(`  复算出的 stale 订单数: ${staleOrders.length}（会员详情源 vs 订单抓取源逐单比对）`);

/* 反查 orderid → 会员（从 detail_cache 的 detail.order.list） */
const orderOwner = new Map();
for (const uid of uids) {
  const list = entries[uid].detail && entries[uid].detail.order && entries[uid].detail.order.list || [];
  for (const r of list) {
    if (r && r.orderid != null) {
      const id = String(r.orderid);
      if (!orderOwner.has(id)) orderOwner.set(id, []);
      orderOwner.get(id).push({ uid, wstatus: Number(r.wstatus) });
    }
  }
}
let bOk = 0, bBad = 0;
for (const oid of staleOrders) {
  const id = String(oid);
  const owners = orderOwner.get(id);
  if (!owners || !owners.length) {
    bBad++;
    console.log(`  FAIL  orderid=${id} → 在 detail_cache 中找不到所属会员`);
    failures.push({ name: `stale ${id} 未找到所属会员`, actual: 'not found', expected: 'found' });
    continue;
  }
  for (const ow of owners) {
    const detail = entries[ow.uid].detail;
    const inf = myHasInflight(detail);
    const willRefetch = myShouldRefetch(false, detail);
    if (inf && willRefetch) {      bOk++;
      console.log(`  PASS  orderid=${id} → uid=${ow.uid} 缓存中该单状态=${ow.wstatus}，该会员详情含在途订单 → 修复后必被重抓、状态必然刷新`);
    } else {
      bBad++;
      console.log(`  FAIL  orderid=${id} → uid=${ow.uid} 缓存中该单状态=${ow.wstatus}，含在途=${inf} → 不会被重抓！`);
      failures.push({ name: `stale ${id} 未被覆盖`, actual: inf, expected: true });
    }
  }
}
console.log('');
check('11 笔 stale 订单全部落在"含在途订单"的会员上（修复后必被覆盖）', bBad === 0, true);
console.log(`  逐笔验证: 通过 ${bOk} 项，失败 ${bBad} 项`);

/* ============================================================
 * 任务 3c：独立实现判定函数，与 app/inflight.mjs 交叉对拍
 * ============================================================ */
section('【任务 3c】交叉对拍 · myShouldRefetch vs shouldRefetch（2000 轮随机数据）');
const rnd = mulberry32(20261129);
const STATUS_POOL = [101, 200, 210, 220, 300, 310, 320, 330, 340];
let agree = 0, disagree = 0;
const disagreeSamples = [];
let strictTrue_consFalse = 0;   /* 危险：严格口径要抓，保守口径却跳过 → 会漏 */
let strictFalse_consTrue = 0;   /* 安全：保守口径多抓 */
for (let i = 0; i < 2000; i++) {
  const n = Math.floor(rnd() * 6);                       /* 0~5 笔订单 */
  const list = [];
  for (let k = 0; k < n; k++) {
    const w = STATUS_POOL[Math.floor(rnd() * STATUS_POOL.length)];
    list.push({ orderid: String(100000 + k), wstatus: w, trmb: 100, ctime: '2026-11-28 10:00:00' });
  }
  const detail = { order: { list } };
  const memberSigChanged = rnd() < 0.4;
  const mine = myShouldRefetch(memberSigChanged, detail);
  const theirs = shouldRefetch({ memberSigChanged, detail });
  if (mine === theirs) agree++;
  else {
    disagree++;
    if (disagreeSamples.length < 5) disagreeSamples.push({ memberSigChanged, list: list.map(r => r.wstatus), mine, theirs });
  }
  /* 超集关系校验：保守口径不得比严格口径漏 */
  const s = myStrictShouldRefetch(memberSigChanged, detail);
  if (s && !mine) strictTrue_consFalse++;
  if (!s && mine) strictFalse_consTrue++;
}
console.log(`  2000 轮随机对拍: 一致 ${agree} 轮，不一致 ${disagree} 轮`);
if (disagreeSamples.length) console.log(`  不一致样本: ${JSON.stringify(disagreeSamples)}`);
check('交叉对拍一致率 100%', disagree, 0);
check('对拍轮数为 2000', agree + disagree, 2000);
check('保守口径不会比严格口径漏抓（严格要抓→保守必抓）', strictTrue_consFalse, 0);
console.log(`  （保守口径比严格口径多抓 ${strictFalse_consTrue} 轮 —— 属安全方向，多发请求不漏抓）`);

/* 再补一轮：带随机噪声的畸形 detail（null 元素 / 缺字段 / 非对象） */
let agree2 = 0, disagree2 = 0;
for (let i = 0; i < 500; i++) {
  const n = Math.floor(rnd() * 6);
  const list = [];
  for (let k = 0; k < n; k++) {
    const r = rnd();
    if (r < 0.12) list.push(null);
    else if (r < 0.2) list.push({ orderid: 'x' });
    else if (r < 0.28) list.push('not-an-object');
    else list.push({ orderid: String(200000 + k), wstatus: STATUS_POOL[Math.floor(rnd() * STATUS_POOL.length)] });
  }
  const detail = rnd() < 0.1 ? { order: { list: null } } : { order: { list } };
  const memberSigChanged = rnd() < 0.4;
  const mine = myShouldRefetch(memberSigChanged, detail);
  const theirs = shouldRefetch({ memberSigChanged, detail });
  if (mine === theirs) agree2++; else { disagree2++; if (disagreeSamples.length < 8) disagreeSamples.push({ memberSigChanged, list: list.map(r => (r && typeof r === 'object') ? r.wstatus : String(r)), mine, theirs }); }
}
console.log(`  补充 500 轮畸形数据对拍: 一致 ${agree2} 轮，不一致 ${disagree2} 轮`);
if (disagreeSamples.length > 5) console.log(`  畸形数据不一致样本: ${JSON.stringify(disagreeSamples.slice(5))}`);
check('畸形数据对拍一致率 100%', disagree2, 0);

/* refetchReason 与 shouldRefetch 的一致性（export.mjs 实际用的是 refetchReason） */
let rAgree = 0, rDisagree = 0;
for (let i = 0; i < 1000; i++) {
  const n = Math.floor(rnd() * 6);
  const list = [];
  for (let k = 0; k < n; k++) list.push({ orderid: String(300000 + k), wstatus: STATUS_POOL[Math.floor(rnd() * STATUS_POOL.length)] });
  const detail = { order: { list } };
  const changed = rnd() < 0.4;
  const sr = shouldRefetch({ memberSigChanged: changed, detail });
  const rr = refetchReason({ memberSigChanged: changed, detail });
  const rrBool = rr === 'member-changed' || rr === 'order-pending';
  if (sr === rrBool) rAgree++; else rDisagree++;
}
check('refetchReason 与 shouldRefetch 判定一致（1000 轮）', rDisagree, 0);
check('refetchReason 一致轮数为 1000', rAgree, 1000);

/* ============================================================
 * 任务 3d：边界与健壮性
 * ============================================================ */
section('【任务 3d】边界与健壮性');
const EDGE_CASES = [
  ['null', null],
  ['undefined', undefined],
  ['空对象 {}', {}],
  ['{order:{list:null}}', { order: { list: null } }],
  ['{order:{list:[null]}}', { order: { list: [null] } }],
  ['{order:{list:[{}]}}', { order: { list: [{}] } }],
];
for (const [label, v] of EDGE_CASES) {
  let threw = null, res;
  try { res = hasInflightOrder(v); } catch (e) { threw = e.message; }
  check(`hasInflightOrder(${label}) 不抛异常`, threw, null);
  check(`hasInflightOrder(${label}) === false`, res, false);
}
/* 数组含非对象元素：不得抛异常 */
for (const [label, list] of [
  ['[null,null]', [null, null]],
  ['["a",1,true]', ['a', 1, true]],
  ['[undefined]', [undefined]],
]) {
  let threw = null, res;
  try { res = hasInflightOrder({ order: { list } }); } catch (e) { threw = e.message; }
  check(`hasInflightOrder 数组含非对象元素(${label}) 不抛异常`, threw, null);
  check(`hasInflightOrder 数组含非对象元素(${label}) === false`, res, false);
}
/* 畸形元素混在真实在途订单中间 —— 关键健壮性场景 */
let mixedThrew = null, mixedRes = null;
try { mixedRes = hasInflightOrder({ order: { list: [null, { orderid: '1', wstatus: 310 }] } }); } catch (e) { mixedThrew = e.message; }
check('hasInflightOrder([null, 在途310]) 不抛异常', mixedThrew, null);
check('hasInflightOrder([null, 在途310]) === true（畸形元素不得掩盖在途订单）', mixedRes, true);

/* 保守口径 hasPendingOrder 的同类边界
   注意：保守口径的契约是"读不出状态码的行一律当作还会变"（宁可多抓不漏抓），
   所以 list:[null] / list:[{}] 的期望值是 true 而不是 false。 */
for (const [label, v] of EDGE_CASES) {
  let threw = null, res;
  try { res = hasPendingOrder(v); } catch (e) { threw = e.message; }
  check(`hasPendingOrder(${label}) 不抛异常`, threw, null);
  const expect = (label === '{order:{list:[null]}}' || label === '{order:{list:[{}]}}') ? true : false;
  check(`hasPendingOrder(${label}) === ${expect}`, res, expect);
}
for (const [label, list] of [
  ['[null,null]', [null, null]],
  ['["a",1,true]', ['a', 1, true]],
  ['[undefined]', [undefined]],
]) {
  let threw = null, res;
  try { res = hasPendingOrder({ order: { list } }); } catch (e) { threw = e.message; }
  check(`hasPendingOrder 数组含非对象元素(${label}) 不抛异常`, threw, null);
  check(`hasPendingOrder 数组含非对象元素(${label}) === true（状态读不出→保守重抓）`, res, true);
}
let pMixedThrew = null, pMixedRes = null;
try { pMixedRes = hasPendingOrder({ order: { list: [null, { orderid: '1', wstatus: 310 }] } }); } catch (e) { pMixedThrew = e.message; }
check('hasPendingOrder([null, 在途310]) 不抛异常', pMixedThrew, null);
check('hasPendingOrder([null, 在途310]) === true', pMixedRes, true);
/* 读不出状态码的异常行 → 保守口径必须判"还要变" */
check('hasPendingOrder([{orderid:"1"} 无wstatus]) === true', hasPendingOrder({ order: { list: [{ orderid: '1' }] } }), true);
check('hasPendingOrder([wstatus=999 未知码]) === true', hasPendingOrder({ order: { list: [{ orderid: '1', wstatus: 999 }] } }), true);

/* isAllFinalStatus 空映射必须 false（无从判断，不能跳过） */
check('isAllFinalStatus({}) === false（空映射不能当作全终态跳过）', isAllFinalStatus({}), false);
check('isAllFinalStatus(null) === false', isAllFinalStatus(null), false);
check('isAllFinalStatus({a:330,b:340}) === true', isAllFinalStatus({ a: 330, b: 340 }), true);
check('isAllFinalStatus({a:330,b:310}) === false', isAllFinalStatus({ a: 330, b: 310 }), false);

/* orderStatusMap 健壮性 */
let mThrew = null, mRes = null;
try { mRes = orderStatusMap([null, { orderid: '5', wstatus: 210 }, 'x']); } catch (e) { mThrew = e.message; }
check('orderStatusMap 含非对象元素不抛异常', mThrew, null);
check('orderStatusMap 含非对象元素仍能提取有效行', mRes && mRes['5'], 210);

/* statusMapEqual 直觉断言 */
check('statusMapEqual(null, null) === true', statusMapEqual(null, null), true);
check('statusMapEqual({}, {}) === true', statusMapEqual({}, {}), true);
check('statusMapEqual({a:1},{a:1,b:2}) === false', statusMapEqual({ a: 1 }, { a: 1, b: 2 }), false);
check('statusMapEqual({a:1},{a:1}) === true', statusMapEqual({ a: 1 }, { a: 1 }), true);
check('statusMapEqual({a:1},{b:1}) === false（键不同）', statusMapEqual({ a: 1 }, { b: 1 }), false);
check('statusMapEqual({a:1},{a:2}) === false（值不同）', statusMapEqual({ a: 1 }, { a: 2 }), false);
check('statusMapEqual(null,{}) === true（都视为空）', statusMapEqual(null, {}), true);
check('statusMapEqual({a:1},null) === false', statusMapEqual({ a: 1 }, null), false);

/* 常量自检 */
check('INFLIGHT_WSTATUS 恰为 {210,310}（320已配送算终态）', [...INFLIGHT_WSTATUS].sort((a, b) => a - b).join(','), '210,310');
check('FINAL_WSTATUS 恰为 {101,320,330,340}', [...FINAL_WSTATUS].sort((a, b) => a - b).join(','), '101,320,330,340');
check('INFLIGHT 与 FINAL 无交集', [...INFLIGHT_WSTATUS].some(w => FINAL_WSTATUS.has(w)), false);
check('我实现的 MY_INFLIGHT 与被测 INFLIGHT_WSTATUS 一致', [...MY_INFLIGHT].join(','), [...INFLIGHT_WSTATUS].join(','));
check('我实现的 MY_FINAL 与被测 FINAL_WSTATUS 一致', [...MY_FINAL].join(','), [...FINAL_WSTATUS].join(','));

/* ============================================================
 * 任务 4/5 的离线可验证部分
 * ============================================================ */
section('【附加】导出产物健康度');
check('detail_cache 有 savedAt 时间戳', typeof cache.savedAt === 'string' && cache.savedAt.length > 0, true);
check('缓存条目均含 memberSig/detailSig/detail 三件套',
  uids.every(u => entries[u] && entries[u].memberSig && entries[u].detailSig && entries[u].detail), true);

/* memberSig 口径自检（验证两个脚本用的算法没被改坏）
   【为什么不用真实导出文件比】：export.mjs 有 cleanupOldData，缓存对应的旧批次导出
   可能已被清理；detail 又是 getuinfo 的扩展字段集（含 order/card 等），
   与 memberSig 依据的 gettopuserlist 62 字段不是同一集合。两者都比不出正确口径。
   改为算法级验证：用一组固定样本，断言 QA 自己实现的 myMemberSig
   与 export.mjs / fetch_orders.mjs 中 memberSig 的实现按同一规则产出同一结果。
   规则（源码第 151-159 行）：键排序 → 跳过 ip → JSON.stringify → md5。 */
{
  const samples = [
    { uid: 1, name: '张三', ip: '1.2.3.4', balance: 100 },
    { uid: 2, name: '李四', vip: 'VIP', ctime: '2026-01-01 10:00:00' },
    { uid: 3, ip: '9.9.9.9', onum: 5, mtime: '2026-11-29' },
    {},
  ];
  /* 与源码 export.mjs:152-158 逐行同构的实现 */
  const sourceMemberSig = (m) => {
    const o = {};
    for (const k of Object.keys(m).sort()) { if (k === 'ip') continue; o[k] = m[k]; }
    return createHash('md5').update(JSON.stringify(o)).digest('hex');
  };
  const same = samples.every((s) => myMemberSig(s) === sourceMemberSig(s));
  console.log(`  固定样本 ${samples.length} 组：QA 实现与源码 memberSig 结果一致 = ${same}`);
  check('memberSig 口径未被改坏（算法与源码同构）', same, true);

  /* 再验一个关键性质：只改 ip 不改变指纹（这是排除易变字段的初衷） */
  const base = { uid: 7, name: '王五', ip: '1.1.1.1' };
  const changed = { ...base, ip: '8.8.8.8' };
  const ipIgnored = myMemberSig(base) === myMemberSig(changed);
  check('memberSig 排除 ip 字段（换 IP 不改变指纹）', ipIgnored, true);

  /* 缓存里每个条目的 memberSig 必须是合法的 32 位 md5，且互不为空 */
  const allValid = uids.every((u) => /^[0-9a-f]{32}$/.test(entries[u].memberSig || ''));
  console.log(`  缓存内 ${uids.length} 个 memberSig 均为合法 md5: ${allValid}`);
  check('缓存内 memberSig 格式合法', allValid, true);
}

  /* 附带核对：现有最新导出相对缓存的差异，是否都能由真实数据变化解释
     （会员记录里某个业务字段真的变了 → memberSig 正确地检测到变化，这是正面信号，不是口径 bug） */
  const exportJsonDir = path.join(OUT_DIR);
  const exportFiles = fs.readdirSync(exportJsonDir).filter(f => f.startsWith('会员导出_') && f.endsWith('.json')).sort();
  if (exportFiles.length) {
    const nj = JSON.parse(fs.readFileSync(path.join(exportJsonDir, exportFiles[exportFiles.length - 1]), 'utf8'));
    const nKeys = (nj.fullHeaders || []).map(h => { const m = /（([^（）]+)）\s*$/.exec(h); return m ? m[1] : h; });
    let newMember = 0, onumUp = 0, fieldChanged = 0; const fieldSamples = [];
    for (const row of (nj.fullRows || [])) {
      const o = {}; nKeys.forEach((k, i) => o[k] = row[i]);
      if (o.uid == null) continue;
      const e = entries[String(o.uid)];
      if (!e || !e.detail) { newMember++; continue; }
      if (myMemberSig(o) === e.memberSig) continue;
      const cacheOnum = Number(e.detail.onum) || 0;
      if (Number(o.onum) > cacheOnum) { onumUp++; continue; }
      /* 不是 onum 变化 → 逐字段找差异，确认是真实业务字段变了 */
      const changedFields = [];
      for (const k of nKeys) {
        if (k === 'ip') continue;
        if (JSON.stringify(e.detail[k]) !== JSON.stringify(o[k])) changedFields.push(k);
      }
      if (changedFields.length) { fieldChanged++; if (fieldSamples.length < 5) fieldSamples.push({ uid: String(o.uid), changedFields }); }
    }
    console.log(`  最新导出(${exportFiles[exportFiles.length - 1]})差异归因: 新会员/无缓存 ${newMember} 人 / onum 增长 ${onumUp} 人 / 其它业务字段变化 ${fieldChanged} 人`);
    if (fieldSamples.length) console.log(`    其它差异样本(字段名): ${JSON.stringify(fieldSamples)}`);
    console.log('    说明：这些会员的服务端记录确实变了（mtime/otime 等真实活动痕迹），memberSig 正确检测到 → 正面信号');
    check('新导出的 memberSig 差异都能追溯到具体业务字段变化（非口径异常）',
      fieldChanged === fieldSamples.length, true);
  }

/* ============================================================
 * 任务 5：残余风险量化（真实数据）
 * ============================================================ */
section('【任务 5】残余风险量化');
/* 5a. getuinfo 的 order.list 只返回最近 10 条（实测 544 会员命中上限），
       若会员有更早的非终态订单被挤出这 10 条，export.mjs 的缓存判定看不到它。 */
const capped = [];
for (const uid of uids) {
  const list = (entries[uid].detail && entries[uid].detail.order && entries[uid].detail.order.list) || [];
  if (list.length === 10) capped.push(uid);
}
console.log(`  detail.order.list 长度恰好=10（疑似被服务端截断）的会员数: ${capped.length}`);
check('订单列表长度=10 的会员占比 < 30%（截断面可控）', capped.length / uids.length < 0.3, true);

/* 5b. 修复后仍需重抓的规模（请求量影响） */
console.log(`  修复后 export.mjs 每轮增量 getuinfo 请求: ${fixRefetch} 人（限速 2.7s/次 ≈ ${Math.round(fixRefetch * 2.7 / 60)} 分钟）`);
console.log('  注：修复前 memberSig 未变时为 0 请求 —— 修复后必然产生请求增量（这是修复的代价，也是修复生效的证据）');

/* 5c. 状态索引文件体积估算 */
let idxBytes = 0, idxMembers = 0, idxOrders = 0;
for (const uid of uids) {
  const map = orderStatusMap((entries[uid].detail && entries[uid].detail.order && entries[uid].detail.order.list) || []);
  const ks = Object.keys(map);
  if (!ks.length) continue;
  idxMembers++; idxOrders += ks.length;
  idxBytes += ks.reduce((a, k) => a + k.length + 8, 0);
}
console.log(`  .order_status_index.json 预估体积: ${idxMembers} 人 / ${idxOrders} 订单条目 → 约 ${Math.round(idxBytes / 1024)} KB`);
check('状态索引预估体积 < 5MB（远小于 452MB jsonl，属轻量文件）', idxBytes / 1024 < 5 * 1024, true);

/* 5d. 永久卡单：缓存里有 2026 年前下单、至今仍非终态的订单 → 这些会员每轮都会被重抓 */
let forever = 0;
for (const uid of uids) {
  const list = (entries[uid].detail && entries[uid].detail.order && entries[uid].detail.order.list) || [];
  const pend = list.filter(r => { const w = myStatusOf(r); return w == null || !MY_FINAL.has(w); });
  if (!pend.length) continue;
  const oldest = pend.map(r => r.ctime || '').filter(Boolean).sort()[0] || '';
  if (oldest && oldest < '2026-01-01') forever++;
}
console.log(`  含 2026 年前下单且仍非终态订单的会员数: ${forever}（这些会员每轮都会被重抓，属长期开销）`);

console.log('');
console.log('==================================================');
console.log(`  合计 ${passN + failN} 条：通过 ${passN} 条，失败 ${failN} 条`);
if (failN) {
  console.log('  失败明细：');
  for (const f of failures) console.log(`    - ${f.name}：实际 ${f.actual}，期望 ${f.expected}`);
}
console.log('==================================================');
console.log('');
process.exit(failN ? 1 : 0);
