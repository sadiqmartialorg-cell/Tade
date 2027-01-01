import {deliverVendorMail} from './brevo.ts'

const env:Record<string,string>={
  WORKLOG_BREVO_START:'2026-01-01T00:00:00Z',
  WORKLOG_BREVO_KEY:'fixture',
}
const message={id:42,recipient:'synthetic@example.test',subject:'Example',body:'{{WORKLOG_URL}}/?pm=42'}
Deno.test('delivery is disabled until activation and rejects injected recipient lists',async()=>{
  const disabled=()=>{throw Error('Unexpected provider or queue call')}
  await deliverVendorMail({claim:disabled,finish:disabled},name=>name.endsWith('_START')?undefined:env[name],disabled)
  await deliverVendorMail({claim:disabled,finish:disabled},name=>name.endsWith('_KEY')?undefined:env[name],disabled)
  let calls=0
  await deliverVendorMail({
    claim:async()=>calls++===0?{...message,recipient:'a@b.com,c@d.com'}:null,
    finish:async (_,state)=>{if(state!=='failed') throw Error('Multiple recipients allowed')},
  },name=>env[name],disabled)
})
Deno.test('one envelope per team with a single CC, an escaped portal link and a text fallback',async()=>{
  const cc='managedservices@talview.com'
  const teams=[['first@example.test','second@example.test','FIRST@example.test',cc.toUpperCase()],['other@example.test']]
  const bodies:{to:{email:string}[],cc:{email:string}[],htmlContent:string,textContent:string}[]=[]
  const accepted=await deliverVendorMail({
    claim:async()=>bodies.length<teams.length?{...message,id:bodies.length,recipients:teams[bodies.length],
      body:'Hi A&M team,\n\nWe have raised requirement TV-001 for LangChain & <Test> on 01 Jan 2027 | 09:30 PM. Kindly help us fill this requirement immediately in the portal {{WORKLOG_URL}}/?pm=42.'}:null,
    finish:async (id,state)=>{
      if(id!==bodies.length-1||state!=='sent') throw Error('Unexpected delivery result')
    },
  },name=>env[name],async(_,init)=>{
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({messageId:'fixture'})
  })
  if(accepted!==2||bodies[0].to.map(item=>item.email).join()!=='first@example.test,second@example.test'||
    bodies[1].to.map(item=>item.email).join()!=='other@example.test') throw Error('Expected separate vendor envelopes')
  for(const data of bodies){
    if(data.cc.length!==1||data.cc[0].email!==cc) throw Error('Incorrect CC')
    const html=data.htmlContent
    if(!html.includes('A&amp;M')||!html.includes('<strong>LangChain &amp; &lt;Test&gt; on 01 Jan 2027 | 09:30 PM</strong>')||
      !data.textContent.includes('LangChain & <Test> on 01 Jan 2027 | 09:30 PM.')||
      !html.includes('<a href="https://talview-worklog.vercel.app/?pm=42">Talview Work Log</a>')||
      !data.textContent.includes('https://talview-worklog.vercel.app/?pm=42')) throw Error('Incorrect link or escaping')
  }
})
Deno.test('a rejected vendor does not delay other teams or retry accepted messages',async()=>{
  let i=0
  const results:string[]=[]
  await deliverVendorMail({
    claim:async()=>i<2?{...message,id:i++}:null,
    finish:async (_,state)=>{results.push(state)},
  },name=>env[name],async()=>Response.json({messageId:'fixture'},{status:i===1?400:200}))
  if(results.join()!=='failed,sent') throw Error('Queue stopped after a rejection')
})
Deno.test('provider acceptance, rejection and ambiguous timeouts are distinguished',async()=>{
  for(const [code,expected] of [[201,'sent'],[403,'failed'],[0,'uncertain']] as const){
    let completed=false
    const accepted=await deliverVendorMail({
      claim:async()=>completed?null:message,
      finish:async (id,state,ref)=>{
        if(id!==42||state!==expected||ref!==(code===201?'fixture':null)) throw Error('Unexpected queue result')
        completed=true
      },
    },name=>env[name],async(url,init)=>{
      const data=JSON.parse(String(init?.body))
      const headers=new Headers(init?.headers)
      if(String(url)!=='https://api.brevo.com/v3/smtp/email'||headers.get('api-key')!=='fixture'||
        headers.get('content-type')!=='application/json'||headers.has('Authorization')||
        data.sender.email!=='worklog@worklog.snapshadenet.com'||data.to[0].email!==message.recipient||
        !data.textContent.endsWith('/?pm=42')||data.textContent.includes('{{')) throw Error('Incorrect request')
      if(!code) throw Error('Timeout')
      return Response.json({messageId:'fixture'},{status:code})
    })
    if(!completed||accepted!==Number(code===201)) throw Error('Incorrect acceptance count')
  }
})
