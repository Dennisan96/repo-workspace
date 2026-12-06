export const deliverySequence={
  type:'sequence',id:'delivery-sequence',title:'Invoice delivery sequence',
  participants:[
    {id:'client',label:'Billing client',kind:'actor'},
    {id:'api',label:'Invoice service',kind:'service'},
    {id:'ledger',label:'Delivery ledger',kind:'database'},
  ],
  messages:[
    {id:'submit',from:'client',to:'api',label:'Submit invoice'},
    {id:'validate',from:'api',to:'api',label:'Validate invoice'},
    {id:'write',from:'api',to:'ledger',label:'Store invoice'},
    {id:'confirm',from:'ledger',to:'api',label:'Confirm receipt',kind:'reply'},
    {id:'notify',from:'api',to:'client',label:'Notify client',kind:'async'},
    {id:'reject',from:'api',to:'client',label:'Report validation error',kind:'reply'},
  ],
  blocks:[
    {id:'accepted',kind:'alt',label:'Invoice is valid',from_message:'write',to_message:'reject',
      else_before:'reject',else_label:'Invalid invoice'},
    {id:'persist',kind:'loop',label:'Retry ledger writes',from_message:'write',to_message:'confirm'},
  ],
  notes:[
    {id:'key',participant:'client',label:'Reuse the request key on retry'},
    {id:'receipt',participant:'ledger',after_message:'confirm',label:'Receipt is durable'},
  ],
}

export const deliveryState={
  type:'state',id:'delivery-state',title:'Invoice delivery states',
  states:[
    {id:'received',label:'Received',kind:'initial'},
    {id:'validated',label:'Validated',description:'Invoice fields accepted'},
    {id:'recorded',label:'Recorded',description:'Receipt stored in ledger'},
    {id:'failed',label:'Write failed',kind:'error',description:'Ledger did not confirm'},
    {id:'delivered',label:'Delivered',kind:'terminal'},
  ],
  transitions:[
    {id:'validate',from:'received',to:'validated',label:'Validate invoice'},
    {id:'write',from:'validated',to:'recorded',label:'Store invoice'},
    {id:'timeout',from:'validated',to:'failed',label:'Write timeout',kind:'error'},
    {id:'retry',from:'failed',to:'validated',label:'Retry',guard:'attempts < 3',kind:'return'},
    {id:'refresh',from:'recorded',to:'recorded',label:'Refresh receipt'},
    {id:'notify',from:'recorded',to:'delivered',label:'Send receipt'},
  ],
  groups:[{id:'processing',label:'Invoice processing',states:['validated','recorded']}],
}
