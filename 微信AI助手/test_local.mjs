// test_local.mjs — 本地端到端测试
// 覆盖：加解密往返、XML、数据层查询、微信 GET 验签、POST 消息（绑定→订单→余额→订单号）、管理 API
// 运行：node test_local.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const PORT = 8799;

let pass = 0, fail = 0;
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name} ${extra}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  // ---------- 1. 单元：加解密 ----------
  console.log('\n[1] 微信加解密 / 签名');
  const { encryptMsg, decryptMsg, sha1Sign, verifySignature, buildEncryptedReply, parseXml } = await import('./lib/wechat.mjs');
  const aesKey = crypto.randomBytes(32).toString('base64').slice(0, 43); // 模拟服务号 EncodingAESKey（43位）
  const enc = encryptMsg(aesKey, '<xml>hello</xml>', 'wxappid123');
  const dec = decryptMsg(aesKey, enc);
  ok(dec.msg === '<xml>hello</xml>' && dec.appid === 'wxappid123', 'AES-256-CBC 加解密往返');
  const sig = sha1Sign(['tok', '123', 'abc']);
  ok(verifySignature({ token: 'tok', timestamp: '123', nonce: 'abc', signature: sig }), 'SHA1 签名校验');
  ok(!verifySignature({ token: 'tok', timestamp: '123', nonce: 'abc', signature: 'bad' }), '错误签名被拒绝');

  // ---------- 2. 单元：数据层 ----------
  console.log('\n[2] 数据层（真实导出数据）');
  const { DataLayer, fmtMoney, statusName } = await import('./lib/data.mjs');
  const data = new DataLayer();
  await data.load();
  ok(data.stats.members > 1000, `会员加载（${data.stats.members} 位）`);
  ok(data.stats.orders > 5000, `订单加载（${data.stats.orders} 笔）`);

  // 找一个「有电话、有订单」的会员作为测试样本
  let sample = null;
  for (const m of data.members.values()) {
    if (m.phone && /^1\d{10}$/.test(m.phone) && data.ordersOf(m.uid, 1).length) { sample = m; break; }
  }
  ok(!!sample, `找到测试会员：${sample?.name} ${sample?.phone}`);
  const expectBalance = fmtMoney(sample.balanceFen ?? (sample.balanceYuan * 100));
  ok(/^\d/.test(expectBalance), `余额格式化：¥${expectBalance}`);
  const orders = data.ordersOf(sample.uid, 3);
  ok(orders.length > 0, `订单查询（最近 ${orders.length} 笔，首单 ${orders[0]?.sncode} ${statusName(orders[0])}）`);
  if (orders[0]?.sncode) {
    const hit = data.findBySn(orders[0].sncode);
    ok(!!hit && String(hit.uid) === String(sample.uid), '按订单号反查会员');
  }

  // ---------- 3. 启动真实服务 ----------
  console.log('\n[3] 启动服务并走完整微信流程');
  // 临时把端口改成 8799
  const cfgPath = path.join(DIR, 'data', 'config.json');
  const cfgBak = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf-8') : null;
  const cfgObj = cfgBak ? JSON.parse(cfgBak) : {};
  cfgObj.port = PORT;
  fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));

  const child = spawn(NODE, [path.join(DIR, 'server.mjs')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => process.stdout.write('    [server] ' + d));
  child.stderr.on('data', d => process.stderr.write('    [server!] ' + d));

  let up = false;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/status?token=x`);
      if (r.status === 403) { up = true; break; }
    } catch {}
  }
  ok(up, '服务启动并监听 ' + PORT);

  const adminToken = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')).adminToken;
  const base = `http://127.0.0.1:${PORT}`;
  const H = { 'X-Admin-Token': adminToken };

  // 3a. GET /wechat 验签
  const ts = '1700000000', nonce = 'testnonce', token = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')).wechat.token;
  const sign = sha1Sign([token, ts, nonce]);
  const r1 = await fetch(`${base}/wechat?signature=${sign}&timestamp=${ts}&nonce=${nonce}&echostr=hello123`);
  ok(r1.status === 200 && (await r1.text()) === 'hello123', 'GET URL 验证（正确签名返回 echostr）');
  const r1b = await fetch(`${base}/wechat?signature=wrong&timestamp=${ts}&nonce=${nonce}&echostr=hello123`);
  ok(r1b.status === 401, 'GET URL 验证（错误签名被拒）');

  // 3b. POST 文本消息：手机号绑定
  const openid = 'test_openid_001';
  const xmlOf = (content) => `<xml><ToUserName><![CDATA[gh_shop]]></ToUserName><FromUserName><![CDATA[${openid}]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${content}]]></Content><MsgId>123456</MsgId></xml>`;
  async function sendText(text) {
    const r = await fetch(`${base}/wechat`, { method: 'POST', body: xmlOf(text) });
    const xml = await r.text();
    const m = xml.match(/<Content><!\[CDATA\[([\s\S]*?)\]\]><\/Content>/);
    return m ? m[1] : xml;
  }
  let reply = await sendText(sample.phone);
  ok(/绑定成功/.test(reply), '手机号绑定回复', reply.slice(0, 60));
  ok(reply.includes(expectBalance), `绑定回复含余额 ¥${expectBalance}`);

  // 3c. 查订单
  reply = await sendText('订单');
  ok(/订单/.test(reply) && new RegExp(orders[0].sncode).test(reply), '「订单」回复含最近订单号');
  ok(new RegExp('¥' + fmtMoney(orders[0].trmb).replace('.', '\\.')).test(reply), '「订单」回复含订单金额');

  // 3d. 查余额
  reply = await sendText('余额');
  ok(reply.includes(expectBalance), `「余额」回复含 ¥${expectBalance}`);

  // 3e. 会员资料
  reply = await sendText('我的信息');
  ok(/会员资料/.test(reply) && /积分/.test(reply), '「我的信息」回复');

  // 3f. 未绑定用户引导
  reply = await sendTextFor('test_openid_002', '订单');
  async function sendTextFor(oid, text) {
    const r = await fetch(`${base}/wechat`, { method: 'POST',
      body: `<xml><ToUserName><![CDATA[gh_shop]]></ToUserName><FromUserName><![CDATA[${oid}]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${text}]]></Content><MsgId>2</MsgId></xml>` });
    const xml = await r.text();
    const m = xml.match(/<Content><!\[CDATA\[([\s\S]*?)\]\]><\/Content>/);
    return m ? m[1] : xml;
  }
  ok(/手机号/.test(reply), '未绑定用户被引导绑定');

  // 3g. 帮助 / 人工 / 订单号直查
  reply = await sendText('帮助');
  ok(/智能客服/.test(reply), '「帮助」菜单回复');
  reply = await sendText('人工');
  ok(/人工|前台|电话/.test(reply), '「人工」回复');
  reply = await sendText(orders[0].sncode);
  ok(new RegExp(orders[0].sncode).test(reply) && /状态/.test(reply), '订单号直查');

  // 3h. 管理 API
  const st = await (await fetch(`${base}/api/status`, { headers: H })).json();
  ok(st.ok && st.data.members > 1000, '/api/status');
  ok(st.data.bindingCount >= 1, `/api/status 绑定数=${st.data.bindingCount}`);
  const sim = await (await fetch(`${base}/api/simulate`, { method: 'POST', headers: H, body: JSON.stringify({ openid: 'test_openid_001', text: '余额' }) })).json();
  ok(sim.ok && sim.reply.includes(expectBalance), '/api/simulate 规则引擎（已绑定用户查余额）');

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  await sleep(500);
  if (cfgBak == null) fs.unlinkSync(cfgPath); else fs.writeFileSync(cfgPath, cfgBak);

  console.log(`\n========== 测试结果：${pass} 通过，${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
