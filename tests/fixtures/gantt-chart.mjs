export const ganttFixture={
  type:'gantt',id:'rollout',title:'Search rollout',unit:'week',start_date:'2026-01-05',
  sections:[
    {id:'prepare',label:'Prepare'},
    {id:'release',label:'Gradual rollout'},
  ],
  tasks:[
    {id:'instrument',section:'prepare',label:'Instrument search p99',start:0,duration:1.25,status:'done'},
    {id:'mirror',section:'prepare',label:'Mirror production traffic',start:.75,duration:1.5,status:'active'},
    {id:'canary',section:'release',label:'Canary deployment',start:2.25,duration:1,status:'critical',depends_on:['mirror']},
    {id:'ramp',section:'release',label:'Ramp to 50%',start:3.25,duration:1.25,depends_on:['canary']},
    {id:'launch',section:'release',label:'General availability',start:4.5,duration:0,kind:'milestone',depends_on:['ramp']},
  ],
}

export const barFixture={
  type:'chart',id:'latency',title:'Search latency by traffic share',chart_kind:'bar',
  x_label:'Rollout traffic',y_label:'p99 latency',y_unit:'ms',
  categories:['Baseline','Canary 5%','Traffic at 25%','Traffic at 50%','General availability'],
  series:[
    {id:'legacy',label:'Legacy index',values:[148,152,165,179,189]},
    {id:'new',label:'New index',values:[116,124,135,144,153]},
  ],
  thresholds:[
    {id:'sla',label:'Latency SLA',value:200,tone:'critical'},
    {id:'target',label:'Rollout target',value:160,tone:'target'},
  ],
}

export const lineFixture={
  ...barFixture,id:'latency-trend',title:'Search latency during ramp',chart_kind:'line',
  series:[{id:'new',label:'New index',values:[116,124,135,144,153]}],
  thresholds:[
    {id:'sla',label:'Latency SLA',value:180,tone:'critical'},
    {id:'warning',label:'Watch closely',value:178,tone:'warning'},
    {id:'target',label:'Rollout target',value:160,tone:'target'},
  ],
}
