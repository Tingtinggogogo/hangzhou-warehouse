'use strict';

// Phase 1: read-only, site-scoped business API. No model/SDK dependency.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SITE = 'HZ';
const TOKEN = /^whr_[A-Za-z0-9_-]{43}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CONFIG = 65536;
const CONFIG_NAME = 'agent-read-credentials.json';
const own = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new ApiError(status, code, message); };
const disabled = () => fail(503, 'read_api_unavailable', 'Read API is not configured or is unavailable');
function digest(token) { return crypto.createHash('sha256').update(token).digest('hex'); }

function loadCredentials(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > MAX_CONFIG || stat.size === 0) return disabled();
    // Bounded read even if a configuration file grows while being read.
    const buf = Buffer.alloc(MAX_CONFIG + 1);
    let n = 0;
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (!got) break;
      n += got;
    }
    if (n > MAX_CONFIG) return disabled();
    const config = JSON.parse(buf.subarray(0,n).toString('utf8'));
    if (!config || config.enabled !== true || !Array.isArray(config.credentials) || config.credentials.length > 100) return disabled();
    const ids = new Set(), hashes = new Set();
    for (const c of config.credentials) {
      if (!c || typeof c.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(c.id) || ids.has(c.id) ||
          typeof c.token_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.token_sha256) || hashes.has(c.token_sha256) ||
          !Number.isSafeInteger(c.user_id) || c.user_id < 1 || !Array.isArray(c.site_ids) ||
          !Array.isArray(c.scopes) || typeof c.expires_at !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(c.expires_at) ||
          !Number.isFinite(Date.parse(c.expires_at)) ||
          new Date(c.expires_at).toISOString() !== c.expires_at) return disabled();
      ids.add(c.id); hashes.add(c.token_sha256);
    }
    return config.credentials;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return disabled();
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function normalize(value) { return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase(); }
function text(value) { return String(value ?? ''); }
function num(value) {
  if (value == null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('Invalid numeric data');
  return n;
}
function minimum(value) {
  if (value == null || value === '') return null;
  const n = num(value);
  if (n < 0) throw new Error('Invalid minimum');
  return n;
}
function positiveInt(s, name, max = Number.MAX_SAFE_INTEGER, allowZero = false) {
  if (!/^(0|[1-9]\d*)$/.test(s || '') || !Number.isSafeInteger(Number(s)) ||
      Number(s) > max || Number(s) < (allowZero ? 0 : 1)) fail(422,'invalid_parameter','Invalid ' + name);
  return Number(s);
}
function parameters(url, allowed) {
  const out = Object.create(null);
  for (const [k,v] of url.searchParams) {
    if (!allowed.includes(k) || own(out,k)) fail(400,'invalid_parameter','Unknown or repeated query parameter');
    if (v.length > 200 || /[\u0000-\u001f\u007f\ufffd]/.test(v)) fail(422,'invalid_parameter','Invalid query value');
    out[k] = v;
  }
  return out;
}
function day(s,name) {
  if (typeof s !== 'string' || !ISO_DAY.test(s)) fail(422,'invalid_date','Use YYYY-MM-DD for ' + name);
  const ms = Date.parse(s+'T00:00:00.000Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== s) fail(422,'invalid_date','Invalid ' + name);
  return ms;
}
function dateRange(p) {
  const start=day(p.from,'from'), end=day(p.to,'to');
  if (end < start || end-start > 365*86400000) fail(422,'invalid_date_range','Date range must contain 1 to 366 days');
  return {from:p.from,to:p.to};
}
function itemRecord(it) {
  return {item_id:it.id,site_id:SITE,name:text(it.name),brand:text(it.brand),model:text(it.model),
    location:text(it.loc),unit:text(it.unit),minimum:minimum(it.min)};
}
function matches(item,p) {
  if (own(p,'item_id') && item.item_id !== Number(p.item_id)) return false;
  for (const k of ['brand','model','location']) if (own(p,k) && normalize(item[k]) !== normalize(p[k])) return false;
  if (own(p,'keyword')) {
    const q=normalize(p.keyword);
    if (q && !['name','brand','model','location'].some(k=>normalize(item[k]).includes(q))) return false;
  }
  return true;
}
const cmpId = (a,b) => a.item_id-b.item_id;
function signed(t) {
  if (t.type === 'in') return num(t.qty);
  if (t.type === 'out') return -num(t.qty);
  if (t.type === 'adjust') return num(t.delta);
  throw new Error('Unsupported transaction type in snapshot');
}
function buildInventory(snapshot) {
  const byId=new Map(snapshot.items.map(it=>[it.id,num(it.opening)]));
  for (const t of snapshot.txs) if (byId.has(t.itemId)) byId.set(t.itemId,byId.get(t.itemId)+signed(t));
  return snapshot.items.map(it=>{
    const item=itemRecord(it), stock=num(byId.get(it.id)), min=item.minimum;
    return {...item,stock,status:stock<=0?'out_of_stock':min!==null&&stock<min?'low_stock':'normal',
      below_minimum:min===null?null:stock<min,deficit:min===null?null:Math.max(0,min-stock)};
  }).sort(cmpId);
}
function paginate(data,p,revision) {
  const page=own(p,'page')?positiveInt(p.page,'page',1000000):1;
  const limit=own(p,'limit')?positiveInt(p.limit,'limit',100):50;
  return {site_id:SITE,revision,data:data.slice((page-1)*limit,page*limit),page,limit,total:data.length};
}
function checkRevision(p,revision) {
  if (own(p,'expected_revision') && positiveInt(p.expected_revision,'expected_revision',Number.MAX_SAFE_INTEGER,true)!==revision)
    fail(409,'revision_conflict','Inventory changed; restart the query at page 1');
}
function transactionRecord(t,items) {
  return {transaction_id:t.id,site_id:SITE,item_id:t.itemId,type:t.type,date:text(t.date),unit:items.get(t.itemId)?.unit??null,
    quantity:t.type==='adjust'?null:num(t.qty),delta:t.type==='adjust'?num(t.delta):null};
}
function summary(snapshot,inventory,items,range,revision) {
  const byUnit=new Map(), consumed=new Map();
  function group(unit) {
    if (!byUnit.has(unit)) byUnit.set(unit,{unit,stock_quantity:0,in_quantity:0,out_quantity:0,adjustment_delta:0,sku_count:0,transaction_count:0});
    return byUnit.get(unit);
  }
  for (const i of inventory) { const g=group(i.unit);g.stock_quantity+=i.stock;g.sku_count++; }
  const counts={in:0,out:0,adjust:0};
  let unassigned=0;
  for (const t of snapshot.txs) {
    if (!ISO_DAY.test(text(t.date)) || t.date < range.from || t.date > range.to) continue;
    const delta=signed(t), item=items.get(t.itemId);
    counts[t.type]++;
    if (!item) {unassigned++;continue;}
    const g=group(item.unit);g.transaction_count++;
    if (t.type==='in') g.in_quantity+=delta;
    else if (t.type==='out') {g.out_quantity-=delta;consumed.set(t.itemId,(consumed.get(t.itemId)||0)-delta);}
    else g.adjustment_delta+=delta;
  }
  const tops=new Map();
  for (const [id,quantity] of consumed) {
    const i=items.get(id);
    if (!tops.has(i.unit)) tops.set(i.unit,[]);
    tops.get(i.unit).push({item_id:id,name:i.name,brand:i.brand,model:i.model,quantity});
  }
  const unitOrder=(a,b)=>a.unit<b.unit?-1:a.unit>b.unit?1:0;
  return {site_id:SITE,revision,period:range,inventory_as_of:'current',
    sku_count:inventory.length,out_of_stock_count:inventory.filter(i=>i.stock<=0).length,
    low_stock_count:inventory.filter(i=>i.status==='low_stock').length,
    below_minimum_count:inventory.filter(i=>i.below_minimum===true).length,
    transaction_counts:counts,unassigned_transaction_count:unassigned,quantities_by_unit:[...byUnit.values()].sort(unitOrder),
    top_consumption_by_unit:[...tops].map(([unit,rows])=>({unit,total_items:rows.length,limit:10,
      data:rows.sort((a,b)=>b.quantity-a.quantity||a.item_id-b.item_id).slice(0,10)})).sort(unitOrder)};
}

const listKeys=['page','limit','expected_revision'];
const itemKeys=['item_id','keyword','brand','model','location'];
function createReadApi({dataDir,getUsers,getSnapshot,getRevision,portal,now=Date.now}) {
  const file=path.join(dataDir,CONFIG_NAME), buckets=new Map();
  function authenticate(req) {
    const auth=req.headers.authorization || '';
    if(portal){
      const personal=/^Bearer (whp_[A-Za-z0-9_-]{43})$/i.exec(auth);
      if(personal)return limit(portal.resolve(personal[1]));
      if(!/^Bearer whr_[A-Za-z0-9_-]{43}$/.test(auth)||!fs.existsSync(file))
        fail(401,'invalid_credential','Valid bearer credential required');
    }
    const credentials=loadCredentials(file);
    const match=/^Bearer (whr_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    if (!match || !TOKEN.test(match[1])) fail(401,'invalid_credential','Valid bearer credential required');
    const actual=Buffer.from(digest(match[1]),'hex');
    let credential=null;
    for (const c of credentials) if (crypto.timingSafeEqual(actual,Buffer.from(c.token_sha256,'hex'))) credential=c;
    if (!credential || Date.parse(credential.expires_at)<=now()) fail(401,'invalid_credential','Valid bearer credential required');
    const user=getUsers().find(u=>u.id===credential.user_id&&u.active!==false&&['admin','operator'].includes(u.role));
    if (!user || portal?.managed(credential.user_id)) fail(401,'invalid_credential','Valid bearer credential required');
    if (!credential.scopes.includes('warehouse:read')) fail(403,'forbidden','Read scope required');
    return limit(credential);
  }
  function limit(credential) {
    // Each configured credential is capped at 60 requests per minute; edge limits still required before production.
    const window=Math.floor(now()/60000);
    for (const [k,b] of buckets) if (b.window!==window) buckets.delete(k);
    let b=buckets.get(credential.id);
    if (!b) {b={window,count:0};buckets.set(credential.id,b);}
    if (++b.count>60) fail(429,'rate_limited','Read request rate exceeded');
    return credential;
  }
  function handle(req,res) {
    const request_id=crypto.randomUUID();
    const send=(status,obj)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','X-Request-ID':request_id,...(status===405?{'Allow':'GET'}:{}),
        ...(status===429?{'Retry-After':'60'}:{})});
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method!=='GET') fail(405,'method_not_allowed','Only GET is enabled in phase 1');
      if (typeof req.url!=='string' || req.url.length>4096) fail(400,'invalid_request','Request URL too long');
      const url=new URL(req.url,'http://warehouse.invalid');
      const credential=authenticate(req);
      if (url.pathname==='/api/v1/sites') {
        parameters(url,[]);
        return send(200,{data:credential.site_ids.includes(SITE)?[{site_id:SITE,name:'Hangzhou',timezone:'Asia/Shanghai'}]:[]});
      }
      const match=/^\/api\/v1\/sites\/([A-Za-z0-9_-]+)\/(items|inventory|transactions|summary)$/.exec(url.pathname);
      if (!match) fail(404,'not_found','Endpoint not found');
      if (match[1]!==SITE || !credential.site_ids.includes(SITE)) fail(403,'forbidden','Site not authorized');
      if(credential.permissions && !credential.permissions.includes('query'))fail(403,'forbidden','Query permission required');
      const type=match[2], revision=getRevision();
      let p;
      if (type==='items'||type==='inventory') {
        p=parameters(url,[...listKeys,...itemKeys,...(type==='inventory'?['status']:[])]);
        if (own(p,'item_id')) positiveInt(p.item_id,'item_id');
        if (own(p,'status')&&!['normal','low_stock','out_of_stock','below_minimum'].includes(p.status)) fail(422,'invalid_parameter','Invalid status');
      } else {
        p=parameters(url,type==='transactions'?[...listKeys,'from','to','item_id','type']:['from','to','expected_revision']);
        dateRange(p);
        if (own(p,'item_id')) positiveInt(p.item_id,'item_id');
        if (own(p,'type')&&!['in','out','adjust'].includes(p.type)) fail(422,'invalid_parameter','Invalid transaction type');
      }
      checkRevision(p,revision);
      // The existing server supplies a synchronous snapshot from its single active SQLite instance.
      const snapshot=getSnapshot();
      const items=new Map(snapshot.items.map(it=>[it.id,itemRecord(it)]));
      if (type==='items') return send(200,paginate([...items.values()].filter(i=>matches(i,p)).sort(cmpId),p,revision));
      if (type==='inventory') return send(200,paginate(buildInventory(snapshot).filter(i=>matches(i,p)&&
        (!own(p,'status')||(p.status==='below_minimum'?i.below_minimum===true:i.status===p.status))),p,revision));
      const range=dateRange(p);
      if (type==='summary') return send(200,summary(snapshot,buildInventory(snapshot),items,range,revision));
      const rows=snapshot.txs.filter(t=>ISO_DAY.test(text(t.date))&&t.date>=range.from&&t.date<=range.to&&
        (!own(p,'item_id')||t.itemId===Number(p.item_id))&&(!own(p,'type')||t.type===p.type))
        .map(t=>transactionRecord(t,items)).sort((a,b)=>a.transaction_id-b.transaction_id);
      return send(200,paginate(rows,p,revision));
    } catch(e) {
      if (e instanceof ApiError) {
        console.info('[warehouse-read-api]',request_id,e.code);
        return send(e.status,{error:{code:e.code,message:e.message,request_id}});
      }
      console.error('[warehouse-read-api]',request_id,'internal_error');
      return send(500,{error:{code:'internal_error',message:'Unable to read warehouse data',request_id}});
    }
  }
  handle.authenticate = authenticate;
  return handle;
}

module.exports={createReadApi,buildInventory,digest,CONFIG_NAME,ApiError,fail,day,normalize,loadCredentials};
