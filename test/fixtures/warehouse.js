'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {once}=require('node:events'),{spawn}=require('node:child_process');
const {digest,CONFIG_NAME}=require('../../warehouse-read-api');
const base='/api/v1/sites/HZ/receipts/drafts';
const line={item_id:1,unit:'个',arrived:true,date:'2025-01-05',quantity:15};
async function fixture(t,count=1) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'receipt-test-'));
  const users=['admin','operator'].map((role,i)=>({id:i+1,role,username:role,display:role,active:true}));
  const keys=['admin','operator','reader'].map(()=> 'whr_'+crypto.randomBytes(32).toString('base64url'));
  const config={enabled:true,credentials:keys.map((k,i)=>({id:'key'+i,user_id:i===1?2:1,site_ids:['HZ'],
    token_sha256:digest(k),scopes:i===2?['warehouse:read']:['warehouse:read','receipt:draft'],expires_at:'2099-01-01T00:00:00.000Z'}))};
  function configure(){fs.writeFileSync(path.join(dir,CONFIG_NAME),JSON.stringify(config),{mode:0o600});}
  configure();
  fs.writeFileSync(path.join(dir,'data.json'),JSON.stringify({users,seq:{item:count,tx:0,user:2},models:[],txs:[],
    items:Array.from({length:count},(_,i)=>({id:i+1,name:'模拟件',model:i?'ABC'+i:'ABC',unit:'个',brand:'Test',loc:'A-'+(i+1),opening:2,min:1}))}));
  let proc,origin;
  async function end(){if(proc && proc.exitCode===null && !proc.signalCode){const done=once(proc,'exit');proc.kill();await done;}}
  t.after(async()=>{await end();fs.rmSync(dir,{recursive:true,force:true});});
  async function start(){
    await end();
    const reserve=require('node:http').createServer();
    reserve.listen(0,'127.0.0.1');await once(reserve,'listening');
    const port=reserve.address().port;await new Promise(r=>reserve.close(r));origin='http://127.0.0.1:'+port;
    proc=spawn(process.execPath,[path.join(__dirname,'../../server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:dir,COOKIE_SECURE:'false',PUBLIC_ORIGIN:origin},stdio:'ignore'});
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
  return {get origin(){return origin},dir,call,create,login,proof,start,end,auth,config,configure};
}
module.exports={fixture};
