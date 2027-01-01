type Message = {id:number,recipient:string,recipients?:string[],subject:string,body:string}
const requirementCc='managedservices@talview.com'
type Outcome = 'sent'|'failed'|'uncertain'
type Queue = {
  claim:(since:string)=>Promise<Message|null>
  finish:(id:number,state:Outcome,providerId:string|null)=>Promise<void>
}
const worklogUrl='https://talview-worklog.vercel.app'
const escapeHtml=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')

function renderMessage(body:string){
  const text=body.replaceAll('{{WORKLOG_URL}}',worklogUrl)
  // Emphasize just the slot in the invitation. Escape vendor and customer text first.
  const html=escapeHtml(body)
    .replace(/^(We have raised requirement \S+ for )(.+ on \d{2} [A-Za-z]{3} \d{4} \| \d{2}:\d{2} [AP]M)(?=\. Kindly )/m,
      '$1<strong>$2</strong>')
    .replace(/\{\{WORKLOG_URL\}\}\/\?pm=([a-f0-9-]+)/gi,
      (_,id)=>`<a href="${worklogUrl}/?pm=${id}">Talview Work Log</a>`)
    .replaceAll('{{WORKLOG_URL}}',worklogUrl).replaceAll('\n','<br>')
  return {text,html}
}

export async function deliverVendorMail(queue:Queue,read:(key:string)=>string|undefined,send=fetch) {
  const since=read('WORKLOG_BREVO_START')
  if(!since || !Number.isFinite(Date.parse(since)) || Date.parse(since)>Date.now()) return 0
  const key=read('WORKLOG_BREVO_KEY')?.trim()
  if(!key) return 0
  const endpoint='https://api.brevo.com/v3/smtp/email'
  let accepted=0
  const until=Date.now()+10000
  for(let i=0;i<10&&Date.now()<until;i++){
    const message=await queue.claim(new Date(since).toISOString())
    if(!message) break
    // Legacy single-contact records must never be parsed as an address list.
    const recipients=message.recipients??[message.recipient]
    if(!recipients.length||recipients.some(email=>!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email))){
      await queue.finish(message.id,'failed',null)
      continue
    }
    const team=[...new Set(recipients.map(email=>email.toLowerCase()))].filter(email=>email!==requirementCc)
    if(!team.length){
      await queue.finish(message.id,'failed',null)
      continue
    }
    const content=renderMessage(message.body)
    const payload={
      sender:{name:'Talview WorkLog',email:'worklog@worklog.snapshadenet.com'},
      to:team.map(email=>({email})),
      cc:[{email:requirementCc}],
      subject:message.subject.replace(/[\r\n]+/g,' '),
      textContent:content.text,
      htmlContent:content.html,
      headers:{'X-Worklog-Id':String(message.id)},
    }
    let state:Outcome='uncertain', providerId:string|null=null
    try{
      const response=await send(endpoint,{
        method:'POST',headers:{'api-key':key,'content-type':'application/json',accept:'application/json'},
        body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(6000),
      })
      if(response.ok){
        const {messageId}=await response.json()
        if(typeof messageId==='string' && messageId.trim()) providerId=messageId
        if(providerId){state='sent';accepted++}
      }else if(response.status>=400&&response.status<500&&response.status!==408) state='failed'
    }catch{
      // A timeout can occur after acceptance. Reconcile against Brevo transactional logs before retrying.
    }
    await queue.finish(message.id,state,providerId)
    if(state==='uncertain') break
  }
  return accepted
}
