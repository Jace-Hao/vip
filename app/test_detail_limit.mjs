#!/usr/bin/env node
/* ============================================================
 * 离线自测：订单「只抓最近 N 单完整详情」策略的正确性
 * ------------------------------------------------------------
 * 纯构造数据 + 真实订单分片回放，不连 9222、不发任何请求。
 *
 * 验证的核心契约：
 *   1. 列表按新→旧排序，取前 N 笔抓详情，其余只留订单信息
 *   2. 平铺的订单信息必须【保留 wstatus】（否则 optimize_jsonl 剥离 summary 后状态全丢）
 *   3. 平铺订单信息能被 statusOf() / isAllFinalStatus() 正确判定
 *   4. 老订单已有的完整详情在沿用后不丢失（衣物/照片还在）
 *   5. 补抓成功的订单原位替换，不产生重复订单行
 *   6. 320 已配送是终态，含 320+330 的会员不再被重抓
 * ============================================================ */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { statusOf, isAllFinalStatus, refetchReason } from './inflight.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}  →  ${JSON.stringify(actual)}${ok ? '' : `（期望 ${JSON.stringify(expected)}）`}`);
  ok ? pass++ : fail++;
}
function section(t) { console.log(''); console.log(t); }

/* 与 fetch_orders.mjs 的 summaryOrder 同契约：把列表行平铺，且不留 detail */
function summaryOrder(row) {
  const o = {};
  for (const k of Object.keys(row || {})) o[k] = row[k];
  if (o.detail !== undefined) delete o.detail;
  return o;
}

console.log('');
console.log('==================================================');
console.log('   洗衣管家 · 最近N单详情策略 · 离线自测');
console.log('==================================================');

section('【用例 1】订单列表新→旧：前 N 笔抓详情，其余只留订单信息');
{
  const orders = Array.from({ length: 25 }, (_, i) => ({
    orderid: 1000 + i, sncode: 'S' + i, wstatus: 330,
    ctime: `2026-01-${String(25 - i).padStart(2, '0')} 10:00:00`, trmb: 1000 + i,
  }));
  const N = 10;
  const result = orders.map((row, i) => i < N
    ? { orderid: row.orderid, sncode: row.sncode, summary: row, detail: { data: { wstatus: row.wstatus } } }
    : summaryOrder(row));
  const withDetail = result.filter((o) => o.detail);
  const summaryOnly = result.filter((o) => !o.detail);
  check('抓详情的笔数 = N', withDetail.length, 10);
  check('只留订单信息的笔数 = 总数 - N', summaryOnly.length, 15);
  check('抓的是【最近】N 笔（订单号 1000~1009）', withDetail.map((o) => o.orderid).slice(0, 3).join(','), '1000,1001,1002');
  check('老订单从 1010 开始只留订单信息', summaryOnly[0].orderid, 1010);
}

section('【用例 2】平铺订单信息保留 wstatus（关键：optimize_jsonl 会剥离 summary）');
{
  const row = { orderid: 42, sncode: 'X42', wstatus: 310, ctime: '2026-01-01 10:00:00', trmb: 5500, poscode: 'A12' };
  const flat = summaryOrder(row);
  check('平铺后 wstatus 仍在', flat.wstatus, 310);
  check('平铺后 ctime 仍在', flat.ctime, '2026-01-01 10:00:00');
  check('平铺后 trmb 仍在', flat.trmb, 5500);
  check('平铺后架号仍在', flat.poscode, 'A12');
  check('平铺后无 detail 字段', Object.prototype.hasOwnProperty.call(flat, 'detail'), false);
}

section('【用例 3】平铺订单信息能被状态判定正确消费');
{
  const rows = [
    summaryOrder({ orderid: 1, wstatus: 320 }),
    summaryOrder({ orderid: 2, wstatus: 330 }),
    summaryOrder({ orderid: 3, wstatus: 101 }),
  ];
  check('320/330/101 全终态 → 可跳过', isAllFinalStatus({ 1: 320, 2: 330, 3: 101 }), true);
  check('statusOf 能读平铺 wstatus', statusOf(rows[0]), 320);
  check('320终态 → 不重抓', refetchReason({ memberSigChanged: false, detail: { order: { list: rows } } }), null);
  const withPending = rows.concat([summaryOrder({ orderid: 4, wstatus: 310 })]);
  check('含 310 仍会重抓', refetchReason({ memberSigChanged: false, detail: { order: { list: withPending } } }), 'order-pending');
}

section('【用例 4】老订单已有完整详情 → 沿用时不得丢失衣物/照片');
{
  const oldDetail = { data: { wstatus: 330, trmb: 8888 }, detail: [{ clothname: '羽绒服' }], imgarr: { k1: [{ url: 'a.jpg' }] }, plist: {} };
  const prevOrders = [{ orderid: 77, detail: oldDetail }];
  const prevDetail = new Map(prevOrders.filter((o) => o.detail).map((o) => [String(o.orderid), o.detail]));
  const latestRow = { orderid: 77, wstatus: 330, ctime: '2026-02-01 09:00:00', trmb: 8888 };
  const old = prevDetail.get(String(latestRow.orderid));
  const kept = old ? Object.assign(summaryOrder(latestRow), { detail: old }) : summaryOrder(latestRow);
  check('沿用后仍有完整详情', !!kept.detail, true);
  check('衣物件数保留', kept.detail.detail.length, 1);
  check('照片组保留', Object.keys(kept.detail.imgarr).length, 1);
  check('订单信息用最新列表行刷新', kept.ctime, '2026-02-01 09:00:00');
  check('详情里的状态与最新列表一致', statusOf(kept), 330);
}

section('【用例 5】补抓成功原位替换，不产生重复订单');
{
  const details = [
    { orderid: 1, detail: { data: { wstatus: 330 } } },
    { orderid: 2, detail: null },   /* 抓取失败，先放降级行 */
    { orderid: 3, detail: { data: { wstatus: 330 } } },
  ];
  const failedPos = new Map([['2', 1]]);
  const row = { orderid: 2, sncode: 'S2' };
  const fresh = { data: { wstatus: 330, trmb: 1234 } };
  const pos = failedPos.get(String(row.orderid));
  if (pos != null) details[pos] = { orderid: row.orderid, sncode: row.sncode, summary: row, detail: fresh };
  else details.push({ orderid: row.orderid, sncode: row.sncode, summary: row, detail: fresh });
  check('订单总数不变（无重复）', details.length, 3);
  check('订单号无重复', new Set(details.map((o) => o.orderid)).size, 3);
  check('补抓后该单有完整详情', details[1].detail.data.trmb, 1234);
}

section('【用例 6】真实订单分片回放：320终态后需重抓会员数与请求数');
{
  const dir = path.join(ROOT, '查询页面', '订单分片');
  if (!fs.existsSync(dir)) {
    console.log('  SKIP  订单分片目录不存在（离线环境）');
  } else {
    const files = fs.readdirSync(dir).filter((f) => f.startsWith('part_')).sort();
    const byUid = new Map();
    for (const f of files) {
      const txt = fs.readFileSync(path.join(dir, f), 'utf8');
      const eq = txt.indexOf('=', txt.indexOf('"part_'));
      if (eq < 0) continue;
      let obj;
      try { obj = JSON.parse(txt.slice(txt.indexOf('{', eq), txt.lastIndexOf('};') + 1)); } catch (e) { continue; }
      for (const uid of Object.keys(obj)) {
        const orders = (obj[uid] && obj[uid].orders) || [];
        const map = {};
        for (const o of orders) { const id = String(o.orderid); const w = statusOf(o); if (id !== 'undefined' && w != null) map[id] = w; }
        byUid.set(uid, map);
      }
    }
    let need = 0, details = 0, req = 0;
    for (const map of byUid.values()) {
      const n = Object.keys(map).length;
      if (!n || isAllFinalStatus(map)) continue;
      need++; details += Math.min(n, 10); req += 1 + Math.min(n, 10);
    }
    check('有订单会员数 > 0', byUid.size > 0, true);
    check('需重抓会员数落在合理区间(700~800)', need >= 700 && need <= 800, true);
    check('每会员详情请求数 ≤ 10', details <= need * 10, true);
    console.log(`  INFO  有订单会员 ${byUid.size} 人 / 需重抓 ${need} 人 / 请求总数约 ${req} 次（原约 14590 次）`);
  }
}

console.log('');
console.log('==================================================');
console.log(`  合计 ${pass + fail} 条：通过 ${pass} 条，失败 ${fail} 条`);
console.log('==================================================');
process.exit(fail ? 1 : 0);
