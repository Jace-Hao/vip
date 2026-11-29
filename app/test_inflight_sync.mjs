#!/usr/bin/env node
/* ============================================================
 * 洗衣管家 · 订单状态判定 · 离线自测
 * ------------------------------------------------------------
 * 用途：验证「会员字段没变、但订单状态可能已流转」这一增量判定逻辑，
 *      确保 export.mjs 与 fetch_orders.mjs 用的是同一套规则（app/inflight.mjs）。
 *
 * 本脚本【纯构造数据，不连 9222、不发任何请求】，可以随时安全运行：
 *     node app/test_inflight_sync.mjs
 *
 * 判定口径（与 app/inflight.mjs 一致）：
 *   - 终态 FINAL_WSTATUS = 330已自取 / 340已完成 / 101已取消 → 状态不会再变 → 可跳过。
 *   - 其它一切状态（210门店已分拣 / 310已上架 等在途态，
 *     以及 200待收衣 / 220清洗中 / 300待上架 等中间态）都可能继续流转 → 必须重抓。
 *   - 读不出状态码的异常行也按"还会变"处理：宁可多抓一次，也不漏抓一次状态变化。
 *
 * 退出码：0 = 全部通过；1 = 有用例失败。
 * ============================================================ */
import {
  shouldRefetch,
  refetchReason,
  hasInflightOrder,
  hasPendingOrder,
  orderStatusMap,
  statusMapEqual,
  statusAllFinal,
  statusHasInflight,
  statusInflightCount,
  decideOrderFetch,
  computeContentSig,
  INFLIGHT_WSTATUS,
  FINAL_WSTATUS,
} from './inflight.mjs';

/* ---------------- 迷你测试框架 ---------------- */
let passN = 0, failN = 0;
const failures = [];

function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) {
    passN++;
    console.log(`  PASS  ${name}  →  ${actual}`);
  } else {
    failN++;
    failures.push({ name, actual, expected });
    console.log(`  FAIL  ${name}  →  实际 ${actual}，期望 ${expected}`);
  }
}

/* ---------------- 构造测试数据 ----------------
   缓存详情的形状与 getuinfo 返回一致：detail.order.list[] 里每行有 orderid / wstatus。 */
function detailWith(...statuses) {
  return {
    order: {
      list: statuses.map((w, i) => ({ orderid: String(1000 + i), wstatus: w, trmb: 1000, ctime: '2026-11-28 10:00:00' })),
    },
  };
}
const NO_ORDER_DETAIL = { order: { list: [] } };

console.log('');
console.log('==================================================');
console.log('   洗衣管家 · 订单状态判定 · 离线自测');
console.log('==================================================');
console.log('');
console.log('【用例 1-2】会员字段没变，但订单仍在途(210/310) → 必须重抓');
check('缓存含 wstatus=310（已上架·待取件）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(310) }), true);
check('缓存含 wstatus=210（门店已分拣）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(210) }), true);
/* 320已配送按店主要求视为完成订单（终态），故不重抓 —— 见用例 4 */

console.log('');
console.log('【用例 4】会员字段没变，订单全是终态 → 不重抓（状态不会再变）');
check('缓存含 wstatus=330（已自取）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(330) }), false);
check('缓存含 wstatus=340（已完成）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(340) }), false);
check('缓存含 wstatus=101（已取消）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(101) }), false);
check('缓存含终态+终态混合(330/340/101)',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(330, 340, 101) }), false);
check('终态订单 + 任意顺序仍判定为无需重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(340, 330, 101) }), false);

console.log('');
console.log('【用例 5】会员字段没变，缓存里根本没有订单列表 → 不重抓');
check('缓存订单列表为空',
  shouldRefetch({ memberSigChanged: false, detail: NO_ORDER_DETAIL }), false);
check('缓存没有 order 字段',
  shouldRefetch({ memberSigChanged: false, detail: {} }), false);

console.log('');
console.log('【用例 6】会员字段本身变了 → 无论订单状态如何都要重抓');
check('memberSig 变化 + 订单在途(310)',
  shouldRefetch({ memberSigChanged: true, detail: detailWith(310) }), true);
check('memberSig 变化 + 订单全终态(330)',
  shouldRefetch({ memberSigChanged: true, detail: detailWith(330) }), true);
check('memberSig 变化 + 无订单列表',
  shouldRefetch({ memberSigChanged: true, detail: NO_ORDER_DETAIL }), true);

console.log('');
console.log('【用例 7】缓存详情为 null / undefined → 不崩，且判定为无需重抓');
check('缓存详情为 null',
  shouldRefetch({ memberSigChanged: false, detail: null }), false);
check('缓存详情为 undefined',
  shouldRefetch({ memberSigChanged: false, detail: undefined }), false);
check('hasInflightOrder(null) 直接调用不崩',
  hasInflightOrder(null), false);
check('hasInflightOrder(undefined) 直接调用不崩',
  hasInflightOrder(undefined), false);
check('hasPendingOrder(null) 直接调用不崩',
  hasPendingOrder(null), false);

console.log('');
console.log('【用例 8】orderStatusMap / statusMapEqual 状态指纹比对');
const rowsA = [{ orderid: '111', wstatus: 210 }, { orderid: '222', wstatus: 330 }];
const rowsB = [{ orderid: '111', wstatus: 210 }, { orderid: '222', wstatus: 330 }];
const rowsC = [{ orderid: '111', wstatus: 310 }, { orderid: '222', wstatus: 330 }];
const rowsD = [{ orderid: '111', wstatus: 210 }];
const mapA = orderStatusMap(rowsA);
check('orderStatusMap 提取出 2 条订单', Object.keys(mapA).length, 2);
check('orderStatusMap 的 orderid→wstatus 映射正确', mapA['111'], 210);
check('orderStatusMap 对空数组返回空映射', Object.keys(orderStatusMap([])).length, 0);
check('orderStatusMap 对 null 返回空映射（不崩）', Object.keys(orderStatusMap(null)).length, 0);
check('状态完全相同 → 相等', statusMapEqual(mapA, orderStatusMap(rowsB)), true);
check('某单状态不同(210→310) → 不等', statusMapEqual(mapA, orderStatusMap(rowsC)), false);
check('订单数量不同(2单 vs 1单) → 不等', statusMapEqual(mapA, orderStatusMap(rowsD)), false);
check('与空映射比较 → 不等', statusMapEqual(mapA, {}), false);
check('两个空映射 → 相等', statusMapEqual({}, {}), true);

console.log('');
console.log('【补充 1】中间态(200/220/300)也必须重抓 —— 不能只看 210/310');
check('wstatus=200（待收衣）→ 需重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(200) }), true);
check('wstatus=220（清洗中）→ 需重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(220) }), true);
check('wstatus=300（清洗完成·待上架）→ 需重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(300) }), true);
check('终态 + 在途混合(330 + 210) → 需重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(330, 210) }), true);

console.log('');
console.log('【补充 2】读不出状态码的异常行也必须重抓 —— 宁可多抓，也不漏抓');
check('状态缺失(undefined)的订单行 → 需重抓',
  shouldRefetch({ memberSigChanged: false, detail: { order: { list: [{ orderid: '1' }] } } }), true);
check('未知状态码 wstatus=999 → 需重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(999) }), true);

console.log('');
console.log('【补充 3】两种口径的分工：hasInflightOrder(严格) vs hasPendingOrder(保守)');
check('hasInflightOrder 只认 210/310：含220 → false',
  hasInflightOrder(detailWith(220)), false);
check('hasPendingOrder 认一切非终态：含220 → true',
  hasPendingOrder(detailWith(220)), true);
check('hasInflightOrder 含210 → true',
  hasInflightOrder(detailWith(210)), true);
check('hasPendingOrder 全终态(330/340/101) → false',
  hasPendingOrder(detailWith(330, 340, 101)), false);

console.log('');
console.log('【补充 4】状态码常量自检（320已配送=终态）');
check('INFLIGHT_WSTATUS 含 210/310',
  [INFLIGHT_WSTATUS.has(210), INFLIGHT_WSTATUS.has(310)].join(','), 'true,true');
check('INFLIGHT_WSTATUS 不含终态 320/330/340/101',
  [INFLIGHT_WSTATUS.has(320), INFLIGHT_WSTATUS.has(330), INFLIGHT_WSTATUS.has(340), INFLIGHT_WSTATUS.has(101)].join(','), 'false,false,false,false');
check('FINAL_WSTATUS 含 320/330/340/101',
  [FINAL_WSTATUS.has(320), FINAL_WSTATUS.has(330), FINAL_WSTATUS.has(340), FINAL_WSTATUS.has(101)].join(','), 'true,true,true,true');
check('320已配送 → 不重抓（终态，不再重复抓取）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(320) }), false);
check('320+在途310 混合 → 仍需重抓（310会变）',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(320, 310) }), true);
check('全终态含320(320/330/340/101) → 不重抓',
  shouldRefetch({ memberSigChanged: false, detail: detailWith(320, 330, 340, 101) }), false);

console.log('');
console.log('【补充 5】状态映射层面的判定（fetch_orders.mjs 用）');
check('statusAllFinal(全终态)=true', statusAllFinal({ '1': 330, '2': 340 }), true);
check('statusAllFinal(含在途310)=false', statusAllFinal({ '1': 330, '2': 310 }), false);
check('statusAllFinal(空映射)=false（无从判断）', statusAllFinal({}), false);
check('statusHasInflight(含210)=true', statusHasInflight({ '1': 210 }), true);
check('statusHasInflight(全终态)=false', statusHasInflight({ '1': 330 }), false);
check('statusInflightCount(含210/310)=2', statusInflightCount({ '1': 210, '2': 310, '3': 330 }), 2);
check('statusInflightCount(全终态)=0', statusInflightCount({ '1': 330 }), 0);

console.log('');
console.log('【补充 6】refetchReason：告诉用户「为什么这轮请求变多了」');
check('会员字段变了 → member-changed',
  refetchReason({ memberSigChanged: true, detail: detailWith(330) }), 'member-changed');
check('会员字段没变但订单还在途 → order-pending',
  refetchReason({ memberSigChanged: false, detail: detailWith(210) }), 'order-pending');
check('全部终态 → null（可跳过）',
  refetchReason({ memberSigChanged: false, detail: detailWith(330) }), null);

console.log('');
console.log('【补充 7】decideOrderFetch：订单侧的三档决策');
check('会员字段变了 → full（整体重抓）',
  decideOrderFetch({ memberSigChanged: true, hasBaseline: true, statusMap: { '1': 330 } }), 'full');
check('没有状态基线 → full（抓一次建基线）',
  decideOrderFetch({ memberSigChanged: false, hasBaseline: false }), 'full');
check('基线全是终态 → skip（0 请求跳过）',
  decideOrderFetch({ memberSigChanged: false, hasBaseline: true, statusMap: { '1': 330, '2': 340 } }), 'skip');
check('基线还有在途订单 → probe（先查列表比对状态）',
  decideOrderFetch({ memberSigChanged: false, hasBaseline: true, statusMap: { '1': 310 } }), 'probe');
check('基线含非终态的中间态(220) → probe',
  decideOrderFetch({ memberSigChanged: false, hasBaseline: true, statusMap: { '1': 220 } }), 'probe');

console.log('');
console.log('【补充 8】写盘闸门签名 computeContentSig');
/* 构造一条订单详情：getorderdetail 返回的结构（detail.data 里带 wstatus） */
function orderDetail(orderid, wstatus, trmb, ctime, garments, photos) {
  const imgarr = {};
  for (let i = 0; i < photos; i++) imgarr['w' + i] = [{ url: 'http://x/' + i }];
  return {
    orderid: String(orderid),
    sncode: 'S' + orderid,
    detail: {
      data: { orderid: String(orderid), wstatus, trmb, ctime, orderStatus: [{ wstatus }] },
      detail: Array.from({ length: garments }, (_, i) => ({ clothname: '衣物' + i, trmb: 100 })),
      imgarr,
    },
  };
}
const sigA = computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00')], 1, 'SIG');
check('同一份内容 → 签名相同',
  computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00')], 1, 'SIG'), sigA);
check('状态变了(210→310) → 签名不同（必须写盘）',
  computeContentSig([orderDetail('1', 310, 5000, '2026-11-28 10:00')], 1, 'SIG') !== sigA, true);
check('金额变了 → 签名不同',
  computeContentSig([orderDetail('1', 210, 6000, '2026-11-28 10:00')], 1, 'SIG') !== sigA, true);
check('衣物件数变了 → 签名不同',
  computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00', 2, 0)], 1, 'SIG') !== sigA, true);
check('照片组数变了 → 签名不同',
  computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00', 1, 3)], 1, 'SIG') !== sigA, true);
check('会员指纹变了 → 签名不同',
  computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00')], 1, 'SIG2') !== sigA, true);
check('订单笔数变了 → 签名不同',
  computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00')], 2, 'SIG') !== sigA, true);
check('服务端返回顺序不同 → 签名相同（闸门不会被顺序噪声打穿）',
  computeContentSig([orderDetail('2', 330, 100, '2026-11-01 10:00'), orderDetail('1', 210, 5000, '2026-11-28 10:00')], 2, 'SIG')
  === computeContentSig([orderDetail('1', 210, 5000, '2026-11-28 10:00'), orderDetail('2', 330, 100, '2026-11-01 10:00')], 2, 'SIG'), true);
check('orderStatus 流水字段变了 → 签名相同（闸门不被服务端历史流水打穿）',
  computeContentSig([{ orderid: '1', detail: { data: { wstatus: 210, trmb: 5000, ctime: '2026-11-28 10:00', orderStatus: [{ wstatus: 105 }] }, detail: [], imgarr: {} } }], 1, 'SIG')
  === computeContentSig([{ orderid: '1', detail: { data: { wstatus: 210, trmb: 5000, ctime: '2026-11-28 10:00', orderStatus: [{ wstatus: 210 }] }, detail: [], imgarr: {} } }], 1, 'SIG'), true);
check('平铺订单(无 detail，状态在顶层)也能算出稳定签名',
  computeContentSig([{ orderid: '9', wstatus: 330, trmb: 100, ctime: '2026-01-01 00:00' }], 1, 'SIG')
  === computeContentSig([{ orderid: '9', wstatus: 330, trmb: 100, ctime: '2026-01-01 00:00' }], 1, 'SIG'), true);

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
