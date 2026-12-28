'use strict';
const crypto=require('node:crypto');
const {ApiError, fail, digest}=require('./warehouse-read-api');

const ttlOptions=[1,7,30,90];
const generic=/^(admin|administrator|operator|root|guest|public|shared|team|all|everyone|default|warehouse|service|system|robot|test|demo)([_.-]?\d+)?$/i;
const eligible=u=>u && u.active!==false && ['admin','operator'].includes(u.role) &&
  typeof u.username==='string' && !!u.username.trim() && !generic.test(u.username.trim());
const bad=()=>fail(400,'invalid_request','请检查授权范围、有效期和操作参数');
const denied=()=>fail(403,'forbidden','此账号未获相应授权，请联系仓库管理员');
const conflict=()=>fail(409,'stale_grant','权限或令牌状态已有变化，请刷新后重新核对');
const invalid=()=>fail(401,'invalid_credential','Personal access token invalid or expired');
const schema=`CREATE TABLE IF NOT EXISTS portal_access(
  user_id INTEGER PRIMARY KEY, username TEXT NOT NULL, can_query INTEGER NOT NULL,
  can_preview INTEGER NOT NULL, ttl_days INTEGER NOT NULL, version INTEGER NOT NULL,
  token_hash TEXT UNIQUE, expires_at TEXT, changed_by INTEGER NOT NULL, changed_at TEXT NOT NULL
)`;
function fields(obj,keys) {
  if (!obj || typeof obj!=='object' || Array.isArray(obj) ||
    Object.keys(obj).some(k=>!keys.includes(k)) || keys.some(k=>!Object.hasOwn(obj,k))) bad();
}
function one(db,sql,args=[]) {
  const stmt=db.prepare(sql);
  try {stmt.bind(args);return stmt.step()?stmt.getAsObject():null;} finally {stmt.free();}
}
function createPortal({db,getUsers,atomic,sessionUser,verifyPassword,sendJSON,bodyJSON,now=Date.now}) {
  const failures=new Map();
  const ready=()=>!!one(db(),"SELECT 1 FROM sqlite_master WHERE type='table' AND name='portal_access'");
  const find=id=>ready()?one(db(),'SELECT * FROM portal_access WHERE user_id=?',[id]):null;
  function describe(user,grant=find(user.id)) {
    // A row is bound to both the immutable ID and original warehouse login.
    const safe=eligible(user) && grant?.username===user.username;
    const permissions=[];
    if(safe && grant.can_query===1)permissions.push('query');
    if(safe && grant.can_preview===1)permissions.push('preview');
    const expiry=permissions.length && grant.token_hash ? grant.expires_at : null;
    return {id:user.id,username:user.username,display:user.display,role:user.role,active:user.active!==false,
      eligible:eligible(user),site_ids:permissions.length?['HZ']:[],permissions,ttl_days:grant?.ttl_days??7,
      version:grant?.version??0,token_status:!expiry?'none':Date.parse(expiry)>now()?'active':'expired',expires_at:expiry};
  }
  // Always called inside the application's existing single-writer transaction.
  function save(conn,state,actor,tokenHash=null,expiry=null) {
    conn.run(schema);
    conn.run(`INSERT OR REPLACE INTO portal_access
      (user_id,username,can_query,can_preview,ttl_days,version,token_hash,expires_at,changed_by,changed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,[state.id,state.username,+state.permissions.includes('query'),
      +state.permissions.includes('preview'),state.ttl_days,state.version+1,tokenHash,expiry,actor,new Date(now()).toISOString()]);
  }
  function reset(conn,user,actor,clear) {
    const state=describe(user);
    if(clear)state.permissions=[];
    save(conn,state,actor);
  }
  function resolve(token) {
    if(!/^whp_[A-Za-z0-9_-]{43}$/.test(token) || !ready())invalid();
    const grant=one(db(),'SELECT * FROM portal_access WHERE token_hash=?',[digest(token)]);
    if(!grant || !(Date.parse(grant.expires_at)>now()))invalid();
    const users=getUsers().filter(u=>u.id===grant.user_id);
    if(users.length!==1 || !eligible(users[0]) || users[0].username!==grant.username)invalid();
    const {permissions}=describe(users[0],grant);
    if(!permissions.length)denied();
    return {id:'personal:'+grant.user_id,user_id:grant.user_id,site_ids:['HZ'],permissions,
      scopes:['warehouse:read'],expires_at:grant.expires_at};
  }
  function issue(body,actor,state) {
    if(!state.permissions.length)denied();
    const bucket=failures.get(actor.id);
    if(bucket && bucket.until>now() && bucket.count>=5)
      fail(429,'retry_later','验证次数过多，请 15 分钟后再试');
    if(typeof body.password!=='string'|| !verifyPassword(actor,body.password)) {
      const next=bucket && bucket.until>now()?bucket:{count:0,until:now()+900000};
      next.count++;failures.set(actor.id,next);
      fail(403,'wrong_password','仓库密码验证失败');
    }
    failures.delete(actor.id);
    const token='whp_'+crypto.randomBytes(32).toString('base64url');
    const expires_at=new Date(now()+state.ttl_days*86400000).toISOString();
    atomic(conn=>save(conn,state,actor.id,digest(token),expires_at));
    return {token,expires_at};
  }
  async function handle(req,res,path) {
    const send=(code,data)=>sendJSON(res,code,data);
    try {
      if(req.headers.authorization || !sessionUser(req))fail(401,'session_required','请用本人的仓库账号登录');
      if(req.url!==path)bad();
      const base='/api/portal-access';
      const operation=path.slice(base.length);
      if(req.method==='GET' && !operation){
        const actor=sessionUser(req);
        const data={self:describe(actor)};
        if(actor.role==='admin')data.employees=getUsers().map(u=>describe(u));
        return send(200,data);
      }
      if(req.method!=='POST'||!['/issue','/revoke','/grants'].includes(operation))
        fail(405,'method_not_allowed','不支持此操作');
      let b;
      try { b=await bodyJSON(req,4096); } catch { bad(); }
      // No await after rechecking the session, version and role, including during persistence.
      const actor=sessionUser(req);
      if(!actor)fail(401,'session_required','请重新登录');
      if(!b || typeof b!=='object' || Array.isArray(b))bad();
      const assign=operation==='/grants';
      const targeted=assign || (operation==='/revoke' && Object.hasOwn(b,'user_id'));
      if(targeted && actor.role!=='admin')denied();
      fields(b, assign?['version','user_id','permissions','site_ids','ttl_days']:
        operation==='/issue'?['version','password']:targeted?['version','user_id']:['version']);
      const id=targeted?b.user_id:actor.id;
      if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(b.version)||b.version<0)bad();
      const matches=getUsers().filter(u=>u.id===id);
      if(matches.length!==1)denied();
      const target=matches[0], state=describe(target);
      if(!state.eligible)denied();
      if(state.version!==b.version)conflict();
      if(operation==='/issue')return send(200,issue(b,actor,state));
      if(assign) {
        const {permissions:perms,site_ids:sites,ttl_days:ttl}=b;
        if(!Array.isArray(perms)||!Array.isArray(sites)||!ttlOptions.includes(ttl)||
          new Set(perms).size!==perms.length||perms.some(p=>!['query','preview'].includes(p))||
          (perms.length ? sites.length!==1 || sites[0]!=='HZ' : sites.length!==0))bad();
        state.permissions=perms;state.ttl_days=ttl;
      }
      // All grants, reductions, renewals and revocations retire the previous digest.
      atomic(conn=>save(conn,state,actor.id));
      return send(200,{ok:true});
    } catch(e) {
      if(e instanceof ApiError)return send(e.status,{error:e.message});
      if(e instanceof SyntaxError)return send(400,{error:'请检查请求格式'});
      return send(500,{error:'授权操作失败，请刷新核对后重试'});
    }
  }
  return {handle,resolve,reset,managed:id=>!!find(id)};
}
module.exports={createPortal};
