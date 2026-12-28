#!/usr/bin/env node
/* ============================================================
   杭州宜家备件仓库管理系统 · 内网共享服务器（SQLite 数据库版）
   - 数据库：warehouse.db（SQLite，经 sql.js 纯 WASM 读写，无原生编译）
   - 启动时：有 warehouse.db 直接加载；否则建库并从 data.json 导入
   - API 与前端完全兼容：GET/PUT /api/data、GET /api/ping（会话鉴权、rev 乐观锁 409）
   - 每次保存前自动备份 warehouse.db 到 backups/（保留最近 30 份）
   启动：node server.js   （端口可用环境变量 PORT=8787 修改）
   ============================================================ */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const { createReadApi } = require('./warehouse-read-api');

const { createReceipts } = require('./warehouse-receipts');
const {createPortal}=require('./warehouse-portal');
let receipts, SQL, portal;
const PORT = Number(process.env.PORT || 8787);
const DIR = process.env.DATA_DIR || path.join(__dirname, 'private');
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const DB_FILE = path.join(DIR, 'warehouse.db');
const JSON_FALLBACK = path.join(DIR, 'data.json');
const BACKUP_DIR = path.join(DIR, 'backups');
const TOKEN_FILE = path.join(DIR, 'token.txt');
const HTML_CANDIDATES = ['index.html'];

const sessions = new Map();
/* ---- 定位要服务的 HTML ---- */
let HTML_PATH = null;
for (const c of HTML_CANDIDATES) { const p = path.join(__dirname, 'public', c); if (fs.existsSync(p)) { HTML_PATH = p; break; } }
if (!HTML_PATH) {

}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, loc TEXT, brand TEXT, name TEXT, model TEXT, unit TEXT, min TEXT, opening REAL);
CREATE TABLE IF NOT EXISTS txs(id INTEGER PRIMARY KEY, itemId INTEGER, type TEXT, qty REAL, delta REAL, date TEXT, period TEXT, col TEXT, note TEXT, by TEXT, submittedBy TEXT, approvedBy TEXT, approvedAt TEXT);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`;

let db2;               /* sql.js Database */
let REV = 0;           /* 乐观锁版本号 */

function getMeta(k) {
  const st = db2.prepare('SELECT v FROM meta WHERE k=?'); st.bind([k]);
  const v = st.step() ? st.getAsObject().v : null; st.free(); return v;
}
function setMeta(k, v) { db2.run('INSERT OR REPLACE INTO meta(k,v) VALUES (?,?)', [k, typeof v === 'string' ? v : JSON.stringify(v)]); }

/* 把 {items,txs,users,seq,models} 整体写入 SQLite（调用方负责 BEGIN/COMMIT） */
function writeAll(d) {
  db2.run('DELETE FROM items'); db2.run('DELETE FROM txs');
  const insI = db2.prepare('INSERT INTO items VALUES (?,?,?,?,?,?,?,?)');
  (d.items || []).forEach(it => {
    const min = (it.min === undefined || it.min === null) ? '' : it.min;
    insI.run([it.id, it.loc || '', it.brand || '', it.name || '', it.model || '', it.unit || '', JSON.stringify(min), (it.opening || 0)]);
  });
  insI.free();
  const insT = db2.prepare('INSERT INTO txs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  (d.txs || []).forEach(t => {
    insT.run([t.id, t.itemId, t.type || 'in',
      (t.qty === null || t.qty === undefined) ? null : t.qty,
      (t.delta === null || t.delta === undefined) ? null : t.delta,
      t.date || '', t.period || '', t.col || '', t.note || '',
      t.by || '', t.submittedBy || '', t.approvedBy || '', t.approvedAt || '']);
  });
  insT.free();
  setMeta('users', JSON.stringify(d.users || []));
  setMeta('seq', JSON.stringify(d.seq || {}));
  setMeta('models', JSON.stringify(d.models || []));
}

/* 从 SQLite 组装前端兼容的 {items,txs,users,seq,models} */
function readAll() {
  const items = [], txs = [];
  let st = db2.prepare('SELECT * FROM items ORDER BY id');
  while (st.step()) { const o = st.getAsObject(); items.push({ id: o.id, loc: o.loc, brand: o.brand, name: o.name, model: o.model, unit: o.unit, min: o.min === null ? '' : JSON.parse(o.min), opening: o.opening }); }
  st.free();
  st = db2.prepare('SELECT * FROM txs ORDER BY id');
  while (st.step()) { const o = st.getAsObject(); txs.push({ id: o.id, itemId: o.itemId, type: o.type, qty: o.qty, delta: o.delta, date: o.date, period: o.period, col: o.col, note: o.note, by: o.by, submittedBy: o.submittedBy, approvedBy: o.approvedBy, approvedAt: o.approvedAt }); }
  st.free();
  return { items, txs, users: JSON.parse(getMeta('users') || '[]'), seq: JSON.parse(getMeta('seq') || '{}'), models: JSON.parse(getMeta('models') || '[]') };
}

function persist() {  /* 原子写盘：临时文件 + 改名 */
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(db2.export()), {mode:0o600,flush:true});
  fs.renameSync(tmp, DB_FILE);
}
function backupDb(required = false) {  /* 每次保存前备份整库，保留最近 30 份 */
  try {
    if (!fs.existsSync(DB_FILE)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const name = 'warehouse_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + crypto.randomBytes(4).toString('hex') + '.db';
    fs.copyFileSync(DB_FILE, path.join(BACKUP_DIR, name));
    const olds = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('warehouse_')).sort();
    while (olds.length > 30) fs.unlinkSync(path.join(BACKUP_DIR, olds.shift()));
  } catch (e) { if (required) throw e; console.error('[备份失败]', e.message); }
}

// No await between checking the revision and publishing the durable snapshot.
function atomic(change, advance = false) {
  const snapshot = db2.export();
  backupDb(true);
  try {
    db2.run('BEGIN');
    change(db2);
    if (advance) setMeta('rev', JSON.stringify(REV + 1));
    db2.run('COMMIT');
    persist();
    if (advance) REV++;
  } catch (err) {
    const damaged = db2;
    db2 = new SQL.Database(snapshot);
    damaged.close();
    throw err;
  }
}

function cors(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-token');
}
function sendJSON(res, code, obj) { cors(res); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }

async function main() {
  SQL = await initSqlJs({ locateFile: f => path.join(__dirname, 'node_modules', 'sql.js', 'dist', f) });
  if (fs.existsSync(DB_FILE)) {
    const before=fs.readFileSync(DB_FILE);
    db2 = new SQL.Database(before);
    if (db2.exec('PRAGMA quick_check')[0]?.values[0][0]!=='ok') throw Error('数据库自检失败');
    const backup=path.join(DIR,'pre-portal-v1.db');
    if(!fs.existsSync(backup)){
      const temp=backup+'.'+crypto.randomUUID()+'.tmp';
      fs.writeFileSync(temp,before,{mode:0o600,flag:'wx',flush:true});
      if(!fs.readFileSync(temp).equals(before)) throw Error('升级前备份校验失败');
      fs.renameSync(temp,backup);
    }
    db2.run(SCHEMA);
  } else {
    if(process.env.NODE_ENV==='production') throw Error('生产环境缺少原始数据库');
    db2 = new SQL.Database();
    db2.run(SCHEMA);
    if (fs.existsSync(JSON_FALLBACK)) {   /* 首次启动：从 data.json 导入建库 */
      const j = JSON.parse(fs.readFileSync(JSON_FALLBACK, 'utf8'));
      const d = j.data || j;
      writeAll(d);
      REV = (j.rev || 1);
      setMeta('rev', JSON.stringify(REV));
      console.log('[建库] 从 data.json 导入：物料 ' + d.items.length + ' 项，流水 ' + d.txs.length + ' 条');
    }
    persist();
  }
  REV = Number(JSON.parse(getMeta('rev') || '0'));
  initializeCredentials();

  const getUsers=()=>JSON.parse(getMeta('users') || '[]');
  portal=createPortal({db:()=>db2,getUsers,atomic,sessionUser,verifyPassword,sendJSON,bodyJSON});
  const readApi=createReadApi({dataDir:DIR,getUsers,getSnapshot:readAll,getRevision:()=>REV,portal});
  receipts = createReceipts({
    dataDir: DIR, authenticate: readApi.authenticate, managed:portal.managed, sessionUser, getSnapshot: readAll,
    db: () => db2, revision: () => REV, setMeta, atomic
  });
  const server = http.createServer((req, res) => {
    let p = '';
    try { p = new URL(req.url, 'http://x').pathname; } catch (e) { p = '/'; }
    if (p==='/api/item-suggestions' || p.startsWith('/api/item-suggestions/') || p.startsWith('/approve/receipts/') || /^\/api\/v1\/sites\/[^/]+\/receipts(?:\/|$)/.test(p))
      return receipts.handle(req,res,p);
    // Agent endpoints are isolated from cookie-authenticated legacy routes.
    if (p === '/api/v1' || p.startsWith('/api/v1/')) return readApi(req, res);
    if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }

    if (p === '/healthz') return sendJSON(res, 200, {ok:true,release:'portal-access-1'});
    if (p.startsWith('/api/')) {
      return api(req, res, p);
    }

    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p.endsWith('.html'))) {
      if (HTML_PATH) {
        cors(res);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return fs.createReadStream(HTML_PATH).pipe(res);
      }
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('未找到 HTML 页面，请把「工具仓库管理系统.html」放到 server.js 同目录。');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  });

  server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
    console.log('==================================================');
    console.log('  杭州宜家备件仓库管理系统 · 内网共享服务器（SQLite 数据库版）');
    console.log('  数据库文件: ' + DB_FILE);
    console.log('  使用服务器登录验证；初始账号凭据仅保存在私有数据目录。');
    console.log('  本机访问:   http://localhost:' + PORT);
    const nis = os.networkInterfaces();
    Object.keys(nis).forEach(k => {
      (nis[k] || []).forEach(n => { if (n.family === 'IPv4' && !n.internal) console.log('  局域网访问: http://' + n.address + ':' + PORT); });
    });
    console.log('  自动备份: ' + BACKUP_DIR + '/（每次保存前备份整库，保留最近 30 份）');
    console.log('  其余电脑：浏览器打开局域网地址 → 登录 → 💾导出/备份 → 🌐联网模式 → 填地址和令牌 → 连接');
    console.log('==================================================');
  });
}
main().catch(e => { console.error('启动失败:', e); process.exit(1); });

function publicUser(u) {
  return {id:u.id, username:u.username, display:u.display, role:u.role, active:u.active !== false};
}
function passwordRecord(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {salt, hash:crypto.scryptSync(password, salt, 64).toString('hex'), algorithm:'scrypt'};
}
function verifyPassword(u, password) {
  if (u.algorithm !== 'scrypt' || typeof password !== 'string' || password.length > 256) return false;
  const actual = crypto.scryptSync(password, u.salt, 64);
  const expected = Buffer.from(u.hash || '', 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function initializeCredentials() {
  const users = JSON.parse(getMeta('users') || '[]');
  const credentials = [];
  for (const u of users) {
    if (u.algorithm === 'scrypt') continue;
    const password = crypto.randomBytes(18).toString('base64url');
    Object.assign(u, passwordRecord(password));
    credentials.push({username:u.username,password});
  }
  if (!users.length) throw new Error('缺少初始数据库；请先私下导入原始 warehouse.db，禁止空库上线。');
  if (credentials.length) {
    const file = path.join(DIR, 'initial-credentials.json');
    fs.writeFileSync(file, JSON.stringify(credentials, null, 2), {mode:0o600,flag:'wx'});
    setMeta('users', JSON.stringify(users));
    persist();
  }
}
function exposedData() {
  const d = readAll();
  d.users = d.users.map(publicUser);
  return d;
}
const failures = new Map();
function bodyJSON(req,limit=5*1024*1024) {
  return new Promise((resolve,reject)=>{
    let size=0, chunks=[];
    req.on('data',c=>{ size+=c.length; if(size>limit){reject(new Error('请求过大'));req.destroy();} else chunks.push(c); });
    req.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(e){reject(new Error('请求格式错误'));}});
    req.on('error',reject);
  });
}
function sessionUser(req) {
  const token = /(?:^|;\s*)warehouse_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '');
  if (!token) return null;
  const session = sessions.get(token[1]);
  if (!session || session.expires < Date.now()) {sessions.delete(token[1]);return null;}
  return JSON.parse(getMeta('users') || '[]').find(u=>u.id === session.userId && u.active !== false) || null;
}
function sessionCookie(value, age) {
  return `warehouse_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}` + (process.env.COOKIE_SECURE === 'false' ? '' : '; Secure');
}
function invalidateSessions(id) {
  for(const [token,s] of sessions) if(s.userId === id) sessions.delete(token);
}
function same(a,b) {return JSON.stringify(a) === JSON.stringify(b);}
function validateWrite(d, previous, user) {
  if(!d || !Array.isArray(d.items) || !Array.isArray(d.txs) || !Array.isArray(d.users) || !Array.isArray(d.models)) throw new Error('数据格式错误');
  if(!same(d.users,previous.users)) throw new Error('账号变更请通过账号接口');
  for(const rows of [d.items,d.txs]) {
    const ids=new Set();
    for(const row of rows){if(!row || !Number.isSafeInteger(row.id) || row.id<1 || ids.has(row.id))throw new Error('重复或无效编号');ids.add(row.id);}
  }
  const priorIds=new Set(previous.items.map(i=>i.id));
  for(const i of d.items)if(!priorIds.has(i.id)&&[i.name,i.unit,i.loc].some(x=>typeof x!=='string'||!x.trim()))throw Error('新增物料须有品名、单位和库位');
  const itemIds=new Set(d.items.map(i=>i.id));
  for(const t of d.txs) {
    if(!itemIds.has(t.itemId) || !['in','out','adjust'].includes(t.type))throw new Error('流水引用错误');
    if(t.type === 'adjust' ? !Number.isFinite(t.delta) : (!Number.isFinite(t.qty) || t.qty <= 0))throw new Error('无效数量');
  }
  if(user.role !== 'admin') {
    if(!same(d.items,previous.items) || !same(d.models,previous.models))throw new Error('仅管理员可修改物料或型号');
    if(d.txs.length < previous.txs.length || !same(d.txs.slice(0,previous.txs.length),previous.txs))throw new Error('操作员不能修改或删除已有流水');
    for(const t of d.txs.slice(previous.txs.length)) {t.submittedBy=user.username;t.approvedBy='';}
  }
  // Sequence counters are derived on the server, never trusted from the browser.
  d.seq={...(d.seq||{}),item:Math.max(0,...d.items.map(i=>i.id)),tx:Math.max(0,...d.txs.map(t=>t.id)),user:Math.max(0,...previous.users.map(u=>u.id))};
}
async function api(req,res,p) {
  try {
    if (!['GET','POST','PUT'].includes(req.method))return sendJSON(res,405,{error:'不支持此方法'});
    if(req.method !== 'GET') {
      const expected = process.env.PUBLIC_ORIGIN || `http://${req.headers.host}`;
      if(req.headers.origin !== expected)return sendJSON(res,403,{error:'来源验证失败'});
      if(!String(req.headers['content-type']||'').startsWith('application/json'))return sendJSON(res,415,{error:'需要 JSON 请求'});
    }
    if(p==='/api/portal-access'||p.startsWith('/api/portal-access/'))return portal.handle(req,res,p);
    if(p === '/api/login' && req.method === 'POST') {
      const key = req.socket.remoteAddress;
      const now = Date.now();
      const limit = failures.get(key);
      if(limit && limit.until > now && limit.count >= 10)return sendJSON(res,429,{error:'登录尝试过多，请15分钟后重试'});
      const j=await bodyJSON(req);
      const user=JSON.parse(getMeta('users')||'[]').find(u=>u.username === j.username && u.active !== false);
      if(!user || !verifyPassword(user,j.password)) {
        const f=limit && limit.until > now ? limit : {count:0,until:now+900000};f.count++;failures.set(key,f);
        if(failures.size>10000)for(const [k,v] of failures)if(v.until<now)failures.delete(k);
        return sendJSON(res,401,{error:'账号或密码错误'});
      }
      failures.delete(key);
      for(const [k,v] of sessions)if(v.expires < now)sessions.delete(k);
      const token=crypto.randomBytes(32).toString('hex');
      sessions.set(token,{userId:user.id,expires:now+8*3600000});
      res.setHeader('Set-Cookie',sessionCookie(token,28800));return sendJSON(res,200,{user:publicUser(user)});
    }
    const user=sessionUser(req);
    if(!user)return sendJSON(res,401,{error:'请重新登录'});
    if(p === '/api/me' && req.method === 'GET')return sendJSON(res,200,{user:publicUser(user)});
    if(p === '/api/logout' && req.method === 'POST') {
      const token=/(?:^|;\s*)warehouse_session=([a-f0-9]{64})/.exec(req.headers.cookie||'');
      if(token)sessions.delete(token[1]);res.setHeader('Set-Cookie',sessionCookie('',0));return sendJSON(res,200,{ok:true});
    }
    if(p === '/api/ping' && req.method === 'GET')return sendJSON(res,200,{ok:true,rev:REV,hasData:true});
    if(p === '/api/data' && req.method === 'GET')return sendJSON(res,200,{rev:REV,data:exposedData()});
    if(p === '/api/password' && req.method === 'POST') {
      const j=await bodyJSON(req);
      const current=sessionUser(req);
      if(!current||current.id!==user.id)return sendJSON(res,401,{error:'请重新登录'});
      if(!verifyPassword(current,j.currentPassword))return sendJSON(res,403,{error:'当前密码错误'});
      if(typeof j.password !== 'string' || j.password.length<12 || j.password.length>256)return sendJSON(res,400,{error:'新密码需12至256位'});
      const users=JSON.parse(getMeta('users'));Object.assign(users.find(u=>u.id===user.id),passwordRecord(j.password));
      atomic(conn=>{ setMeta('users',users);portal.reset(conn,current,user.id,false); });
      invalidateSessions(user.id);
      res.setHeader('Set-Cookie',sessionCookie('',0));return sendJSON(res,200,{ok:true});
    }
    if(p === '/api/users' && req.method === 'POST') {
      if(user.role !== 'admin')return sendJSON(res,403,{error:'仅管理员可管理账号'});
      const j=await bodyJSON(req); const users=JSON.parse(getMeta('users'));
      if(sessionUser(req)?.role!=='admin')return sendJSON(res,403,{error:'请重新登录'});
      if(j.action === 'create') {
        if(typeof j.username !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(j.username) || users.some(u=>u.username.toLowerCase()===j.username.toLowerCase()))return sendJSON(res,400,{error:'账号重复或格式无效'});
        if(!['admin','operator'].includes(j.role) || typeof j.password !== 'string' || j.password.length<12 || j.password.length>256)return sendJSON(res,400,{error:'角色无效或密码不足12位'});
        users.push({id:Math.max(...users.map(u=>u.id))+1,username:j.username,display:String(j.display||j.username).slice(0,80),role:j.role,active:true,...passwordRecord(j.password)});
      } else if(j.action === 'toggle') {
        const u=users.find(u=>u.id===j.id);
        if(!u || u.id===user.id || u.username==='admin')return sendJSON(res,400,{error:'不能停用此账号'});
        u.active=u.active === false;
      } else return sendJSON(res,400,{error:'操作无效'});
      atomic(conn=>{
        setMeta('users',users);
        if(j.action==='toggle')portal.reset(conn,users.find(u=>u.id===j.id),user.id,true);
      },true);
      if(j.action==='toggle')invalidateSessions(j.id);
      return sendJSON(res,200,{users:users.map(publicUser),rev:REV});
    }
    if(p === '/api/data' && req.method === 'PUT') {
      const j=await bodyJSON(req);
      if(j.rev !== REV)return sendJSON(res,409,{error:'其他人已保存，请刷新后重试',rev:REV});
      const previous=exposedData();
      const active=sessionUser(req);
      if (!active) return sendJSON(res,401,{error:'请重新登录'});
      try {validateWrite(j.data,previous,active);receipts.protectPosted(j.data,previous);}catch(e){return sendJSON(res,403,{error:e.message});}
      const credentials=JSON.parse(getMeta('users'));j.data.users=credentials;
      atomic(()=>writeAll(j.data),true);
      return sendJSON(res,200,{ok:true,rev:REV});
    }
    return sendJSON(res,404,{error:'接口不存在'});
  } catch(e) {console.error('API error:',e.message);if(!res.headersSent)sendJSON(res,500,{error:'服务器处理失败，请重试'});}
}
