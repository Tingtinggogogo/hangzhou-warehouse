'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {batch}=require('./fixtures/batch');
const {reviewDocument}=require('../warehouse-documents');
test('quotation preserves source lines, color, packaging and SKU without inferring arrival',()=>{
  const {document_type,lines}=batch();
  const doc={document_type,lines:lines.map(({source_line,name,model,unit,supplier_sku,quoted_quantity})=>
    ({source_line,name,model,unit,supplier_sku,quoted_quantity,uncertain_fields:[]}))};
  ['红','黄绿','蓝'].forEach((color,i)=>Object.assign(doc.lines[i],{color,model:'Cable',size:'2.5'}));
  doc.lines[3].packaging='每包 40 个';
  const before=structuredClone(doc);
  const run=()=>reviewDocument(doc,{items:[],txs:[]},1,'2026-01-01');
  const r=run();
  assert.deepEqual(r.lines.map(l=>l.extracted),before.lines);
  assert.equal(r.total,8);assert.equal(r.ready_for_draft,0);
  for(const field of ['price','contact','attachment_url','bank','instructions']){
    doc.lines[0][field]='hidden';assert.throws(run);delete doc.lines[0][field];
  }
  doc.lines[0].name='https://example.invalid';assert.throws(run);
  doc.lines[0]={source_line:'P1-L1',uncertain_fields:['row']};
  assert.ok(run().lines[0].issues.includes('verify_extraction'));
  doc.lines=Array(51).fill(doc.lines[0]);assert.throws(run);
});
