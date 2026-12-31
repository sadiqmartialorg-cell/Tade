import {deliverVendorMail} from './mailgun.ts'

const env:Record<string,string>={
  WORKLOG_MAILGUN_START:'2026-01-01T00:00:00Z',
  WORKLOG_MAILGUN_DOMAIN:'mg.example.test',
  WORKLOG_MAILGUN_KEY:'fixture',
}
const message={id:42,recipient:'synthetic@example.test',subject:'Example',body:'{{WORKLOG_URL}}/?pm=42'}
Deno.test('delivery is disabled until activation and requires a single vendor recipient',async()=>{
  const disabled=()=>{throw Error('Unexpected provider or queue call')}
  await deliverVendorMail({claim:disabled,finish:disabled},name=>name.endsWith('_START')?undefined:env[name],disabled)
  let calls=0
  await deliverVendorMail({
    claim:async()=>calls++===0?{...message,recipient:'a@b.com,c@d.com'}:null,
    finish:async (_,state)=>{if(state!=='failed') throw Error('Multiple recipients allowed')},
  },name=>env[name],disabled)
})
Deno.test('each vendor message copies Managed Services once and keeps vendor recipients separate',async()=>{
  const cc='managedservices@talview.com'
  const recipients=['first@example.test','second@example.test',cc.toUpperCase()]
  let index=0
  const accepted=await deliverVendorMail({
    claim:async()=>index<recipients.length?{...message,id:index,recipient:recipients[index]}:null,
    finish:async (id,state)=>{
      if(id!==index||state!=='sent') throw Error('Unexpected delivery result')
      index++
    },
  },name=>env[name],async(_,init)=>{
    const data=init?.body as FormData
    const expectedCc=recipients[index].toLowerCase()===cc?[]:[cc]
    if(data.getAll('to').length!==1||data.get('to')!==recipients[index]||
      JSON.stringify(data.getAll('cc'))!==JSON.stringify(expectedCc)) throw Error('Incorrect recipients')
    return Response.json({id:'fixture'})
  })
  if(accepted!==recipients.length) throw Error('Incorrect vendor or CC recipients')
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
