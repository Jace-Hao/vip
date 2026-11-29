// ai.mjs — AI 对话引擎
// 双层设计：
//   1) 规则引擎（默认，零依赖零配置）：关键词意图识别 + 手机号识别 + 模板化精准回复；
//   2) 大模型增强（可选）：配置 OpenAI 兼容接口（DeepSeek/通义/OpenAI…）后，
//      规则没把握的语句交给 LLM 做意图分类，闲聊由 LLM 生成自然回复。
// 所有涉及数据的回复一律由本地模板渲染（LLM 只负责分类与闲聊），保证数字准确、不编造。
import { WSTATUS, statusName, fmtMoney, fmtTime, maskName, maskPhone } from './data.mjs';
import { getBinding, setBinding, getSession, touchSession, pushHistory } from './store.mjs';

const PHONE_RE = /(?:^|[^\d])(1[3-9]\d{9})(?:[^\d]|$)/;
const IN_PROGRESS = ['待收衣', '门店已分拣', '清洗中', '清洗完成·待上架', '已上架·待取件'];

const HELP_TEXT = (shop) => `您好，我是${shop}的智能客服～\n\n您可以这样问我：\n· 「订单」查洗衣进度\n· 「余额」查账户余额\n· 「我的信息」查会员等级/积分\n· 「卡券」查名下卡券\n· 「充值」查最近充值记录\n· 直接发订单号（如 1100021098）查单笔订单\n· 「人工」转接门店`;

function ruleIntent(text) {
  const t = text.replace(/\s+/g, '');
  if (/^(帮助|菜单|功能|你会什么|你能做什么|你好|您好|在吗|嗨|hello|hi|早)/i.test(t)) return 'help';
  if (/(人工|投诉|老板|联系电话|电话是多少|找店员)/.test(t)) return 'human';
  if (/(余额|多少钱|还剩|账户|钱够)/.test(t)) return 'query_balance';
  if (/(卡券|优惠券|券|代金券)/.test(t)) return 'query_tickets';
  if (/(充值|冲值|赠送|充的值|缴费|付款记录)/.test(t)) return 'query_charge';
  if (/(积分|等级|级别|资料|信息|注册|我是谁|会员卡|卡号)/.test(t)) return 'query_member';
  if (/(订单|洗衣|衣服|洗到|进度|好了没|取件|洗完|送洗|干洗|在哪)/.test(t)) return 'query_orders';
  if (/^\d{9,}$/.test(t)) return 'query_order_detail';
  return null;
}

async function llmClassify(cfg, text, session, bound) {
  const { ai } = cfg;
  if (!ai.enabled || !ai.apiKey) return null;
  const sys = `你是「${cfg.shopName}」洗衣店的微信客服意图分类器。把用户消息分类为以下意图之一：
query_orders(查订单/洗衣进度), query_order_detail(按订单号查单笔), query_balance(查余额),
query_member(会员等级/积分/资料), query_tickets(卡券), query_charge(充值记录),
help(问候/帮助/菜单), human(转人工/投诉), chitchat(闲聊/其他)。
如果用户消息里含订单号(9-11位数字)，提取到 orderSn。
只输出严格 JSON：{"intent":"...","orderSn":"","reply":""}，reply 仅 chitchat/help/human 时给出一句简短口语回复，其余为空。禁止编造任何数据。`;
  const ctx = (session.history || []).slice(-6).map(h => `${h.role}: ${h.content}`).join('\n');
  const user = `用户${bound ? `（已绑定会员 ${bound.name}）` : '（未绑定）'}说：${text}${ctx ? '\n最近对话：\n' + ctx : ''}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ai.timeoutMs || 8000);
    const r = await fetch(ai.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
      body: JSON.stringify({
        model: ai.model, temperature: 0.1, max_tokens: 300,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      }),
    });
    clearTimeout(timer);
    const j = await r.json();
    let content = j.choices?.[0]?.message?.content || '';
    content = content.replace(/```json|```/g, '').trim();
    const m = content.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch (e) {
    console.error('[ai] LLM 分类失败，降级规则引擎:', e.message);
    return null;
  }
}

function orderLine(o, i) {
  const amt = fmtMoney(o.trmb);
  const parts = [`${i}. 单号 ${o.sncode}｜${statusName(o)}｜¥${amt}｜${o.cnum}件｜${fmtTime(o.ctime)}`];
  if (o.isurgent) parts[0] += '｜加急';
  return parts[0];
}

export class AIEngine {
  constructor(data, cfg) { this.data = data; this.cfg = cfg; }

  /** 主入口：处理一条用户文本，返回 { text, intent } */
  async handleText(openid, text) {
    const data = this.data;
    const cfg = this.cfg;
    const session = getSession(openid);
    const raw = (text || '').trim();
    pushHistory(openid, 'user', raw);

    // 1) 手机号 → 绑定/换绑
    const pm = raw.match(PHONE_RE);
    if (pm && raw.replace(/\D/g, '').length <= 13) {
      return this.doBind(openid, pm[1], session);
    }

    // 2) 意图识别：规则优先，规则没命中且开了 LLM 才问 LLM
    let intent = ruleIntent(raw);
    let llmReply = null, orderSn = null;
    if (!intent) {
      const bound0 = getBinding(openid);
      const r = await llmClassify(cfg, raw, session, bound0);
      if (r) {
        intent = r.intent;
        llmReply = r.reply || null;
        orderSn = r.orderSn || null;
      }
    }
    if (!intent) intent = 'chitchat';

    // 3) 按意图执行
    const bound = getBinding(openid);
    const out = await this.execute(intent, { openid, raw, session, bound, orderSn, llmReply });

    pushHistory(openid, 'assistant', out.text);
    return out;
  }

  async doBind(openid, phone, session) {
    const list = this.data.findByPhone(phone);
    if (!list.length) {
      touchSession(openid, { pendingIntent: session.pendingIntent || null });
      return { intent: 'bind', text: '未找到该手机号的会员记录。\n请确认是在本店注册时使用的手机号；如刚在店里办过卡，可能还未同步，稍后再试或到店咨询。' };
    }
    if (list.length > 1) {
      // 同名（重复档案）视为同一人，直接绑定资料最全的那条；真同名不同人才需要客户补充姓名
      const names = new Set(list.map(m => m.name || ''));
      if (names.size === 1) {
        const m = list.find(x => x.uid) || list[0];
        setBinding(openid, { uid: m.uid, phone: m.phone, name: m.name });
        return { intent: 'bind', text: `绑定成功！${maskName(m.name)}您好（${maskPhone(m.phone)}）～\n会员等级：${m.vipName}｜账户余额：¥${fmtMoney(m.balanceFen ?? m.balanceYuan * 100)}\n\n回复「订单」查洗衣进度，「余额」查余额，「人工」找店员。` };
      }
      return { intent: 'bind', text: `该手机号对应 ${list.length} 位会员：${list.map((m, i) => `${i + 1}. ${maskName(m.name)}`).join('、')}\n请直接回复您的姓名，我帮您确认。` };
    }
    const m = list[0];
    setBinding(openid, { uid: m.uid, phone: m.phone, name: m.name });
    let text = `绑定成功！${maskName(m.name)}您好（${maskPhone(m.phone)}）～\n会员等级：${m.vipName}｜账户余额：¥${fmtMoney((m.balanceFen ?? m.balanceYuan * 100))}\n\n回复「订单」查洗衣进度，「余额」查余额，「人工」找店员。`;
    // 绑定前有未完成的意图 → 顺手执行
    if (session.pendingIntent) {
      const pi = session.pendingIntent;
      touchSession(openid, { pendingIntent: null });
      const r = await this.execute(pi, { openid, raw: '', session: getSession(openid), bound: getBinding(openid) });
      text += '\n\n' + r.text;
      return { intent: 'bind+' + pi, text };
    }
    return { intent: 'bind', text };
  }

  async execute(intent, { openid, raw, session, bound, orderSn, llmReply }) {
    const data = this.data;
    const needBound = ['query_orders', 'query_balance', 'query_member', 'query_tickets', 'query_charge'];
    if (needBound.includes(intent) && !bound) {
      touchSession(openid, { pendingIntent: intent });
      return { intent, text: '为了您的账户安全，需要先绑定会员身份。\n请直接发送您在本店注册的 11 位手机号，例如：15153504561' };
    }

    switch (intent) {
      case 'query_orders': {
        const orders = data.ordersOf(bound.uid, 5);
        if (!orders.length) {
          return { intent, text: `${bound.name ? maskName(bound.name) : '您'}您好，目前没有洗衣订单记录。\n到店收衣后这里就能查到进度啦。` };
        }
        const doing = orders.filter(o => IN_PROGRESS.includes(statusName(o)));
        let text;
        if (doing.length) {
          text = `${maskName(bound.name)}您好，您有 ${doing.length} 单正在进行中：\n` +
            doing.map((o, i) => orderLine(o, i + 1)).join('\n');
        } else {
          text = `${maskName(bound.name)}您好，您最近的订单：\n` + orders.map((o, i) => orderLine(o, i + 1)).join('\n');
        }
        text += '\n\n回复订单号可查看该单详情。';
        return { intent, text };
      }
      case 'query_order_detail': {
        const sn = (orderSn || (raw.match(/\d{9,11}/) || [])[0] || '').replace(/\D/g, '');
        if (!sn) return { intent, text: '请发送要查询的订单号（洗衣小票上的 10 位数字，如 1100021098）。' };
        const hit = data.findBySn(sn);
        if (!hit) return { intent, text: `未找到订单 ${sn}，请核对小票上的单号。` };
        const o = hit.order;
        const mine = bound && String(bound.uid) === hit.uid;
        let text = `订单 ${o.sncode}\n状态：${statusName(o)}\n金额：¥${fmtMoney(o.trmb)}｜${o.cnum} 件\n下单时间：${fmtTime(o.ctime)}`;
        if (o.ttime && /^\d/.test(o.ttime)) text += `\n预计时间：${o.ttime}`;
        if (mine) text += '\n\n这是您名下的订单，回复「订单」可看全部。';
        return { intent, text };
      }
      case 'query_balance': {
        const m = data.getMember(bound.uid);
        const fen = m ? (m.balanceFen ?? (m.balanceYuan ?? 0) * 100) : 0;
        return { intent, text: `${maskName(bound.name)}您好，您的账户余额：¥${fmtMoney(fen)}\n会员等级：${m?.vipName || bound.vipName || '会员'}｜积分：${m?.score ?? 0}\n\n余额可用于到店消费。` };
      }
      case 'query_member': {
        const s = data.memberSummary(bound.uid) || bound;
        return { intent, text:
`您的会员资料：
姓名：${maskName(s.name)}｜等级：${s.vipName}
手机：${maskPhone(s.phone)}｜会员卡号：${s.cardnum || '未办卡'}
积分：${s.score ?? 0}｜累计订单：${s.onum ?? 0} 笔
注册时间：${fmtTime(s.ctime) || '—'}｜状态：${s.status || '正常'}` };
      }
      case 'query_tickets': {
        const m = data.getMember(bound.uid);
        const list = m?.ticketList || [];
        if (!list.length) return { intent, text: '您名下暂无卡券。消费或充值时赠送的卡券会显示在这里。' };
        return { intent, text: `您名下有 ${list.length} 张卡券：\n` + list.map((t, i) => `${i + 1}. ${t.name}${t.rmb ? `（¥${fmtMoney(t.rmb)}）` : ''}${t.edate ? ` 有效期至 ${fmtTime(t.edate)}` : ''}`).join('\n') };
      }
      case 'query_charge': {
        const m = data.getMember(bound.uid);
        if (m?.lastCharge) {
          const c = m.lastCharge;
          return { intent, text: `最近一次充值：¥${fmtMoney(c.rmbFen)}\n时间：${fmtTime(c.time)}｜门店：${c.shop || '本店'}\n\n如需充值，请到店办理。` };
        }
        return { intent, text: '暂无充值记录。首次到店充值后即可在此查询。' };
      }
      case 'help':
        return { intent, text: HELP_TEXT(this.cfg.shopName) };
      case 'human': {
        const p = this.cfg.shopPhone;
        return { intent, text: p ? `正在为您转接人工客服～\n门店电话：${p}\n（营业时间内拨打，或直接到店咨询前台）` : '请直接到店咨询前台店员，或让前台添加您的微信单独沟通。' };
      }
      case 'chitchat':
        if (llmReply) return { intent, text: llmReply };
        return { intent, text: HELP_TEXT(this.cfg.shopName) };
      default:
        return { intent, text: HELP_TEXT(this.cfg.shopName) };
    }
  }

  /** 供模拟测试/管理端直接调用 */
  async simulate(openid, text) { return this.handleText(openid, text); }
}

export { HELP_TEXT, IN_PROGRESS };
