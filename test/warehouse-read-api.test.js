'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {createReadApi,buildInventory,digest,CONFIG_NAME}=require('../warehouse-read-api');

const FIXTURE={
  items:[
    {id:1,name:'轴承',brand:'SKF',model:'6205',loc:'A-01',unit:'个',min:5,opening:20},
    {id:2,name:'接触器',brand:'Schneider',model:'LC1D25',loc:'B-01',unit:'个',min:'3',opening:0},
    {id:3,name:'皮带',brand:'Demo',model:'A100',loc:'C-01',unit:'条',min:'',opening:8},
    {id:4,name:'电缆',brand:'Demo',model:'E01',loc:'D-01',unit:'米',min:2,opening:10}
  ],
  txs:[
    {id:1,itemId:1,type:'in',qty:15,delta:null,date:'2026-12-01',approvedBy:'',note:'private-fixture',by:'fixture-user'},
    {id:2,itemId:1,type:'out',qty:31,delta:null,date:'2026-12-02',approvedBy:''},
    {id:3,itemId:1,type:'adjust',qty:null,delta:-1,date:'2026-12-03'},
    {id:4,itemId:3,type:'out',qty:2,delta:null,date:'2026-11-30'},
    {id:5,itemId:4,type:'out',qty:1.5,delta:null,date:'2026-12-03'}
  ],
  users:[{id:7,username:'fixture-user',role:'admin',active:true,hash:'fixture-private'}]
};
const token=()=> 'whr_'+crypto.randomBytes(32).toString('base64url');
function writeConfig(dir,credentials,enabled=true) {
  const file=path.join(dir,CONFIG_NAME);
  fs.writeFileSync(file,JSON.stringify({enabled,credentials}),{mode:0o600});
  fs.chmodSync(file,0o600);
  return file;
}
function cred(id,key,overrides={}) {
  return {id,token_sha256:digest(key),user_id:7,site_ids:['HZ'],scopes:['warehouse:read'],
    expires_at:'2099-01-01T00:00:00.000Z',...overrides};
}
function listen(server) {
  return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));});
}
async function close(server) {server.closeAllConnections?.(); await new Promise(r=>server.close(r));}
const root='/api/v1/sites/HZ';
test('stock rules: all posted ledger entries count, no minimum is null',()=>{
  const rows=buildInventory(FIXTURE);
  assert.equal(rows[0].stock,3);
  assert.equal(rows[0].status,'low_stock');
  assert.equal(rows[0].deficit,2);
  assert.equal(rows[1].status,'out_of_stock');
  assert.equal(rows[1].below_minimum,true);
  assert.equal(rows[2].minimum,null);
  assert.equal(rows[2].below_minimum,null);
  assert.equal(rows[3].stock,8.5);
});

test('read API HTTP contract with synthetic snapshots and credentials',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'warehouse-read-test-'));
  let revision=17,users=structuredClone(FIXTURE.users),reads=0;
  const clock=()=>Date.parse('2026-12-13T00:00:00.000Z');
  const handler=createReadApi({dataDir:dir,getUsers:()=>users,getSnapshot:()=>{reads++;return FIXTURE;},getRevision:()=>revision,now:clock});
  const server=http.createServer(handler);
  const base='http://127.0.0.1:'+await listen(server);
  t.after(async()=>{await close(server);fs.rmSync(dir,{recursive:true,force:true});});
  const key=token(), noScope=token(), otherSite=token(),expired=token();
  const credentials=[cred('read',key),cred('no-scope',noScope,{scopes:[]}),cred('other-site',otherSite,{site_ids:['SH']}),
    cred('expired',expired,{expires_at:'2026-01-01T00:00:00.000Z'})];
  async function req(url,k=key,method='GET') {
    const r=await fetch(base+url,{method,headers:k?{Authorization:'Bearer '+k}:{}});
    return {status:r.status,body:await r.json(),headers:r.headers};
  }
  assert.equal((await req(root+'/inventory')).status,503);
  assert.equal(reads,0);
  const file=writeConfig(dir,credentials);
  assert.equal((await req(root+'/inventory',null)).status,401);
  assert.equal((await req(root+'/inventory',token())).status,401);
  assert.equal((await req(root+'/inventory',expired)).status,401);
  assert.equal((await req(root+'/inventory',noScope)).status,403);
  assert.equal((await req(root+'/inventory',otherSite)).status,403);
  assert.equal((await req('/api/v1/sites/SH/inventory')).status,403);
  assert.equal((await req(root+'/inventory',key,'POST')).status,405);
  assert.equal((await req(root+'/receipts/drafts',key,'POST')).status,405);
  assert.equal(reads,0);
  const sites=await req('/api/v1/sites');
  assert.deepEqual(sites.body.data,[{site_id:'HZ',name:'Hangzhou',timezone:'Asia/Shanghai'}]);
  assert.deepEqual((await req('/api/v1/sites',otherSite)).body.data,[]);
  const result=await req(root+'/inventory?brand=skf&model=６２０５');
  assert.equal(result.status,200);
  assert.equal(result.body.revision,17);
  assert.equal(result.body.total,1);
  assert.equal(result.body.data[0].stock,3);
  assert.equal(result.headers.get('cache-control'),'no-store');
  const all=await req(root+'/inventory?limit=2&page=2&expected_revision=17');
  assert.deepEqual(all.body.data.map(i=>i.item_id),[3,4]);
  assert.equal(all.body.total,4);
  const p=await req(root+'/items?keyword=轴承');
  assert.equal(p.body.data[0].name,'轴承');
  assert.equal(own(p.body.data[0],'stock'),false);
  assert.equal((await req(root+'/inventory?status=below_minimum')).body.total,2);
  assert.equal((await req(root+'/inventory?status=low_stock')).body.total,1);
  assert.equal((await req(root+'/inventory?status=out_of_stock')).body.total,1);
  assert.equal((await req(root+'/inventory?limit=101')).status,422);
  assert.equal((await req(root+'/inventory?keyword=a&keyword=b')).status,400);
  assert.equal((await req(root+'/inventory?sql=select')).status,400);
  assert.equal((await req(root+'/inventory?item_id=1.0')).status,422);
  assert.equal((await req(root+'/transactions?from=2026-02-30&to=2026-03-01')).status,422);
  assert.equal((await req(root+'/transactions?from=2025-01-01&to=2026-12-31')).status,422);
  const tx=await req(root+'/transactions?from=2026-12-01&to=2026-12-03');
  assert.equal(tx.status,200);
  assert.equal(tx.body.total,4);
  assert.equal(tx.body.data[2].delta,-1);
  for(const row of tx.body.data) for(const privateField of ['note','by','approvedBy','submittedBy','users','hash']) assert.equal(own(row,privateField),false);
  const report=await req(root+'/summary?from=2026-12-01&to=2026-12-03');
  assert.equal(report.status,200);
  assert.deepEqual(report.body.transaction_counts,{in:1,out:2,adjust:1});
  assert.equal(report.body.below_minimum_count,2);
  assert.equal(report.body.low_stock_count,1);
  assert.equal(report.body.out_of_stock_count,1);
  assert.equal(report.body.quantities_by_unit.find(g=>g.unit==='个').out_quantity,31);
  assert.equal(report.body.quantities_by_unit.find(g=>g.unit==='米').out_quantity,1.5);
  assert.equal(report.body.top_consumption_by_unit.find(g=>g.unit==='个').data[0].quantity,31);
  assert.equal(own(report.body,'stock_quantity'),false);
  revision=18;
  assert.equal((await req(root+'/inventory?expected_revision=17')).status,409);
  users[0].active=false;
  assert.equal((await req(root+'/inventory')).status,401);
  users[0].active=true;
  writeConfig(dir,[]);
  assert.equal((await req(root+'/inventory')).status,401);
  writeConfig(dir,credentials);
  fs.chmodSync(file,0o644);
  assert.equal((await req(root+'/inventory')).status,503);
  fs.chmodSync(file,0o600);
  const limited=token();
  writeConfig(dir,[cred('limit',limited)]);
  for(let i=0;i<60;i++) assert.equal((await req('/api/v1/sites',limited)).status,200);
  assert.equal((await req('/api/v1/sites',limited)).status,429);
});
function own(o,k){return Object.hasOwn(o,k);}

test('actual server: SQLite read matches legacy API, bearer cannot write, legacy save revision reflected',async t=>{
  const SQL=await require('sql.js')();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'warehouse-read-integration-'));
  const db=new SQL.Database();
  db.run('CREATE TABLE items(id INTEGER PRIMARY KEY, loc TEXT, brand TEXT, name TEXT, model TEXT, unit TEXT, min TEXT, opening REAL); CREATE TABLE txs(id INTEGER PRIMARY KEY, itemId INTEGER, type TEXT, qty REAL, delta REAL, date TEXT, period TEXT, col TEXT, note TEXT, by TEXT, submittedBy TEXT, approvedBy TEXT, approvedAt TEXT); CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT)');
  for(const it of FIXTURE.items)db.run('INSERT INTO items VALUES(?,?,?,?,?,?,?,?)',[it.id,it.loc,it.brand,it.name,it.model,it.unit,JSON.stringify(it.min),it.opening]);
  for(const tx of FIXTURE.txs)db.run('INSERT INTO txs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',[tx.id,tx.itemId,tx.type,tx.qty,tx.delta,tx.date,'','',tx.note||'',tx.by||'','','','']);
  const pass='fixture-password-only',salt=crypto.randomBytes(16).toString('hex');
  const users=[{id:7,username:'fixture-user',display:'Fixture User',role:'admin',active:true,algorithm:'scrypt',salt,hash:crypto.scryptSync(pass,salt,64).toString('hex')}];
  for(const [k,v] of Object.entries({users,seq:{item:4,tx:5,user:7},models:[],rev:17}))db.run('INSERT INTO meta VALUES(?,?)',[k,JSON.stringify(v)]);
  fs.writeFileSync(path.join(dir,'warehouse.db'),Buffer.from(db.export()),{mode:0o600});db.close();
  const key=token();writeConfig(dir,[cred('read',key)]);
  const reservation=http.createServer();const port=await listen(reservation);await close(reservation);
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,[path.join(__dirname,'../server.js')],{env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,PUBLIC_ORIGIN:origin,COOKIE_SECURE:'false'},stdio:['ignore','pipe','pipe']});
  let logs='';child.stdout.on('data',b=>{logs+=b;});child.stderr.on('data',b=>{logs+=b;});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const done=once(child,'exit');child.kill();await done;}fs.rmSync(dir,{recursive:true,force:true});});
  let healthy=false;
  for(let i=0;i<100;i++){if(child.exitCode!==null)break;try{healthy=(await fetch(origin+'/healthz')).ok;if(healthy)break;}catch{}await new Promise(r=>setTimeout(r,50));}
  assert.equal(healthy,true,logs);
  const auth={Authorization:'Bearer '+key};
  assert.equal((await fetch(origin+'/api/data',{headers:auth})).status,401);
  assert.equal((await fetch(origin+'/api/data',{method:'PUT',headers:{...auth,Origin:origin,'Content-Type':'application/json'},body:'{}'})).status,401);
  assert.equal((await fetch(origin+root+'/inventory',{method:'PUT',headers:auth})).status,405);
  const r=await fetch(origin+root+'/inventory?item_id=1',{headers:auth});
  assert.equal(r.status,200);assert.equal((await r.json()).data[0].stock,3);
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'fixture-user',password:pass})});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(origin+root+'/inventory',{headers:{Cookie:cookie}})).status,401);
  const old=await (await fetch(origin+'/api/data',{headers:{Cookie:cookie}})).json();
  old.data.txs.push({id:6,itemId:1,type:'in',qty:4,delta:null,date:'2026-12-13',period:'',col:'',note:'fixture',by:'',submittedBy:'',approvedBy:'',approvedAt:''});
  const saved=await fetch(origin+'/api/data',{method:'PUT',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(old)});
  assert.equal(saved.status,200);
  const changed=await (await fetch(origin+root+'/inventory?item_id=1',{headers:auth})).json();
  assert.equal(changed.revision,18);assert.equal(changed.data[0].stock,7);
  assert.equal((await fetch(origin+root+'/inventory?expected_revision=17',{headers:auth})).status,409);
});
