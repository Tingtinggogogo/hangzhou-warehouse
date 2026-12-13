'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {once}=require('node:events'),{spawn}=require('node:child_process');
const {digest,CONFIG_NAME}=require('../warehouse-read-api');
const base='/api/v1/sites/HZ/receipts/drafts';
const line={item_id:1,unit:'个',arrived:true,date:'2025-01-05',quantity:15};
const fresh={new_item:{name:'模拟零件',brand:null,model:'XYZ-01',location:'A-3',minimum:0},unit:'个',arrived:true,date:line.date,quantity:2};

async function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'receipt-test-'));
  const users=['admin','operator'].map((role,i)=>({id:i+1,role,username:role,display:role,active:true}));
  const keys=['admin','operator','reader'].map(()=> 'whr_'+crypto.randomBytes(32).toString('base64url'));
  const config={enabled:true,credentials:keys.map((k,i)=>({id:'key'+i,user_id:i===1?2:1,site_ids:['HZ'],
    token_sha256:digest(k),scopes:i===2?['warehouse:read']:['warehouse:read','receipt:draft'],expires_at:'2099-01-01T00:00:00.000Z'}))};
  function configure(){fs.writeFileSync(path.join(dir,CONFIG_NAME),JSON.stringify(config),{mode:0o600});}
  configure();
  fs.writeFileSync(path.join(dir,'data.json'),JSON.stringify({users,seq:{item:1,tx:0,user:2},models:[],txs:[],
    items:[{id:1,name:'模拟件',model:'ABC',unit:'个',brand:'Test',loc:'A-1',opening:2,min:1}]}));
  let proc,origin;
  async function end(){if(proc && proc.exitCode===null && !proc.signalCode){const done=once(proc,'exit');proc.kill();await done;}}
  t.after(async()=>{await end();fs.rmSync(dir,{recursive:true,force:true});});
  async function start(){
    await end();
    const reserve=require('node:http').createServer();
    reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
    const port=reserve.address().port;await new Promise(r=>reserve.close(r));origin='http://127.0.0.1:'+port;
    proc=spawn(process.execPath,[path.join(__dirname,'../server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:dir,COOKIE_SECURE:'false',PUBLIC_ORIGIN:origin},stdio:'ignore'});
    for(let n=0;n<120;n++){if(proc.exitCode!==null)throw Error('startup failed');
      try{if((await fetch(origin+'/healthz')).ok)return;}catch{}
      await new Promise(r=>setTimeout(r,30));
    }
    throw Error('startup timeout');
  }
  await start();
  const auth=keys.map(key=>({Authorization:'Bearer '+key}));
  async function call(url,headers=auth[0],method='GET',body,status=200){
    const r=await fetch(origin+url,{method,headers:{Origin:origin,'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
    const value=r.headers.get('content-type').includes('html')?await r.text():await r.json();
    assert.equal(r.status,status,JSON.stringify(value).slice(0,300));
    return value;
  }
  async function login(username){
    const {password}=JSON.parse(fs.readFileSync(path.join(dir,'initial-credentials.json'))).find(u=>u.username===username);
    const r=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username,password})});
    assert.equal(r.status,200);return {Cookie:r.headers.get('set-cookie').split(';')[0]};
  }
  async function proof(d,session){
    const html=await call(d.approval_url,session);
    const script=html.match(/<script nonce="[^"]+">(.+)<\/script>/)[1];
    new (require('node:vm').Script)(script);
    return {expected_version:d.version,csrf:script.match(/"csrf":"([a-f0-9]{64})"/)[1]};
  }
  function create(receipt=line,key=crypto.randomUUID(),headers=auth[0],status=201){
    return call(base,{...headers,'Idempotency-Key':key},'POST',receipt,status);
  }
  return {dir,call,create,login,proof,start,end,auth,config,configure};
}
test('draft, correction, human confirmation, retries, stale web saves and restart',async t=>{
  const {call,create,login,proof,auth,start,dir}=await fixture(t);
  const admin=await login('admin'),other=await login('operator'),key=crypto.randomUUID();
  const old=await call('/api/data',admin);
  const d=await create(line,key),url=base+'/'+d.draft_id;
  assert.equal((await create(line,key,auth[0],200)).draft_id,d.draft_id);
  await create({...line,quantity:30},key,auth[0],409);
  assert.deepEqual(await call('/api/data',admin),old);
  await call(url,auth[1],'GET',undefined,404);
  await call(d.approval_url,other,'GET',undefined,404);
  await call(d.approval_url,{},'GET',undefined,401);
  const obsolete=await proof(d,admin);
  const edit={expected_version:1,receipt:{...line,quantity:50,note:'<b>fixture</b>'}};
  const newer=await call(url,auth[0],'PATCH',edit);
  assert.equal(newer.preview.projected_stock,52);
  assert.match(await call(d.approval_url,admin),/&lt;b&gt;/);
  await call(url,auth[0],'PATCH',edit,409);
  await call(url+'/commit',admin,'POST',obsolete,409);
  const valid=await proof(newer,admin);
  await call(url+'/commit',auth[0],'POST',valid,403);
  await call(url+'/commit',other,'POST',valid,404);
  await call(url+'/commit',{...admin,Origin:'https://wrong.invalid'},'POST',valid,403);
  await call(url+'/commit',admin,'POST',{...obsolete,expected_version:2},403);
  const tmp=path.join(dir,'warehouse.db.tmp');
  fs.mkdirSync(tmp);
  await call(url+'/commit',admin,'POST',valid,500);
  fs.rmdirSync(tmp);
  assert.deepEqual(await call('/api/data',admin),old);
  const both=await Promise.all([1,2].map(()=>call(url+'/commit',admin,'POST',valid)));
  assert.deepEqual(both[0],both[1]);assert.equal(both[0].resulting_stock,52);
  await call('/api/data',admin,'PUT',old,409);
  const saved=await call('/api/data',admin);
  assert.equal(saved.data.txs.length,1);assert.equal(saved.data.txs[0].qty,50);
  await call('/api/data',admin,'PUT',saved);
  const tampered=await call('/api/data',admin);tampered.data.txs[0].qty=1;
  await call('/api/data',admin,'PUT',tampered,403);
  await start();
  const posted=await call(url);
  assert.equal(posted.transaction_id,1);assert.equal(posted.status,'committed');
  assert.equal((await create(line,key,auth[0],200)).transaction_id,1);
  assert.equal((await call('/api/v1/sites/HZ/inventory')).data[0].stock,52);
});

test('new item needs admin, current stock revision and an active grant',async t=>{
  const {call,create,login,auth,proof,configure,config}=await fixture(t);
  const admin=await login('admin'),operator=await login('operator');
  const proposal=await create(fresh,crypto.randomUUID(),auth[1]);
  await call(proposal.approval_url,operator,'GET',undefined,403);
  const d=await create(fresh),url=base+'/'+d.draft_id;
  const first=await proof(d,admin);
  await call('/api/data',admin,'PUT',await call('/api/data',admin));
  await call(url+'/commit',admin,'POST',first,409);
  const updated=await call(url,auth[0],'PATCH',{expected_version:1,receipt:fresh});
  const token=await proof(updated,admin);
  config.enabled=false;configure();await call(url+'/commit',admin,'POST',token,503);
  config.enabled=true;configure();
  const result=await call(url+'/commit',admin,'POST',token);
  assert.equal(result.item_id,2);
  const saved=await call('/api/data',admin);
  assert.equal(saved.data.items[1].opening,0);
  assert.equal(saved.data.txs[0].itemId,2);
  assert.equal(saved.data.seq.item,2);
  assert.equal((await call('/api/v1/sites/HZ/inventory?item_id=2')).data[0].stock,2);
  await create(fresh,crypto.randomUUID(),auth[0],409);
});
test('rejects ambiguous inputs, unauthorized access, cancelled and expired drafts',async t=>{
  const {call,create,auth,login,end,start,dir,proof}=await fixture(t);
  await create(line,crypto.randomUUID(),auth[2],403);
  await call(base.replace('HZ','SH'),auth[0],'POST',line,403);
  await call(base,auth[0],'POST',line,400);
  await create({...line,confirmed:true},crypto.randomUUID(),auth[0],400);
  for (const patch of [{unit:'箱'},{quantity:0},{quantity:1.2},{quantity:1000001},{arrived:false},{date:'2025-02-29'},{date:'2999-01-01'},{new_item:fresh.new_item}])
    await create({...line,...patch},crypto.randomUUID(),auth[0],422);
  await create({...fresh,new_item:{name:'test'}},crypto.randomUUID(),auth[0],422);
  const d=await create(),url=base+'/'+d.draft_id;
  for(let i=0;i<2;i++)assert.equal((await call(url+'/cancel',auth[0],'POST',{expected_version:1})).status,'cancelled');
  await call(url,auth[0],'PATCH',{expected_version:1,receipt:line},409);
  const exp=await create();
  await end();
  const SQL=await require('sql.js')(),file=path.join(dir,'warehouse.db'),db=new SQL.Database(fs.readFileSync(file));
  db.run("UPDATE receipt_drafts SET body=replace(body,?,?) WHERE id=?",[exp.expires_at,'2000-01-01T00:00:00.000Z',exp.draft_id]);
  fs.writeFileSync(file,db.export()); db.close();
  await start();
  assert.equal((await call(base+'/'+exp.draft_id)).status,'expired');
  await call(base+'/'+exp.draft_id,auth[0],'PATCH',{expected_version:1,receipt:line},409);
  const op=await login('operator');
  const valid=await create(line,crypto.randomUUID(),auth[1]);
  const ok=await call(base+'/'+valid.draft_id+'/commit',op,'POST',await proof(valid,op));
  assert.equal(ok.transaction_id,1);
  assert.equal((await call('/api/data',op)).data.txs[0].submittedBy,'operator');
});

const {reviewDocument}=require('../warehouse-documents');
const previewURL='/api/v1/sites/HZ/receipts/document-preview';
const received={source_line:'P1-1',name:'模拟件',model:'ABC',unit:'个',ordered_quantity:50,delivered_quantity:49,
  received_quantity:48,received_unit:'个',received_date:'2025-01-05',arrival_confirmed:true,uncertain_fields:[]};

test('document preview: read-only access, partial arrivals, no stock change and draft compatibility',async t=>{
  const {call,auth,login,create,dir}=await fixture(t);
  const admin=await login('admin'),dbFile=path.join(dir,'warehouse.db');
  const before=fs.readFileSync(dbFile);
  const order={document_type:'purchase_order',lines:[received,
    {source_line:'P1-2',name:'新品',unit:'盒',ordered_quantity:10,uncertain_fields:['model']}]};
  await call(previewURL,{},'POST',order,401);
  await call(previewURL,admin,'POST',order,401);
  await call(previewURL.replace('/HZ/','/SH/'),auth[0],'POST',order,403);
  await call(previewURL,auth[0],'POST',{...order,attachment_url:'https://example.invalid'},400);
  await call(previewURL,auth[0],'POST',{...order,lines:Array(51).fill(received)},422);
  await call(previewURL,auth[0],'POST',{...order,lines:[received,received]},422);
  await call(previewURL,auth[0],'POST',{...order,lines:[{...received,confirmed:true}]},400);
  await call(previewURL,auth[0],'POST',{...order,lines:[{...received,name:'x'.repeat(65536)}]},413);
  const review=await call(previewURL,auth[2],'POST',order);
  assert.equal(review.preview_only,true);
  assert.equal(review.ready_for_draft,1);
  assert.equal(review.needs_review,1);
  const [ok,missing]=review.lines;
  assert.deepEqual(ok.warnings,['less_than_ordered_quantity','less_than_delivered_quantity']);
  assert.deepEqual(ok.proposed_receipt,{...line,quantity:48});
  assert.equal(missing.proposed_receipt,null);
  assert.ok(missing.issues.includes('check_new_item'));
  assert.ok(missing.issues.includes('need_received_quantity'));
  assert.equal(JSON.stringify(review).includes('submittedBy'),false);
  assert.deepEqual(fs.readFileSync(dbFile),before);
  await create(ok.proposed_receipt,crypto.randomUUID(),auth[2],403);
  const draft=await create(ok.proposed_receipt);
  assert.equal(draft.preview.projected_stock,50);
  assert.equal((await call('/api/data',admin)).data.txs.length,0);
});

test('photo and delivery note review keeps ambiguous lines separate and blocks uncertain quantities',()=>{
  const items=[1,2].map(id=>({id,loc:'B'+id,name:'模拟件',model:'ABC',brand:'Test',opening:1,unit:'个'}));
  const run=(lines,type='photo')=>reviewDocument({document_type:type,lines},{items,txs:[]},3,'2025-01-05').lines;
  const [ambiguous]=run([received]);
  assert.equal(ambiguous.candidate_count,2);
  assert.equal(ambiguous.proposed_receipt,null);
  const selected={...received,item_id:2};
  assert.equal(run([selected])[0].proposed_receipt.item_id,2);
  for(const [patch,issue] of [
    [{model:'ABC1'},'selection_conflict'],[{received_quantity:0},'not_received'],
    [{received_quantity:51},'exceeds_ordered_quantity'],[{received_quantity:1.5},'check_received_quantity'],
    [{received_unit:'箱'},'received_unit_mismatch'],[{unit:'箱'},'unit_mismatch'],
    [{received_date:'2025-01-06'},'future_date'],[{received_date:'2025-02-30'},'invalid_date'],
    [{arrival_confirmed:false},'confirm_arrival'],[{uncertain_fields:['model']},'verify_extraction']
  ]){
    const [r]=run([{...selected,...patch}],'delivery_note');
    assert.ok(r.issues.includes(issue),issue);assert.equal(r.proposed_receipt,null);
  }
  const repeated=run([selected,{...selected,source_line:'P2-1'}]);
  assert.equal(repeated.length,2);
  assert.ok(repeated.every(r=>r.issues.includes('possible_repeated_item')&&!r.proposed_receipt));
  const [partial]=run([{source_line:'P1-1',model:'ABC',location:'B1',ordered_quantity:12,unit:'个',uncertain_fields:[]}]);
  assert.equal(partial.item.item_id,1);assert.equal(partial.proposed_receipt,null);
  assert.ok(partial.issues.includes('confirm_arrival'));
});

test('order to receipt: reconcile three extracted lines, post only actual delivery, restore and recheck',async t=>{
  const {dir,call,create,login,proof,auth,start,end}=await fixture(t);
  const origin='/api/v1/sites/HZ';
  const operator=await login('operator');
  const order={document_type:'purchase_order',lines:[
    {source_line:'P1-L01',name:'模拟件',brand:'Test',model:'ABC',unit:'个',ordered_quantity:50,uncertain_fields:[]},
    {source_line:'P1-L02',name:'模拟滤芯',brand:'Demo',model:'F-003',unit:'盒',ordered_quantity:10,uncertain_fields:[]},
    {source_line:'P1-L03',name:'模拟垫片',brand:'Demo',model:'01-A',unit:'包',ordered_quantity:6,uncertain_fields:[]}
  ]};
  const date='2026-12-13';
  const initial=await call(previewURL,auth[1],'POST',order);
  assert.equal(initial.ready_for_draft,0);
  assert.equal(initial.lines[0].item.stock,2);
  assert.equal(initial.lines[2].extracted.model,'01-A');
  Object.assign(order.lines[0],{received_quantity:48,received_unit:'个',received_date:date,arrival_confirmed:true});
  order.lines[1].received_quantity=0;
  const review=await call(previewURL,auth[1],'POST',order);
  assert.deepEqual(review.lines.map(l=>l.proposed_receipt?.quantity??null),[48,null,null]);
  const key=crypto.randomUUID(),request=review.lines[0].proposed_receipt;
  const draft=await create(request,key,auth[1]);
  const statusURL=base+'/'+draft.draft_id;
  const confirm=await proof(draft,operator);
  const posted=await call(statusURL+'/commit',operator,'POST',confirm);
  assert.equal(posted.resulting_stock,50);
  assert.equal((await call(statusURL+'/commit',operator,'POST',confirm)).transaction_id,posted.transaction_id);
  const checkPosted=async()=>{
    assert.equal((await call(statusURL,auth[1])).status,'committed');
    assert.equal((await call(origin+'/inventory?item_id=1',auth[1])).data[0].stock,50);
    const range='?from='+date+'&to='+date;
    const history=await call(origin+'/transactions'+range+'&type=in',auth[1]);
    assert.equal(history.total,1);
    assert.equal(history.data[0].quantity,48);
    const report=await call(origin+'/summary'+range,auth[1]);
    assert.equal(report.quantities_by_unit[0].in_quantity,48);
    assert.equal(report.quantities_by_unit[0].stock_quantity,50);
  };
  await checkPosted();
  // The next draft creates a backup containing the first committed receipt.
  const before=fs.readFileSync(path.join(dir,'warehouse.db'));
  const pending=await create({...request,quantity:1},crypto.randomUUID(),auth[1]);
  await end();
  const folder=path.join(dir,'backups');
  const saved=fs.readdirSync(folder).find(f=>fs.readFileSync(path.join(folder,f)).equals(before));
  assert.ok(saved,'pre-write backup of the committed receipt');
  fs.copyFileSync(path.join(folder,saved),path.join(dir,'warehouse.db'));
  await start();
  await checkPosted();
  await call(base+'/'+pending.draft_id,auth[1],'GET',undefined,404);
  assert.equal((await create(request,key,auth[1],200)).transaction_id,posted.transaction_id);
  assert.equal((await call('/api/data',await login('operator'))).data.txs.length,1);
});
