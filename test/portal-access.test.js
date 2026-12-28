'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {fixture} = require('./fixtures/warehouse');
const {CONFIG_NAME,digest} = require('../warehouse-read-api');

const portal = '/api/portal-access', sites = '/api/v1/sites', hz = sites + '/HZ';
const preview = hz + '/receipts/document-preview';
const document = {document_type:'purchase_order', lines:[{
  source_line:'1',name:'模拟件',model:'ABC',unit:'个',ordered_quantity:5,uncertain_fields:[]
}]};
const key = () => crypto.randomBytes(24).toString('base64url');
const auth = token => ({Authorization:'Bearer ' + token});
const grants = (record, permissions = ['query','preview'], ttl_days = 7) => ({
  user_id:record.id,version:record.version,permissions,site_ids:permissions.length ? ['HZ'] : [],ttl_days
});

async function pilot(t) {
  const app = await fixture(t);
  const admin = await app.login('admin');
  // Omit response bodies from status errors, including unexpected successful issuance.
  async function request(url, headers, body, expected = 200) {
    const r = await fetch(app.origin + url, {
      method:body === undefined ? 'GET' : 'POST',headers:{
        Origin:app.origin,'Content-Type':'application/json',...headers
      },body:JSON.stringify(body)
    });
    assert.equal(r.status,expected,url);
    if (url === portal || url.startsWith(portal+'/')) assert.match(r.headers.get('cache-control') || '',/no-store/);
    return r.json();
  }
  async function employee(username) {
    const password = key();
    const data = await request('/api/users',admin,{action:'create',role:'operator',username,password});
    const {id} = data.users.find(u=>u.username===username);
    async function login() {
      const r = await fetch(app.origin+'/api/login',{method:'POST',
        headers:{Origin:app.origin,'Content-Type':'application/json'},body:JSON.stringify({username,password})});
      assert.equal(r.status,200);
      return {Cookie:r.headers.get('set-cookie').split(';')[0]};
    }
    const session = await login();
    const current = async () => (await request(portal,session)).self;
    const allow = async (permissions,days) => request(portal+'/grants',admin,grants(await current(),permissions,days));
    const issue = async () => request(portal+'/issue',session,{version:(await current()).version,password});
    return {session,id,login,password,current,allow,issue};
  }
  const db = path.join(app.dir,'warehouse.db');
  return {app,admin,request,employee,db};
}

test('Portal access defaults to denied, uses authenticated same-origin sessions and validates grants',async t=>{
  const {admin,request,employee} = await pilot(t);
  const a = await employee('example.a');
  await request(portal,{},undefined,401);
  const first = await request(portal,a.session);
  assert.ok(!Object.hasOwn(first,'employees'));
  const {self} = first;
  assert.equal(self.id,a.id);
  assert.equal(self.eligible,true);
  assert.deepEqual(self.site_ids,[]);
  assert.deepEqual(self.permissions,[]);
  assert.equal(self.token_status,'none');
  assert.equal(self.ttl_days,7);
  assert.ok(Number.isSafeInteger(self.version));
  const grant = grants(self);
  const issue = {version:self.version,password:a.password};
  await request(portal+'/issue',a.session,issue,403);
  await request(portal+'/grants',a.session,grant,403);
  await request(portal+'/grants',{...admin,Origin:'https://invalid.example'},grant,403);
  await request(portal+'/grants',{...admin,'Content-Type':'text/plain'},grant,415);
  const staff = await request(portal,admin);
  assert.equal(staff.self.eligible,false);
  await request(portal+'/grants',admin,grants(staff.self),403);
  assert.ok(staff.employees.some(x=>x.id===a.id && x.eligible));
  for(const override of [
    {site_ids:['SH']},{site_ids:['HZ','SH']},{site_ids:[]},{permissions:[]},
    {permissions:['receipt:draft']},{ttl_days:0},{ttl_days:365},{role:'admin'}
  ]) await request(portal+'/grants',admin,{...grant,...override},400);
  assert.deepEqual(await a.current(),self);
  await request(portal+'/grants',admin,grant);
  await request(portal+'/grants',admin,grant,409);
  const {version} = await a.current();
  await request(portal+'/issue',a.session,{version,password:key()},403);
  await request(portal+'/issue',{...a.session,Origin:'https://invalid.example'},{version,password:a.password},403);
  await request(portal+'/issue',a.session,{version,password:a.password,user_id:staff.self.id},400);
  assert.equal((await a.current()).token_status,'none');
});

test('Personal token works without a legacy file, never grants writes, and exposes no plaintext or digest in reads',async t=>{
  const {app,admin,request,employee,db} = await pilot(t);
  const a = await employee('example.a');
  const before = (await app.call('/api/data',admin)).data;
  await request(sites,app.auth[2]);
  fs.unlinkSync(path.join(app.dir,CONFIG_NAME)); // Only in the temporary test database directory.
  await request(sites,{},undefined,401);
  await a.allow(['query','preview'],1);
  const start = Date.now();
  const {token,expires_at} = await a.issue(), bearer = auth(token);
  assert.ok(/^whp_[a-zA-Z0-9_-]{43}$/.test(token));
  assert.ok(Date.parse(expires_at)>=start+86400000 && Date.parse(expires_at)<=Date.now()+86400000);
  const state = await a.current();
  assert.equal(state.token_status,'active');
  assert.equal(state.expires_at,expires_at);
  const reads = JSON.stringify([state,await request(portal,admin),await app.call('/api/data',admin)]);
  assert.ok(!reads.includes(token) && !reads.includes(digest(token)) && !reads.includes(a.password));
  const bytes = fs.readFileSync(db);
  assert.ok(!bytes.includes(token) && !bytes.includes(a.password));
  assert.ok(bytes.includes(digest(token)));
  assert.deepEqual((await request(sites,bearer)).data.map(s=>s.site_id),['HZ']);
  assert.equal((await request(hz+'/items',bearer)).total,1);
  assert.equal((await request(hz+'/inventory',bearer)).data[0].stock,2);
  assert.equal((await request(preview,bearer,document)).preview_only,true);
  await request(sites+'/SH/inventory',bearer,undefined,403);
  await request(sites+'/SH/receipts/document-preview',bearer,document,403);
  await request(portal,bearer,undefined,401);
  await request('/api/data',bearer,undefined,401);
  await request(hz+'/receipts/drafts',{...bearer,'Idempotency-Key':crypto.randomUUID()},document,403);
  await request(hz+'/receipts/batches',{...bearer,'Idempotency-Key':crypto.randomUUID()},document,403);
  assert.ok(fs.readFileSync(db).equals(bytes));
  const after = (await app.call('/api/data',admin)).data;
  assert.deepEqual(after.items,before.items);
  assert.deepEqual(after.txs,before.txs);
  await app.start();
  await request(sites,bearer);
  app.configure();
  await request(sites,app.auth[2]);
  await request(sites,bearer);
});

test('Changing permissions retires the old token immediately, query and preview are independent',async t=>{
  const {request,employee} = await pilot(t);
  const a = await employee('example.a');
  await a.allow();
  const full = auth((await a.issue()).token);
  await a.allow(['query'],30);
  await request(sites,full,undefined,401);
  const query = auth((await a.issue()).token);
  await request(sites,query);
  await request(hz+'/inventory',query);
  await request(preview,query,document,403);
  await a.allow(['preview'],90);
  await request(sites,query,undefined,401);
  const check = auth((await a.issue()).token);
  await request(sites,check);
  // Exercise both an exact catalogue match and a near match (would list candidates).
  const limited = await request(preview,check,{...document,lines:[
    {...document.lines[0],received_quantity:5,received_unit:'个',received_date:'2025-01-05',arrival_confirmed:true},
    {...document.lines[0],source_line:'2',model:'ABC-other'}
  ]});
  assert.equal(limited.preview_only,true);
  assert.equal(limited.ready_for_draft,0);
  assert.equal(limited.lines.length,2);
  assert.doesNotMatch(JSON.stringify(limited),/"(?:stock|minimum)"\s*:/);
  for (const line of limited.lines) {
    assert.equal(line.item,null);
    assert.deepEqual(line.candidates,[]);
    assert.equal(line.proposed_receipt,null);
    assert.ok(line.issues.includes('query_permission_required'));
  }
  for(const p of ['items','inventory','summary','transactions']) await request(hz+'/'+p,check,undefined,403);
  await a.allow([]);
  await request(sites,check,undefined,401);
  const {version} = await a.current();
  await request(portal+'/issue',a.session,{version,password:a.password},403);
});

test('Only the owner can issue or rotate, revocation is scoped, stale operations cannot overwrite a newer token',async t=>{
  const {request,employee,admin} = await pilot(t);
  const a = await employee('example.a'), b = await employee('example.b');
  await a.allow();
  await b.allow();
  const old = auth((await a.issue()).token), other = auth((await b.issue()).token);
  const previous = await a.current();
  const target = {user_id:a.id,version:previous.version};
  await request(portal+'/revoke',b.session,target,403);
  await request(portal+'/issue',admin,{...target,password:a.password},400);
  await request(sites,old);
  const next = auth((await a.issue()).token);
  await request(sites,old,undefined,401);
  await request(portal+'/issue',a.session,{version:previous.version,password:a.password},409);
  await request(portal+'/revoke',admin,target,409);
  await request(sites,next);
  await request(portal+'/revoke',a.session,{version:(await a.current()).version});
  await request(sites,next,undefined,401);
  const replaced = auth((await a.issue()).token);
  await request(portal+'/revoke',admin,{user_id:a.id,version:(await a.current()).version});
  await request(sites,replaced,undefined,401);
  await request(sites,other);
});

test('Password changes and deactivation retire credentials, reactivation cannot restore grants',async t=>{
  const {admin,request,employee} = await pilot(t);
  const a = await employee('example.a'), b = await employee('example.b');
  await a.allow();
  await b.allow();
  const original = auth((await a.issue()).token), second = auth((await b.issue()).token);
  await request('/api/password',b.session,{currentPassword:b.password,password:key()});
  await request(sites,second,undefined,401);
  const toggle = () => request('/api/users',admin,{action:'toggle',id:a.id});
  await toggle();
  await request(portal,a.session,undefined,401);
  await request(sites,original,undefined,401);
  const disabled = (await request(portal,admin)).employees.find(row=>row.id===a.id);
  assert.equal(disabled.active,false);
  await request(portal+'/grants',admin,grants(disabled),403);
  await toggle();
  await request(sites,original,undefined,401);
  const session = await a.login();
  const {self} = await request(portal,session);
  assert.deepEqual(self.permissions,[]);
  await request(portal+'/issue',session,{version:self.version,password:a.password},403);
});

test('Expired tokens fail after restart, file grants cannot bypass personal restrictions',async t=>{
  const {app,db,request,employee} = await pilot(t);
  const a = await employee('example.a');
  const old = 'whr_'+crypto.randomBytes(32).toString('base64url');
  app.config.credentials.push({...app.config.credentials[1],id:'fixture-old',user_id:a.id,token_sha256:digest(old)});
  app.configure();
  await request(sites,auth(old));
  const draft = await app.create(undefined,crypto.randomUUID(),auth(old));
  const confirmation = await app.proof(draft,a.session);
  await a.allow(['preview']);
  await request(sites,auth(old),undefined,401);
  await request(hz+'/receipts/drafts/'+draft.draft_id+'/commit',a.session,confirmation,403);
  const issued = auth((await a.issue()).token);
  await app.end();
  const SQL = await require('sql.js')();
  const copy = new SQL.Database(fs.readFileSync(db));
  copy.run('UPDATE portal_access SET expires_at=? WHERE user_id=?',['2000-01-01T00:00:00.000Z',a.id]);
  fs.writeFileSync(db,copy.export());
  copy.close();
  await app.start();
  await request(sites,issued,undefined,401);
  const session = await a.login();
  assert.equal((await request(portal,session)).self.token_status,'expired');
  await request(sites,auth(old),undefined,401);
  await request(sites,app.auth[2]);
});

test('A failed rotation preserves the prior token, and two simultaneous rotations yield a single new token',async t=>{
  const {request,employee,db,app} = await pilot(t);
  const a = await employee('example.a');
  await a.allow();
  const prior = auth((await a.issue()).token);
  const body = {version:(await a.current()).version,password:a.password};
  const before = fs.readFileSync(db), blocker = db+'.tmp';
  fs.mkdirSync(blocker);
  try {
    const failed = await request(portal+'/issue',a.session,body,500);
    assert.ok(!JSON.stringify(failed).includes('whp_'));
  } finally { fs.rmdirSync(blocker); }
  assert.ok(fs.readFileSync(db).equals(before));
  await request(sites,prior);
  const issue = () => fetch(app.origin+portal+'/issue',{
    method:'POST',headers:{Origin:app.origin,'Content-Type':'application/json',...a.session},body:JSON.stringify(body)
  });
  const results = await Promise.all([issue(),issue()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const next = (await results.find(r=>r.status===200).json()).token;
  await request(sites,prior,undefined,401);
  await request(sites,auth(next));
});
