'use strict';
const {randomUUID}=require('node:crypto');
const {digest,fail,normalize,loadCredentials}=require('./warehouse-read-api');
const {reviewDocument}=require('./warehouse-documents');
const root='/api/v1/sites/HZ/receipts/batches';
const expire=()=>new Date(Date.now()+86400000).toISOString();

function ensureSchema(conn){
  conn.run('CREATE TABLE IF NOT EXISTS receipt_batches (id TEXT PRIMARY KEY, actor INTEGER, credential TEXT, source TEXT, delivery TEXT, kind TEXT, version INTEGER, revision INTEGER, expires_at TEXT, closed INTEGER, UNIQUE(source,delivery))');
  conn.run('CREATE TABLE IF NOT EXISTS receipt_lines (batch TEXT, ref TEXT, facts TEXT, tx_id INTEGER UNIQUE, PRIMARY KEY(batch,ref))');
  conn.run('CREATE TABLE IF NOT EXISTS receipt_operations (actor INTEGER, operation TEXT, idem TEXT, hash TEXT, result TEXT, at TEXT, PRIMARY KEY(actor,operation,idem))');
}

function createBatches(ctx){
  const {config,authenticate,managed=()=>false,sessionUser,db,getSnapshot,revision,atomic,setMeta,
    fields,row,json,html,escapeHtml:esc,boundToken,clockDay}=ctx;
  const exists=()=>!!row(db(),"SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipt_batches'");
  const postedIds=()=>exists()?(db().exec('SELECT tx_id FROM receipt_lines WHERE tx_id IS NOT NULL')[0]?.values||[]):[];
  const check=(lines,kind)=>reviewDocument({lines,document_type:kind},getSnapshot(),revision(),clockDay());
  function view(b){
    const lines=[];
    const st=db().prepare('SELECT facts,tx_id FROM receipt_lines WHERE batch=? ORDER BY rowid');
    try{
      st.bind([b.id]);
      while(st.step()){
        const r=st.getAsObject();
        lines.push({...JSON.parse(r.facts),transaction_id:r.tx_id});
      }
    }finally{st.free();}
    const count=lines.filter(l=>l.transaction_id).length;
    const status=b.closed?'cancelled':count===lines.length?'completed':count?'partial':'pending';
    return {batch_id:b.id,site_id:'HZ',document_type:b.kind,version:b.version,revision:b.revision,
      expires_at:b.expires_at,expired:Date.parse(b.expires_at)<=Date.now(),stale:b.revision!==revision(),
      status,ready:b.closed?0:lines.filter(l=>!l.transaction_id&&l.status==='ready_for_draft').length,
      remaining:lines.length-count,lines,approval_url:'/approve/receipts/batches/'+b.id};
  }
  function review(lines,kind){
    const result=check(lines,kind);
    for(const r of result.lines){
      if(r.warnings.length&&!r.extracted.difference_confirmed&&!r.issues.includes('confirm_difference')){
        r.issues.push('confirm_difference');r.status='needs_review';r.proposed_receipt=null;
      }
    }
    return result.lines;
  }
  function saveLines(conn,id,reviews){
    for(const r of reviews){
      conn.run('INSERT INTO receipt_lines(batch,ref,facts) VALUES(?,?,?) ON CONFLICT(batch,ref) DO UPDATE SET facts=excluded.facts WHERE tx_id IS NULL',
        [id,r.source_line,JSON.stringify(r)]);
    }
  }
  function signature(d){
    return {id:d.batch_id,version:d.version,revision:d.revision,expires:d.expires_at,
      facts:digest(JSON.stringify(d.lines))};
  }
  function show(res,d,user,csrf){
    const stopped=d.status==='completed'||d.status==='cancelled';
    const locked=stopped||d.expired||d.stale;
    const issueNames={verify_extraction:'字段待核实',confirm_arrival:'待确认到货',need_received_quantity:'实收待填',
      not_received:'未到货',verify_variant:'核对颜色或包装',confirm_difference:'核对数量差异',check_new_item:'缺少物料档案',
      unit_mismatch:'单据单位不一致',received_unit_mismatch:'核对实收单位',need_received_unit:'实收单位待填',
      possible_repeated_item:'核对重复物料',need_received_date:'日期待填',choose_item:'请选择物料',
      check_catalog_fields:'请核对物料规格',selection_conflict:'编号与规格不符',future_date:'日期晚于今天',
      invalid_date:'日期有误',need_document_unit:'单据单位待填',check_received_quantity:'核对实收数',
      exceeds_ordered_quantity:'超过订购数',exceeds_delivered_quantity:'超过送货数',need_name_or_model:'缺少品名或型号'};
    const title={quotation:'报价单',photo:'照片',delivery_note:'送货单',purchase_order:'采购单',other:'清单'}[d.document_type];
    const cards=d.lines.map(r=>{
      const l=r.extracted,i=r.item,disabled=locked||r.transaction_id||!r.proposed_receipt;
      const info=[l.name,l.brand,l.model,l.color,l.size,l.packaging,l.supplier_sku].filter(Boolean).map(esc).join(' · ');
      const qty=[['报价',l.quoted_quantity],['订购',l.ordered_quantity],['送货',l.delivered_quantity]].filter(a=>a[1]!=null)
        .map(([k,v])=>k+' '+v+esc(l.unit)).join('　');
      const status=r.transaction_id?'已入库 · 流水号 '+r.transaction_id:bStatus();
      function bStatus(){
        if(d.status==='cancelled')return '已取消';
        if(r.issues.length)return [...new Set(r.issues.map(k=>issueNames[k]||'请重新核实'))].join('、');
        return locked?'待重新核实':'可登记';
      }
      return '<label><input type="checkbox" value="'+esc(l.source_line)+'" '+(disabled?'disabled':'')+'><div><b>'+esc(l.source_line)+'　'+info+'</b>'+
        '<small>'+qty+'　实收 '+esc(l.received_quantity??'待确认')+esc(l.received_unit||'')+'　'+esc(l.received_date||'')+'</small>'+
        (i?'<small>仓库 #'+i.item_id+' '+[i.name,i.model,i.brand,i.location].map(esc).join(' · ')+
        (r.proposed_receipt?'　'+i.stock+' → '+(i.stock+l.received_quantity)+' '+esc(i.unit):'')+'</small>':'')+
        '<strong>'+status+'</strong></div></label>';
    }).join('');
    const lead=stopped?(d.status==='completed'?'全部已登记':'已取消剩余行'):locked?'库存已变化或确认过期，请回到助手重新核对。':'只勾选已核实到货的物料。未选行留待后续处理。';
    const content='<style>body{max-width:56rem;margin:1rem auto;font-size:15px}label{display:flex;gap:12px;padding:14px 0;border-top:1px solid #e1e8ee;cursor:pointer}label:has(:checked){background:#edf9f6}input{width:20px;height:20px;accent-color:#08625b;flex:none}small,strong{display:block;color:#506674}strong{font-size:13px;color:#08625b}div{overflow-wrap:anywhere}footer{position:sticky;bottom:0;background:white;padding:12px 0;border-top:1px solid #dde6ed}</style>'+
      '<p>'+esc(user.username)+' · '+title+' · 共 '+d.lines.length+' 行 · 已登记 '+(d.lines.length-d.remaining)+' 行</p><p>'+lead+'</p>'+cards+
      (locked?'':'<footer><button disabled id="commit">请选择已到货物料</button><div role="status"></div></footer>');
    const seed=JSON.stringify({expected_version:d.version,csrf});
    const script="const btn=document.querySelector('#commit'), msg=document.querySelector('[role=status]');"+
      "const selected=()=>Array.from(document.querySelectorAll('input:checked'),n=>n.value);"+
      "document.onchange=()=>{btn.disabled=!selected().length;btn.textContent='确认入库 '+selected().length+' 行';};"+
      "btn.onclick=async()=>{const data="+seed+";data.selected=selected();btn.disabled=true;document.onchange=null;document.querySelectorAll('input').forEach(n=>n.disabled=true);"+
      "try{const r=await fetch('"+root+'/'+d.batch_id+"/commit',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'"+randomUUID()+"'},body:JSON.stringify(data)});"+
      "if(r.ok){location.reload();return;}msg.textContent=r.status===409?'清单或库存有变化，请重新核对。':'无法确认，请刷新查询原单。';}catch{msg.textContent='结果不确定，请刷新查看原单，勿重复登记。';}}";
    return html(res,200,'杭州仓库 · 批量入库',content,locked?'':script);
  }
  async function handle(req,res,pathname,send){
    const page=pathname.startsWith('/approve/');
    const match=page?/^\/approve\/receipts\/batches\/([a-f0-9-]{36})$/.exec(pathname):
      /^\/api\/v1\/sites\/HZ\/receipts\/batches(?:\/([a-f0-9-]{36})(?:\/(cancel|commit))?)?$/.exec(pathname);
    if(!match||req.url.includes('?'))fail(404,'not_found','Unknown batch route');
    const [,id,op]=match,commit=op==='commit',browser=page||commit;
    const methods=page?['GET']:!id||op?['POST']:['GET','PATCH'];
    if(!methods.includes(req.method))fail(405,'method','Unsupported method');
    if(browser&&req.headers.authorization)fail(403,'forbidden','Browser only');
    if(commit&&(!process.env.PUBLIC_ORIGIN||req.headers.origin!==process.env.PUBLIC_ORIGIN))fail(403,'origin_required','Use the warehouse page');
    const body=req.method==='GET'?null:await json(req,65536);
    const user=browser?sessionUser(req):null;
    if(browser&&(!user||!['operator','admin'].includes(user.role))){
      if(page)return html(res,401,'请先登录杭州仓库','<a href="/" target="_blank" rel="noopener">登录后返回此页刷新</a>');
      fail(401,'session_required','Login required');
    }
    const grant=browser?null:authenticate(req);
    if(grant&&(!grant.site_ids.includes('HZ')||!grant.scopes.includes('receipt:draft')))fail(403,'forbidden','Draft scope required');
    const actor=browser?user.id:grant.user_id;
    const find=uid=>exists()&&row(db(),'SELECT * FROM receipt_batches WHERE id=? AND actor=?',[uid,actor]);
    function access(b){
      if(!b)fail(404,'not_found','Batch not found');
      if(browser?managed(actor)||!loadCredentials(config).some(c=>c.user_id===actor&&c.token_sha256===b.credential&&c.site_ids.includes('HZ')&&
        c.scopes.includes('warehouse:read')&&c.scopes.includes('receipt:draft')&&Date.parse(c.expires_at)>Date.now()):
        b.credential!==grant.token_sha256)fail(403,'revoked','Use original active grant');
    }
    const b=id&&find(id);
    if(id)access(b);
    const d=id&&view(b);
    if(page)return show(res,d,user,boundToken(req,signature(d)));
    if(req.method==='GET')return send(200,d);
    const key=req.headers['idempotency-key'];
    if(!/^[\w.-]{16,128}$/.test(key||''))fail(400,'invalid_key','Send Idempotency-Key');
    const action=op||(!id?'create':'edit');
    const identity=[actor,action,digest(key)],hash=digest(JSON.stringify([id,body]));
    const old=exists()&&row(db(),'SELECT * FROM receipt_operations WHERE actor=? AND operation=? AND idem=?',identity);
    if(old){
      if(old.hash!==hash)fail(409,'idempotency_conflict','Do not change fields on retry');
      const result=JSON.parse(old.result),existing=find(result.batch_id);
      access(existing);
      return send(200,commit?result:view(existing));
    }
    function remember(conn,result){
      conn.run('INSERT INTO receipt_operations VALUES(?,?,?,?,?,?)',[...identity,hash,JSON.stringify(result),new Date().toISOString()]);
    }
    if(!id){
      fields(body,['source','delivery','document_type','lines']);
      if(![body.source,body.delivery].every(s=>typeof s==='string'&&/^[a-zA-Z0-9_.-]{1,96}$/.test(s)))
        fail(422,'invalid_source','Supply opaque document and delivery references');
      const source=digest(normalize(body.source)),delivery=digest(normalize(body.delivery));
      const prior=exists()&&row(db(),'SELECT * FROM receipt_batches WHERE source=? AND delivery=?',[source,delivery]);
      if(prior)fail(409,'duplicate_delivery',prior.actor===actor&&prior.credential===grant.token_sha256?'Review existing batch '+prior.id:'Check whether the delivery was already recorded');
      const reviews=review(body.lines,body.document_type);
      const uid=randomUUID();
      atomic(conn=>{
        ensureSchema(conn);
        conn.run('INSERT INTO receipt_batches VALUES(?,?,?,?,?,?,1,?,?,0)',[uid,actor,grant.token_sha256,source,delivery,body.document_type,revision(),expire()]);
        saveLines(conn,uid,reviews);
        remember(conn,{batch_id:uid});
      });
      return send(201,view(find(uid)));
    }
    fields(body,commit?['expected_version','csrf','selected']:op?['expected_version']:['expected_version','lines']);
    if(body.expected_version!==d.version||b.closed||!d.remaining)fail(409,'conflict','Review the current batch');
    if(!commit){
      let reviews=[];
      if(!op){
        if(!Array.isArray(body.lines)||body.lines.length>50)fail(422,'invalid_body','Send replacement lines');
        const pending=new Map(d.lines.filter(l=>!l.transaction_id).map(l=>[l.source_line,l.extracted]));
        const changed=new Set();
        for(const l of body.lines){
          if(!pending.has(l?.source_line)||changed.has(l.source_line))fail(409,'conflict','Only replace existing pending lines once');
          changed.add(l.source_line);pending.set(l.source_line,l);
        }
        const lines=[...pending.values()];
        if(Buffer.byteLength(JSON.stringify(lines))>65536)fail(413,'too_large','Split a large document before creation');
        reviews=review(lines,b.kind);
      }
      atomic(conn=>{
        saveLines(conn,id,reviews);
        conn.run('UPDATE receipt_batches SET version=version+1,revision=?,closed=?,expires_at=? WHERE id=?',[revision(),op?1:0,expire(),id]);
        remember(conn,{batch_id:id});
      });
      return send(200,view(find(id)));
    }
    if(d.expired||d.stale)fail(409,'stale','Recheck before confirming');
    if(body.csrf!==boundToken(req,signature(d)))fail(403,'invalid_confirmation','Open the review page');
    const ids=body.selected;
    if(!Array.isArray(ids)||!ids.length||ids.length>50||new Set(ids).size!==ids.length)
      fail(422,'invalid_selection','Choose distinct eligible lines');
    const pending=d.lines.filter(l=>!l.transaction_id);
    const live=review(pending.map(r=>r.extracted),b.kind);
    const selected=ids.map(ref=>{
      const line=live.find(l=>l.source_line===ref);
      const shown=pending.find(l=>l.source_line===ref);
      if(!line?.proposed_receipt||!shown?.proposed_receipt)fail(422,'ineligible','Choose eligible lines only');
      if(JSON.stringify(line.item)!==JSON.stringify(shown.item))fail(409,'conflict','Inventory changed');
      return line;
    });
    const snapshot=getSnapshot(),stamp=new Date().toISOString();
    let next=snapshot.txs.reduce((n,t)=>Math.max(n,t.id),Number(snapshot.seq.tx||0));
    const posted=selected.map(l=>({source_line:l.source_line,transaction_id:++next}));
    if(!Number.isSafeInteger(next)||next<=0)fail(409,'id_range','Invalid sequence');
    const result={batch_id:id,posted,remaining:d.remaining-posted.length};
    atomic(conn=>{
      for(const [index,line] of selected.entries()){
        const p=line.proposed_receipt,tx=posted[index].transaction_id;
        conn.run('INSERT INTO txs(id,itemId,type,qty,delta,date,period,col,note,by,submittedBy,approvedBy,approvedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [tx,p.item_id,'in',p.quantity,null,p.date,'','入库登记','清单 '+id+' / '+line.source_line,user.display||user.username,user.username,user.username,stamp]);
        conn.run('UPDATE receipt_lines SET tx_id=? WHERE batch=? AND ref=? AND tx_id IS NULL',[tx,id,line.source_line]);
        if(conn.getRowsModified()!==1)fail(409,'conflict','Already posted');
      }
      setMeta('seq',{...snapshot.seq,tx:next});
      conn.run('UPDATE receipt_batches SET version=version+1,revision=? WHERE id=?',[revision()+1,id]);
      remember(conn,result);
    },true);
    return send(200,result);
  }
  return {handle,postedIds};
}
module.exports={createBatches};
