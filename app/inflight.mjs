#!/usr/bin/env node
/* ============================================================
 * 洗衣管家 · 订单状态判定（inflight.mjs）
 * ------------------------------------------------------------
 * 用途：export.mjs（会员详情增量）与 fetch_orders.mjs（订单批量增量）
 *       共用同一套"这笔订单的状态还会不会变"的判定口径。
 *       本模块是【纯函数 + 常量】，不发请求、不碰文件、不连洗衣管家，
 *       因此可以被 app/test_inflight_sync.mjs 独立 import 做离线自测。
 *
 * 背景（本 Bug 的根因）：
 *   会员列表接口 gettopuserlist 返回的 62 个字段里【没有订单状态】，
 *   所以"210 门店已分拣 → 310 已上架"这类状态流转完全不会改变 memberSig。
 *   只按 memberSig 判重，这些会员会被永久跳过，订单状态永远停在旧值。
 *
 * 洗衣管家订单状态码：
 *   101=已取消 105=已派单 200=待收衣 210=门店已分拣 220=清洗中
 *   300=清洗完成·待上架 310=已上架·待取件 320=已配送
 *   330=已自取 340=已完成
 *
 * 两类状态：
 *   · 终态（320已配送 / 330已自取 / 340已完成 / 101已取消）：订单已结束，状态不会再变；
 *     只有订单全是终态的会员才可以安全跳过，不再发请求。
 *     注意：按店主要求，【已配送(320)视为完成订单】——衣物已送出，无需再跟踪取件，
 *     从此不再重复抓取。这同时解决了 2024/2025 年老订单卡在 320 每轮被重抓的问题。
 *   · 非终态：状态还会继续流转（待收衣→已分拣→清洗中→待上架→已上架→已配送），
 *     必须重新抓取才能拿到最新状态。
 *     流转链：200→210→220→300→310→320(终态)；330/340 是另一条完成路径。
 *
 * 【两种口径的区别，别用混】
 *   · 严格口径（INFLIGHT_WSTATUS / isInflightStatus / hasInflightOrder /
 *     hasInflightStatus / statusHasInflight / statusInflightCount）
 *     只认 210/310 两个"衣物还在店里、还没上架/配送"的状态。
 *     320 已配送已是终态，不再算在途。
 *     用途：统计"有多少笔在途订单"，以及判断某笔订单【是否还没终结】。
 *   · 保守口径（isFinalStatus / hasPendingOrder / hasNonFinalOrder /
 *     hasNonFinalStatus / isAllFinalStatus / statusAllFinal）
 *     只要不是终态就算"还会变"（含 105/200/220/300 等中间态，
 *     以及读不出状态码的异常行）。**决定"能不能跳过"一律用这个。**
 *     宁可多发一次请求，也不能让某个会员的订单状态永远停在旧值。
 *
 * 依赖：Node.js 18+（无第三方依赖）
 * ============================================================ */
import { createHash } from 'node:crypto';

/* 终态：不会再变化，触发重抓没有意义。
   320 已配送按店主要求视为完成订单（衣物已送出，不再跟踪取件）。 */
export const FINAL_WSTATUS = new Set([320, 330, 340, 101]);

/* 在途（严格口径）：衣物还在店里、尚未配送，状态会继续流转（210→310已上架→320已配送终态）。
   仅用于统计口径；"是否跳过"请用 isAllFinalStatus / hasPendingOrder。 */
export const INFLIGHT_WSTATUS = new Set([210, 310]);

/* ---------------- 单个状态码判定 ---------------- */

/**
 * 某个状态码是不是终态（320已配送 / 330已自取 / 340已完成 / 101已取消）。
 * @param {number|string|null|undefined} code 状态码
 * @returns {boolean}
 */
export function isFinalStatus(code) {
  const n = Number(code);
  return Number.isFinite(n) && FINAL_WSTATUS.has(n);
}

/**
 * 某个状态码是不是在途（严格口径：210/310；320已配送算终态）。
 * @param {number|string|null|undefined} code 状态码
 * @returns {boolean}
 */
export function isInflightStatus(code) {
  const n = Number(code);
  return Number.isFinite(n) && INFLIGHT_WSTATUS.has(n);
}

/* ---------------- 从各种形态里取状态码 ---------------- */

/**
 * 从一条订单里取出状态码。兼容三种形态：
 *   平铺行   { orderid, wstatus }
 *   抓取原始 { orderid, summary: { wstatus } }
 *   落盘形态 { orderid, detail: { data: { wstatus } } }
 * @param {object|null} row 订单对象
 * @returns {number|null} 取不到返回 null
 */
export function statusOf(row) {
  if (!row || typeof row !== 'object') return null;
  const cands = [
    row.wstatus,
    row.summary && row.summary.wstatus,
    row.detail && row.detail.data && row.detail.data.wstatus,
  ];
  for (const c of cands) {
    if (c == null) continue;
    const n = Number(c);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/* ---------------- 会员详情（getuinfo）层面的判定 ---------------- */

/**
 * 取会员缓存详情里的订单行数组。
 * @param {object} [detail] getuinfo 返回的会员详情对象
 * @returns {Array<object>} 订单行数组（没有订单时为空数组）
 */
function orderRows(detail) {
  if (!detail || typeof detail !== 'object') return [];
  const rows = detail.order && detail.order.list;
  return Array.isArray(rows) ? rows : [];
}

/**
 * 缓存详情里是否还有【在途订单】（严格口径：210/310；320已配送算终态）。
 * @param {object} [detail] getuinfo 返回的会员详情对象
 * @returns {boolean} 没有详情或没有订单时为 false
 */
export function hasInflightOrder(detail) {
  try {
    for (const r of orderRows(detail)) {
      if (r && isInflightStatus(statusOf(r))) return true;
    }
    return false;
  } catch (e) { return false; }
}

/**
 * 缓存详情里是否还有【状态还会变】的订单（保守口径：任何非终态都算）。
 * 读不出 wstatus 的异常行也按"还会变"处理（宁可多抓，不要漏抓）。
 * @param {object} [detail] getuinfo 返回的会员详情对象
 * @returns {boolean} 没有详情或没有订单时为 false（无从变化）
 */
export function hasPendingOrder(detail) {
  try {
    for (const r of orderRows(detail)) {
      const w = statusOf(r);
      if (w == null) return true;          /* 状态码读不出来 → 保守当作还在流转 */
      if (!isFinalStatus(w)) return true;  /* 105/200/210/220/300/310 等非终态（320已是终态） */
    }
    return false;
  } catch (e) { return false; }
}

/** hasPendingOrder 的别名（同一套保守口径，两个名字都保留以兼容各处调用） */
export const hasNonFinalOrder = hasPendingOrder;

/* ---------------- 状态映射层面的判定 ---------------- */

/**
 * 从订单列表提取 { orderid: wstatus } 状态映射。
 * @param {Array<object>} [rows] 订单行数组
 * @returns {Object<string, number>}
 */
export function orderStatusMap(rows) {
  const m = {};
  for (const r of (rows || [])) {
    if (!r) continue;
    const id = (r.orderid != null) ? r.orderid : r.id;
    if (id == null) continue;
    const w = statusOf(r);
    if (w != null) m[String(id)] = w;
  }
  return m;
}

/**
 * 两个状态映射是否完全一致（订单数量与每个订单的状态都要一致）。
 * @param {Object<string, number>} a
 * @param {Object<string, number>} b
 * @returns {boolean}
 */
export function statusMapEqual(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== (b || {})[k]) return false;
  return true;
}

/**
 * 状态映射里是否还有在途订单（严格口径 210/310；320已配送算终态）。
 * @param {Object<string, number>} map
 * @returns {boolean}
 */
export function hasInflightStatus(map) {
  return Object.keys(map || {}).some((k) => isInflightStatus(map[k]));
}

/** hasInflightStatus 的别名 */
export const statusHasInflight = hasInflightStatus;

/**
 * 状态映射里是否还有非终态订单（保守口径：任何不是终态的都算）。
 * @param {Object<string, number>} map
 * @returns {boolean}
 */
export function hasNonFinalStatus(map) {
  return Object.keys(map || {}).some((k) => !isFinalStatus(map[k]));
}

/**
 * 状态映射里的订单是否【全部为终态】（全部终态才敢跳过，0 请求）。
 * 空映射不算"全终态"（无从判断），仍需抓取。
 * @param {Object<string, number>} map
 * @returns {boolean}
 */
export function isAllFinalStatus(map) {
  const ks = Object.keys(map || {});
  if (!ks.length) return false;
  return ks.every((k) => isFinalStatus(map[k]));
}

/** isAllFinalStatus 的别名 */
export const statusAllFinal = isAllFinalStatus;

/**
 * 状态映射里在途订单（210/310）的笔数；320已配送算终态，不计入。
 * @param {Object<string, number>} map
 * @returns {number}
 */
export function statusInflightCount(map) {
  return Object.keys(map || {}).filter((k) => isInflightStatus(map[k])).length;
}

/* ---------------- 增量决策 ---------------- */

/**
 * 是否需要重新抓取该会员的详情（export.mjs / fetch_orders.mjs 共用口径）。
 *
 * 语义说明：
 *   - 会员字段(memberSig)变了 → 一定要抓；
 *   - 会员字段没变，但缓存详情里还有【非终态】订单 → 状态随时会流转 → 要抓；
 *   - 会员字段没变，缓存详情里订单全是终态（或根本没有订单）→ 状态不会再变 → 跳过。
 *
 * 注意："缓存里根本没有详情"（detail 为 null/undefined）时返回 false，
 *   因为【有没有该抓】和【有没有基线】是两件事：
 *   "没有基线要抓一次把基线建起来"由调用方根据有无基线自行判断
 *   （fetch_orders.mjs 用 decideOrderFetch 的 hasBaseline 处理）。
 * @param {object} args
 * @param {boolean} args.memberSigChanged 会员列表字段（memberSig）是否变化
 * @param {object} [args.detail] 会员缓存详情（getuinfo 结构）
 * @returns {boolean} true=需要重抓
 */
export function shouldRefetch({ memberSigChanged, detail } = {}) {
  if (memberSigChanged) return true;
  return hasPendingOrder(detail);
}

/**
 * 重抓原因（把增量统计拆开，让用户看懂"为什么这轮请求变多了"）。
 * @param {object} args 同 shouldRefetch
 * @returns {'member-changed'|'order-pending'|null} null=确定无变化，可跳过
 */
export function refetchReason({ memberSigChanged, detail } = {}) {
  if (memberSigChanged) return 'member-changed';
  if (hasPendingOrder(detail)) return 'order-pending';
  return null;
}

/**
 * fetch_orders.mjs 的三档决策：
 *   'full'  —— 会员字段变了，或没有状态基线 → 抓列表 + 逐单抓详情
 *   'probe' —— 基线里还有非终态订单 → 先抓 1 次列表比对状态，
 *              状态变了或仍在途才继续逐单抓详情（省掉 N 次 getorderdetail）
 *   'skip'  —— 基线全是终态 → 状态不会再变，0 请求直接跳过
 * @param {object} args
 * @param {boolean} args.memberSigChanged 会员列表字段是否变化
 * @param {boolean} args.hasBaseline 是否有可用的状态基线
 * @param {Object<string, number>} [args.statusMap] 状态基线
 * @returns {'full'|'probe'|'skip'}
 */
export function decideOrderFetch({ memberSigChanged, hasBaseline, statusMap } = {}) {
  if (memberSigChanged) return 'full';
  if (!hasBaseline) return 'full';
  if (isAllFinalStatus(statusMap)) return 'skip';
  return 'probe';
}

/* ---------------- 订单内容签名（写盘闸门用）----------------
   .orders_results.jsonl 是只增不改的追加文件，一行约 145KB。
   修复后每轮会重抓约 850 个"还有在途订单"的会员，若无条件追加，
   每轮会给 jsonl 增加约 420MB（实测），几天就把磁盘撑爆。
   所以要用一个签名判断"内容是否真的变了"，没变就不写盘。

   签名只覆盖【会影响查询台展示】的字段：
     订单号 / 状态码 / 金额 / 下单时间 / 衣物件数 / 照片组数 / 订单笔数 / 会员指纹。
   刻意【不】覆盖 detail.data.orderStatus（服务端返回的订单状态流水，每次抓取都在变）
   与 detail.data.is_third（同上），否则签名永远不同、闸门形同虚设。
   状态码 wstatus 必须覆盖 —— 它正是本 Bug 要同步的东西。

   为什么不用现成的 listSig 当闸门：实测同一会员两次抓取的 listSig 有 1107/1126 次
   不同（它含 poscode/gtime/pctime 等每次都可能变的字段），用它当闸门等于没有闸门。

   同一函数同时用于"上一轮已存的那一行"和"本轮刚抓的结果"，
   这样升级后的第一轮就立即生效，不需要等 jsonl 里攒够新字段。 */

/**
 * 计算订单内容签名。
 * @param {Array<object>} [orders] 订单数组（抓取结果或 jsonl 里已存的一行）
 * @param {number} [orderCount] 订单笔数
 * @param {string} [sig] 会员指纹（memberSig）
 * @returns {string} 32 位十六进制签名
 */
export function computeContentSig(orders, orderCount, sig) {
  const items = [];
  for (const o of (orders || [])) {
    if (!o) continue;
    const d = (o.detail && typeof o.detail === 'object') ? o.detail : null;
    const dd = (d && d.data && typeof d.data === 'object') ? d.data : null;
    const w = (dd && dd.wstatus != null) ? dd.wstatus : statusOf(o);
    const trmb = (dd && dd.trmb != null) ? dd.trmb : (o.trmb != null ? o.trmb : null);
    const ctime = (dd && dd.ctime != null) ? dd.ctime : (o.ctime != null ? o.ctime : '');
    const garments = (d && Array.isArray(d.detail)) ? d.detail.length : 0;
    const photos = (d && d.imgarr && typeof d.imgarr === 'object') ? Object.keys(d.imgarr).length : 0;
    items.push([String(o.orderid != null ? o.orderid : ''), w, trmb, ctime, garments, photos]);
  }
  /* 按订单号排序：服务端返回订单的顺序不稳定，不排序会让签名永远不同 */
  items.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('md5')
    .update(JSON.stringify([items, orderCount || 0, sig || '']))
    .digest('hex');
}

