const html = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const states = {pending:'Pending', assigned:'Assigned', standby:'Standby', not_assigned:'Not assigned',
  review_required:'Review required', unassigned:'Unassigned', cancelled:'Cancelled', draft:'Draft', open:'Open'};
const dateTime = (value, zone) => value ? new Intl.DateTimeFormat('en-IN',{
  timeZone:zone,dateStyle:'medium',timeStyle:'short',
}).format(new Date(value)) : '—';
const localInput = (value, zone) => {
  if (!value) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA',{
    timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  }).formatToParts(new Date(value)).map(({type,value})=>[type,value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
};
const button = (label, command, value='', secondary=true) =>
  `<button type="button" ${secondary?'class="secondary"':''} data-pm="${command}" data-value="${html(value)}">${html(label)}</button>`;
const field = (label, control) => `<label class="field"><span>${html(label)}</span>${control}</label>`;
const option = (id, label, selected=false) =>
  `<option value="${html(id)}"${selected?' selected':''}>${html(label)}</option>`;
const badge = state => `<span class="pm-badge pm-${html(state)}">${html(states[state] ?? state)}</span>`;
const empty = message => `<p class="empty">${html(message)}</p>`;
const table = (headers, rows, entry='') => `<div class="pm-table"><table><thead><tr>${headers.map(h=>`<th scope="col">${html(h)}</th>`).join('')}</tr></thead><tbody>
  ${entry?'<tr><td colspan="'+headers.length+'">'+entry+'</td></tr>':''}
  ${rows.map(row=>`<tr>${row.map(cell=>`<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const search = (name, value='') => field('Search',`<input type="search" name="${name}" value="${html(value)}" placeholder="Search…">`);
const check = (name,id,label,checked=false) =>
  `<label class="pm-check"><input type="checkbox" name="${name}" value="${html(id)}"${checked?' checked':''}>${label}</label>`;
const errorMessage = error => error?.message ?? String(error);

export function parseProctorRows(input) {
  const source = input.replace(/^\uFEFF/,'').trim();
  if (!source) return [];
  const delimiter = source.split(/\r?\n/,1)[0].includes('\t') ? '\t' : ',';
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let index=0;index<source.length;index++) {
    const char=source[index];
    if (char==='"') {
      if (quoted && source[index+1]==='"') { cell+='"'; index++; }
      else if (quoted || !cell) quoted=!quoted;
      else cell+=char;
    } else if (!quoted && (char===delimiter || char==='\n' || char==='\r')) {
      row.push(cell.trim());
      cell='';
      if (char!==delimiter) {
        if (row.some(Boolean)) rows.push(row);
        row=[];
        if (char==='\r' && source[index+1]==='\n') index++;
      }
    } else cell+=char;
  }
  if (quoted) throw new Error('A quoted CSV field is missing its closing quote.');
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

export function parseSlotStart(value) {
  // Avoid browser-dependent parsing of day-first dates from Sheets and Excel.
  const match=value.trim().match(/^(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[ /-]([a-z]{3,9}|\d{1,2})[ /-](\d{2}|\d{4}))[T ]+(\d{1,2}):(\d{2})(?::00)?\s*(am|pm)?(?:\s+IST)?$/i);
  if(!match) return '';
  const year=Number(match[1]||match[6])+(match[6]?.length===2?2000:0);
  const monthLabel=match[2]||match[5];
  const month=/^\d+$/.test(monthLabel)?Number(monthLabel):
    ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(monthLabel.slice(0,3).toLowerCase())+1;
  const day=Number(match[3]||match[4]), minute=Number(match[8]);
  let hour=Number(match[7]);
  if(year<2000||year>9999||month<1||month>12||day<1||day>new Date(Date.UTC(year,month,0)).getUTCDate()||minute>59||hour>23) return '';
  if(match[9]){
    if(hour<1||hour>12) return '';
    hour=hour%12+(match[9].toLowerCase()==='pm'?12:0);
  }
  const pad=n=>String(n).padStart(2,'0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
}

export function setupProctorManagement({supabase,getModules,toast,closeUserDrawer}) {
  const $ = id => document.getElementById(id);
  const root=$('pmContent'), nav=$('pmTabs'), dialog=$('pmDialog');
  const detailUrl=new URL(location.href);
  const startId=detailUrl.searchParams.get('pm');
  let context=null, tab='requirements', requirement=null, list=[], selection=new Set(), filters={}, offset=0;
  let currentCandidates=[], currentOutbox=[], directoryPreview=null, generation=0, busy=false, lastChecked=0;
  const draftSelection=new Map();

  const allowed=()=>getModules().some(module=>module.key==='proctor_management');
  const active=()=>$('proctorManagement').classList.contains('active');
  async function publishRequirements(action,args){
    const {data,error}=await supabase.functions.invoke('worklog-operations',{body:{action,args}});
    if(error){
      const response=await error.context?.json?.().catch(()=>null);
      throw Error(response?.error||'Unable to confirm publication. Refresh the list and check the email queue before retrying.');
    }
    if(!data?.saved) throw Error(data?.error||'Refresh to check the publication status.');
    return data;
  }
  function publicationNotice(message,mail){
    if(!mail) return message+'. Check the email queue for delivery status.';
    const counts=[];
    if(mail.accepted) counts.push(mail.accepted+' accepted by Mailgun');
    if(mail.pending) counts.push(mail.pending+' queued');
    if(mail.check) counts.push(mail.check+' need review');
    if(mail.missing) counts.push(mail.missing+' missing vendor contact'+(mail.missing===1?'':'s'));
    return counts.length?message+' · '+counts.join(' · '):message;
  }
  async function call(action,args={}) {
    const {data,error}=await supabase.rpc('proctor_management_api',{p_action:action,p_args:args});
    if (error) throw error;
    if(action==='retry_email'){
      // Only failed publication invitations can be retried from the email queue.
      void supabase.functions.invoke('worklog-operations',{body:{action:'dispatch_vendor_mail'}})
        .then(({error})=>{if(error) toast('Email delivery check delayed. The scheduler will retry.');})
        .catch(()=>toast('Email delivery check delayed. The scheduler will retry.'));
    }
    return data;
  }
  function error(text='') {
    $('pmError').textContent=text;
    $('pmError').hidden=!text;
  }
  function hide() {
    generation++;
    nav.hidden=true;
    $('proctorManagementNav').classList.remove('active');
    if(dialog.open) dialog.close();
  }
  function drawTabs() {
    nav.innerHTML=[['requirements',context.vendor?'My requirements':'Requirements'],['directory','Directory'],
      ['history','History'],...(context.manage?[['vendors','Vendors']]:[])].map(([key,label])=>
      `<button type="button" data-pm="tab" data-value="${key}" ${tab===key?'class="active" aria-current="page"':''}>${label}</button>`).join('');
  }
  async function open(useLink=true) {
    closeUserDrawer();
    document.querySelectorAll('.view').forEach(view=>view.classList.toggle('active',view.id==='proctorManagement'));
    document.querySelectorAll('.primary-nav-button').forEach(navButton=>navButton.classList.toggle('active',navButton.id==='proctorManagementNav'));
    for(const id of ['trackerTabs','usersTabs','dailyTabs']) $(id).hidden=true;
    $('inboxButton').classList.remove('active');
    nav.hidden=false;
    error();
    if (!allowed()) {root.replaceChildren(); error('Proctor Management is not enabled for this account.');return;}
    root.innerHTML=empty('Loading Proctor Management…');
    try {
      context=await call('context');
      if(!active()) return;
      drawTabs();
      if (useLink && startId && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(startId)) await openDetail(startId);
      else await changeTab('requirements');
    } catch (e) {root.replaceChildren();error(errorMessage(e));}
  }
  function vendorOptions(value='', anyLabel='All vendors', external=false) {
    return option('',anyLabel)+context.vendors.filter(v=>!external||(!v.internal&&v.active))
      .map(v=>option(v.id,v.name,value===v.id)).join('');
  }
  function vendorStatus(r) {
    if(r.state==='cancelled') return 'Cancelled';
    if(!r.invitation) return 'Talview booking';
    if(r.filled) return 'Requirement filled';
    if(r.invitation.closed_at) return r.invitation.shortage ? 'No availability' : 'Response closed';
    if(!r.invitation.remaining) return 'At limit';
    if(r.past) return r.invitation.submitted ? 'Submitted' : 'No update';
    return r.invitation.available ? 'Accepting nominations' : 'Closed';
  }
  function internalStatus(r) {
    if(r.state==='cancelled') return 'Cancelled';
    if(r.review) return 'Review eligibility';
    if(r.state==='draft' && !r.assigned) return 'Draft';
    if(r.filled) return 'Covered';
    if(r.past && !r.nominations && !r.assigned) return r.shortage ? 'No availability' : 'No update';
    return r.past ? 'Shortfall' : 'Open';
  }
  function requirementStatus(r) {
    const label=context.vendor?vendorStatus(r):internalStatus(r);
    const tone={
      Draft:'neutral',Cancelled:'danger','Review eligibility':'warning',Covered:'success',
      'Requirement filled':'success','No availability':'danger','No update':'warning',Shortfall:'danger',
      'Response closed':'neutral','At limit':'success',Submitted:'success',Closed:'neutral',
    }[label]||'info';
    return `<span class="pm-requirement-status pm-status-${tone}">${html(label)}</span>`;
  }
  const vendorCounts = invitation => invitation ?
    `Requested ${invitation.quota} · Submitted ${invitation.submitted} · Remaining ${invitation.remaining}` : 'Direct booking';
  async function changeTab(next) {
    draftSelection.clear();
    tab=next;
    requirement=null;
    selection.clear();
    filters={};
    offset=0;
    drawTabs();
    const url=new URL(location.href);
    if(url.searchParams.has('pm')) {url.searchParams.delete('pm');history.replaceState(null,'',url);}
    await loadList();
  }
  async function loadList(silent=false) {
    if(tab==='vendors') {renderVendors();return;}
    if(silent&&(draftSelection.size||dialog.open||root.querySelector('.pm-publish-review'))) return;
    const cycle=++generation;
    const rows=await call(tab==='directory'?'directory':'list',{...filters,offset,history:tab==='history'});
    if(cycle!==generation||!active()||(silent&&dialog.open)) return;
    list=rows;
    if(silent && root.contains(document.activeElement)) {
      if(root.querySelector('#pmListResults')) root.querySelector('#pmListResults').innerHTML=listResults();
    } else {
      renderList();
    }
  }
  function pager() {
    return `<div class="pm-actions pm-pager">${offset?button('Previous','page','-1'):''}
      <span class="hint">${list.length?`${offset+1}–${offset+list.length}`:'0 results'}</span>
      ${list.length===50?button('Next','page','1'):''}</div>`;
  }
  function renderList() {
    const directory=tab==='directory';
    const title=directory?'Proctor directory':tab==='history'?'Requirement history':context.vendor?'My requirements':'Requirements';
    root.innerHTML=`<section class="panel pm-panel"><div class="pm-heading"><h2>${title}</h2><div class="pm-actions">
      ${directory&&context.manage?button('Add proctor','edit-person','',false)+button('Import directory CSV','import-directory')+button('Download template','directory-template'):''}
      ${directory?button('Download CSV','directory-export'):''}
      ${tab==='requirements'&&!context.vendor?button('New requirement','new','',false)+button('Import CSV','import-slots'):''}
      ${tab==='history'?button('Monthly utilization','monthly','',false)+button('Download CSV','export'):''}</div></div>
      <form data-form="list" class="pm-filters">${search('search',filters.search)}
      ${!directory?field('From',`<input name="from" type="date" value="${html(filters.from)}">`)+field('To',`<input name="to" type="date" value="${html(filters.to)}">`):''}
      ${directory?field('Email status',`<select name="email_status">${option('','All emails')}${option('placeholder','Needs email',filters.email_status==='placeholder')}${option('updated','Email on file',filters.email_status==='updated')}</select>`):''}
      ${!context.vendor?field('Vendor',`<select name="vendor_id">${vendorOptions(filters.vendor_id)}</select>`):''}
      <button type="submit" class="secondary">Apply filters</button>${button('Clear filters','clear-filters')}</form><div id="pmListResults">${listResults()}</div></section>`;
  }
  function progress(r){
    if(!r.progress?.length) return '—';
    const bars=r.progress.map(v=>{
      const name=html(v.vendor_name);
      const label=name+': '+v.submitted+'/'+v.quota+' submitted · '+v.confirmed+' assigned'+(v.closed_at?' · Closed':'');
      const height=v.quota>0?Math.min(100,100*v.submitted/v.quota):0;
      return `<span class="pm-vendor-bar" title="${label}">
        <span class="pm-bar-track"><span style="height:${height}%"></span></span>
        <span class="pm-bar-label">${name}</span></span>`;
    }).join('');
    return `<button type="button" class="pm-chart" data-pm="progress" data-value="${html(r.id)}"
      aria-label="Vendor progress for ${html(r.reference)}. Bars show submissions against quota. Open breakdown." aria-haspopup="dialog">${bars}</button>`;
  }
  function showProgress(slot){
    const editable=!slot.past&&slot.state==='open';
    const rows=slot.progress.map(v=>[
      html(v.vendor_name),v.quota,v.submitted,v.confirmed,v.shortage,v.withdrawn,
      v.closed_at?'Closed':v.submitted>=v.quota?'Complete':v.submitted?'Partial':'Awaiting reply',
      editable&&v.closed_at?button('Reopen','reopen',v.vendor_id):''
    ]);
    showDialog('Vendor progress',`${slotTitle(slot)}
      ${table(['Vendor','Quota','Submitted','Assigned','Unavailable','Withdrawn','Response',''],rows)}
      ${editable&&slot.mode==='fixed'?button('Reallocate quotas','reallocate',slot.id):''}`,'progress','');
    dialog.querySelector('form').requirementRecord=slot;
  }
  async function utilization(args){
    const rows=[];
    let page;
    do {
      page=await call('utilization',{...args,offset:rows.length});
      rows.push(...page);
    }while(page.length===500);
    const totals=new Map();
    for(const a of rows){
      if(!totals.has(a.person_id)) totals.set(a.person_id,{name:a.name,vendor:a.vendor,dates:new Set(),minutes:0,unknown:0,slots:0});
      const item=totals.get(a.person_id);
      item.slots++;
      item.dates.add(a.date);
      if(a.minutes==null) item.unknown++;
      else item.minutes+=Number(a.minutes);
    }
    const headers=['Proctor','Vendor','Assigned slots','Days','Known hours','Missing end times'];
    const summary=[...totals].map(([id,p])=>[p.name,p.vendor,p.slots,p.dates.size,(p.minutes/60).toFixed(2),p.unknown,id]);
    const details=rows.map(r=>[r.name,r.vendor,r.date,r.reference,r.customer,localInput(r.starts_at,r.timezone),
      localInput(r.ends_at,r.timezone),r.timezone,r.minutes,r.source,r.person_id]);
    const detailHeaders=['Proctor','Vendor','Date','Code','Customer','Local start','Local end','Timezone','Scheduled minutes','Source','Proctor ID'];
    const box=$('pmReport');
    if(!box) return;
    box.innerHTML=rows.length?`<p>${rows.length} past assignments · ${summary.length} proctors</p>
      <div class="pm-actions">${button('Download summary CSV','summary-csv')}${button('Download assignments CSV','assignments-csv')}</div>
      ${table(headers,summary.map(row=>row.slice(0,headers.length).map(html)))}
      <details><summary>Assignment details</summary>${table(detailHeaders.slice(0,9),details.map(row=>row.slice(0,9).map(html)))}</details>`:
      empty('No past assignments match this month and filters.');
    box.report={month:args.month,summary:[[...headers,'Proctor ID'],...summary],assignments:[detailHeaders,...details]};
  }
  function monthlyReport(){
    showDialog('Monthly utilization',`<div class="pm-filters">
      ${field('Month',`<input type="month" name="month" required value="${localInput(Date.now(),'Asia/Kolkata').slice(0,7)}">`)}
      ${context.vendor?'':field('Vendor',`<select name="vendor_id">${vendorOptions(filters.vendor_id)}</select>`)}
      ${search('search',filters.search)}<button type="submit">View report</button></div>
      <p class="hint">Past assignments by slot date. Hours use scheduled times. Verify attendance before payment.</p>
      <div id="pmReport"></div>`,'utilization','');
    dialog.querySelector('form').requestSubmit();
  }
  function requirementCell(r) {
    const selectable=tab==='requirements'&&!context.vendor&&r.state==='draft';
    const choice=selectable?check('draftChoice',r.id,'<span class="pm-sr">Select '+html(r.reference)+'</span>',draftSelection.has(r.id)):'';
    const label=html(r.reference)+' '+html(r.customer);
    return `<div class="pm-requirement">${choice}
      <button type="button" data-pm="detail" data-value="${html(r.id)}" aria-label="Open requirement ${label}">
        <span>${html(r.reference)}</span> ${html(r.customer)}
      </button></div>`;
  }
  function listResults() {
    let data;
    if(tab==='directory') {
      data=list.length?table(['Proctor','Email',...(context.vendor?[]:['Vendor']),'Certifications','Status',...(context.manage?['Actions']:[])],
        list.map(p=>[`<strong>${html(p.name)}</strong> <small>${html(p.reference)}</small>`,
          ...(context.vendor?[button(p.placeholder?'Add email':'Edit email','edit-email',p.id,!p.placeholder)]:
            [`${html(p.email)}${p.placeholder?' <small>Needs email</small>':''}`,html(p.vendor)]),
          html(p.certifications.map(c=>c==='gmat'?'GMAT / GMAC':c).join(', ')||'None'),
          p.active?'Active':'Inactive',...(context.manage?[button('Edit','edit-person',p.id)]:[])])):empty('No proctors found.');
    } else {
      data=list.length?table(['Requirement','Start','Status',...(context.vendor?['Your response']:['Target','Nominated','Assigned','Remaining','Vendor progress'])],
        list.map(r=>[requirementCell(r),
          html(dateTime(r.starts_at,r.timezone)),requirementStatus(r),
          ...(context.vendor?[html(vendorCounts(r.invitation))]:[r.required,r.nominations,r.assigned,r.remaining,progress(r)])])):empty('No requirements match these filters.');
    }
    const drafts=tab==='requirements'&&!context.vendor?list.filter(r=>r.state==='draft'):[];
    if(drafts.length||draftSelection.size){
      data=`<div class="pm-actions">${button('Select drafts on page','draft-page')}${button('Clear selection','draft-clear')}
        ${button('Review & publish ('+draftSelection.size+')','draft-review','',false)}</div>`+data;
    }
    return data+pager();
  }
  async function openDetail(id,refresh=false) {
    const cycle=++generation;
    const result=await call('detail',{id});
    if(cycle!==generation||!active()) return;
    const changed=requirement?.id===id && requirement.revision!==result.revision;
    if(!refresh||requirement?.id!==id) {
      selection.clear();
    }
    requirement=result;
    const url=new URL(location.href);
    url.searchParams.set('pm',id);
    history.replaceState(null,'',url);
    renderDetail();
    if(refresh&&changed&&selection.size) error('This requirement changed. Review the updated data and your selection before saving.');
  }
  function slotTitle(r){
    const local=localInput(r.starts_at,r.timezone);
    const [date,time]=local.split('T');
    const day=new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',year:'numeric',weekday:'short',timeZone:r.timezone}).format(new Date(r.starts_at));
    const format=t=>String(Number(t.slice(0,2))%12||12)+t.slice(2)+(Number(t.slice(0,2))<12?' AM':' PM');
    return `<div class="pm-slot-title"><span>${html(r.reference)}</span>
      <h2>${html(r.customer)}</h2>
      <h3><time datetime="${html(date)}">${html(day)}</time> · ${html(format(time))}${r.ends_at?' – '+html(dateTime(r.ends_at,r.timezone)):''}
        <small>${html(r.timezone==='Asia/Kolkata'?'IST':r.timezone)}</small></h3></div>`;
  }
  function renderDetail() {
    const r=requirement, vendor=context.vendor;
    const editable=!vendor&&!r.past&&r.state!=='cancelled';
    const eligible=r.people.filter(p=>canAssign(p)&&p.status!=='unassigned');
    const count=vendor?vendorCounts(r.invitation):`${r.assigned} / ${r.required} assigned · ${r.remaining} remaining`;
    const otherActions=!vendor?`<details class="pm-options"><summary>More</summary><div class="pm-actions">
      ${button('Duplicate','duplicate')+button('Email queue','outbox')+button('Activity history','audit')}
      ${editable?button('Cancel requirement','cancel'):''}</div></details>`:'';
    root.innerHTML=`<section class="panel pm-panel pm-slot-summary">
      <div class="pm-slot-heading">
        ${button('Back to requirements','tab',r.past?'history':'requirements')}
        ${slotTitle(r)}
        <div class="pm-status">
          ${requirementStatus(r)}
          <span>${html(count)}</span>
        </div>
        <div class="pm-actions">${editable?button('Edit','edit')+(r.state==='draft'?button('Review & publish','publish','',false):''):''}
          ${r.people.length?button('Download roster CSV','roster-export'):''}${otherActions}</div>
      </div>
      ${r.deadline&&(!vendor||r.invitation)?`<small class="hint">Reply by ${html(dateTime(r.deadline,r.timezone))}</small>`:''}
      ${r.instructions?`<p class="pm-notes">${html(r.instructions)}</p>`:''}
      ${!r.ends_at&&!vendor?'<small class="hint">Add an end time to check duration and overlaps.</small>':''}
      ${!vendor&&r.notes?`<details><summary>Internal notes</summary><p class="pm-notes">${html(r.notes)}</p></details>`:''}</section>
      <section class="panel pm-panel"><div class="pm-heading"><h3>${vendor?'Your proctors':'Proctor assignment'}</h3>
        <div class="pm-actions">${editable&&r.remaining>0?button('Assign directly','direct','',Boolean(eligible.length)):''}
        ${editable&&eligible.length&&r.remaining?button('Select eligible','select-eligible'):''}</div></div>
        ${!vendor&&r.people.length>5?'<input id="pmRosterSearch" type="search" aria-label="Filter roster" placeholder="Filter by name, vendor or decision…">':''}
        <div id="pmRoster">${rosterTable(editable)}</div>
        ${editable?'<div class="pm-actions" id="pmDecisions">'+decisionControls()+'</div>':''}</section>`;
    if(editable) setupRosterSelection();
    if(root.querySelector('[data-form=vendor-entry]')) setupEntry();
    $('pmRosterSearch')?.addEventListener('input',event=>{
      const term=event.target.value.trim().toLowerCase();
      for(const row of root.querySelectorAll('#pmRoster tbody tr')){
        row.hidden=!row.textContent.toLowerCase().includes(term);
        // Only visible proctors should be included when reviewing a bulk action.
        if(row.hidden){
          const box=row.querySelector('[name=pmRosterSelection]');
          if(box) box.checked=false;
        }
      }
      if(editable) syncRosterSelection();
    });
  }
  function setupRosterSelection(){
    const roster=$('pmRoster');
    if(!roster.querySelector('[name=pmRosterSelection]')) return;
    roster.querySelector('thead th').innerHTML=check('pmSelectAll','all',
      '<span class="pm-sr">Select all visible proctors</span>');
    syncRosterSelection();
  }
  function syncRosterSelection(){
    const all=root.querySelector('[name=pmSelectAll]');
    const boxes=[...root.querySelectorAll('#pmRoster tr:not([hidden]) [name=pmRosterSelection]')];
    selection=new Set(boxes.filter(box=>box.checked).map(box=>box.value));
    if(all){
      all.disabled=!boxes.length;
      all.checked=boxes.length>0&&selection.size===boxes.length;
      all.indeterminate=selection.size>0&&!all.checked;
    }
    $('pmDecisions').innerHTML=decisionControls();
  }
  function decisionControls(){
    const chosen=requirement.people.filter(p=>selection.has(p.person_id));
    if(!chosen.length) return '';
    const review=chosen.every(p=>['pending','standby'].includes(p.status));
    const unassign=chosen.every(p=>['assigned','review_required'].includes(p.status));
    const assignable=chosen.every(p=>canAssign(p));
    return `<strong>${chosen.length} selected</strong>
      ${assignable?button('Assign selected','assign','',false):''}
      ${review?button('Mark not assigned','not_assigned'):''}
      ${unassign?button('Unassign','unassign'):''}
      ${!review&&!unassign&&!assignable?'Select proctors with the same decision.':''}
      ${button('Clear selection','clear-selection')}`;
  }
  function canAssign(p){
    return requirement.remaining>0&&!p.withdrawn&&p.certified&&!p.conflict&&
      ['pending','standby','review_required','unassigned'].includes(p.status);
  }
  function bookingActions(p){
    if(context.vendor){
      if(requirement.past||requirement.state==='cancelled'||Date.parse(requirement.starts_at)<=Date.now()||
        !['assigned','pending','review_required','standby'].includes(p.status)) return '';
      return `<div class="pm-actions">${button('Replace','replace',p.person_id)}${button('Back out','withdraw',p.person_id)}</div>`;
    }
    const assigned=['assigned','review_required'].includes(p.status);
    const primary=canAssign(p)?button('Assign','assign-one',p.person_id,false):'';
    const extra=assigned?button('Unassign','unassign-one',p.person_id):
      ['pending','standby'].includes(p.status)?button('Mark not assigned','not-assigned-one',p.person_id):'';
    return `<div class="pm-actions">${primary}${extra}</div>`;
  }
  function rosterTable(editable) {
    const people=requirement.people;
    const mutable=editable||context.vendor&&!requirement.past&&requirement.state!=='cancelled'&&Date.parse(requirement.starts_at)>Date.now();
    if(!people.length&&!(context.vendor&&requirement.invitation?.available&&!requirement.past)) return empty(context.vendor?'No confirmed or nominated proctors yet.':'Vendor nominations will appear here. You can also assign directly.');
    const headers=[...(editable?['']:[]),'Proctor',...(context.vendor?[]:['Vendor']),'Status',...(mutable?['Actions']:[])];
    const rows=people.map(p=>[...(editable?[p.withdrawn?'':check('pmRosterSelection',p.person_id,`<span class="pm-sr">Select ${html(p.name)}</span>`,selection.has(p.person_id))]:[]),
        `<strong>${html(p.name)}</strong> <small>${html(p.reference)}</small>${context.vendor&&p.source==='talview_direct'?' <small>Talview booking</small>':''}${!context.vendor&&(!p.certified||p.conflict)?'<small class="error">'+(p.conflict?'Booking conflict':'Review certification')+'</small>':''}`,
        ...(context.vendor?[]:[html(p.vendor)+(p.source==='talview_direct'?' <small>Talview direct</small>':'')]),
        p.withdrawn?html(p.replacement?'Replaced by '+p.replacement:'Withdrew'):badge(p.status),...(mutable?[p.withdrawn?'':bookingActions(p)]:[])]);
    const entry=context.vendor&&requirement.invitation?.available&&!requirement.past?vendorEntry():'';
    return table(headers,rows,entry);
  }
  function vendorEntry(){
    return `<form class="pm-entry" data-form="vendor-entry">
      <div class="pm-entry-line"><div class="pm-lookup"><label class="pm-sr" for="pmFind">Search certified proctors</label>
        <input id="pmFind" type="search" placeholder="Search certified proctors…" autocomplete="off"></div>
        <button type="submit" id="pmNominate" disabled>Submit names</button>
        ${button('Download certified template','certified-csv')}${button('Upload CSV','upload')}</div>
      <div id="pmEligibleList" class="pm-suggestions"></div><div id="pmChosen" class="pm-actions"></div>
      <div class="pm-empty-response">${button('No proctors available','close-response')}
      <small>Close your response for the remaining ${requirement.invitation.remaining} places.</small></div></form>`;
  }
  async function eligibleRoster(r){
    const candidates=[];
    let batch;
    do {
      batch=await call('candidates',{id:r.id,offset:candidates.length});
      candidates.push(...batch);
    } while(batch.length===1000);
    return candidates;
  }
  function setupEntry(){
    const form=root.querySelector('[data-form=vendor-entry]');
    const input=$('pmFind'), results=$('pmEligibleList'), chosen=$('pmChosen');
    const r=requirement, picked=new Map();
    form.picked=picked;
    let all;
    function render(){
      chosen.innerHTML=[...picked.values()].map(p=>`<button type="button" class="secondary" data-drop="${p.id}" title="Remove ${html(p.name)}">${html(p.name)} ×</button>`).join('');
      $('pmNominate').disabled=!picked.size;
      $('pmNominate').textContent=picked.size?'Submit '+picked.size+' selected':'Submit names';
      const matches=all?.filter(p=>!picked.has(p.id)&&(p.name+' '+p.reference).toLowerCase().includes(input.value.trim().toLowerCase()));
      results.innerHTML=matches?matches.length?matches.map(p=>`<button type="button" class="secondary" data-add="${p.id}">${html(p.name)} <small>${html(p.reference)}</small></button>`).join(''):empty('No eligible matches.'):'Loading…';
      results.hidden=false;
    }
    input.addEventListener('focus',async()=>{
      render();
      try{
        all??=await eligibleRoster(r);
        if(form.isConnected&&document.activeElement===input) render();
      }catch(e){if(form.isConnected) results.textContent=errorMessage(e);}
    });
    input.addEventListener('input',render);
    form.addEventListener('click',e=>{
      const control=e.target.closest('[data-add],[data-drop]');
      if(!control) return;
      if(control.dataset.add){
        if(picked.size>=r.invitation.remaining) return toast('Your remaining quota is '+r.invitation.remaining);
        picked.set(control.dataset.add,all.find(p=>p.id===control.dataset.add));
      }else picked.delete(control.dataset.drop);
      input.value='';
      render();
      results.hidden=true;
    });
    form.addEventListener('focusout',e=>{if(!form.contains(e.relatedTarget)) results.hidden=true;});
    results.hidden=true;
  }
  async function bookingChange(id,replace) {
    const person=requirement.people.find(p=>p.person_id===id);
    const candidates=replace?await eligibleRoster(requirement):[];
    if(replace&&!candidates.length) throw Error('No available certified substitutes. Use Back out to release this booking.');
    showDialog(replace?'Replace proctor':'Back out',`<strong>${html(person.name)} · ${html(requirement.customer)}</strong>
      <p>${replace?'The current proctor will be released. Talview will review your replacement before confirming.':'This releases this proctor and records the shortfall for your organization.'}</p>
      ${replace?field('Certified replacement',`<select name="replacement" required>${option('','Choose replacement…')}${candidates.map(p=>option(p.id,p.name+' · '+p.reference)).join('')}</select>`):''}
      <input type="hidden" name="person_id" value="${html(id)}"><input type="hidden" name="updated" value="${html(person.updated)}">`,
      replace?'replace_booking':'withdraw_booking',replace?'Submit replacement':'Confirm backout');
  }
  function showDialog(title,body,formName,submit='Save') {
    if(!dialog.open) dialog.showModal();
    dialog.innerHTML=`<form data-form="${formName}"><div class="pm-heading"><h2 id="pmDialogTitle">${html(title)}</h2>
      <button type="button" class="secondary" data-pm="dismiss" aria-label="Close">Close</button></div>
      <p class="error pm-dialog-error" role="alert" hidden></p>${body}
      ${submit?`<div class="pm-actions"><button type="submit">${html(submit)}</button></div>`:''}</form>`;
    const first=dialog.querySelector('input:not([type=hidden]),select,textarea');
    (first||dialog.querySelector('button')).focus();
  }
  const sheetCustomers=()=>context.ms_customers||[];
  function slotRow(r={},duplicate=false){
    const zone=r.timezone||'Asia/Kolkata';
    const [date='',time='']=duplicate?[]:(r.local_start||localInput(r.starts_at,zone)).split('T');
    const names=sheetCustomers();
    const current=r.id&&!duplicate&&r.customer&&!names.includes(r.customer)?[r.customer]:[];
    return `<div class="pm-slot" data-slot>
      ${field('Date',`<input type="date" name="start_date" required value="${html(date)}">`)}
      ${field('Start time'+(zone==='Asia/Kolkata'?' (IST)':' ('+zone+')'),`<input type="time" name="start_time" required value="${html(time)}">`)}
      ${field('Customer name',`<select name="customer" required>${option('','Select customer…')}${[...current,...names].map(name=>option(name,name,name===r.customer)).join('')}</select>`)}
      ${field('Count',`<input type="number" name="required" min="1" max="10000" required value="${html(r.required??1)}">`)}
      ${field('Allocation',`<select name="mode"${r.state==='open'&&!duplicate?' disabled':''}>${option('shared','Shared',r.mode!=='fixed')}${option('fixed','Fixed',r.mode==='fixed')}</select>`)}
      ${!r.id||duplicate?'<button class="secondary pm-remove-row" type="button" data-pm="remove-slot" aria-label="Remove row" hidden>×</button>':''}
      </div>`;
  }
  function requirementForm(r={},duplicate=false,rows=[r]){
    const editing=r.id&&!duplicate;
    showDialog(duplicate?'Duplicate requirement':editing?'Edit requirement':'New requirement',`
      <div id="pmSlotRows">${rows.map(row=>slotRow(row,duplicate)).join('')}</div>
      ${!r.id?`<div class="pm-actions">${button('+ Add row','add-slot')}${button('Import CSV','import-slots')}${button('Download template','slot-template')}</div>`:''}
      <details class="pm-extra"><summary>Additional details</summary>
      <div class="row">${field('End time',`<input name="local_end" type="datetime-local" value="${duplicate?'':html(localInput(r.ends_at,r.timezone))}">`)}
      ${field('Response deadline',`<input name="local_deadline" type="datetime-local" value="${duplicate?'':html(localInput(r.deadline,r.timezone))}">`)}</div>
      ${field('Vendor instructions',`<textarea name="instructions" maxlength="5000">${html(r.instructions)}</textarea>`)}
      ${field('Internal notes',`<textarea name="notes" maxlength="5000">${html(r.notes)}</textarea>`)}</details>
      <input type="hidden" name="timezone" value="${html(r.timezone||'Asia/Kolkata')}">
      <input type="hidden" name="id" value="${editing?html(r.id):''}"><input type="hidden" name="revision" value="${r.revision||''}">
      <input type="hidden" name="copied_from" value="${duplicate?html(r.id):''}">`,
      'save-requirement',duplicate?'Save duplicate':'Save requirement');
    redrawSlotActions();
  }
  function redrawSlotActions(){
    const rows=dialog.querySelectorAll('[data-slot]');
    const extra=dialog.querySelector('.pm-extra');
    extra.hidden=rows.length>1;
    for(const input of extra.querySelectorAll('input,textarea')) input.disabled=extra.hidden;
    for(const remove of dialog.querySelectorAll('.pm-remove-row')) remove.hidden=rows.length===1;
    dialog.querySelector('button[type=submit]').textContent=rows.length>1?'Save '+rows.length+' drafts':
      dialog.querySelector('[name=copied_from]').value?'Save duplicate':'Save requirement';
  }
  function slotImport(){
    showDialog('Import requirements',`
      ${button('Download template','slot-template')}
      <p class="hint">Enter the date and start time in separate columns, e.g. 23 Dec 2027 and 01:00 PM IST. Use Fixed or Shared for allocation.</p>
      ${field('Requirements CSV','<input name="file" type="file" accept=".csv,text/csv" required>')}`,
      'read-slots','Review rows');
  }
  function readSlots(text){
    const [head,...rows]=parseProctorRows(text);
    const columns=head?.map(key=>key.toLowerCase())||[];
    if(!['start time','customer name','count','allocation'].every(key=>columns.includes(key)))
      throw new Error('Use the column headers in the requirements template.');
    if(!rows.length||rows.length>300) throw new Error('Import between 1 and 300 requirements at a time.');
    const customers=new Map(sheetCustomers().map(name=>[name.toLowerCase(),name]));
    return rows.map((row,i)=>{
      const get=key=>row[columns.indexOf(key)]||'';
      const customer=customers.get(get('customer name').toLowerCase());
      // Previously downloaded templates combined the date and time in Start time.
      const local_start=parseSlotStart(columns.includes('date')?get('date')+' '+get('start time'):get('start time'));
      const mode=get('allocation').toLowerCase(), required=get('count');
      if(!customer) throw new Error(`Row ${i+2} — choose an active MS Tracker customer.`);
      if(!local_start) throw new Error(`Row ${i+2} — check the date and start time, e.g. 23 Dec 2027 and 01:00 PM IST.`);
      if(!/^[1-9]\d{0,4}$/.test(required)||Number(required)>10000) throw new Error(`Row ${i+2} — enter a count from 1 to 10,000.`);
      if(!['fixed','shared'].includes(mode)) throw new Error(`Row ${i+2} — enter Fixed or Shared.`);
      return {customer,local_start,required,mode};
    });
  }
  async function saveSlots(form,args){
    const rows=[...form.querySelectorAll('[data-slot]')].map(row=>({
      local_start:row.querySelector('[name=start_date]').value+'T'+row.querySelector('[name=start_time]').value,
      customer:row.querySelector('[name=customer]').value,
      required:row.querySelector('[name=required]').value,
      mode:row.querySelector('[name=mode]').value,
    }));
    if(rows.length===1) {
      const {start_date,start_time,...details}=args;
      await change('save_requirement',{...details,...rows[0]},'Requirement saved');
      if(requirement?.state==='draft'&&!requirement.past) publishForm();
      return;
    }
    const result=await call('quick_requirements',{rows});
    dialog.close();
    toast(`${result.length} drafts saved`);
    await changeTab('requirements');
    publishBatch(result.map((r,i)=>({...r,...rows[i],required:Number(rows[i].required),
      starts_at:new Date(rows[i].local_start+'+05:30').toISOString(),timezone:'Asia/Kolkata'})));
  }
  function showPublishPage(title,body,formName,submit) {
    if(dialog.open) dialog.close();
    ++generation;
    root.innerHTML=`<section class="panel pm-panel pm-publish-review"><form data-form="${formName}">
      <div class="pm-heading"><h2>${html(title)}</h2>${button(formName==='publish'?'Keep as draft':'Keep as drafts','review-cancel')}</div>
      <p class="hint">One email per selected vendor combines the requirements published together.</p>
      ${body}<div class="pm-actions"><button type="submit">${html(submit)}</button></div></form></section>`;
    root.querySelector('h2').scrollIntoView({block:'start'});
  }
  function publishBatch(rows) {
    const vendors=context.vendors.filter(v=>v.active);
    showPublishPage('Review & publish',`
      <h3>Vendors</h3>${button('Select external vendors','all-vendors')}${button('Clear selection','clear-vendors')}
      <div class="pm-checklist">${vendors.map(v=>check('vendor',v.id,html(v.name),!v.internal)).join('')}</div>
      ${rows.map(r=>`<section class="pm-batch-review" data-review-slot="${html(r.id)}">
        <div class="pm-heading"><div><strong>${html(r.reference)} · ${html(r.customer)}</strong>
          <p class="hint">${html(dateTime(r.starts_at,r.timezone))} IST · ${r.required} proctors · ${html(r.mode)}</p></div>
          ${r.mode==='fixed'?button('Split evenly','batch-split',r.id):''}</div>
        ${r.mode==='fixed'?`<div class="pm-batch-quotas">${vendors.map(v=>field(v.name,
          `<input type="number" min="0" max="10000" name="quota-${html(r.id)}-${html(v.id)}"
            data-batch-vendor="${html(v.id)}" aria-label="${html(r.reference+' '+v.name+' quota')}" value="0">`)).join('')}</div>
          <p class="hint">Quotas must total ${r.required}. A zero quota skips that vendor for this requirement.</p>`:
          `<p>Each selected vendor receives the request for ${r.required} proctors.</p>`}
      </section>`).join('')}`,'publish-batch','Publish '+rows.length+' requirements');
    const form=root.querySelector('form');
    form.reviewRows=rows;
    syncBatchVendors(form);
  }
  function syncBatchVendors(form) {
    const selected=new Set([...form.querySelectorAll('[name=vendor]:checked')].map(x=>x.value));
    for(const input of form.querySelectorAll('[data-batch-vendor]')){
      input.disabled=!selected.has(input.dataset.batchVendor);
      input.closest('label').hidden=input.disabled;
    }
  }
  function publishSelectedDrafts() {
    const rows=[...draftSelection.values()];
    if(!rows.length) throw Error('Choose drafts to publish.');
    if(rows.length>300) throw Error('Select up to 300 drafts per batch.');
    publishBatch(rows);
  }
  function publishForm(reallocate=false,r=requirement) {
    const fixed=r.mode==='fixed';
    const invited=new Map(r.vendors.map(v=>[v.vendor_id,v]));
    const options=context.vendors.filter(v=>reallocate?invited.has(v.id):v.active);
    const display=reallocate?showDialog:showPublishPage;
    display(reallocate?'Reallocate fixed quotas':'Review & publish',`
      ${slotTitle(r)}<p>${r.required} required · ${fixed?'Fixed':'Shared'}</p>
      <input type="hidden" name="id" value="${html(r.id)}"><input type="hidden" name="revision" value="${html(r.revision)}">
      <p class="hint">${fixed?'The vendor quotas must add up to the target.':'Each selected vendor can nominate up to the full target.'}</p>
      ${reallocate?field('New target',`<input type="number" min="1" max="10000" name="required" value="${r.required}" required>`):''}
      ${reallocate?'':button('Select external vendors','all-vendors')+button('Clear selection','clear-vendors')}
      ${fixed?button('Split evenly','split-seats'):''}
      <div class="pm-checklist">${options.map(v=>{
        const recipients=v.contacts.filter(c=>c.notify).map(c=>c.email);
        return `<div class="pm-vendor-row">${check('vendor',v.id,`<strong>${html(v.name)}</strong>`,
          reallocate||(!invited.size&&!v.internal)||invited.has(v.id))}
          ${fixed?`<input name="quota-${v.id}" aria-label="${html(v.name)} quota" type="number" min="1" max="10000" value="${invited.get(v.id)?.quota||''}">`:
          `<span>${r.required} seats</span>`}
          <small>${html(v.internal?'Internal':recipients.join(', ')||(context.manage?'No notification contacts':'Contacts managed in vendor settings'))}</small></div>`;
      }).join('')}</div>`,reallocate?'reallocate':'publish',reallocate?'Save quotas':'Publish requirement');
  }
  async function picker() {
    const picked=new Map();
    showDialog('Assign directly',`
      <p class="hint">Each vendor will see its own confirmed bookings in WorkLog.</p>
      ${search('candidateSearch')}<div class="pm-actions">${button('Select all results','pick-all')}${button('Clear selection','pick-clear')}
        <strong id="pmPickerCount">0 selected</strong></div><div id="pmCandidates" class="pm-checklist"></div>
      `, 'pick', 'Preview assignment');
    const form=dialog.querySelector('form');
    let request=0,timer;
    const control=form.elements.candidateSearch;
    const update=async()=>{
      const sequence=++request;
      try {
        const people=[];
        let page;
        do {
          page=await call('candidates',{id:requirement.id,search:control.value,offset:people.length});
          people.push(...page);
        } while(page.length===1000&&sequence===request&&form.isConnected);
        if(sequence!==request||!form.isConnected) return;
        currentCandidates=people;
        paint();
      } catch(e) {if(form.isConnected) showError(e);}
    };
    function paint() {
      form.querySelector('#pmCandidates').innerHTML=currentCandidates.length?currentCandidates.map(p=>
        check('candidate',p.id,`<strong>${html(p.name)}</strong> <small>${html([p.reference,p.vendor,p.email].filter(Boolean).join(' · '))}</small>`,picked.has(p.id))).join(''):
        empty('No eligible matches.');
      form.querySelector('#pmPickerCount').textContent=`${picked.size} selected`;
    }
    form.picked=picked;
    form.paint=paint;
    currentCandidates=[];
    control.addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(update,250);});
    form.addEventListener('change',event=>{
      if(event.target.name!=='candidate') return;
      const id=event.target.value;
      if(event.target.checked) picked.set(id,currentCandidates.find(p=>p.id===id));
      else picked.delete(id);
      form.querySelector('#pmPickerCount').textContent=`${picked.size} selected`;
    });
    await update();
  }
  function reviewSelection(action,people) {
    if(!people.length) throw new Error('Select at least one proctor.');
    if(people.length>1000) throw new Error('Review batches of up to 1,000 proctors.');
    const room=action==='nominate'?requirement.invitation?.remaining:requirement.remaining;
    if(['nominate','assign','direct_assign'].includes(action)&&people.length>room)
      throw new Error(`Remove ${people.length-room} proctors to stay within ${action==='nominate'?'your quota':'the target'}.`);
    const label={nominate:'Submit nominations',assign:'Confirm assignment',direct_assign:'Confirm direct assignment',
      not_assigned:'Mark not assigned',unassign:'Confirm unassignment'}[action];
    showDialog(label,`<p>${people.length} selected for ${html(requirement.reference)} · ${html(requirement.customer)}</p>
      ${action==='direct_assign'?'<p class="hint">Each vendor will see only its own confirmed proctors.</p>':''}
      <ul class="pm-confirm-list">${people.map(p=>`<li>${html(p.name)} ${p.vendor?`<small>${html(p.vendor)}</small>`:''}</li>`).join('')}</ul>
      `, 'commit-decision',label);
    dialog.querySelector('form').decision={action,people,revision:requirement.revision};
  }
  async function certifiedTemplate(){
    const r=requirement;
    const people=await eligibleRoster(r);
    if(!people.length) throw Error('No eligible certified proctors for this requirement.');
    download(r.reference+'-certified.csv',[['Proctor ID','Proctor name'],...people.map(p=>[p.id,p.name])]);
  }
  function uploadForm(){
    showDialog('Upload certified proctors',`<p>Keep the header and only the rows you want to nominate. Leave the IDs intact.</p>
      ${button('Download certified template','certified-csv')}
      ${field('Nomination CSV','<input name="file" type="file" accept=".csv,text/csv" required>')}`, 'preview-upload','Review nominations');
  }
  async function previewUpload(file){
    const [headers,...rows]=parseProctorRows(await file.text());
    const index=headers?.findIndex(h=>h.toLowerCase()==='proctor id');
    if(!(index>=0)||!rows.length) throw Error('Use the certified template and keep at least one proctor.');
    const eligible=new Map((await eligibleRoster(requirement)).map(p=>[p.id,p]));
    const seen=new Set();
    const people=rows.map((row,i)=>{
      const id=row[index]?.toLowerCase();
      if(!eligible.has(id)) throw Error('Row '+(i+2)+' is unavailable. Download a fresh certified template.');
      if(seen.has(id)) throw Error('Duplicate proctor on row '+(i+2));
      seen.add(id);
      return eligible.get(id);
    });
    reviewSelection('nominate',people);
  }
  function renderVendors() {
    root.innerHTML=`<section class="panel pm-panel"><div class="pm-heading"><h2>Vendor settings</h2>${button('Add vendor','edit-vendor','',false)}</div>
      ${table(['Vendor','Code','Status','Notification contacts','Actions'],context.vendors.map(v=>[html(v.name),html(v.code),
        v.active?'Active':'Inactive',html(v.contacts.map(c=>c.name+(c.notify?'':' (email off)')).join(', ')||'None'),button('Edit','edit-vendor',v.id)]))}
      </section><section class="panel pm-panel"><h3>Vendor accounts</h3>
      <p class="hint">Choose the organization and email preference when creating or editing a Vendor in Users.</p>
      ${context.accounts.length?table(['Account','Vendor','Actions'],context.accounts.map(a=>[html(a.name),
        html(context.vendors.find(v=>v.id===a.vendor_id)?.name||'Unlinked'),button('Link vendor','link',a.id)])):empty('No Vendor accounts.')}</section>`;
  }
  function vendorForm(id) {
    const v=context.vendors.find(row=>row.id===id)||{active:true,contacts:[]};
    showDialog(v.id?'Edit vendor':'Add vendor',`<input type="hidden" name="id" value="${html(v.id)}">
      <div class="row">${field('Vendor name',`<input name="name" value="${html(v.name)}" required maxlength="120">`)}
        ${field('Vendor code',`<input name="code" value="${html(v.code)}" required maxlength="24">`)}</div>
      ${check('active','true','Active',v.active)}
      <h3>Points of contact</h3><div id="pmContacts">${v.contacts.map(contactFields).join('')}</div>
      ${button('Add contact','add-contact')}${button('Enable all emails','all-contacts')}${button('Disable all emails','no-contacts')}`, 'save-vendor');
  }
  function contactFields(c={}) {
    return `<fieldset class="pm-contact"><legend>Contact</legend><div class="row">
      ${field('Name',`<input name="contactName" value="${html(c.name)}" required>`)}
      ${field('Email',`<input name="contactEmail" type="email" value="${html(c.email)}" required>`)}
      ${field('Phone',`<input name="contactPhone" type="tel" value="${html(c.phone)}">`)}
      ${field('Contact role',`<select name="contactRole">${option('primary','Primary',c.role==='primary')}${option('backup','Backup',c.role==='backup')}</select>`)}
      </div><div class="pm-actions">${check('notify','true','Receive email notifications',c.notify!==false)}
      ${button('Remove contact','remove-contact')}</div></fieldset>`;
  }
  async function proctorEmailForm(id){
    const cycle=generation;
    const person=await call('proctor_email',{id});
    if(!active()||tab!=='directory'||cycle!==generation||dialog.open) return;
    showDialog(person.placeholder?'Add proctor email':'Edit proctor email',`
      <p><strong>${html(person.name)}</strong> · ${html(person.id.slice(0,8).toUpperCase())}</p>
      ${person.placeholder?'<p class="hint">Replace the dummy address with the proctor’s work email.</p>':''}
      ${field('Proctor email',`<input type="email" name="email" autocomplete="off" required maxlength="254" value="${person.placeholder?'':html(person.email)}">`)}
      `, 'update-email','Save email');
    dialog.querySelector('form').emailRecord=person;
  }
  function personForm(id) {
    const p=list.find(row=>row.id===id)||{active:true,certifications:[]};
    const parts=new Map(context.customers.map(c=>[c.toLowerCase()==='gmac'?'gmat':c.toLowerCase(),c]));
    for(const name of p.certifications) if(!parts.has(name)) parts.set(name,name);
    showDialog(p.id?'Edit proctor':'Add proctor',`<input type="hidden" name="id" value="${html(p.id)}">
      ${field('Full name',`<input name="name" value="${html(p.name)}" required>`)}
      ${field('Email',`<input name="email" type="email" value="${html(p.email)}" required>`)}
      ${field('Vendor',`<select name="vendor_id" required>${vendorOptions(p.vendor_id,'Choose a vendor')}</select>`)}
      ${check('active','true','Active',p.active)}
      <h3>Customer certifications</h3><div class="pm-checklist">${[...parts].map(([key,name])=>check(
        'certifications',key,html(key==='gmat'?'GMAT / GMAC':name),p.certifications.includes(key))).join('')}</div>`, 'save-person');
  }
  function importForm() {
    directoryPreview=null;
    showDialog('Import proctor directory',`<p class="hint">CSV columns are Name, Email, Vendor, Active and Certifications.
      Replace the sample row. Use a vendor name or code and separate certifications with a pipe (|).</p>
      ${button('Download directory template','directory-template')}
      ${field('Directory CSV','<input name="file" type="file" accept=".csv,text/csv" required>')}`, 'preview-directory','Dry run');
  }
  async function previewDirectory(file) {
    const [head,...rows]=parseProctorRows(await file.text());
    const columns=head?.map(col=>col.toLowerCase());
    if(!rows.length||!['name','email','vendor'].every(col=>columns.includes(col)))
      throw new Error('Include Name, Email and Vendor headers and at least one proctor.');
    const parsed=rows.map((row,index)=>{
      const read=key=>row[columns.indexOf(key)]||'';
      const key=read('vendor').toLowerCase();
      const vendor=context.vendors.find(v=>v.name.toLowerCase()===key||v.code.toLowerCase()===key);
      if(!vendor) throw new Error(`Row ${index+2} has an unknown vendor.`);
      if(read('email').toLowerCase()==='replace-me@example.test') throw Error('Replace the template example with the proctor’s details before import.');
      const active=read('active').toLowerCase();
      if(active&&!['yes','no','true','false','active','inactive'].includes(active)) throw new Error(`Row ${index+2} has an invalid Active value.`);
      return {name:read('name'),email:read('email'),vendor_id:vendor.id,
        active:!['no','false','inactive'].includes(active),certifications:read('certifications').split('|').map(s=>s.trim()).filter(Boolean)};
    });
    const results=await call('import_people',{dry_run:true,rows:parsed});
    directoryPreview=parsed;
    showDialog('Review directory import',`<p>${results.length} validated proctors</p>
      ${table(['Proctor','Email','Change'],results.map((row,index)=>[html(parsed[index].name),html(row.email),html(row.status)]))}`,
      'commit-directory','Import directory');
  }
  const csv = value => {
    let clean=String(value??'');
    if(/^[\s]*[=+@-]/.test(clean)) clean="'"+clean;
    return '"'+clean.replaceAll('"','""')+'"';
  };
  function download(name,rows) {
    const url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(row=>row.map(csv).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8;'}));
    const link=document.createElement('a');
    link.href=url;link.download=name;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  async function exportHistory() {
    let start=0, rows=[], page;
    do {
      page=await call('list',{...filters,history:true,offset:start});
      rows.push(...page);
      start+=page.length;
    } while(page.length===50);
    const headers=['Requirement','Customer','Local start','Time zone','Status'];
    download('worklog-proctor-history.csv',[
      context.vendor?[...headers,'Requested','Submitted','Remaining']:[...headers,'Target','Nominations','Assigned','Remaining','Reported shortfall','Review required'],
      ...rows.map(r=>[r.reference,r.customer,dateTime(r.starts_at,r.timezone),r.timezone,
        ...(context.vendor?[vendorStatus(r),r.invitation?.quota,r.invitation?.submitted,r.invitation?.remaining]:
          [internalStatus(r),r.required,r.nominations,r.assigned,r.remaining,r.shortage,r.review])])]);
  }
  async function exportDirectory() {
    const criteria={...filters},vendor=context.vendor;
    const rows=[];
    let page;
    do {
      page=await call('directory',{...criteria,offset:rows.length});
      rows.push(...page);
    } while(page.length===50);
    download('worklog-proctor-directory.csv',[
      ['Proctor ID','Name',...(vendor?[]:['Email']),'Vendor','Certifications','Status','Email status'],
      ...rows.map(p=>[p.reference,p.name,...(vendor?[]:[p.email]),p.vendor,
        p.certifications.map(c=>c==='gmat'?'GMAT / GMAC':c).join(' | '),
        p.active?'Active':'Inactive',p.placeholder?'Needs email':'Email on file']),
    ]);
  }

  function showError(e) {
    const message=errorMessage(e);
    const dialogError=dialog.open&&dialog.querySelector('.pm-dialog-error');
    if(dialogError) {dialogError.textContent=message;dialogError.hidden=false;}
    else error(message);
  }
  async function change(action,args={},message='Saved') {
    const payload={id:requirement?.id,revision:requirement?.revision,...args};
    const published=action==='publish'?await publishRequirements(action,payload):null;
    const result=published?published.saved:await call(action,payload);
    if(published) message=publicationNotice(message,published.mail);
    if(dialog.open) dialog.close();
    error();
    selection.clear();
    toast(message);
    if(requirement||action==='save_requirement') await openDetail(result.id||requirement.id,true);
    else {context=await call('context');await loadList();}
  }
  function confirm(action,label,description,value='') {
    showDialog(label,`<p>${html(description)}</p><input type="hidden" name="operation" value="${html(action)}">
      <input type="hidden" name="value" value="${html(value)}">`, 'confirm',label);
  }
  async function clicked(event) {
    let control=event.target.closest('[data-pm]');
    if(!control && !event.target.closest('button, label, input, a') && !window.getSelection()?.toString()){
      control=event.target.closest('#pmListResults tbody tr')?.querySelector('[data-pm=detail]');
    }
    if(!control) return;
    const {pm:command,value}=control.dataset;
    if(command==='dismiss') {dialog.close();return;}
    if(busy) return;
    error();
    try {
      if(command==='progress') showProgress(list.find(r=>r.id===value));
      else if(command==='monthly') monthlyReport();
      else if(command==='summary-csv'||command==='assignments-csv'){
        const report=$('pmReport').report;
        const type=command.split('-')[0];
        download('worklog-'+report.month+'-'+type+'.csv',report[type]);
      }
      else if(command==='replace'||command==='withdraw') await bookingChange(value,command==='replace');
      else if(['assign-one','not-assigned-one','unassign-one'].includes(command)){
        const action={'assign-one':'assign','not-assigned-one':'not_assigned','unassign-one':'unassign'}[command];
        const p=requirement.people.find(p=>p.person_id===value);
        reviewSelection(action,[{...p,id:value}]);
      }
      else if(command==='tab') await changeTab(value);
      else if(command==='review-cancel'){
        if(requirement) await openDetail(requirement.id,true);
        else await loadList();
      }
      else if(command==='review-slot'){
        dialog.close();
        await openDetail(value);
        if(requirement?.state==='draft'&&!requirement.past) publishForm();
      }
      else if(command==='detail') await openDetail(value);
      else if(command==='clear-filters'){
        filters={};
        offset=0;
        draftSelection.clear();
        await loadList();
      }
      else if(command==='directory-export'){
        control.disabled=true;
        try {await exportDirectory();}
        finally {control.disabled=false;}
      }
      else if(command==='page') {offset=Math.max(0,offset+Number(value)*50);await loadList();}
      else if(command==='draft-page'||command==='draft-clear'){
        if(command==='draft-clear') draftSelection.clear();
        else for(const row of list) if(row.state==='draft') draftSelection.set(row.id,row);
        $('pmListResults').innerHTML=listResults();
      } else if(command==='draft-review') publishSelectedDrafts();
      else if(command==='split-seats'){
        const form=control.closest('form');
        const selected=[...form.querySelectorAll('[name=vendor]:checked')];
        const target=Number(form.querySelector('[name=required]')?.value||requirement.required);
        if(!selected.length||selected.length>target) throw Error('Choose between one and '+target+' vendors.');
        selected.forEach((box,i)=>form.querySelector('[name=quota-'+box.value+']').value=Math.floor(target/selected.length)+Number(i<target%selected.length));
      }
      else if(command==='batch-split'){
        const form=control.closest('form'),row=form.reviewRows.find(r=>r.id===value);
        const selected=[...form.querySelectorAll('[name=vendor]:checked')];
        if(!selected.length) throw Error('Choose a vendor first.');
        selected.forEach((box,i)=>form.elements['quota-'+row.id+'-'+box.value].value=
          Math.floor(row.required/selected.length)+Number(i<row.required%selected.length));
      }
      else if(command==='new'||command==='import-slots'&&!dialog.open){
        const cycle=generation;
        context=await call('context');
        if(!active()||cycle!==generation||dialog.open) return;
        if(command==='new') requirementForm();
        else slotImport();
      }
      else if(command==='add-slot'){
        const rows=$('pmSlotRows');
        if(rows.children.length>=300) throw Error('Save this batch before adding more rows.');
        const last=rows.lastElementChild;
        rows.insertAdjacentHTML('beforeend',slotRow({local_start:last.querySelector('[name=start_date]').value,
          customer:last.querySelector('[name=customer]').value,
          mode:last.querySelector('[name=mode]').value,required:last.querySelector('[name=required]').value}));
        redrawSlotActions();
        rows.lastElementChild.querySelector(last.querySelector('[name=start_date]').value?'[name=start_time]':'[name=start_date]').focus();
      } else if(command==='remove-slot'){
        if($('pmSlotRows').children.length>1) control.closest('[data-slot]').remove();
        redrawSlotActions();
      } else if(command==='import-slots'){
        if(dialog.open&&[...dialog.querySelectorAll('[name=start_date],[name=start_time],[name=customer]')].some(x=>x.value)
          &&!window.confirm('Replace the current unsaved rows with a CSV import?')) return;
        slotImport();
      } else if(command==='slot-template'){
        download('worklog-requirements.csv',[['Date','Start time','Customer name','Count','Allocation'],
          [localInput(Date.now()+86400000,'Asia/Kolkata').slice(0,10),'01:00 PM',sheetCustomers()[0]||'',1,'Shared']]);
      } else if(command==='directory-template'){
        download('worklog-proctors.csv',[['Name','Email','Vendor','Active','Certifications'],
          ['Example Proctor','replace-me@example.test',context.vendors.find(v=>v.active&&!v.internal)?.code||'','Yes',sheetCustomers().slice(0,2).join('|')]]);
      } else if(command==='certified-csv') await certifiedTemplate();
      else if(command==='all-vendors'||command==='clear-vendors'){
        const ids=new Set(context.vendors.filter(v=>!v.internal&&v.active).map(v=>v.id));
        const form=control.closest('form');
        for(const box of form.querySelectorAll('[name=vendor]')) box.checked=command==='all-vendors'&&ids.has(box.value);
        if(form.reviewRows) syncBatchVendors(form);
      }
      else if(command==='edit') requirementForm(requirement);
      else if(command==='duplicate') requirementForm(requirement,true);
      else if(command==='publish') publishForm();
      else if(command==='reallocate') publishForm(true,await call('detail',{id:value}));
      else if(command==='direct') await picker();
      else if(command==='pick-all'||command==='pick-clear') {
        const form=dialog.querySelector('form');
        if(command==='pick-all') for(const p of currentCandidates) form.picked.set(p.id,p);
        else form.picked.clear();
        form.paint();
      } else if(command==='select-eligible'||command==='clear-selection') {
        const eligible=new Set(requirement.people.filter(p=>canAssign(p)&&p.status!=='unassigned').map(p=>p.person_id));
        for(const box of root.querySelectorAll('#pmRoster [name=pmRosterSelection]')){
          box.checked=command==='select-eligible'&&!box.closest('tr').hidden&&eligible.has(box.value);
        }
        syncRosterSelection();
      } else if(['assign','not_assigned','unassign'].includes(command)) {
        reviewSelection(command,requirement.people.filter(p=>selection.has(p.person_id)).map(p=>({...p,id:p.person_id})));
      } else if(command==='close-response') {
        confirm('close_response','Close my response',
          `Record no availability for your remaining ${requirement.invitation.remaining} places on ${requirement.reference}?`);
      } else if(command==='reopen') {
        const slot=dialog.querySelector('form').requirementRecord;
        confirm('reopen','Reopen vendor response','Allow this vendor to respond again for '+slot.reference+'?',value);
        dialog.querySelector('form').requirementRecord=slot;
      } else if(command==='cancel') {
        confirm('cancel','Cancel requirement',`Cancel ${requirement.reference} and release its bookings?`);
      } else if(command==='upload') uploadForm();
      else if(command==='edit-vendor') vendorForm(value);
      else if(command==='all-contacts'||command==='no-contacts'){
        for(const box of dialog.querySelectorAll('[name=notify]')) box.checked=command==='all-contacts';
      }
      else if(command==='add-contact') dialog.querySelector('#pmContacts').insertAdjacentHTML('beforeend',contactFields());
      else if(command==='remove-contact') control.closest('fieldset').remove();
      else if(command==='edit-email'&&context.vendor) await proctorEmailForm(value);
      else if(command==='edit-person') personForm(value);
      else if(command==='import-directory') importForm();
      else if(command==='link') {
        const account=context.accounts.find(a=>a.id===value);
        const vendor=context.vendors.find(v=>v.id===account.vendor_id);
        const opted=vendor?.contacts.some(c=>account.email&&c.email.toLowerCase()===account.email.toLowerCase()&&c.notify);

        showDialog('Link vendor account',`<p>${html(account.name)}</p><input type="hidden" name="user_id" value="${html(value)}">
          ${field('Organization',`<select name="vendor_id">${vendorOptions(account.vendor_id,'Unlinked',true)}</select>`)}
          ${check('notify','true','Send vendor communications to the account email',opted)}`, 'link-vendor');
        dialog.querySelector('[name=vendor_id]').onchange=()=>dialog.querySelector('[name=notify]').checked=false;
      } else if(command==='export') await exportHistory();
      else if(command==='roster-export') download(`${requirement.reference}-roster.csv`,[['Proctor','Reference','Vendor','Decision','Source'],
        ...requirement.people.map(p=>[p.name,p.reference,p.vendor,p.withdrawn?(p.replacement?'Replaced by '+p.replacement:'Withdrew'):states[p.status]||p.status,p.source==='talview_direct'?'Talview direct':'Vendor nomination'])]);
      else if(command==='audit') {
        const rows=await call('audit',{id:requirement.id});
        showDialog('Activity history',rows.length?table(['When','Changed by','Action'],
          rows.map(a=>[html(dateTime(a.at,requirement.timezone)),html(a.actor_name||'Former user'),html(a.action.replaceAll('_',' '))])):empty('No activity yet.'),'none','');
      } else if(command==='outbox') {
        currentOutbox=await call('outbox',{id:requirement.id});
        showDialog('Email queue',currentOutbox.length?table(['Vendor','Recipient','Subject','Status','Actions'],currentOutbox.map(q=>[
          html(q.vendor),html(q.recipient||'Missing contact'),html(q.subject),html(q.state==='sent'?'Accepted by Mailgun':q.state.replaceAll('_',' ')),
          button('Preview','email-preview',q.id)+(q.state==='failed'&&q.event_key==='publish'&&context.manage?button('Retry','retry-email',q.id):'')])):empty('No queued emails.'),'none','');
      } else if(command==='email-preview') {
        const message=currentOutbox.find(item=>String(item.id)===value);
        showDialog('Email preview',`<strong>${html(message.subject)}</strong>
          <p class="pm-notes">${html(message.body.replace('{{WORKLOG_URL}}',location.origin))}</p>
          ${button('Back to email queue','outbox')}`,'none','');
      } else if(command==='retry-email') await change('retry_email',{message_id:value},'Email queued');
    } catch(e) {showError(e);}
  }
  async function submitted(event) {
    const form=event.target.closest('form[data-form]');
    if(!form) return;
    event.preventDefault();
    if(busy) return;
    busy=true;
    const submit=event.submitter;
    if(submit) submit.disabled=true;
    const fields=new FormData(form), args=Object.fromEntries(fields);
    try {
      switch(form.dataset.form) {
        case 'list': draftSelection.clear();filters=args;offset=0;await loadList();break;
        case 'utilization': await utilization(args);break;
        case 'vendor-entry': reviewSelection('nominate',[...form.picked.values()]);break;
        case 'withdraw_booking':
        case 'replace_booking': await change(form.dataset.form,args,form.dataset.form==='replace_booking'?'Replacement submitted for approval':'Booking released');break;
        case 'read-slots': requirementForm({},false,readSlots(await form.elements.file.files[0].text()));break;
        case 'save-requirement': await saveSlots(form,args);break;
        case 'publish-batch': {
          const chosen=fields.getAll('vendor');
          if(!chosen.length) throw Error('Choose at least one vendor.');
          const rows=form.reviewRows.map(r=>({id:r.id,revision:r.revision,
            vendors:chosen.map(id=>({id,quota:r.mode==='fixed'?Number(fields.get('quota-'+r.id+'-'+id)):null}))
              .filter(v=>r.mode!=='fixed'||v.quota>0)}));
          const {mail}=await publishRequirements('publish_batch',{rows});
          error();
          toast(publicationNotice(rows.length+' requirements published',mail));
          draftSelection.clear();
          await loadList();
          break;
        }
        case 'publish':
        case 'reallocate': {
          const vendors=fields.getAll('vendor').map(id=>({id,quota:Number(fields.get('quota-'+id))||null}));
          await change(form.dataset.form,{id:args.id,revision:args.revision,vendors,required:args.required},form.dataset.form==='publish'?'Requirement published':'Quotas updated');
          break;
        }
        case 'pick': reviewSelection('direct_assign',[...form.picked.values()]);break;
        case 'commit-decision': {
          const {action,people,revision}=form.decision;
          const ids=people.map(p=>p.id);
          await change(action==='nominate'?'nominate':'decision',{ids,decision:action,revision},
            action==='direct_assign'?'Direct assignment saved':action==='nominate'?'Nominations submitted':'Decisions saved');
          break;
        }
        case 'confirm': {
          const slot=form.requirementRecord||requirement;
          await change(args.operation,{id:slot.id,revision:slot.revision,vendor_id:args.value});
          break;
        }
        case 'preview-upload': await previewUpload(form.elements.file.files[0]);break;

        case 'update-email': {
          const person=form.emailRecord;
          await call('update_proctor_email',{id:person.id,previous_email:person.email,email:args.email.trim()});
          dialog.close();
          toast('Proctor email updated');
          await loadList();
          if(!list.length&&offset){offset=Math.max(0,offset-50);await loadList();}
          break;
        }
        case 'save-person': await change('save_person',{...args,active:fields.has('active'),certifications:fields.getAll('certifications')});break;
        case 'link-vendor': await change('link_vendor',{...args,notify:fields.has('notify')});break;
        case 'save-vendor': await change('save_vendor',{...args,active:fields.has('active'),original_contacts:context.vendors.find(v=>v.id===args.id)?.contacts,
          contacts:[...form.querySelectorAll('.pm-contact')].map(row=>({
            name:row.querySelector('[name=contactName]').value,email:row.querySelector('[name=contactEmail]').value,
            phone:row.querySelector('[name=contactPhone]').value,role:row.querySelector('[name=contactRole]').value,
            notify:row.querySelector('[name=notify]').checked,
          }))});break;
        case 'preview-directory': await previewDirectory(form.elements.file.files[0]);break;
        case 'commit-directory': await change('import_people',{rows:directoryPreview},'Directory imported');break;
      }
    } catch(e) {showError(e);}
    finally {busy=false;if(submit) submit.disabled=false;}
  }
  async function refresh() {
    if(!active()||!context||busy||dialog.open||root.querySelector('.pm-publish-review')||document.hidden||Date.now()-lastChecked<8000) return;
    lastChecked=Date.now();
    try {
      if(requirement) {
        const old=requirement,cycle=generation;
        const current=await call('detail',{id:old.id});
        if(cycle!==generation||!active()||dialog.open||busy||requirement!==old) return;
        if(JSON.stringify(current)===JSON.stringify(old)) return;
        if(root.querySelector('[data-form=vendor-entry]')?.picked.size) {
          error('This requirement changed. Review your selection before submitting.');
          return;
        }
        if(root.contains(document.activeElement)&&document.activeElement.matches('input:not([type=checkbox]),select,textarea')) {
          error('This requirement changed. Reopen it to review the updated assignments.');
        } else {
          requirement=current;
          renderDetail();
          if(selection.size) error('This requirement changed. Review the updated data and your selection before saving.');
        }
      } else if(tab==='requirements'||tab==='history') await loadList(true);
    } catch(e) {if(active()) error(errorMessage(e));}
  }
  root.addEventListener('change',event=>{
    if(event.target.name==='vendor'&&event.target.closest('[data-form=publish-batch]')){
      syncBatchVendors(event.target.closest('form'));
      return;
    }
    if(event.target.name==='draftChoice'){
      const id=event.target.value;
      if(event.target.checked) draftSelection.set(id,list.find(r=>r.id===id));
      else draftSelection.delete(id);
      root.querySelector('[data-pm=draft-review]').textContent='Review & publish ('+draftSelection.size+')';
      return;
    }
    if(event.target.name==='pmSelectAll'){
      for(const box of root.querySelectorAll('#pmRoster tr:not([hidden]) [name=pmRosterSelection]')){
        box.checked=event.target.checked;
      }
    } else if(event.target.name!=='pmRosterSelection') return;
    syncRosterSelection();
  });
  for(const target of [root,nav,dialog]) target.addEventListener('click',clicked);
  for(const target of [root,dialog]) target.addEventListener('submit',submitted);
  $('proctorManagementNav').addEventListener('click',()=>open(false));
  window.addEventListener('focus',refresh);
  setInterval(refresh,20000);
  const api={open,hide,onBootstrap:()=>{$('proctorManagementNav').hidden=!allowed();}};
  window.WorkLogProctors=api;
  return api;
}
