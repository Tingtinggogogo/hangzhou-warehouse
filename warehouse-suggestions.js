'use strict';
const {randomUUID}=require('node:crypto');
const {fail,digest}=require('./warehouse-read-api');

function suggestions({db,atomic,getSnapshot,revision,row,fields,string}) {
  const exists=()=>!!row(db(),"SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_suggestions'");
  const project=r=>({id:r.id,...JSON.parse(r.body),status:r.status,item_id:r.item_id,created_at:r.created_at});
  function handle({id,user,method,body,key,agent=false}){
    const actor=user.id,manager=!agent&&user.role==='admin';
    if(method==='GET'){
      if(!id){
        if(agent)fail(405,'method','Query a specific suggestion');
        const list=[];
        if(exists()){
          const st=db().prepare('SELECT * FROM item_suggestions'+(manager?'':' WHERE owner=?')+' ORDER BY rowid DESC');
          try{st.bind(manager?[]:[actor]);while(st.step())list.push(project(st.getAsObject()));}finally{st.free();}
        }
        return [200,{suggestions:list}];
      }
      const r=exists()&&row(db(),'SELECT * FROM item_suggestions WHERE id=?',[id]);
      if(!r||(!manager&&actor!==r.owner))fail(404,'not_found','未找到建议');
      return [200,project(r)];
    }
    if(method!=='POST')fail(405,'method','不支持该操作');
    if(id){
      if(!manager)fail(403,'forbidden','仅管理员能处理建议');
      fields(body,['item_id','expected_revision','return_for_review']);
      const r=exists()&&row(db(),'SELECT * FROM item_suggestions WHERE id=?',[id]);
      if(!r)fail(404,'not_found','未找到建议');
      if(r.status!=='pending'||body.expected_revision!==revision())fail(409,'conflict','记录有变动，请刷新');
      const back=body.return_for_review===true;
      if(back&&body.item_id!=null)fail(400,'invalid_body','请选择一种操作');
      const item=getSnapshot().items.find(i=>i.id===body.item_id);
      if(!back&&(!item||!item.name.trim()||!item.unit.trim()||!item.loc.trim()))
        fail(422,'invalid_item','请选择已填写品名、单位和库位的物料');
      r.status=back?'returned':'linked';
      r.item_id=back?null:item.id;
      atomic(conn=>conn.run('UPDATE item_suggestions SET status=?,item_id=?,manager=?,handled_at=? WHERE id=?',
        [r.status,r.item_id,actor,new Date().toISOString(),id]));
      return [200,project(r)];
    }
    if(!/^[\w.-]{16,128}$/.test(key||''))fail(400,'invalid_key','缺少请求编号');
    const names=['name','brand','model','unit','location'];
    fields(body,names);
    const values={};
    for(const k of names){
      if(k!=='name'&&body[k]==null)continue;
      values[k]=string(body[k],k,k==='unit'?24:100);
      if(/https?:\/\//i.test(values[k]))fail(422,'invalid_field','只提交物料字段');
    }
    const hash=digest(key);
    const prior=exists()&&row(db(),'SELECT * FROM item_suggestions WHERE owner=? AND idem=?',[actor,hash]);
    const data=JSON.stringify(values);
    if(prior){
      if(prior.body!==data)fail(409,'conflict','请求编号已使用');
      return [200,project(prior)];
    }
    const created={id:randomUUID(),status:'pending',created_at:new Date().toISOString(),item_id:null,body:data};
    atomic(conn=>{
      conn.run('CREATE TABLE IF NOT EXISTS item_suggestions (id TEXT PRIMARY KEY, owner INTEGER, idem TEXT, body TEXT, status TEXT, created_at TEXT, item_id INTEGER, manager INTEGER, handled_at TEXT, UNIQUE(owner,idem))');
      conn.run('INSERT INTO item_suggestions(id,owner,idem,body,status,created_at) VALUES(?,?,?,?,?,?)',
        [created.id,actor,hash,data,created.status,created.created_at]);
    });
    return [201,project(created)];
  }
  return handle;
}
module.exports={suggestions};
