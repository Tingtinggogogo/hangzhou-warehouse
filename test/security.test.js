const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
test('authentication, permissions, concurrency, private files and durable writes',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'warehouse-test-')),origin='http://127.0.0.1:19878';let child;
 fs.writeFileSync(path.join(dir,'data.json'),JSON.stringify({rev:1,data:{items:[{id:1,loc:'A',brand:'Test',name:'Fixture',unit:'piece',model:'',min:1,opening:2}],txs:[],models:[],seq:{item:1,tx:0,user:2},users:['admin','operator'].map((role,i)=>({id:i+1,username:role,display:role,role,salt:'legacy',hash:'legacy',active:true}))}}));
 async function start(){child=spawn(process.execPath,['server.js'],{cwd:path.join(__dirname,'..'),env:{...process.env,DATA_DIR:dir,PORT:'19878',COOKIE_SECURE:'false',PUBLIC_ORIGIN:origin},stdio:['ignore','ignore','pipe']});let err='';child.stderr.on('data',d=>err+=d);for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error(err);try{if((await fetch(origin+'/healthz')).ok)return;}catch(_){}await new Promise(r=>setTimeout(r,30));}throw Error('startup timeout '+err);}
 async function stop(){if(child&&child.exitCode===null){const done=new Promise(r=>child.once('exit',r));child.kill();await done;}}
 function req(url,method='GET',body,cookie,headers={}){return fetch(origin+url,{method,headers:{...(method==='GET'?{}:{Origin:origin,'Content-Type':'application/json'}),...(cookie?{Cookie:cookie}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});}
 async function login(username){const password=JSON.parse(fs.readFileSync(path.join(dir,'initial-credentials.json'))).find(u=>u.username===username).password;const r=await req('/api/login','POST',{username,password});assert.equal(r.status,200);assert.match(r.headers.get('set-cookie'),/HttpOnly/);return r.headers.get('set-cookie').split(';')[0];}
 try{
  await start();assert.equal((await req('/api/data')).status,401);assert.equal((await req('/api/data','GET',null,null,{'x-token':'anything'})).status,401);
  const admin=await login('admin'),operator=await login('operator');let j=await(await req('/api/data','GET',null,operator)).json();assert.equal(j.data.users.some(u=>'hash'in u||'salt'in u),false);
  assert.equal((await req('/api/users','POST',{action:'create'},operator)).status,403);
  let bad=structuredClone(j);bad.data.users[1].role='admin';assert.equal((await req('/api/data','PUT',bad,operator)).status,403);
  bad=structuredClone(j);bad.data.items[0].name='tampered';assert.equal((await req('/api/data','PUT',bad,operator)).status,403);
  j.data.txs.push({id:1,itemId:1,type:'in',qty:3,delta:null,date:'2026-01-01',period:'',col:'in',note:'test',by:'spoof',submittedBy:'spoof',approvedBy:'',approvedAt:''});
  assert.equal((await req('/api/data','PUT',j,operator,{Origin:'https://attacker.invalid'})).status,403);
  assert.equal((await req('/api/data','PUT',j,operator)).status,200);assert.equal((await req('/api/data','PUT',j,admin)).status,409);
  let current=await(await req('/api/data','GET',null,admin)).json();assert.equal(current.data.txs[0].submittedBy,'operator');
  bad=structuredClone(current);bad.data.txs[0].qty=999;assert.equal((await req('/api/data','PUT',bad,operator)).status,403);
  for(const file of ['/warehouse.db','/data.json','/initial-credentials.json','/backups/test.db','/server.js'])assert.equal((await req(file)).status,404);
  const html=await(await req('/')).text();assert(!html.includes('admin123'));assert(!html.includes('9b1a4f5e07679efe'));assert(html.includes('const SEED_ITEMS = [];'));
  await stop();await start();assert.equal((await req('/api/data','GET',null,admin)).status,401);current=await(await req('/api/data','GET',null,await login('admin'))).json();assert.equal(current.data.txs[0].qty,3);
 }finally{await stop();fs.rmSync(dir,{recursive:true,force:true});}
});

test('upgrade preserves a verified private copy and old records', async t=>{
  const fx=await require('./fixtures/warehouse').fixture(t);
  const {dir,start,call,login}=fx;
  const file=path.join(dir,'warehouse.db'), bytes=fs.readFileSync(file);
  const before=await call('/api/data',await login('admin'));
  await start();
  const backup=path.join(dir,'pre-portal-v1.db');
  assert.ok(fs.readFileSync(backup).equals(bytes));
  assert.equal(fs.statSync(backup).mode&0o077,0);
  assert.deepEqual(await call('/api/data',await login('admin')),before);
  const op=await login('operator');
  for(const field of ['items','models']){
    const bad=structuredClone(before);
    bad.data[field].push(field==='items'?{...bad.data.items[0],id:2}:{code:'new'});
    await call('/api/data',op,'PUT',bad,403);
  }
  assert.equal((await fetch(fx.origin+'/pre-portal-v1.db')).status,404);
});
