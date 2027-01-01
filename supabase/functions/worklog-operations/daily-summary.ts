type Raised = {id:string,reference:string,customer:string,starts_at:string,timezone:string,required:number,vendors:string|null,actor:string,at:string}
type Assignment = {id:string,reference:string,customer:string,proctor:string,vendor:string,decision:string,actor:string,at:string}
export type DailySummary = {date:string,requirements:Raised[],assignments:Assignment[]}
const escape=(value:unknown)=>String(value??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!))
const date=(value:string)=>new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric'}).format(new Date(value+'T12:00:00+05:30'))
const time=(value:string,zone='Asia/Kolkata')=>new Intl.DateTimeFormat('en-IN',{timeZone:zone,dateStyle:'medium',timeStyle:'short'}).format(new Date(value))
const decisions:Record<string,string>={assign:'Assigned',direct_assign:'Assigned directly',unassign:'Unassigned',
  not_assigned:'Declined',replacement_requested:'Replacement requested',withdrawn:'Withdrawn'}

export function formatDailySummary(report:DailySummary) {
  const title='WorkLog daily summary – '+date(report.date)
  const assigned=report.assignments.filter(a=>a.decision==='assign'||a.decision==='direct_assign').length
  const overview=report.requirements.length+' requirements raised · '+assigned+' proctor assignments · '+
    (report.assignments.length-assigned)+' other assignment changes'
  const requiredHeaders=['Requirement','Customer','Session start','Requested','Vendors','Raised by','Published at']
  const requirements=report.requirements.map(r=>[r.reference,r.customer,time(r.starts_at,r.timezone)+' '+r.timezone,r.required,r.vendors||'—',r.actor,time(r.at)+' IST'])
  const assignmentHeaders=['Requirement','Customer','Proctor','Vendor','Action','Changed by','Changed at']
  const assignments=report.assignments.map(a=>[a.reference,a.customer,a.proctor,a.vendor,decisions[a.decision]||a.decision,a.actor,time(a.at)+' IST'])
  const section=(heading:string,headers:string[],rows:unknown[][])=>{
    const text=heading+'\n'+(rows.length?[headers,...rows].map(r=>r.join(' | ')).join('\n'):'No activity recorded.')
    const html='<h2>'+heading+'</h2>'+(rows.length?'<table style="border-collapse:collapse;width:100%;font-size:13px"><thead><tr>'+
      headers.map(h=>'<th style="text-align:left;border:1px solid #cbd5e1;padding:8px;background:#edf3fa">'+h+'</th>').join('')+
      '</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(c=>'<td style="border:1px solid #cbd5e1;padding:8px">'+escape(c)+'</td>').join('')+'</tr>').join('')+
      '</tbody></table>':'<p>No activity recorded.</p>')
    return {text,html}
  }
  const raised=section('Requirements raised',requiredHeaders,requirements)
  const staffing=section('Proctor assignments and changes',assignmentHeaders,assignments)
  const period=date(report.date)+' · 00:00–23:59 IST'
  const note='Activity is grouped by the day it happened. Session dates may be later. Requirement details reflect the portal at summary time.'
  return {subject:title,body:'Hi Managed Services team,\n\n'+title+'\n'+period+'\n\n'+overview+'\n\n'+raised.text+'\n\n'+staffing.text+'\n\n'+note+'\n\nTalview Work Log: https://talview-worklog.vercel.app/',
    html:'<div style="font-family:Arial,sans-serif;color:#182333"><p>Hi Managed Services team,</p><h1 style="font-size:22px">'+escape(title)+'</h1><p>'+
      escape(period)+'</p><p><strong>'+escape(overview)+'</strong></p>'+raised.html+staffing.html+'<p>'+escape(note)+'</p>'+
      '<p><a href="https://talview-worklog.vercel.app/">Talview Work Log</a></p></div>'}
}
