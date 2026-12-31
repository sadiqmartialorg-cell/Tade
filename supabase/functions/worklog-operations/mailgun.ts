type Message = {id:number,recipient:string,subject:string,body:string}
const requirementCc='managedservices@talview.com'
type Outcome = 'sent'|'failed'|'uncertain'
type Queue = {
  claim:(since:string)=>Promise<Message|null>
  finish:(id:number,state:Outcome,providerId:string|null)=>Promise<void>
}
export async function deliverVendorMail(queue:Queue,read:(key:string)=>string|undefined,send=fetch) {
  const since=read('WORKLOG_MAILGUN_START')
  if(!since || !Number.isFinite(Date.parse(since)) || Date.parse(since)>Date.now()) return 0
  const domain=read('WORKLOG_MAILGUN_DOMAIN')?.trim().toLowerCase()
  const key=read('WORKLOG_MAILGUN_KEY')?.trim()
  if(!key||!domain||!/^mg\.[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return 0
  const endpoint='https://api.mailgun.net/v3/'+domain+'/messages'
  let accepted=0
  const until=Date.now()+10000
  for(let i=0;i<10&&Date.now()<until;i++){
    const message=await queue.claim(new Date(since).toISOString())
    if(!message) break
    if(!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(message.recipient)){
      await queue.finish(message.id,'failed',null)
      continue
    }
    const form=new FormData()
    form.set('from','Talview WorkLog <worklog@'+domain+'>')
    form.set('to',message.recipient)
    if(message.recipient.toLowerCase()!==requirementCc) form.set('cc',requirementCc)
    form.set('subject',message.subject.replace(/[\r\n]+/g,' '))
    form.set('text',message.body.replaceAll('{{WORKLOG_URL}}','https://talview-worklog.vercel.app'))
    form.set('o:tracking','no')
    form.set('v:worklog_id',String(message.id))
    let state:Outcome='uncertain', providerId:string|null=null
    try{
      const response=await send(endpoint,{
        method:'POST',headers:{Authorization:'Basic '+btoa('api:'+key)},
        body:form,redirect:'error',signal:AbortSignal.timeout(6000),
      })
      if(response.ok){
        providerId=(await response.json()).id
        if(providerId){state='sent';accepted++}
      }else if(response.status>=400&&response.status<500&&response.status!==408) state='failed'
    }catch{
      // A timeout can occur after acceptance. Reconcile against Mailgun logs before retrying.
    }
    await queue.finish(message.id,state,providerId)
    if(state!=='sent') break
  }
  return accepted
}
