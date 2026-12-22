'use strict';
function batch(){
  return {source:'demo-order-001',delivery:'first',document_type:'quotation',
    lines:Array.from({length:8},(_,i)=>({
      source_line:'P1-L'+(i+1),name:'模拟件',model:i?'ABC'+i:'ABC',supplier_sku:'00'+i,
      unit:'个',quoted_quantity:4,received_quantity:i===5?0:4,received_unit:'个',
      received_date:'2025-01-05',arrival_confirmed:i!==5,uncertain_fields:i>=6?['model']:[]
    }))};
}
module.exports={batch};
