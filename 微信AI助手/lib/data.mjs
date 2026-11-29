// data.mjs — 会员/订单数据层
// 数据源（全部来自现有导出工具，只读）：
//   导出结果/会员导出_*.json        → 会员常规数据（9列）
//   导出结果/会员详情_*.json        → 会员全量详情（标签/卡券/充值/订单摘要）
//   导出结果/订单数据/.orders_results.jsonl → 订单主数据（每行一个会员的全部订单）
// 启动时加载一次，之后每 60s 检查文件更新时间，导出工具刷新数据后自动热加载。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = path.resolve(import.meta.dirname, '..', '..');            // 项目根
// 云端模式：数据先下载到 EXPORT_DIR 指定的缓存目录（cloudsync.pullData 写入）
const OUT_DIR = process.env.EXPORT_DIR || path.join(ROOT, '导出结果');
const ORDER_DIR = path.join(OUT_DIR, '订单数据');

// 洗衣状态 → 客户看得懂的中文
export const WSTATUS = {
  101: '已取消', 200: '待收衣', 210: '门店已分拣', 220: '清洗中',
  300: '清洗完成·待上架', 310: '已上架·待取件', 320: '已配送',
  330: '已自取', 340: '已完成',
};

export function fmtMoney(fen) {
  const n = Number(fen || 0) / 100;
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
export function statusName(o) {
  if (o.wstatusName) return o.wstatusName;
  const s = Number(o.wstatus);
  if (s && WSTATUS[s]) return WSTATUS[s];
  return '已完成';
}
export function fmtTime(s) {
  if (!s) return '';
  s = String(s);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : s.slice(0, 16);
}
function maskPhone(p) { return p && p.length === 11 ? p.slice(0, 3) + '****' + p.slice(7) : p; }
function maskName(n) {
  if (!n) return '会员';
  return n.length <= 1 ? n : n[0] + (n.length > 2 ? '*' .repeat(n.length - 2) : '*');
}

function latestFile(dir, prefix, ext) {
  try {
    const files = fs.readdirSync(dir).filter(f => f.startsWith(prefix) && f.endsWith(ext));
    let best = null, bestM = -1;
    for (const f of files) {
      const m = fs.statSync(path.join(dir, f)).mtimeMs;
      if (m > bestM) { bestM = m; best = f; }
    }
    return best ? path.join(dir, best) : null;
  } catch { return null; }
}

export class DataLayer {
  constructor() {
    this.members = new Map();      // uid -> 会员合并记录
    this.byPhone = new Map();      // phone -> [uid]
    this.ordersByUid = new Map();  // uid -> [紧凑订单]
    this.ordersBySn = new Map();   // sncode -> {uid, order}
    this.stats = { members: 0, orders: 0, detailCount: 0, loadedAt: null, sources: {} };
    this._watch = null;
    this._loading = null;
  }

  async load() {
    if (this._loading) return this._loading;
    this._loading = this._doLoad().finally(() => { this._loading = null; });
    return this._loading;
  }

  async _doLoad() {
    const t0 = Date.now();
    const exportJson = latestFile(OUT_DIR, '会员导出_', '.json');
    const detailJson = latestFile(OUT_DIR, '会员详情_', '.json');
    const jsonl = fs.existsSync(path.join(ORDER_DIR, '.orders_results.jsonl'))
      ? path.join(ORDER_DIR, '.orders_results.jsonl') : null;

    const members = new Map();
    const byPhone = new Map();

    // 1) 会员常规数据（姓名/电话/余额(元)/等级/订单数/注册时间）
    //    fullRows 与 rows 一一对应，fullRows 第 1 列即 uid
    if (exportJson) {
      const d = JSON.parse(fs.readFileSync(exportJson, 'utf-8'));
      const fullRows = d.fullRows || [];
      (d.rows || []).forEach((r, i) => {
        const [name, phone, vip, balanceYuan, cardnum, onum, ctime, source, status] = r;
        const uid = fullRows[i] ? String(fullRows[i][0]) : null;
        const rec = {
          uid, name: name || '', phone: String(phone || ''), vipName: vip || '会员',
          balanceYuan: Number(balanceYuan || 0), cardnum: String(cardnum || ''),
          onum: Number(onum || 0), ctime: ctime || '', source: source || '', status: status || '正常',
        };
        const key = uid || `p:${rec.phone}`;
        members.set(key, rec);
        if (rec.phone) {
          const arr = byPhone.get(rec.phone) || [];
          if (!arr.includes(key)) arr.push(key);
          byPhone.set(rec.phone, arr);
        }
      });
    }

    // 2) 会员全量详情（按 uid 合并：积分/卡券/最近充值/订单摘要）
    let detailCount = 0;
    if (detailJson) {
      const d = JSON.parse(fs.readFileSync(detailJson, 'utf-8'));
      for (const det of d.details || []) {
        const uid = String(det.uid);
        const pkey = det.phone ? `p:${det.phone}` : null;
        const base = members.get(uid) || (pkey ? members.get(pkey) : null) || {};
        const rec = {
          ...base,
          uid,
          name: det.name || base.name || '',
          phone: String(det.phone || base.phone || ''),
          vipName: det.vip_name || det.vipname || base.vipName || '会员',
          balanceFen: Number(det.balance || 0),
          balanceYuan: base.balanceYuan != null ? base.balanceYuan : Number(det.balance || 0) / 100,
          score: Number(det.score || 0),
          onum: Number(det.onum || base.onum || 0),
          ctime: det.ctime || base.ctime || '',
          source: base.source || (det.type === 2 ? '微信公众号' : '店内'),
          status: det.status === 1 ? '禁用' : '正常',
          ticketNum: det.ticket?.num || 0,
          ticketRmbFen: det.ticket?.rmb || 0,
          ticketList: (det.ticket?.list || []).slice(0, 20).map(t => ({
            name: t.name || t.title || '卡券', rmb: t.rmb, edate: t.edate || t.endtime || '',
          })),
          vipcardNum: det.vipcard?.num || 0,
          lastCharge: det.chargermb ? { shop: det.chargeshop, time: det.chargetime, rmbFen: det.chargermb } : null,
          orderSummary: det.order || null,
        };
        members.set(uid, rec);
        // 详情记录已取代同电话的 rows 记录：删除 p: 键，并把电话索引指向 uid
        if (pkey && members.has(pkey) && pkey !== uid) {
          members.delete(pkey);
          const arr = byPhone.get(det.phone) || [];
          const i = arr.indexOf(pkey);
          if (i >= 0) arr.splice(i, 1, uid);
          else if (!arr.includes(uid)) arr.push(uid);
          byPhone.set(det.phone, arr);
        } else if (rec.phone) {
          const arr = byPhone.get(rec.phone) || [];
          if (!arr.includes(uid)) arr.push(uid);
          byPhone.set(rec.phone, arr);
        }
        detailCount++;
      }
    }
    // 清理：仍以 p: 开头且已有对应 uid 记录的残留键
    for (const [k, v] of members) {
      if (k.startsWith('p:') && v.uid && members.has(v.uid)) members.delete(k);
    }

    // 3) 订单主数据（流式解析 jsonl，只保留展示所需字段，控制内存）
    const ordersByUid = new Map();
    const ordersBySn = new Map();
    let orderTotal = 0;
    if (jsonl) {
      const rl = readline.createInterface({ input: fs.createReadStream(jsonl, 'utf-8'), crlfDelay: Infinity });
      for await (const line of rl) {
        const s = line.trim();
        if (!s) continue;
        let rec;
        try { rec = JSON.parse(s); } catch { continue; }
        const uid = String(rec.uid);
        const list = [];
        for (const raw of rec.orders || []) {
          const o = raw.detail?.data || raw;   // 兼容 {detail:{data}} 包装格式
          const compact = {
            orderid: o.orderid, sncode: String(o.sncode || ''),
            wstatus: o.wstatus ?? null, wstatusName: o.wstatus_name || '',
            trmb: Number(o.trmb || 0), cnum: Number(o.cnum || 0),
            ctime: o.ctime || '', ttime: o.ttime || '', pctime: o.pctime || '',
            otypeName: o.otype_name || '', note: o.note || '', isurgent: !!o.isurgent,
          };
          list.push(compact);
          if (compact.sncode) ordersBySn.set(compact.sncode, { uid, order: compact });
          orderTotal++;
        }
        list.sort((a, b) => String(b.ctime).localeCompare(String(a.ctime)));
        ordersByUid.set(uid, list);
      }
    }

    this.members = members;
    this.byPhone = byPhone;
    this.ordersByUid = ordersByUid;
    this.ordersBySn = ordersBySn;
    this.stats = {
      members: members.size, orders: orderTotal, detailCount,
      loadedAt: new Date().toISOString(),
      sources: { exportJson: exportJson && path.basename(exportJson), detailJson: detailJson && path.basename(detailJson), jsonl: jsonl && path.basename(jsonl) },
      loadMs: Date.now() - t0,
    };
    // 记录文件指纹用于热加载比对
    this._fingerprint = this._fp();
    console.log(`[data] 加载完成：会员 ${members.size}，订单 ${orderTotal}，耗时 ${this.stats.loadMs}ms`);
  }

  _fp() {
    const p = (f) => { try { return fs.statSync(f).mtimeMs + ':' + fs.statSync(f).size; } catch { return ''; } };
    return [
      p(latestFile(OUT_DIR, '会员导出_', '.json') || ''),
      p(latestFile(OUT_DIR, '会员详情_', '.json') || ''),
      p(path.join(ORDER_DIR, '.orders_results.jsonl')),
    ].join('|');
  }

  startWatch(intervalMs = 60000) {
    if (this._watch) return;
    this._watch = setInterval(async () => {
      const fp = this._fp();
      if (fp !== this._fingerprint) {
        console.log('[data] 检测到导出数据更新，重新加载…');
        try { await this.load(); } catch (e) { console.error('[data] 热加载失败:', e.message); }
      }
    }, intervalMs);
    this._watch.unref();
  }

  // ---------- 查询 API ----------
  findByPhone(phone) {
    const p = String(phone || '').replace(/\D/g, '');
    const uids = this.byPhone.get(p) || [];
    return uids.map(u => this.members.get(u)).filter(Boolean);
  }
  getMember(uid) { return this.members.get(String(uid)) || null; }
  ordersOf(uid, limit = 5) { return (this.ordersByUid.get(String(uid)) || []).slice(0, limit); }
  orderCountOf(uid) { return (this.ordersByUid.get(String(uid)) || []).length; }
  findBySn(sncode) {
    const sn = String(sncode || '').replace(/\D/g, '');
    return this.ordersBySn.get(sn) || null;
  }
  /** 供 AI/管理端使用的会员摘要（脱敏由调用方决定） */
  memberSummary(uid) {
    const m = this.getMember(uid);
    if (!m) return null;
    return {
      uid: m.uid, name: m.name, phone: m.phone, vipName: m.vipName,
      balanceYuan: m.balanceYuan, score: m.score, onum: m.onum, ctime: m.ctime,
      status: m.status, ticketNum: m.ticketNum || 0, cardnum: m.cardnum || '',
    };
  }
}

export { maskName, maskPhone };
