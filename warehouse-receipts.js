'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {ApiError,fail,day,normalize,loadCredentials,CONFIG_NAME,buildInventory,digest} = require('./warehouse-read-api');

const {reviewDocument}=require('./warehouse-documents');
const SITE='HZ';
const ROOT='/api/v1/sites/HZ/receipts/drafts';
const clockDay = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const schema = [
  'CREATE TABLE IF NOT EXISTS receipt_drafts (id TEXT PRIMARY KEY, actor INTEGER NOT NULL, idem TEXT NOT NULL, hash TEXT NOT NULL, credential TEXT NOT NULL, body TEXT NOT NULL, tx_id INTEGER UNIQUE, UNIQUE(actor,idem))',
  'CREATE TABLE IF NOT EXISTS receipt_events (draft TEXT, version INTEGER, actor INTEGER, action TEXT, at TEXT, request_id TEXT, fingerprint TEXT, PRIMARY KEY(draft,version,action))'
];
function row(db,sql,args=[]) {
  const st=db.prepare(sql);
  try { st.bind(args); return st.step()?st.getAsObject():null; } finally {st.free();}
}
function exists(db) {
  return !!row(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipt_drafts'");
}
function fields(obj,allowed) {
  if (!obj || Array.isArray(obj) || typeof obj!=='object' || Object.keys(obj).some(k=>!allowed.includes(k)))
    fail(400,'invalid_body','Unexpected field or invalid JSON object');
}
function string(s,key,max=100) {
  if (typeof s!=='string' || !s.trim() || s.length>max || /[\p{Cc}\p{Cf}]/u.test(s) || /^[=+@-]/.test(s.trim()))
    fail(422,'invalid_field','Check '+key);
  return s.trim();
}
function quantity(n,min=1) {
  if (!Number.isSafeInteger(n) || n<min || n>1000000) fail(422,'invalid_quantity','Check integer quantity or minimum');
  return n;
}
function parse(b) {
  fields(b,['item_id','new_item','quantity','unit','date','arrived','note']);
  if (b.arrived!==true) fail(422,'arrival_required','Confirm physical arrival first');
  day(b.date,'date');
  if (b.date>clockDay()) fail(422,'future_date','Receipt date cannot be in the future');
  const p={quantity:quantity(b.quantity),unit:string(b.unit,'unit',24),date:b.date,arrived:true};
  if (b.note!==undefined) p.note=string(b.note,'note',240);
  if (Object.hasOwn(b,'item_id')===Object.hasOwn(b,'new_item'))
    fail(422,'item_required','Select either item_id or new_item');
  if ('item_id' in b) {
    if (!Number.isSafeInteger(b.item_id)||b.item_id<=0) fail(422,'invalid_item','Select an exact item ID');
    p.item_id=b.item_id;
  } else {
    const n=b.new_item;
    fields(n,['name','location','brand','model','minimum']);
    p.new_item={name:string(n.name,'name'),location:string(n.location,'location'),
      brand:n.brand===null?null:string(n.brand,'brand'),model:n.model===null?null:string(n.model,'model'),
      minimum:n.minimum==null?null:quantity(n.minimum,0)};
  }
  return p;
}
function preview(s,p) {
  let item, current=0;
  if (p.new_item) {
    const n=p.new_item;
    const duplicate=s.items.some(i=>normalize(i.loc)===normalize(n.location) &&
      ((n.model && normalize(i.model)===normalize(n.model) && (!n.brand || !i.brand || normalize(i.brand)===normalize(n.brand))) ||
       (normalize(i.name)===normalize(n.name) && (!i.model || !n.model || normalize(i.model)===normalize(n.model)))));
    if (duplicate) fail(409,'possible_duplicate','Check existing items at this location before creating a new one');
    item={...n,item_id:null,unit:p.unit};
  } else {
    const found=buildInventory(s).find(i=>i.item_id===p.item_id);
    if (!found) fail(404,'item_not_found','Search the catalog again');
    if (p.unit!==found.unit) fail(422,'unit_mismatch','Use the exact catalog unit');
    const {item_id,name,brand,model,location,minimum,unit}=found;
    item={item_id,name,brand,model,location,minimum,unit};
    current=found.stock;
  }
  if (!Number.isFinite(current) || Math.abs(current)+p.quantity>Number.MAX_SAFE_INTEGER)
    fail(422,'stock_range','Check inventory range');
  return {item,current_stock:current,projected_stock:current+p.quantity};
}
async function json(req,limit=8192) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')) fail(415,'json_required','Use application/json');
  const chunks=[]; let size=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length;
    if (size>limit) { req.resume(); fail(413,'too_large','Maximum '+limit+' bytes'); }
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch {fail(400,'invalid_json','Invalid JSON');}
}
const escapeHtml=s=>String(s??'未填写').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function html(res,status,title,content,script='') {
  const nonce=crypto.randomBytes(18).toString('base64');
  res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"});
  res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+title+'</title>'+
    '<style>body{font:17px/1.6 system-ui;color:#182e39;background:#eff5f6;margin:6vh auto;max-width:30rem;padding:14px}main{background:white;padding:24px;border-radius:18px}h1{font-size:24px;margin-top:0}dl{display:grid;grid-template-columns:6em 1fr}dt,dd{margin:0;border-bottom:1px solid #e7eeee;padding:7px 0;overflow-wrap:anywhere}dt{color:#526772}button,a{color:white;background:#08625b;padding:12px 18px;border:0;border-radius:8px;font:inherit;display:inline-block}button:disabled{opacity:.5}</style><main><h1>'+title+'</h1>'+content+'</main>'+
    (script?'<script nonce="'+nonce+'">'+script+'</script>':'')+'</html>');
}
function show(res,d,user,token) {
  if (d.status!=='pending') return html(res,200,'杭州仓库 · 入库单',
    d.status==='committed'?'已入库，流水号 '+d.transaction_id:d.status==='cancelled'?'已取消，未入库。':'草稿已过期，未入库。');
  const p=d.receipt,i=d.preview.item;
  const rows=[['确认人',user.username],['物料',i.name],['编号',i.item_id??'新建物料'],['品牌',i.brand],['型号',i.model],['库位',i.location],
    ['最低库存',i.minimum],['到货日期',p.date],['入库数量',p.quantity+' '+p.unit],['库存变化',d.preview.current_stock+' → '+d.preview.projected_stock+' '+p.unit],['备注',p.note],['草稿版本',d.version]];
  const details='<dl>'+rows.map(([k,v])=>'<dt>'+k+'</dt><dd>'+escapeHtml(v)+'</dd>').join('')+'</dl>';
  if (d.stale) return html(res,409,'库存有变化，未入库',details+'请让助手更新这张草稿，再核对新版本。');
  if (p.new_item && user.role!=='admin') return html(res,403,'新物料需要管理员建档',details+'请先由管理员建档，再让助手选择已有物料。');
  const data=JSON.stringify({expected_version:d.version,csrf:token});
  return html(res,200,'杭州仓库 · 核对入库',details+
    '<p>如有误，请返回助手修改草稿。确认后会正式记账。</p><button>已实际到货，确认'+(p.new_item?'建档并':'')+'入库</button><p role="status"></p>',
    "const btn=document.querySelector('button'), msg=document.querySelector('[role=status]');btn.onclick=async()=>{btn.disabled=true;try{"+
    "const r=await fetch('"+ROOT+'/'+d.draft_id+"/commit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify("+data+")});"+
    "const b=await r.json();msg.textContent=r.ok?'已入库，流水号 '+b.transaction_id+'，入库后库存 '+b.resulting_stock+' '+b.receipt.unit:r.status===409?'草稿或库存已变化，请刷新重新核对。':'未确认成功，请刷新查询状态。';"+
    "}catch{msg.textContent='返回结果不确定，请刷新查看原单状态，不要重新建单。'}}");
}

function createReceipts({dataDir,authenticate,managed=()=>false,sessionUser,getSnapshot,db,revision,setMeta,atomic}) {
  const suggest=require('./warehouse-suggestions').suggestions({db,atomic,getSnapshot,revision,row,fields,string});
  const secret=crypto.randomBytes(32);
  const config=path.join(dataDir,CONFIG_NAME);
  const batches=require('./warehouse-batches').createBatches({config,authenticate,managed,sessionUser,db,getSnapshot,
    revision,atomic,setMeta,fields,row,json,html,escapeHtml,boundToken,clockDay});
  function protectPosted(next,prev) {
    const posted=batches.postedIds();
    if(exists(db()))posted.push(...(db().exec('SELECT tx_id FROM receipt_drafts WHERE tx_id IS NOT NULL')[0]?.values||[]));
    const before=new Map(prev.txs.map(t=>[t.id,t])), after=new Map(next.txs.map(t=>[t.id,t]));
    const oldUnits=new Map(prev.items.map(i=>[i.id,i.unit])), newUnits=new Map(next.items.map(i=>[i.id,i.unit]));
    for (const [id] of posted) {
      const tx=before.get(id);
      if (!tx || !isDeepStrictEqual(tx,after.get(id)) ||
          newUnits.get(tx.itemId)!==oldUnits.get(tx.itemId))
        throw Error('已确认的入库流水及物料单位不可覆盖');
    }
  }
  function fetchDraft(sql,args) {
    if (!exists(db())) return null;
    const r=row(db(),'SELECT * FROM receipt_drafts WHERE '+sql,args);
    return r && {...r,d:JSON.parse(r.body)};
  }
  function view(d) {
    const pending=d.status==='pending';
    const status=pending && Date.parse(d.expires_at)<=Date.now()?'expired':d.status;
    return {...d,status,stale:status==='pending' && d.revision!==revision(),
      approval_url:status==='pending'?'/approve/receipts/'+d.draft_id:null};
  }
  function event(conn,d,actor,action,requestId) {
    conn.run('INSERT INTO receipt_events VALUES(?,?,?,?,?,?,?)',
      [d.draft_id,d.version,actor,action,new Date().toISOString(),requestId,digest(JSON.stringify(d))]);
  }
  function store(conn,d,actor,action,requestId) {
    conn.run('UPDATE receipt_drafts SET body=?, tx_id=? WHERE id=?',[JSON.stringify(d),d.transaction_id??null,d.draft_id]);
    event(conn,d,actor,action,requestId);
  }
  function boundToken(req,d) {
    const session=/(?:^|;\s*)warehouse_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')[1];
    return crypto.createHmac('sha256',secret).update(session).update(JSON.stringify(d)).digest('hex');
  }
  function post(d,user,requestId) {
    const p=parse(d.receipt),s=getSnapshot();
    if (p.new_item && user.role!=='admin') fail(403,'admin_required','New items require administrator role');
    if (revision()!==d.revision || !isDeepStrictEqual(preview(s,p),d.preview))
      fail(409,'revision_conflict','Refresh the draft before confirming');
    function nextId(key,rows) {
      const n=rows.reduce((v,i)=>Math.max(v,i.id),Number(s.seq[key]||0))+1;
      if (!Number.isSafeInteger(n)||n<1) fail(409,'id_range','Check sequence');
      return s.seq[key]=n;
    }
    const itemId=p.item_id??nextId('item',s.items), tx=nextId('tx',s.txs);
    const stamp=new Date().toISOString();
    Object.assign(d,{status:'committed',transaction_id:tx,item_id:itemId,resulting_stock:d.preview.projected_stock,
      committed_revision:revision()+1,committed_at:stamp});
    atomic(conn=>{
      const n=p.new_item;
      if (n) {
        conn.run('INSERT INTO items(id,loc,brand,name,model,unit,min,opening) VALUES(?,?,?,?,?,?,?,0)',
          [itemId,n.location,n.brand||'',n.name,n.model||'',p.unit,JSON.stringify(n.minimum??'')]);
        if (n.model && !s.models.some(m=>m.code===n.model)) {
          s.models.push({code:n.model,name:n.model,note:'入库建档'});
          setMeta('models',s.models);
        }
      }
      conn.run('INSERT INTO txs(id,itemId,type,qty,delta,date,period,col,note,by,submittedBy,approvedBy,approvedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [tx,itemId,'in',p.quantity,null,p.date,'','入库登记',p.note||'入库登记',user.display||user.username,user.username,user.username,stamp]);
      setMeta('seq',s.seq);
      store(conn,d,user.id,'commit',requestId);
    },true);
  }
  async function handle(req,res,pathname) {
    const requestId=crypto.randomUUID();
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Request-ID',requestId);
    const send=(status,data)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    const page=pathname.startsWith('/approve/');
    try {
      if(pathname.startsWith('/approve/receipts/batches/')||pathname.startsWith('/api/v1/sites/HZ/receipts/batches'))
        return await batches.handle(req,res,pathname,send);
      const sg=/^\/api\/item-suggestions(?:\/([a-f0-9-]{36}))?$/.exec(pathname);
      if(sg){
        if(req.headers.authorization||req.url.includes('?'))fail(403,'forbidden','请用本人会话');
        if(req.method!=='GET'&&req.headers.origin!==(process.env.PUBLIC_ORIGIN||'http://'+req.headers.host))
          fail(403,'origin_required','来源验证失败');
        const body=req.method==='GET'?null:await json(req);
        const user=sessionUser(req);
        if(!user||!['admin','operator'].includes(user.role))fail(401,'session_required','请登录');
        return send(...suggest({id:sg[1],user,method:req.method,body,key:req.headers['idempotency-key']}));
      }
      const proposal=/^\/api\/v1\/sites\/HZ\/receipts\/suggestions(?:\/([a-f0-9-]{36}))?$/.exec(pathname);
      if(proposal){
        if(req.url.includes('?'))fail(400,'invalid_parameter','Unexpected query');
        const body=req.method==='GET'?null:await json(req);
        const c=authenticate(req);
        if(!c.site_ids.includes(SITE)||!c.scopes.includes('receipt:draft'))fail(403,'forbidden','Draft scope required');
        return send(...suggest({id:proposal[1],user:{id:c.user_id},agent:true,method:req.method,body,key:req.headers['idempotency-key']}));
      }
      const doc=/^\/api\/v1\/sites\/([A-Za-z0-9_-]+)\/receipts\/document-preview$/.exec(pathname);
      if (doc) {
        if (req.method!=='POST') fail(405,'method_not_allowed','Use POST');
        if (req.url.includes('?')) fail(400,'invalid_parameter','Query parameters are not allowed');
        const body=await json(req,65536);
        const credential=authenticate(req);
        if (doc[1]!==SITE || !credential.site_ids.includes(SITE)) fail(403,'forbidden','Site not authorized');
        if(credential.permissions && !credential.permissions.includes('preview'))fail(403,'forbidden','Preview permission required');
        const canMatch=!credential.permissions || credential.permissions.includes('query');
        return send(200,reviewDocument(body,canMatch?getSnapshot():null,revision(),clockDay()));
      }
      const route=page? /^\/approve\/receipts\/([a-f0-9-]{36})$/.exec(pathname):
        /^\/api\/v1\/sites\/([A-Za-z0-9_-]+)\/receipts\/drafts(?:\/([a-f0-9-]{36})(?:\/(cancel|commit))?)?$/.exec(pathname);
      if (!route) fail(404,'not_found','No such route');
      const id=page?route[1]:route[2], op=page?'review':route[3], commit=op==='commit';
      if (!page && route[1]!==SITE) fail(403,'forbidden','Site not authorized');
      if (req.url.includes('?')||req.url.length>4096) fail(400,'invalid_parameter','Query parameters are not allowed');
      const methods=page?['GET']:(!id||op)?['POST']:['GET','PATCH'];
      if (!methods.includes(req.method)) fail(405,'method_not_allowed','Unsupported method');
      const origin=process.env.PUBLIC_ORIGIN;
      if (commit && (!origin || req.headers.origin!==origin)) fail(403,'origin_required','Same-origin browser required');
      if ((page||commit) && req.headers.authorization) fail(403,'session_required','Use warehouse confirmation page');
      if (commit && !sessionUser(req)) fail(401,'session_required','Login required');
      if (!page && !commit && !req.headers.authorization) fail(401,'invalid_credential','Bearer credential required');
      // Recheck authority after reading the request. No asynchronous work in the mutation section.
      const b=req.method==='GET'?null:await json(req);
      let user, actor, credential;
      if (page||commit) {
        user=sessionUser(req);
        if (!user && page) return html(res,401,'请先登录杭州仓库','<p>在同一浏览器登录本人账号，然后回到这里刷新核对。</p><a href="/" target="_blank" rel="noopener">打开仓库登录</a>');
        if (!user || !['admin','operator'].includes(user.role)) fail(401,'session_required','Login required');
        actor=user.id;
      } else {
        credential=authenticate(req);
        if (!credential.site_ids.includes(SITE)||!credential.scopes.includes('receipt:draft'))
          fail(403,'draft_forbidden','Draft scope and site required');
        actor=credential.user_id;
      }
      if (!id) {
        const key=req.headers['idempotency-key'];
        if (!/^[\w.-]{16,128}$/.test(key||'')) fail(400,'key_required','Send Idempotency-Key (16-128 characters)');
        const receipt=parse(b), hash=digest(JSON.stringify(receipt));
        const prior=fetchDraft('actor=? AND idem=?',[actor,digest(key)]);
        if (prior) {
          if (credential.token_sha256!==prior.credential) fail(403,'draft_revoked','Use original credential');
          if (hash!==prior.hash) fail(409,'idempotency_conflict','Key already used with different fields');
          return send(200,view(prior.d));
        }
        const d={draft_id:crypto.randomUUID(),site_id:SITE,status:'pending',version:1,
          expires_at:new Date(Date.now()+86400000).toISOString(),revision:revision(),receipt,preview:preview(getSnapshot(),receipt),
          warnings:receipt.new_item?['admin_required']:[]};
        atomic(conn=>{
          for (const q of schema) conn.run(q);
          conn.run('INSERT INTO receipt_drafts(id,actor,idem,hash,body,credential) VALUES(?,?,?,?,?,?)',
            [d.draft_id,actor,digest(key),hash,JSON.stringify(d),credential.token_sha256]);
          event(conn,d,actor,'create',requestId);
        });
        return send(201,view(d));
      }
      const rec=fetchDraft('actor=? AND id=?',[actor,id]);
      if (!rec) fail(404,'not_found','Draft not found');
      const d=rec.d;
      if (credential && credential.token_sha256!==rec.credential && req.method!=='GET' && op!=='cancel')
        fail(403,'draft_revoked','Edit with the original credential only');
      if (page||commit) {
        if (managed(actor) || !loadCredentials(config).some(c=>c.user_id===actor && c.token_sha256===rec.credential &&
            c.scopes.includes('warehouse:read') && c.scopes.includes('receipt:draft') && c.site_ids.includes(SITE) &&
            Date.parse(c.expires_at)>Date.now())) fail(403,'draft_revoked','Draft credential revoked');
        if (page) return show(res,view(d),user,boundToken(req,d));
      }
      if (req.method==='GET') return send(200,view(d));
      fields(b,commit?['expected_version','csrf']:op==='cancel'?['expected_version']:['expected_version','receipt']);
      if (b.expected_version!==d.version) fail(409,'version_conflict','Review latest draft');
      if (commit) {
        // Reconstruct the originally signed preview for an exact retry of a committed draft.
        const pending={...d};
        for (const k of ['transaction_id','item_id','resulting_stock','committed_revision','committed_at']) delete pending[k];
        pending.status='pending';
        if (typeof b.csrf!=='string'||!/^[a-f0-9]{64}$/.test(b.csrf) ||
            !crypto.timingSafeEqual(Buffer.from(b.csrf),Buffer.from(boundToken(req,pending))))
          fail(403,'invalid_confirmation','Open the confirmation page again');
        if (d.status==='committed') return send(200,view(d));
      }
      if (op==='cancel' && d.status==='cancelled') return send(200,view(d));
      if (view(d).status!=='pending') fail(409,'draft_closed','Draft closed or expired');
      if (commit) post(d,user,requestId);
      else {
        if (op==='cancel') d.status='cancelled';
        else {
          d.receipt=parse(b.receipt);
          d.preview=preview(getSnapshot(),d.receipt);
          d.warnings=d.receipt.new_item?['admin_required']:[];
          d.version++;
          d.revision=revision();
        }
        atomic(conn=>store(conn,d,actor,op||'edit',requestId));
      }
      return send(200,view(d));
    } catch(e) {
      const known=e instanceof ApiError;
      const code=known?e.code:'internal_error';
      console.info('[warehouse-receipts]',requestId,code);
      if (res.destroyed || res.headersSent) return;
      if (e.status===429) res.setHeader('Retry-After','60');
      if (page) return html(res,known?e.status:500,'暂时无法查看入库单','请检查账号、草稿链接和授权状态。');
      send(known?e.status:500,{error:{code,message:known?e.message:'Unable to process receipt',request_id:requestId}});
    }
  }
  return {handle,protectPosted};
}
module.exports={createReceipts};
