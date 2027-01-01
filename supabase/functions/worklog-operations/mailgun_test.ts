import {deliverVendorMail,deliverSummaryMail} from './mailgun.ts'

const env:Record<string,string>={
  WORKLOG_MAILGUN_START:'2026-01-01T00:00:00Z',
  WORKLOG_MAILGUN_DOMAIN:'mg.example.test',
  WORKLOG_MAILGUN_KEY:'fixture',
}
const message={id:42,recipient:'synthetic@example.test',subject:'Example',body:'{{WORKLOG_URL}}/?pm=42'}
Deno.test('delivery is disabled until activation and rejects injected recipient lists',async()=>{
  const disabled=()=>{throw Error('Unexpected provider or queue call')}
  await deliverVendorMail({claim:disabled,finish:disabled},name=>name.endsWith('_START')?undefined:env[name],disabled)
  let calls=0
  await deliverVendorMail({
    claim:async()=>calls++===0?{...message,recipient:'a@b.com,c@d.com'}:null,
    finish:async (_,state)=>{if(state!=='failed') throw Error('Multiple recipients allowed')},
  },name=>env[name],disabled)
})
Deno.test('one envelope per team with no Managed Services copy, an escaped portal link and a text fallback',async()=>{
  const cc='managedservices@talview.com'
  const teams=[['first@example.test','second@example.test','FIRST@example.test',cc.toUpperCase()],['other@example.test']]
  const bodies:FormData[]=[]
  const accepted=await deliverVendorMail({
    claim:async()=>bodies.length<teams.length?{...message,id:bodies.length,recipients:teams[bodies.length],
      body:'Hi A&M team,\n\nWe have raised requirement TV-001 for LangChain & <Test> on 01 Jan 2027 | 09:30 PM. Kindly help us fill this requirement immediately in the portal {{WORKLOG_URL}}/?pm=42.'}:null,
    finish:async (id,state)=>{
      if(id!==bodies.length-1||state!=='sent') throw Error('Unexpected delivery result')
    },
  },name=>env[name],async(_,init)=>{
    bodies.push(init?.body as FormData)
    return Response.json({id:'fixture'})
  })
  if(accepted!==2||bodies[0].getAll('to').join()!=='first@example.test,second@example.test'||
    bodies[1].getAll('to').join()!=='other@example.test') throw Error('Expected separate vendor envelopes')
  for(const data of bodies){
    if(data.has('cc')||data.has('bcc')||String(data.getAll('to')).includes(cc)) throw Error('Unexpected Managed Services copy')
    const html=String(data.get('html'))
    if(!html.includes('A&amp;M')||!html.includes('<strong>LangChain &amp; &lt;Test&gt; on 01 Jan 2027 | 09:30 PM</strong>')||
      !String(data.get('text')).includes('LangChain & <Test> on 01 Jan 2027 | 09:30 PM.')||
      !html.includes('<a href="https://talview-worklog.vercel.app/?pm=42">Talview Work Log</a>')||
      !String(data.get('text')).includes('https://talview-worklog.vercel.app/?pm=42')) throw Error('Incorrect link or escaping')
  }
})
Deno.test('a rejected vendor does not delay other teams or retry accepted messages',async()=>{
  let i=0
  const results:string[]=[]
  await deliverVendorMail({
    claim:async()=>i<2?{...message,id:i++}:null,
    finish:async (_,state)=>{results.push(state)},
  },name=>env[name],async()=>Response.json({id:'fixture'},{status:i===1?400:200}))
  if(results.join()!=='failed,sent') throw Error('Queue stopped after a rejection')
})
Deno.test('provider acceptance, rejection and ambiguous timeouts are distinguished',async()=>{
  for(const [code,expected] of [[200,'sent'],[403,'failed'],[0,'uncertain']] as const){
    let completed=false
    const accepted=await deliverVendorMail({
      claim:async()=>completed?null:message,
      finish:async (id,state,ref)=>{
        if(id!==42||state!==expected||ref!==(code===200?'fixture':null)) throw Error('Unexpected queue result')
        completed=true
      },
    },name=>env[name],async(url,init)=>{
      const data=init?.body as FormData
      if(!String(url).endsWith('/mg.example.test/messages')||data.get('to')!==message.recipient||
        !String(data.get('text')).endsWith('/?pm=42')||String(data.get('text')).includes('{{')) throw Error('Incorrect request')
      if(!code) throw Error('Timeout')
      return Response.json({id:'fixture'},{status:code})
    })
    if(!completed||accepted!==Number(code===200)) throw Error('Incorrect acceptance count')
  }
})

Deno.test('summary delivery is limited to Managed Services without copying vendors',async()=>{
  const forms:FormData[]=[]
  let completed=false
  await deliverSummaryMail({
    claim:async()=>completed?null:{...message,recipient:'managedservices@talview.com',
      recipients:['vendor@example.test','managedservices@talview.com'],html:'<p>Daily summary</p>'},
    finish:async(_,state)=>{if(state!=='sent') throw Error('Summary failed');completed=true},
  },name=>env[name],async(_,init)=>{
    forms.push(init?.body as FormData)
    return Response.json({id:'summary-test'})
  })
  if(forms.length!==1||forms[0].getAll('to').join()!=='managedservices@talview.com'||
    forms[0].has('cc')||forms[0].has('bcc')||forms[0].get('html')!=='<p>Daily summary</p>') throw Error('Incorrect summary audience')
})

Deno.test('a publication batch is one vendor message with every slot and its own quota and portal link',async()=>{
  const forms:FormData[]=[]
  const rows=[1,2].map(i=>({id:'slot-'+i,reference:'TV-00'+i,customer:i===1?'A & <B>':'Other',
    starts_at:'2031-06-03T03:30:00Z',timezone:'Asia/Kolkata',required:i+1,deadline:null,instructions:i===1?'<Check>\nSecond line':''}))
  const accepted=await deliverVendorMail({
    claim:async()=>forms.length?null:{...message,recipients:['vendor@example.test'],vendor:'Sai',batch:rows},
    finish:async(_,state)=>{if(state!=='sent')throw Error('Batch failed')},
  },name=>env[name],async(_,init)=>{
    forms.push(init?.body as FormData)
    return Response.json({id:'batch-test'})
  })
  const data=forms[0],html=String(data.get('html'))
  if(accepted!==1||forms.length!==1||data.getAll('to').join()!=='vendor@example.test'||data.has('cc')||
    data.get('subject')!=='Proctor requirements – 2 slots'||!html.includes('TV-001')||!html.includes('TV-002')||
    !html.includes('A &amp; &lt;B&gt; Certified')||!html.includes('&lt;Check&gt;<br>Second line')||
    !html.includes('https://talview-worklog.vercel.app/?pm=slot-2')||
    !String(data.get('text')).includes('3 Proctors')||
    !String(data.get('text')).startsWith('Hi Sai team,\n\nWe have raised 2 requirements.')||String(data.get('text')).includes('\\n'))throw Error('Incorrect grouped invitation')
})
