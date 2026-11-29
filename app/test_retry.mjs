#!/usr/bin/env node
/* ============================================================
 * QA 独立回归 · 抓取失败后的等待重试机制（BugFix 验证）
 * ------------------------------------------------------------
 * 不连 9222、不发任何网络请求、不读写 导出结果/ 生产数据。
 *
 * 做法：读取 fetch_orders.mjs 源码 → 去掉顶层参数校验与 main() 自执行
 *      → 给 fetchMemberOrders 注入可替换钩子 → 导出内部函数 → 写入
 *      同目录临时模块并 import，从而【真实执行】fetchMemberWithRetry /
 *      redoFailedOrders / waitLong / retrySleep 的逻辑（非纯文本断言）。
 *      LAUNDRY_RETRY_SPEED=1 让 60s→60ms、120s→120ms，测试秒级完成。
 *
 * 覆盖断言点：①首次失败重试成功 ②两次失败第三次成功 ③三次全失败走续传
 *            ④重试期间登录失效立即停止 ⑤补抓两轮原位替换无重复
 *            ⑥等待序列 60→120（相对关系）
 * ============================================================ */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backoffSeconds as realBackoffSeconds } from './rate_limit.mjs';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.join(APP_DIR, 'fetch_orders.mjs');

/* 关键：必须在 import 被测模块【之前】设置，模块顶层会读取这些配置 */
process.env.LAUNDRY_RETRY_SPEED = '1';
process.env.LAUNDRY_MIN_INTERVAL_MS = '0';
process.env.LAUNDRY_JITTER_MS = '0';
for (const k of ['LAUNDRY_RETRY_MAX', 'LAUNDRY_RETRY_BASE_SEC', 'LAUNDRY_ORDER_FAIL_SEC', 'LAUNDRY_ORDER_FAIL_MAX']) delete process.env[k];

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}  →  ${JSON.stringify(actual)}${ok ? '' : `（期望 ${JSON.stringify(expected)}）`}`);
  ok ? pass++ : fail++;
}
function warn(name, detail) { console.log(`  WARN  ${name}  →  ${detail}`); }
function section(t) { console.log(''); console.log(t); }

console.log('');
console.log('==================================================');
console.log('  洗衣管家 · 失败等待重试机制 · QA 独立回归');
console.log('==================================================');

/* ---------------- 源码转译为可测试模块 ---------------- */
let src = fs.readFileSync(SRC_PATH, 'utf8');
function mustReplace(from, to, label) {
  if (!src.includes(from)) throw new Error(`源码改造失败：找不到「${label}」，被测代码可能已变更，请同步更新本测试`);
  src = src.replace(from, to);
}
/* 1) 去掉顶层退出校验，避免 import 时 process.exit */
mustReplace(
  "if (!UID && SAMPLE <= 0) { console.error('用法: node fetch_orders.mjs --uid=<会员ID> 或 --sample=<N> [--out=目录] [--no-html]'); process.exit(1); }",
  '', '顶层参数校验'
);
/* 2) 注入 fetchMemberOrders 钩子：不改业务逻辑，只在入口处允许 QA 替换实现 */
mustReplace(
  'async function fetchMemberOrders(cdp, m, rackMap, prevOrders) {',
  'async function fetchMemberOrders(cdp, m, rackMap, prevOrders) {\n  if (globalThis.__QA_FETCH_IMPL__) return globalThis.__QA_FETCH_IMPL__(cdp, m, rackMap, prevOrders);',
  'fetchMemberOrders 注入钩子'
);
/* 3) 去掉 main() 自执行（避免建锁/连 CDP），改为导出待测内部函数 */
mustReplace(
  "main().catch((e) => { console.error('[错误]', (e && e.message) || e); process.exit(1); });",
  'export { fetchMemberWithRetry, retrySleep, waitLong, isLoginAlive, redoFailedOrders, fetchMemberOrders, backoffSeconds, RETRY_MAX, RETRY_BASE_SEC, RETRY_SPEED, FAIL_MAX_SEC };',
  'main 自执行 → 导出内部函数'
);

const TMP_PATH = path.join(APP_DIR, `.fetch_orders_qa_${process.pid}.mjs`);
let M;
try {
  fs.writeFileSync(TMP_PATH, src, 'utf8');
  M = await import(pathToFileURL(TMP_PATH).href);
} catch (e) {
  console.error('加载可测试模块失败：', e);
  process.exit(2);
} finally {
  try { fs.unlinkSync(TMP_PATH); } catch (e) { /* 临时文件清理失败不影响测试 */ }
}

/* ---------------- 测试夹具 ---------------- */
/** 假 CDP：区分登录检测表达式与接口调用表达式 */
function makeCdp({ loginAlive = true, apiResponder = null } = {}) {
  const state = { evalCalls: [], loginChecks: 0 };
  return {
    state,
    async evaluate(expression) {
      const expr = String(expression);
      state.evalCalls.push(expr);
      if (/localStorage\.getItem\(\s*["']code["']\s*\)/.test(expr)) {
        state.loginChecks++;
        return typeof loginAlive === 'function' ? loginAlive() : loginAlive;
      }
      if (apiResponder) return apiResponder(expr, state);
      return JSON.stringify({ ok: true, res: { ret: 'succ', data: [] } });
    },
    async send() {}, close() {}, connect() { return Promise.resolve(); },
  };
}
const realLog = console.log;
let logs = [];
function startCapture() { logs = []; console.log = (...a) => logs.push(a.map(String).join(' ')); }
function stopCapture() { console.log = realLog; return logs.slice(); }

/* ---------------- 准备：配置与退避函数自检 ---------------- */
section('【准备】配置与 backoffSeconds 序列自检');
check('RETRY_SPEED 已生效为 1（测试加速）', M.RETRY_SPEED, 1);
check('RETRY_MAX 默认 2', M.RETRY_MAX, 2);
check('RETRY_BASE_SEC 默认 60', M.RETRY_BASE_SEC, 60);
check('backoffSeconds(1,60,600) = 60', realBackoffSeconds(1, 60, 600), 60);
check('backoffSeconds(2,60,600) = 120', realBackoffSeconds(2, 60, 600), 120);
check('backoffSeconds(3,60,600) = 240（封顶前）', realBackoffSeconds(3, 60, 600), 240);

/* ---------------- 断言⑥：等待序列 60→120 ---------------- */
section('【断言⑥】等待序列 60→120（speed=1 下 60ms→120ms 的相对关系）');
{
  const t60 = Date.now(); await M.retrySleep(60); const d60 = Date.now() - t60;
  const t120 = Date.now(); await M.retrySleep(120); const d120 = Date.now() - t120;
  check('retrySleep(60) 走加速（约 60ms，宽松 35~300ms）', d60 >= 35 && d60 < 300, true);
  check('retrySleep(120) 走加速（约 120ms，宽松 80~400ms）', d120 >= 80 && d120 < 400, true);
  check('120 比 60 明显更长（差值 ≥ 25ms）', d120 - d60 >= 25, true);
  check('正式秒退避未被测试污染：backoffSeconds 仍返回秒', M.backoffSeconds(1, 60, 600), 60);
}

/* ---------------- 断言①：首次失败后重试成功 ---------------- */
section('【断言①】首次失败 → 重试成功（同一会员 / attempts=2 / 等 60 秒）');
{
  const cdp = makeCdp();
  const seen = [];
  globalThis.__QA_FETCH_IMPL__ = async (cdpArg, m) => {
    seen.push(m.uid);
    if (seen.length === 1) throw new Error('模拟首次抓取失败');
    return { orders: [{ orderid: 1 }], rows: [], complete: true };
  };
  startCapture();
  const t0 = Date.now();
  const r = await M.fetchMemberWithRetry(cdp, { uid: 88001 }, new Map(), [], '会员A');
  const dt = Date.now() - t0;
  const captured = stopCapture();
  const txt = captured.join('\n');
  check('r.ok = true', r.ok, true);
  check('r.attempts = 2', r.attempts, 2);
  check('实际抓取 2 次', seen.length, 2);
  check('两次均为【同一会员】uid=88001', seen.join(','), '88001,88001');
  check('日志含「[重试] ... 等待 60 秒」', /\[重试\][^\n]*等待 60 秒/.test(txt), true);
  check('[重试] 日志恰好 1 条', captured.filter((l) => l.includes('[重试]')).length, 1);
  check('实际耗时约 60ms（宽松 40~400ms）', dt >= 40 && dt < 400, true);
  check('登录检测在重试前执行 1 次', cdp.state.loginChecks, 1);
}

/* ---------------- 断言②：两次失败后第三次成功 ---------------- */
section('【断言②】两次失败 → 第三次成功（60s→120s / attempts=3）');
{
  const cdp = makeCdp();
  let n = 0;
  globalThis.__QA_FETCH_IMPL__ = async () => {
    n++;
    if (n <= 2) throw new Error('模拟第 ' + n + ' 次失败');
    return { orders: [], rows: [], complete: true };
  };
  startCapture();
  const t0 = Date.now();
  const r = await M.fetchMemberWithRetry(cdp, { uid: 88002 }, new Map(), [], '会员B');
  const dt = Date.now() - t0;
  const captured = stopCapture();
  const txt = captured.join('\n');
  check('r.ok = true', r.ok, true);
  check('r.attempts = 3', r.attempts, 3);
  check('共抓取 3 次', n, 3);
  check('[重试] 日志恰好 2 条', captured.filter((l) => l.includes('[重试]')).length, 2);
  check('第一次等待 60 秒', /\[重试\][^\n]*等待 60 秒/.test(txt), true);
  check('第二次等待 120 秒', /\[重试\][^\n]*等待 120 秒/.test(txt), true);
  check('总等待约 180ms（宽松 150~700ms）', dt >= 150 && dt < 700, true);
}

/* ---------------- 断言③：三次全失败走续传 ---------------- */
section('【断言③】三次全失败 → 返回 ok:false 走续传，不崩溃');
{
  const cdp = makeCdp();
  let n = 0;
  globalThis.__QA_FETCH_IMPL__ = async () => { n++; throw new Error('模拟全部失败'); };
  startCapture();
  let threw = false, r = null;
  try { r = await M.fetchMemberWithRetry(cdp, { uid: 88003 }, new Map(), [], '会员C'); } catch (e) { threw = true; }
  const captured = stopCapture();
  const txt = captured.join('\n');
  check('未抛异常（不崩溃）', threw, false);
  check('r.ok = false', r && r.ok, false);
  check('r.result = null（交主循环计 failCount / 靠续传）', r && r.result, null);
  check('r.attempts = 3', r && r.attempts, 3);
  check('r.loginExpired = false', r && r.loginExpired, false);
  check('r.lastErr 有值', !!(r && r.lastErr), true);
  check('只等待两次（第三次失败后不再等）', (txt.match(/\[重试\]/g) || []).length, 2);
  check('主循环失败路径存在（已重试 RETRY_MAX 次后计 failCount）', fs.readFileSync(SRC_PATH, 'utf8').includes('抓取失败（已重试 ${RETRY_MAX} 次）'), true);
}

/* ---------------- 断言④：登录失效短路 ---------------- */
section('【断言④】重试期间登录失效 → 立即停止，不再进入下一次尝试');
{
  const cdp = makeCdp({ loginAlive: false });
  let n = 0;
  globalThis.__QA_FETCH_IMPL__ = async () => { n++; throw new Error('模拟失败'); };
  startCapture();
  const r = await M.fetchMemberWithRetry(cdp, { uid: 88004 }, new Map(), [], '会员D');
  const captured = stopCapture();
  const txt = captured.join('\n');
  check('r.loginExpired = true', r.loginExpired, true);
  check('r.ok = false', r.ok, false);
  check('r.attempts = 1（失效后不再重试）', r.attempts, 1);
  check('实际只抓取 1 次', n, 1);
  check('日志含「[重要] 登录状态已失效，停止重试」', /\[重要\][^\n]*登录状态已失效，停止重试/.test(txt), true);
  check('登录检测被调用 1 次', cdp.state.loginChecks, 1);
}

/* ---------------- 断言⑤：补抓两轮原位替换无重复 ---------------- */
section('【断言⑤】订单补抓两轮 → 均原位替换、不产生重复订单');
{
  let round = 0;
  const cdp = makeCdp({
    apiResponder: () => {
      round++;
      if (round === 1) return undefined;  /* callApi 抛「页面返回异常」→ 第一轮该单失败 */
      return JSON.stringify({ ok: true, res: { ret: 'succ', data: { wstatus: 330, trmb: 1234 } } });
    },
  });
  const details = [
    { orderid: 1, detail: { data: { wstatus: 330 } } },
    { orderid: 2, sncode: 'S2', wstatus: 310 },   /* 降级行，failedPos 指向位置 1 */
    { orderid: 3, detail: { data: { wstatus: 330 } } },
  ];
  const failedPos = new Map([['2', 1]]);
  const rows = [{ orderid: 2, sncode: 'S2' }];
  const still1 = await M.redoFailedOrders(cdp, rows, details, failedPos);
  check('第一轮补抓仍失败（still=1）', still1.length, 1);
  check('第一轮失败后订单数仍为 3', details.length, 3);
  const still2 = await M.redoFailedOrders(cdp, still1, details, failedPos);
  check('第二轮补抓成功（still=0）', still2.length, 0);
  check('两轮后订单总数仍为 3（未追加）', details.length, 3);
  check('订单号无重复', new Set(details.map((o) => String(o.orderid))).size, 3);
  check('降级行被【原位替换】（位置1拿到完整详情）', details[1].detail && details[1].detail.data.trmb, 1234);
  check('其它订单未被改动', details[0].orderid + ',' + details[2].orderid, '1,3');
}

/* ---------------- 补充A：[错误] 清洗 ---------------- */
section('【补充A】错误消息 [错误] → (错误) 清洗，防污染 parseLine');
{
  const cdp = makeCdp();
  globalThis.__QA_FETCH_IMPL__ = async () => { throw new Error('[错误] 服务端冷却'); };
  startCapture();
  const r = await M.fetchMemberWithRetry(cdp, { uid: 88005 }, new Map(), [], '会员E');
  const captured = stopCapture();
  const txt = captured.join('\n');
  check('三次尝试后返回 ok:false', r.ok, false);
  check('[重试] 日志中 [错误] 已清洗为 (错误)', /\(错误\) 服务端冷却/.test(txt), true);
  check('[重试] 日志中不再出现字面 [错误]', /\[重试\][^\n]*\[错误\]/.test(txt), false);
}

/* ---------------- 补充B：源码关键结构静态检查 ---------------- */
section('【补充B】源码关键结构静态检查');
{
  const raw = fs.readFileSync(SRC_PATH, 'utf8');
  check('重试封装对【同一会员 m】调用 fetchMemberOrders', /async function fetchMemberWithRetry[\s\S]{0,900}fetchMemberOrders\(cdp, m, rackMap, prevOrders\)/.test(raw), true);
  check('退避使用 backoffSeconds(retryNo, RETRY_BASE_SEC, FAIL_MAX_SEC)', raw.includes('backoffSeconds(retryNo, RETRY_BASE_SEC, FAIL_MAX_SEC)'), true);
  check('登录检测位于等待之后、下一次重试之前', /await waitLong\(waitSec[\s\S]{0,400}if \(!\(await isLoginAlive\(cdp\)\)\)/.test(raw), true);
  check('主循环对 loginExpired 立即 break', raw.includes('if (attempt.loginExpired) break;'), true);
  check('补抓原位替换 details[pos] = fresh', raw.includes('details[pos] = fresh'), true);
  check('两轮补抓共用同一 failedPos', (raw.match(/redoFailedOrders\(cdp, [^,]+, details, failedPos\)/g) || []).length >= 2, true);
  check('[重试] 日志含 [错误]→(错误) 清洗', raw.includes(".replace(/\\[错误\\]/g, '(错误)')"), true);
  /* 风险探测：主循环最终失败日志是否也做了清洗（不计入 pass/fail，仅提示） */
  const failLine = raw.split('\n').find((l) => l.includes('抓取失败（已重试'));
  if (failLine && !failLine.includes('.replace(')) {
    warn('主循环最终失败日志未清洗 lastErr.message', `${failLine.trim()} —— 若服务端异常文本含「[错误] 」会命中 orders_server.parseLine 正则（低概率，建议后续补清洗）`);
  }
}

console.log('');
console.log('==================================================');
console.log(`  合计 ${pass + fail} 条：通过 ${pass} 条，失败 ${fail} 条`);
console.log('==================================================');
process.exit(fail ? 1 : 0);
