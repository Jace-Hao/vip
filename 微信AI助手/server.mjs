// server.mjs — 微信AI助手主服务
// 路由：
//   GET  /wechat                 微信服务器配置验证（URL/Token 校验，支持安全模式解密 echostr）
//   POST /wechat                 接收微信消息（文本/事件/菜单点击），5 秒内被动回复；超时转客服接口异步推送
//   GET  /wechat/oauth           网页授权入口
//   GET  /wechat/oauth/callback  授权回调（code 换 openid）
//   GET  /admin                  管理页面
//   GET  /api/status             运行状态（数据/微信/AI/绑定）
//   POST /api/config             保存配置（需管理口令）
//   GET  /api/conversations      最近对话记录
//   GET  /api/bindings           绑定列表
//   POST /api/simulate           模拟一条微信消息（不经过微信服务器）
//   POST /api/notify             向已绑定会员主动推送消息（客服接口）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { spawn } from 'node:child_process';
import { loadConfig, saveConfig, getBinding, setBinding, unbindOpenid, allBindings, bindingCount, logConversation, readConversations, getSession, touchSession, replaceBindings, setBindingsPersister } from './lib/store.mjs';
import { DataLayer } from './lib/data.mjs';
import { AIEngine } from './lib/ai.mjs';
import { verifySignature, decryptMsg, parseXml, buildTextReply, buildEncryptedReply, getAccessToken, tokenStatus, sendCustomText, buildAuthUrl, codeToOpenid } from './lib/wechat.mjs';
import { CLOUD_MODE, cloudStatus, pullData, pullBindings, pushBindings, applyEnvOverrides, receiveUpload, KEYS as CLOUD_KEYS } from './lib/cloudsync.mjs';

const DIR = path.resolve(import.meta.dirname);
const ROOT = path.resolve(DIR, '..');
const RUNTIME_DIR = process.env.DATA_DIR || path.join(DIR, 'data');   // 云端模式为容器内运行目录
const PORT_FILE = path.join(RUNTIME_DIR, '.server.pid');
const LOG_FILE = path.join(RUNTIME_DIR, 'server.log');
const EXPORT_DIR_CLOUD = process.env.EXPORT_DIR || path.join(DIR, 'data-cache', '导出结果');

const cfg = loadConfig();
const data = new DataLayer();
const ai = new AIEngine(data, cfg);
let tunnelChild = null;   // 本服务管理的 cloudflared 子进程
let dataReady = false;    // 数据层是否就绪（云端拉数完成前不回复查询，避免答错）

// 菜单点击 key → 等价文本
const MENU_KEY_MAP = {
  ORDER: '订单', ORDERS: '订单', V1_ORDER: '订单',
  BALANCE: '余额', V1_BALANCE: '余额',
  MEMBER: '我的信息', INFO: '我的信息', V1_INFO: '我的信息',
  HELP: '帮助', V1_HELP: '帮助',
  HUMAN: '人工', V1_HUMAN: '人工',
};

function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

// ---------- 文件日志（桌面控制面板实时查看） ----------
function appendLogLine(line) {
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
    const st = fs.statSync(LOG_FILE);
    if (st.size > 512 * 1024) {           // 超 512KB 只保留最后 100KB
      const buf = fs.readFileSync(LOG_FILE);
      const keep = buf.subarray(buf.length - 100 * 1024).toString('utf-8');
      fs.writeFileSync(LOG_FILE, keep.slice(keep.indexOf('\n') + 1));
    }
  } catch {}
}
const _origLog = console.log.bind(console);
const _origErr = console.error.bind(console);
console.log = (...a) => { _origLog(...a); appendLogLine(new Date().toISOString().slice(11, 19) + ' ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); };
console.error = (...a) => { _origErr(...a); appendLogLine(new Date().toISOString().slice(11, 19) + ' [ERROR] ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); };

// ---------------- 微信消息处理 ----------------
async function handleWechatMessage(msg) {
  const openid = msg.FromUserName;
  const t0 = Date.now();
  let result = null;

  if (msg.MsgType === 'event') {
    if (msg.Event === 'subscribe') {
      result = { intent: 'welcome', text:
`欢迎关注${cfg.shopName}！\n\n我是您的洗衣小助手，可以随时为您查询：\n· 洗衣订单进度\n· 账户余额\n· 会员等级与积分\n· 卡券与充值记录\n\n首次使用请先绑定身份：直接发送您在本店注册的手机号即可。` };
      logConversation({ openid, dir: 'in', type: 'event:subscribe', reply: result.text });
    } else if (msg.Event === 'unsubscribe') {
      // 保留绑定关系（用户可能重新关注）；只记录
      log('[wechat] 用户取消关注:', openid);
      return null;
    } else if (msg.Event === 'CLICK' || msg.Event === 'VIEW') {
      const key = msg.EventKey || '';
      const text = MENU_KEY_MAP[key];
      if (msg.Event === 'VIEW' || !text) return null;   // 跳转链接类菜单无需回复
      logConversation({ openid, dir: 'in', type: `menu:${key}`, text });
      result = await ai.handleText(openid, text);
    } else {
      return null;
    }
  } else if (msg.MsgType === 'text') {
    const content = (msg.Content || '').trim();
    if (!content) return null;
    logConversation({ openid, dir: 'in', type: 'text', text: content });
    result = await ai.handleText(openid, content);
  } else if (['image', 'voice', 'video', 'shortvideo', 'location', 'link'].includes(msg.MsgType)) {
    result = { intent: 'unsupported', text: '目前只支持文字消息哦～请直接输入「订单」「余额」或您的手机号。' };
    logConversation({ openid, dir: 'in', type: msg.MsgType, reply: result.text });
  } else {
    return null;
  }

  if (!result) return null;
  const elapsed = Date.now() - t0;
  // 微信要求 5 秒内被动回复；接近超时则先回空、再用客服接口异步推送（需 48 小时内互动过）
  if (elapsed > 4200 && cfg.wechat.appid && cfg.wechat.appsecret) {
    sendCustomText(cfg, openid, result.text)
      .then(r => { if (!r.ok) log('[wechat] 异步推送失败:', r.error); })
      .catch(e => log('[wechat] 异步推送异常:', e.message));
    return { passive: '', asyncPush: true, result };
  }
  return { passive: result.text, asyncPush: false, result };
}

// ---------------- HTTP 路由 ----------------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = u.pathname;
  try {
    // ===== 微信入口 =====
    if (p === '/wechat' && req.method === 'GET') {
      const q = Object.fromEntries(u.searchParams);
      const { token, aesKey } = cfg.wechat;
      // 明文模式：sha1(token,timestamp,nonce)；安全/兼容模式（带 msg_signature）：再加 echostr
      const ok = verifySignature({ token, timestamp: q.timestamp, nonce: q.nonce, encrypt: q.msg_signature ? q.echostr : undefined, signature: q.signature });
      if (!ok) { log('[wechat] GET 验签失败', q); res.writeHead(401); return res.end('signature error'); }
      let echo = q.echostr || '';
      if (aesKey && q.msg_signature) {
        try {
          const { msg, appid } = decryptMsg(aesKey, q.echostr);
          if (appid && cfg.wechat.appid && appid !== cfg.wechat.appid) throw new Error('appid 不匹配');
          echo = msg;
        } catch (e) { log('[wechat] echostr 解密失败:', e.message); res.writeHead(400); return res.end('decrypt error'); }
      }
      log('[wechat] URL 验证成功');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(echo);
    }

    if (p === '/wechat' && req.method === 'POST') {
      const raw = await readBody(req);
      const q = Object.fromEntries(u.searchParams);
      const { token, aesKey } = cfg.wechat;
      let xmlText = raw;
      const parsed = parseXml(raw);
      if (parsed.Encrypt) {
        // 安全/兼容模式：先验签再解密
        if (!verifySignature({ token, timestamp: q.timestamp, nonce: q.nonce, encrypt: parsed.Encrypt, signature: q.msg_signature })) {
          log('[wechat] POST 验签失败');
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          return res.end('success');
        }
        try {
          const { msg, appid } = decryptMsg(aesKey, parsed.Encrypt);
          if (appid && cfg.wechat.appid && appid !== cfg.wechat.appid) throw new Error('appid 不匹配');
          xmlText = msg;
        } catch (e) {
          log('[wechat] 消息解密失败:', e.message);
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          return res.end('success');
        }
      }
      const msg = parseXml(xmlText);
      // 云端模式：COS 数据尚未拉取完成时，不拿空数据回答客户，先请稍后重试
      const outcome = dataReady
        ? await handleWechatMessage(msg)
        : { passive: '系统初始化中（正在同步会员数据），请 30 秒后重试', asyncPush: false, result: null };
      if (!outcome) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('success'); }
      if (outcome.passive) {
        if (parsed.Encrypt && aesKey) {
          const enc = buildEncryptedReply({
            aesKey, appid: cfg.wechat.appid,
            toUser: msg.FromUserName, fromUser: msg.ToUserName, content: outcome.passive,
            token, timestamp: q.timestamp || String(Math.floor(Date.now() / 1000)), nonce: q.nonce || 'xqy',
          });
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end(enc);
        }
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(buildTextReply({ toUser: msg.FromUserName, fromUser: msg.ToUserName, content: outcome.passive }));
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('success');
    }

    // ===== 网页授权 =====
    if (p === '/wechat/oauth') {
      const redirect = `${u.protocol}//${u.host}/wechat/oauth/callback`;
      return redirect302(res, buildAuthUrl(cfg, redirect, u.searchParams.get('scope') || 'snsapi_base'));
    }
    if (p === '/wechat/oauth/callback') {
      const code = u.searchParams.get('code');
      const r = await codeToOpenid(cfg, code || '');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(r.ok
        ? `<html><body style="font-family:sans-serif;padding:40px"><h3>授权成功</h3><p>您的 OpenID：${r.openid}</p><p>请返回微信对话，发送手机号完成会员绑定。</p></body></html>`
        : `<html><body style="font-family:sans-serif;padding:40px"><h3>授权失败</h3><p>${r.error}</p></body></html>`);
    }

    // ===== 管理页 / 桌面控制面板 =====
    if (p === '/admin' || p === '/' || p === '/panel') {
      const file = p === '/panel' ? '控制面板.html' : 'admin.html';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(DIR, file)));
    }

    // ===== API =====
    if (p.startsWith('/api/')) {
      const tok = req.headers['x-admin-token'] || u.searchParams.get('token') || '';
      if (tok !== cfg.adminToken) return json(res, 403, { ok: false, error: '管理口令错误' });

      if (p === '/api/status' && req.method === 'GET') {
        // 从 cloudflared 本地 metrics 读取当前公网域名（隧道重启会变）
        let publicUrl = null;
        try {
          const mr = await fetch('http://127.0.0.1:20241/metrics', { signal: AbortSignal.timeout(1500) });
          const mt = await mr.text();
          const mm = mt.match(/cloudflared_tunnel_user_hostnames_counts\{userHostname="([^"]+)"\}/);
          if (mm) publicUrl = mm[1] + '/wechat';
        } catch {}
        return json(res, 200, {
          ok: true,
          data: { ...data.stats, bindingCount: bindingCount() },
          publicUrl,
          dataReady,
          cloud: cloudStatus(),
          tunnel: { managed: !!tunnelChild },
          wechat: {
            configured: !!(cfg.wechat.appid && cfg.wechat.appsecret && cfg.wechat.token),
            token: tokenStatus(),
            safeMode: !!cfg.wechat.aesKey,
          },
          ai: { enabled: cfg.ai.enabled && !!cfg.ai.apiKey, model: cfg.ai.model, baseUrl: cfg.ai.baseUrl },
        });
      }
      if (p === '/api/config' && req.method === 'GET') {
        // 管理页「当前生效配置」展示用（口令保护，仅本机/局域网可达）
        return json(res, 200, { ok: true, wechat: cfg.wechat, ai: cfg.ai, shopName: cfg.shopName, shopPhone: cfg.shopPhone, port: cfg.port });
      }
      if (p === '/api/config' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const next = structuredClone(cfg);
        for (const k of ['shopName', 'shopPhone']) if (body[k] != null) next[k] = String(body[k]);
        if (body.wechat) Object.assign(next.wechat, body.wechat);
        if (body.ai) Object.assign(next.ai, body.ai);
        saveConfig(next);
        Object.assign(cfg, next);
        ai.cfg = cfg;
        return json(res, 200, { ok: true });
      }
      if (p === '/api/conversations' && req.method === 'GET') {
        return json(res, 200, { ok: true, items: readConversations(60) });
      }
      if (p === '/api/bindings' && req.method === 'GET') {
        return json(res, 200, { ok: true, items: Object.entries(allBindings()).map(([openid, v]) => ({ openid, ...v })) });
      }
      if (p === '/api/simulate' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const openid = body.openid || 'sim_test_user';
        const r = await ai.handleText(openid, body.text || '');
        logConversation({ openid: 'sim:' + openid, dir: 'in', type: 'simulate', text: body.text, reply: r.text });
        return json(res, 200, { ok: true, reply: r.text, intent: r.intent });
      }
      if (p === '/api/notify' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const targets = [];
        if (body.phone) for (const m of data.findByPhone(body.phone)) targets.push(...openidsOfUid(m.uid));
        if (body.uid) targets.push(...openidsOfUid(body.uid));
        if (!targets.length) return json(res, 200, { ok: false, error: '未找到已绑定的微信用户（客户需先关注并绑定）' });
        const results = [];
        for (const openid of [...new Set(targets)]) {
          const r = await sendCustomText(cfg, openid, body.text || '');
          results.push({ openid: openid.slice(0, 8) + '…', ...r });
        }
        return json(res, 200, { ok: results.every(r => r.ok), results });
      }
      // ---------- 桌面控制面板专用 ----------
      if (p === '/api/logs' && req.method === 'GET') {
        let lines = [];
        try {
          lines = fs.readFileSync(LOG_FILE, 'utf-8').split('\n').filter(Boolean).slice(-150);
        } catch {}
        return json(res, 200, { ok: true, lines });
      }
      if (p === '/api/service/restart' && req.method === 'POST') {
        if (CLOUD_MODE) return json(res, 200, { ok: false, error: '云端模式请在腾讯云「云开发控制台 → 云托管」中重启服务' });
        try {
          const vbs = path.join(DIR, '重启AI助手.vbs');
          spawn('wscript.exe', [vbs, process.execPath, path.join(DIR, 'server.mjs')], { detached: true, stdio: 'ignore' }).unref();
          json(res, 200, { ok: true, msg: '服务将在 3 秒后重启' });
          setTimeout(() => process.exit(0), 500);
        } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
        return;
      }
      if (p === '/api/service/stop' && req.method === 'POST') {
        if (CLOUD_MODE) return json(res, 200, { ok: false, error: '云端模式请直接在控制台停止/删除服务' });
        json(res, 200, { ok: true, msg: '服务正在停止' });
        setTimeout(() => process.exit(0), 500);
        return;
      }
      if (p === '/api/tunnel/start' && req.method === 'POST') {
        if (CLOUD_MODE) return json(res, 200, { ok: false, error: '云端模式自带 HTTPS 域名，无需隧道' });
        const cf = path.join(ROOT, 'app', 'cloudflared.exe');
        if (!fs.existsSync(cf)) return json(res, 200, { ok: false, error: '未找到 app\\cloudflared.exe' });
        if (tunnelChild) return json(res, 200, { ok: false, error: '隧道已在本服务管理下运行' });
        try {
          const out = fs.createWriteStream(path.join(DIR, 'data', 'tunnel.log'), { flags: 'a' });
          tunnelChild = spawn(cf, ['tunnel', '--url', `http://127.0.0.1:${cfg.port}`, '--no-autoupdate'], { stdio: ['ignore', 'pipe', 'pipe'] });
          tunnelChild.stdout.pipe(out);
          tunnelChild.stderr.pipe(out);
          tunnelChild.on('exit', (code) => { log('[tunnel] cloudflared 退出 code=' + code); tunnelChild = null; });
          return json(res, 200, { ok: true, msg: '隧道启动中，约 5 秒后自动显示域名' });
        } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
      }
      if (p === '/api/tunnel/stop' && req.method === 'POST') {
        if (CLOUD_MODE) return json(res, 200, { ok: false, error: '云端模式无需隧道' });
        // 精确停止：只杀指向本服务端口（8792）或命名隧道（xqy-ai）的 cloudflared，避免误伤 orders_server 的隧道
        const ps = spawn('powershell.exe', ['-NoProfile', '-Command',
          `Get-CimInstance Win32_Process -Filter "name='cloudflared.exe'" | Where-Object { $_.CommandLine -like '*${cfg.port}*' -or $_.CommandLine -like '*xqy-ai*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`]);
        ps.on('close', () => {
          if (tunnelChild) { try { tunnelChild.kill(); } catch {} tunnelChild = null; }
          log('[tunnel] 已停止');
          json(res, 200, { ok: true, msg: '隧道已停止' });
        });
        ps.on('error', (e) => json(res, 200, { ok: false, error: e.message }));
        return;
      }
      if (p === '/api/open' && req.method === 'POST') {
        if (CLOUD_MODE) return json(res, 200, { ok: false, error: '云端模式没有本地目录' });
        const body = JSON.parse(await readBody(req) || '{}');
        const map = { data: path.join(DIR, 'data'), root: ROOT, docs: path.join(ROOT, '微信AI助手') };
        const dir = map[body.dir];
        if (!dir) return json(res, 200, { ok: false, error: 'unknown dir' });
        spawn('explorer.exe', [dir]);
        return json(res, 200, { ok: true });
      }
      // ---------- 云端模式专用 ----------
      if (p === '/api/cloud/status' && req.method === 'GET') {
        return json(res, 200, { ok: true, cloud: cloudStatus(), dataReady, data: data.stats, bindingCount: bindingCount() });
      }
      if (p === '/api/cloud/reload' && req.method === 'POST') {
        if (!CLOUD_MODE) return json(res, 200, { ok: false, error: '本地模式每 60 秒自动热加载，无需手动重载' });
        try {
          const files = await pullData(EXPORT_DIR_CLOUD);
          await data.load();
          dataReady = true;
          log('[cloud] 已按指令重新拉取数据并加载');
          return json(res, 200, { ok: true, files, stats: data.stats });
        } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
      }
      if (p === '/api/cloud/upload' && (req.method === 'POST' || req.method === 'PUT')) {
        if (!CLOUD_MODE) return json(res, 200, { ok: false, error: '本地模式不支持此接口' });
        const which = u.searchParams.get('file');
        const key = CLOUD_KEYS[which];
        if (!key) return json(res, 400, { ok: false, error: 'file 参数应为 members | details | orders | bindings' });
        try {
          const r = await receiveUpload(req, key, path.join(RUNTIME_DIR, 'tmp'));
          log(`[cloud] 收到直传文件 ${key}（${(r.bytes / 1048576).toFixed(1)}MB）`);
          if (which === 'bindings') {
            const b = await pullBindings();
            if (b) replaceBindings(b);
          } else if (which === 'orders') {
            // 订单数据最大，放在最后上传；它落地时才统一拉取+加载，避免重复解析
            await pullData(EXPORT_DIR_CLOUD);
            await data.load();
            dataReady = true;
          }
          // members/details 已存入 COS，随 orders 上传时统一生效
          return json(res, 200, { ok: true, received: r, stats: data.stats });
        } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
      }
      return json(res, 404, { ok: false, error: 'unknown api' });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    console.error('[server] 处理异常:', e);
    try { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('success'); } catch {}
  }
});

function openidsOfUid(uid) {
  return Object.entries(allBindings()).filter(([, v]) => String(v.uid) === String(uid)).map(([k]) => k);
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function redirect302(res, url) { res.writeHead(302, { Location: url }); res.end(); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 2 * 1024 * 1024) req.destroy(); });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

// ---------------- 启动 ----------------
async function main() {
  if (CLOUD_MODE) {
    const applied = applyEnvOverrides(cfg);
    console.log('[cloud] 云端模式（腾讯云托管）启动');
    if (applied.length) console.log('[cloud] 环境变量注入:', applied.join(', '));
    try {
      const files = await pullData(EXPORT_DIR_CLOUD);
      const b = await pullBindings();
      if (b) replaceBindings(b);
      setBindingsPersister(pushBindings);
      console.log(`[cloud] 数据拉取完成：${Object.keys(files).length} 个文件`);
    } catch (e) {
      console.error('[cloud] 初始数据拉取失败（先不标记就绪，可用 /api/cloud/reload 重试）:', e.message);
    }
  }
  await data.load();
  data.startWatch(60000);
  if (!CLOUD_MODE || data.stats.members > 0 || data.stats.orders > 0) dataReady = true;
  const PORT = Number(process.env.PORT) || cfg.port || 8792;
  server.listen(PORT, '0.0.0.0', () => {
    fs.writeFileSync(PORT_FILE, String(process.pid));
    log(`微信AI助手服务已启动：http://127.0.0.1:${PORT}`);
    if (CLOUD_MODE) {
      log(`  [云端模式] 微信消息入口：https://<云托管域名>/wechat`);
      log(`  [云端模式] 数据未拉取成功时，发送「上传数据到腾讯云.cmd」同步最新导出`);
    } else {
      log(`  微信消息入口：http://<你的域名或隧道>/wechat`);
      log(`  管理页面：http://127.0.0.1:${PORT}/admin  管理口令：${cfg.adminToken}`);
    }
    if (!dataReady) log('  [警告] 数据未就绪，微信查询暂回复「初始化中」');
    if (!cfg.wechat.appid) log('  [提示] 尚未配置服务号 appid/secret，请到管理页填写（未配置时可先用「模拟测试」体验）');
    if (!cfg.ai.enabled || !cfg.ai.apiKey) log('  [提示] 未配置大模型，当前使用规则引擎（功能完整，闲聊回复为菜单引导）');
  });
}
main().catch(e => { console.error('启动失败:', e); process.exit(1); });

process.on('SIGINT', () => { try { fs.unlinkSync(PORT_FILE); } catch {} process.exit(0); });
process.on('SIGTERM', () => { try { fs.unlinkSync(PORT_FILE); } catch {} process.exit(0); });
