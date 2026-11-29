// test_cloud_sim.mjs — 云端模式（DATA_MODE=cloud）本地模拟端到端测试
// 用 COS_MOCK_DIR 把 COS 换成本地目录，不联网、不需要真实密钥，
// 完整验证：启动拉数 → 微信验签/消息 → 绑定写回 COS → 大文件直传 → 重载 → 云端接口降级
// 运行：node test_cloud_sim.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const PORT = 8899;
const TOKEN = 'cloudtesttoken';
const ENV_TOKEN = 'envtoken999';                 // 通过环境变量注入的微信 Token（区别于 config.json）
const ROOT = path.resolve(DIR, '..');
const EXPORT_SRC = path.join(ROOT, '导出结果');
const T = path.join(DIR, '.test-cloud');         // 测试现场（项目内路径，避免 bash/node /tmp 语义差异）
const MOCK = path.join(T, 'mock');
const CACHE = path.join(T, 'cache', 'exports');
const RUNTIME = path.join(T, 'runtime');

let pass = 0, fail = 0;
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name} ${extra}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function latest(dir, prefix, ext) {
  const files = fs.readdirSync(dir).filter(f => f.startsWith(prefix) && f.endsWith(ext));
  let best = null, bm = -1;
  for (const f of files) { const m = fs.statSync(path.join(dir, f)).mtimeMs; if (m > bm) { bm = m; best = f; } }
  return best ? path.join(dir, best) : null;
}

async function main() {
  // ---------- 0. 准备模拟 COS ----------
  console.log('[0] 准备模拟环境（mock COS ← 真实导出数据）');
  fs.rmSync(T, { recursive: true, force: true });
  fs.mkdirSync(path.join(MOCK, 'wechat-ai'), { recursive: true });
  const srcMembers = latest(EXPORT_SRC, '会员导出_', '.json');
  const srcDetails = latest(EXPORT_SRC, '会员详情_', '.json');
  const srcOrders = path.join(EXPORT_SRC, '订单数据', '.orders_results.jsonl');
  ok(!!srcMembers && !!srcDetails && fs.existsSync(srcOrders), '找到真实导出数据');
  fs.copyFileSync(srcMembers, path.join(MOCK, 'wechat-ai', 'members.json'));
  fs.copyFileSync(srcDetails, path.join(MOCK, 'wechat-ai', 'details.json'));
  fs.copyFileSync(srcOrders, path.join(MOCK, 'wechat-ai', 'orders.jsonl'));
  const ordersBytes = fs.statSync(path.join(MOCK, 'wechat-ai', 'orders.jsonl')).size;
  console.log(`    订单文件 ${(ordersBytes / 1048576).toFixed(0)}MB 已放入模拟 COS`);

  // ---------- 1. 以云端模式启动服务 ----------
  console.log('\n[1] 云端模式启动（DATA_MODE=cloud + COS_MOCK_DIR）');
  const child = spawn(NODE, [path.join(DIR, 'server.mjs')], {
    cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DATA_MODE: 'cloud',
      COS_MOCK_DIR: MOCK,
      COS_BUCKET: 'testbucket-1234567', COS_REGION: 'ap-guangzhou',
      EXPORT_DIR: CACHE, DATA_DIR: RUNTIME,
      PORT: String(PORT),
      ADMIN_TOKEN: TOKEN,
      WX_TOKEN: ENV_TOKEN,
      WX_APPID: 'wxcloudsim', WX_APPSECRET: 'simsecret', WX_AESKEY: '',
      SHOP_NAME: '云端模拟洗衣店',
    },
  });
  child.stdout.on('data', d => process.stdout.write('    [server] ' + d));
  child.stderr.on('data', d => process.stderr.write('    [server!] ' + d));

  const base = `http://127.0.0.1:${PORT}`;
  const H = { 'X-Admin-Token': TOKEN };
  let up = false;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try { const r = await fetch(`${base}/api/cloud/status`, { headers: H }); if (r.status === 200) { up = true; break; } } catch {}
  }
  ok(up, `云端服务启动并监听 ${PORT}`);

  // ---------- 2. 启动拉数 ----------
  console.log('\n[2] 启动时从（模拟）COS 拉取数据');
  const cs = await (await fetch(`${base}/api/cloud/status`, { headers: H })).json();
  ok(cs.cloud.mode === 'cloud' && cs.cloud.mock === true, 'cloud.status 报告 cloud/mock 模式');
  ok(cs.dataReady === true, '数据已就绪');
  ok(Object.keys(cs.cloud.lastPullFiles).length === 3, `拉取 3 个数据文件：${Object.keys(cs.cloud.lastPullFiles).join(', ')}`, JSON.stringify(cs.cloud.lastPullFiles));
  const st = await (await fetch(`${base}/api/status`, { headers: H })).json();
  ok(st.data.members > 1000 && st.data.orders > 5000, `数据加载：会员 ${st.data.members}，订单 ${st.data.orders}`);
  ok(st.cloud.mode === 'cloud', '/api/status 带 cloud 信息');
  ok(fs.existsSync(path.join(CACHE, '订单数据', '.orders_results.jsonl')), '订单数据已落到本地缓存目录');

  // ---------- 3. 微信入口（Token 来自环境变量，证明注入生效） ----------
  console.log('\n[3] 微信入口与环境变量注入');
  const ts = '1700000000', nonce = 'simnonce';
  const sign = crypto.createHash('sha1').update([ENV_TOKEN, ts, nonce].sort().join('')).digest('hex');
  const r1 = await fetch(`${base}/wechat?signature=${sign}&timestamp=${ts}&nonce=${nonce}&echostr=cloudhello`);
  ok(r1.status === 200 && (await r1.text()) === 'cloudhello', 'GET 验签用环境变量 Token 通过');
  const signOld = crypto.createHash('sha1').update(['xingqiyi', ts, nonce].sort().join('')).digest('hex');
  const r1b = await fetch(`${base}/wechat?signature=${signOld}&timestamp=${ts}&nonce=${nonce}&echostr=x`);
  ok(r1b.status === 401, '用 config.json 里的旧 Token 被拒（证明环境变量已覆盖）');

  const openid = 'cloudsim_openid_001';
  const xmlOf = (oid, content) => `<xml><ToUserName><![CDATA[gh_shop]]></ToUserName><FromUserName><![CDATA[${oid}]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${content}]]></Content><MsgId>1</MsgId></xml>`;
  async function sendText(oid, text) {
    const r = await fetch(`${base}/wechat`, { method: 'POST', body: xmlOf(oid, text) });
    const xml = await r.text();
    const m = xml.match(/<Content><!\[CDATA\[([\s\S]*?)\]\]><\/Content>/);
    return m ? m[1] : xml;
  }

  // ---------- 4. 绑定 + 查询 + 绑定表写回 COS ----------
  console.log('\n[4] 微信消息全流程 + 绑定表写回模拟 COS');
  const sim = await (await fetch(`${base}/api/simulate`, { method: 'POST', headers: H, body: JSON.stringify({ openid: 'probe', text: '订单' }) })).json();
  ok(sim.ok && /手机号/.test(sim.reply), '未绑定用户先被引导绑定');
  // 选一个有电话、有订单的会员（优先有余额的）
  const { DataLayer } = await import('./lib/data.mjs');
  const dl = new DataLayer();
  await dl.load();
  let sample = null;
  for (const m of dl.members.values()) {
    if (m.phone && /^1\d{10}$/.test(m.phone) && dl.ordersOf(m.uid, 1).length && (m.balanceFen || 0) > 0) { sample = m; break; }
  }
  if (!sample) for (const m of dl.members.values()) { if (m.phone && /^1\d{10}$/.test(m.phone) && dl.ordersOf(m.uid, 1).length) { sample = m; break; } }
  ok(!!sample, `测试会员：${sample?.phone}`);
  let reply = await sendText(openid, sample.phone);
  ok(/绑定成功/.test(reply), '手机号绑定成功', reply.slice(0, 60));
  reply = await sendText(openid, '订单');
  const ord = dl.ordersOf(sample.uid, 1)[0];
  ok(ord && new RegExp(ord.sncode).test(reply), '「订单」回复含订单号');
  reply = await sendText(openid, '余额');
  const bal = (sample.balanceFen / 100).toFixed(2);
  ok(reply.includes(bal), `「余额」回复含 ¥${bal}`, reply.slice(0, 60));
  await sleep(3500);   // 等绑定表写回（最多 3 秒节流）
  const mockBindings = path.join(MOCK, 'wechat-ai', 'bindings.json');
  ok(fs.existsSync(mockBindings), '绑定表已写回模拟 COS（容器重启不丢）');
  const bObj = fs.existsSync(mockBindings) ? JSON.parse(fs.readFileSync(mockBindings, 'utf-8')) : {};
  ok(!!bObj[openid] && String(bObj[openid].uid) === String(sample.uid), 'COS 中绑定关系正确（openid ↔ uid）');

  // ---------- 5. 管理端直传 ----------
  console.log('\n5] 管理端直传（本地 → 云端）');
  const small = path.join(T, 'small.json');
  fs.writeFileSync(small, JSON.stringify({ test: true, t: Date.now() }));
  const up1 = await fetch(`${base}/api/cloud/upload?file=members`, { method: 'PUT', headers: H, body: fs.createReadStream(small), duplex: 'half' });
  const up1j = await up1.json();
  ok(up1j.ok, 'PUT 小文件（members）成功', JSON.stringify(up1j).slice(0, 120));
  const mockMembers = path.join(MOCK, 'wechat-ai', 'members.json');
  ok(JSON.parse(fs.readFileSync(mockMembers, 'utf-8')).test === true, '模拟 COS 中 members.json 已被替换');
  const noTok = await fetch(`${base}/api/cloud/upload?file=members`, { method: 'PUT', body: fs.createReadStream(small), duplex: 'half' });
  ok(noTok.status === 403, '无管理口令的直传被拒（403）');

  console.log(`    开始上传真实订单文件（${(ordersBytes / 1048576).toFixed(0)}MB）…`);
  const t0 = Date.now();
  const up2 = await fetch(`${base}/api/cloud/upload?file=orders`, {
    method: 'PUT', headers: H, body: fs.createReadStream(srcOrders), duplex: 'half',
  });
  const up2j = await up2.json();
  ok(up2j.ok, `PUT 订单文件 ${(ordersBytes / 1048576).toFixed(0)}MB 成功（${((Date.now() - t0) / 1000).toFixed(1)}s）`, JSON.stringify(up2j).slice(0, 160));
  ok(fs.statSync(path.join(MOCK, 'wechat-ai', 'orders.jsonl')).size === ordersBytes, '模拟 COS 中 orders.jsonl 大小一致');
  const st2 = await (await fetch(`${base}/api/status`, { headers: H })).json();
  ok(st2.data.members > 1000, 'orders 上传后自动触发数据重载（会员数仍正常）');
  ok(st2.dataReady === true, '重载后数据仍就绪');

  // ---------- 6. 手动重载 + 云端接口降级 ----------
  console.log('\n[6] 手动重载与云端接口降级');
  const rl = await (await fetch(`${base}/api/cloud/reload`, { method: 'POST', headers: H })).json();
  ok(rl.ok && rl.stats.members > 1000, '/api/cloud/reload 重新拉数并加载');
  const tn = await (await fetch(`${base}/api/tunnel/start`, { method: 'POST', headers: H })).json();
  ok(tn.ok === false && /云端/.test(tn.error || ''), '隧道接口在云端模式安全降级');
  const rs = await (await fetch(`${base}/api/service/restart`, { method: 'POST', headers: H })).json();
  ok(rs.ok === false && /控制台/.test(rs.error || ''), '重启接口在云端模式安全降级');
  const op = await (await fetch(`${base}/api/open`, { method: 'POST', headers: H, body: '{"dir":"data"}' })).json();
  ok(op.ok === false, '打开目录接口在云端模式安全降级');

  // ---------- 7. 重启后绑定恢复（模拟容器重建） ----------
  console.log('\n[7] 重启后从 COS 恢复绑定（模拟容器重建）');
  child.kill('SIGTERM');
  await sleep(1500);
  const child2 = spawn(NODE, [path.join(DIR, 'server.mjs')], {
    cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DATA_MODE: 'cloud', COS_MOCK_DIR: MOCK,
      COS_BUCKET: 'testbucket-1234567', COS_REGION: 'ap-guangzhou',
      EXPORT_DIR: CACHE, DATA_DIR: RUNTIME, PORT: String(PORT),
      ADMIN_TOKEN: TOKEN, WX_TOKEN: ENV_TOKEN, WX_APPID: 'wxcloudsim', WX_APPSECRET: 'simsecret',
    },
  });
  child2.stdout.on('data', d => process.stdout.write('    [server2] ' + d));
  let up2b = false;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    try { const r = await fetch(`${base}/api/status`, { headers: H }); if (r.status === 200) { up2b = true; break; } } catch {}
  }
  ok(up2b, '服务二次启动成功');
  const st3 = await (await fetch(`${base}/api/status`, { headers: H })).json();
  ok(st3.data.bindingCount >= 1, `重启后绑定关系恢复（bindingCount=${st3.data.bindingCount}）`);
  reply = await sendText(openid, '余额');
  ok(reply.includes(bal), '重启后原 openid 仍可直接查余额（绑定未丢）');

  // ---------- 收尾 ----------
  child2.kill('SIGTERM');
  await sleep(800);
  fs.rmSync(T, { recursive: true, force: true });
  console.log(`\n========== 云端模拟测试：${pass} 通过，${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
