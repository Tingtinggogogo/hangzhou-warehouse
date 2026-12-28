'use strict';
const {buildInventory, day, fail, normalize, ApiError}=require('./warehouse-read-api');

const types=['quotation','purchase_order','delivery_note','photo','other'];
const textFields=['supplier_sku','color','size','packaging','name','brand','model','location','unit','received_unit','received_date'];
const numbers=['quoted_quantity','ordered_quantity','delivered_quantity','received_quantity'];
const lineKeys=['variant_confirmed','difference_confirmed','source_line',...textFields,...numbers,'uncertain_fields','item_id','arrival_confirmed'];
const own=(o,k)=>Object.hasOwn(o,k);
const clean=(v,max=100)=>typeof v==='string' && v.trim() && v.length<=max && !/https?:\/\//i.test(v) && !/[\p{Cc}\p{Cf}]/u.test(v);
function checkObject(v,allowed) {
  if (!v || typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!allowed.includes(k)))
    fail(400,'invalid_document','Send only recognized structured fields; no files or URLs');
}
function checkLine(l) {
  checkObject(l,lineKeys);
  if (!clean(l.source_line,40)) fail(422,'invalid_source_line','Include a unique page and line reference');
  for (const k of textFields) if (l[k]!=null && !clean(l[k],k.includes('unit')?24:100))
    fail(422,'invalid_text','Use a short text value or null for '+k);
  for (const k of numbers) if(l[k]!=null && !Number.isFinite(l[k]))
    fail(422,'invalid_number','Use a number or null for '+k);
  if (l.item_id!=null && (!Number.isSafeInteger(l.item_id)||l.item_id<1))
    fail(422,'invalid_item','Use a warehouse item ID only after selection');
  for(const flag of ['arrival_confirmed','variant_confirmed','difference_confirmed']) if (own(l,flag) && typeof l[flag]!=='boolean')
    fail(422,'invalid_confirmation','Use a boolean for arrival_confirmed');
  if(!Array.isArray(l.uncertain_fields) || l.uncertain_fields.length>17 ||
     l.uncertain_fields.some(k=>![...textFields,...numbers,'row'].includes(k)))
    fail(422,'missing_uncertainty','List uncertain fields or explicitly supply an empty list');
}
function project(i) {
  const {item_id,name,brand,model,location,unit,minimum,stock}=i;
  return {item_id,name,brand,model,location,unit,minimum,stock};
}

// Input is the host's transcription. Never use a document SKU as a warehouse ID.
function match(line,items,issues) {
  const keys=['name','brand','model','location'].filter(k=>line[k]!=null);
  const identifying=!!(line.name||line.model);
  const exact=identifying?items.filter(i=>keys.every(k=>normalize(i[k])===normalize(line[k]))):[];
  let options=exact;
  if(!exact.length && identifying) {
    options=items.filter(i=>(line.model && normalize(i.model)===normalize(line.model)) ||
      (line.name && normalize(i.name)===normalize(line.name)));
  }
  let chosen;
  if(line.item_id!=null) {
    chosen=items.find(i=>i.item_id===line.item_id);
    if (!chosen || keys.some(k=>normalize(chosen[k])!==normalize(line[k]))) {
      issues.push('selection_conflict');chosen=null;
    }
  } else if (!identifying) issues.push('need_name_or_model');
  else if (exact.length===1) chosen=exact[0];
  else if (exact.length>1) issues.push('choose_item');
  else issues.push(options.length?'check_catalog_fields':'check_new_item');
  return {item:chosen?project(chosen):null,candidate_count:options.length,
    candidates:chosen?[]:options.slice(0,5).map(project)};
}
function reviewDocument(body,snapshot,revision,today) {
  const canMatch=snapshot!==null;
  checkObject(body,['document_type','lines']);
  if (!types.includes(body.document_type)||!Array.isArray(body.lines)||!body.lines.length||body.lines.length>50)
    fail(422,'invalid_document','Specify document type and 1 to 50 lines');
  const items=canMatch?buildInventory(snapshot):[], refs=new Set(), groups=new Map();
  const lines=body.lines.map(line=>{
    checkLine(line);
    const label=normalize(line.source_line);
    if (refs.has(label)) fail(422,'duplicate_reference','Use distinct source lines across pages');
    refs.add(label);
    const issues=[],warnings=[];
    if(line.uncertain_fields.length) issues.push('verify_extraction');
    if(!canMatch) issues.push('query_permission_required');
    const result=canMatch?match(line,items,issues):{item:null,candidates:[],candidate_count:0};
    const item=result.item;
    if ((line.color||line.size||line.packaging) && (!line.item_id || line.variant_confirmed!==true))
      issues.push('verify_variant');
    if (!line.unit) issues.push('need_document_unit');
    else if (item && line.unit!==item.unit) issues.push('unit_mismatch');
    if (line.arrival_confirmed!==true) issues.push('confirm_arrival');
    const qty=line.received_quantity;
    if (qty==null) issues.push('need_received_quantity');
    else if (qty===0) issues.push('not_received');
    else if (!Number.isSafeInteger(qty)||qty<1||qty>1000000) issues.push('check_received_quantity');
    if (!line.received_unit) issues.push('need_received_unit');
    else if (line.received_unit!==line.unit || (item && line.received_unit!==item.unit)) issues.push('received_unit_mismatch');
    if (!line.received_date) issues.push('need_received_date');
    else {
      try {
        day(line.received_date,'received_date');
        if (line.received_date>today) issues.push('future_date');
      } catch(e) {
        if (!(e instanceof ApiError)) throw e;
        issues.push('invalid_date');
      }
    }
    for (const k of ['quoted_quantity','ordered_quantity','delivered_quantity']) {
      const value=line[k];
      if (value==null) continue;
      if (value<0 || value>1000000) issues.push('check_'+k);
      else if (qty!=null && line.unit && line.unit===line.received_unit) {
        if (qty>value) (k==='quoted_quantity'?warnings:issues).push('exceeds_'+k);
        if (qty<value) warnings.push('less_than_'+k);
      }
    }
    if(warnings.length && body.document_type==='quotation' && !line.difference_confirmed) issues.push('confirm_difference');
    if (item && qty!=null && Math.abs(item.stock)+qty>Number.MAX_SAFE_INTEGER) issues.push('stock_range');
    const review={source_line:line.source_line,extracted:line,...result,issues,warnings};
    const identity=item?'id:'+item.item_id:JSON.stringify([line.name,line.model,line.brand,line.location].map(normalize));
    if(item||line.name||line.model) {
      if(!groups.has(identity)) groups.set(identity,[]);
      groups.get(identity).push(review);
    }
    return review;
  });
  for (const group of groups.values()) if(group.length>1)
    for (const r of group) r.issues.push('possible_repeated_item');
  let ready=0;
  for (const r of lines) {
    const l=r.extracted;
    r.status=r.issues.length?'needs_review':'ready_for_draft';
    r.proposed_receipt=null;
    if (!r.issues.length) {
      ready++;
      r.proposed_receipt={item_id:r.item.item_id,quantity:l.received_quantity,unit:r.item.unit,date:l.received_date,arrived:true};
    }
  }
  return {site_id:'HZ',document_type:body.document_type,revision,preview_only:true,
    total:lines.length,ready_for_draft:ready,needs_review:lines.length-ready,lines};
}
module.exports={reviewDocument};
