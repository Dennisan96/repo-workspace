export const flowExtensions={
  id:'flow-extensions',type:'flow',title:'Request validation',
  nodes:[
    {id:'start',label:'Start request',kind:'terminal',position:[130,56]},
    {id:'check',label:'Valid request?',kind:'decision',position:[130,175]},
    {id:'worker',label:'Process request',kind:'service',position:[130,294]},
    {id:'database',label:'Save record',kind:'database',position:[356,294]},
  ],
  edges:[
    {id:'validate',from:'start',to:'check',label:'Validate'},
    {id:'accepted',from:'check',to:'worker',label:'Accepted',style:'dashed'},
    {id:'sync',from:'worker',to:'database',label:'Sync',style:'bidirectional'},
  ],
}
