type BatchRequirement = {id:string,reference:string,customer:string,starts_at:string,timezone:string,required:number,deadline:string|null,instructions:string}
type Message = {id:number|string,recipient:string,recipients?:string[],subject:string,body:string,html?:string,batch?:BatchRequirement[],vendor?:string}
const summaryRecipient='managedservices@talview.com'
type Outcome = 'sent'|'failed'|'uncertain'
type Queue = {
  claim:(since:string)=>Promise<Message|null>
  finish:(id:number|string,state:Outcome,providerId:string|null)=>Promise<void>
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

function renderBatch(vendor:string,rows:BatchRequirement[]) {
  const date=(value:string,zone:string)=>new Intl.DateTimeFormat('en-IN',{timeZone:zone,dateStyle:'medium',timeStyle:'short'}).format(new Date(value))
  const subject='Proctor requirements – '+rows.length+' slots'
  const greeting='Hi '+vendor+' team,'
  const introduction='We have raised '+rows.length+' requirements. Kindly help us fill them in Talview Work Log.'
  const details=rows.map(r=>({
    ...r,start:date(r.starts_at,r.timezone)+' '+r.timezone,
    url:worklogUrl+'/?pm='+encodeURIComponent(r.id),
    due:r.deadline?date(r.deadline,r.timezone)+' '+r.timezone:'—',
  }))
  const text=greeting+'\n\n'+introduction+'\n\n'+details.map(r=>[
    r.reference+' · '+r.customer+' · '+r.start,
    'Proctor Requirement – '+r.required+' Proctors – '+r.customer+' Certified',
    ...(r.deadline?['Reply by '+r.due]:[]),...(r.instructions?[r.instructions]:[]),r.url,
  ].join('\n')).join('\n\n')+'\n\nThank you\n\nRegards,\nManaged Services Team, Talview'
  const cell=(value:string|number)=>'<td style="padding:9px;border:1px solid #dce3eb">'+escapeHtml(String(value))+'</td>'
  const html='<div style="font-family:Arial,sans-serif"><p>'+escapeHtml(greeting)+'</p><p>'+escapeHtml(introduction)+'</p>'+
    '<table style="border-collapse:collapse;width:100%;font-size:13px"><thead><tr>'+
    ['Requirement','Customer / certification','Start','Proctors','Reply by','Portal'].map(h=>'<th style="text-align:left;padding:9px;background:#edf3fa;border:1px solid #dce3eb">'+h+'</th>').join('')+
    '</tr></thead><tbody>'+details.map(r=>'<tr>'+cell(r.reference)+cell(r.customer+' Certified')+cell(r.start)+cell(r.required)+cell(r.due)+
      '<td style="padding:9px;border:1px solid #dce3eb"><a href="'+r.url+'">Talview Work Log</a></td></tr>'+
      (r.instructions?'<tr><td colspan="6" style="padding:9px;border:1px solid #dce3eb">'+escapeHtml(r.instructions).replaceAll('\n','<br>')+'</td></tr>':'')).join('')+
    '</tbody></table><p>Thank you</p><p>Regards,<br>Managed Services Team, Talview</p></div>'
  return {subject,text,html}
}

async function deliverMail(queue:Queue,read:(key:string)=>string|undefined,send:typeof fetch,summary:boolean) {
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
    // Legacy single-contact records must never be parsed as an address list.
    const recipients=message.recipients??[message.recipient]
    if(!recipients.length||recipients.some(email=>!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email))){
      await queue.finish(message.id,'failed',null)
      continue
    }
    const form=new FormData()
    form.set('from','Talview WorkLog <worklog@'+domain+'>')
    const team=[...new Set(recipients.map(email=>email.toLowerCase()))].filter(email=>summary?email===summaryRecipient:email!==summaryRecipient)
    if(!team.length){
      await queue.finish(message.id,'failed',null)
      continue
    }
    for(const email of team) form.append('to',email)
    const content=!summary&&message.batch&&message.batch.length>1?renderBatch(message.vendor||'Vendor',message.batch):
      {subject:message.subject,...renderMessage(message.body)}
    form.set('subject',content.subject.replace(/[\r\n]+/g,' '))
    form.set('text',content.text)
    form.set('html',summary&&message.html?message.html:content.html)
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
    if(state==='uncertain') break
  }
  return accepted
}

export function deliverVendorMail(queue:Queue,read:(key:string)=>string|undefined,send=fetch) {
  return deliverMail(queue,read,send,false)
}
export function deliverSummaryMail(queue:Queue,read:(key:string)=>string|undefined,send=fetch) {
  return deliverMail(queue,read,send,true)
}
