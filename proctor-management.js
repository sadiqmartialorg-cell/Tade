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
const table = (headers, rows) => `<div class="pm-table"><table><thead><tr>${headers.map(h=>`<th scope="col">${html(h)}</th>`).join('')}</tr></thead><tbody>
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
  let currentCandidates=[], currentOutbox=[], pendingPreview=null, directoryPreview=null, generation=0, busy=false, lastChecked=0;
  const draftSelection=new Map();
  let peopleFilters={search:'',vendor_id:'',status:'',certified:''};
  const allowed=()=>getModules().some(module=>module.key==='proctor_management');
  const active=()=>$('proctorManagement').classList.contains('active');
  async function call(action,args={}) {
    const {data,error}=await supabase.rpc('proctor_management_api',{p_action:action,p_args:args});
    if (error) throw error;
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
    if(silent&&draftSelection.size) return;
    const cycle=++generation;
    const rows=await call(tab==='directory'?'directory':'list',{...filters,offset,history:tab==='history'});
    if(cycle!==generation||!active()) return;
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
      ${tab==='requirements'&&!context.vendor?button('New requirement','new','',false)+button('Import CSV','import-slots'):''}
      ${tab==='history'?button('Download CSV','export'):''}</div></div>
      <form data-form="list" class="pm-filters">${search('search',filters.search)}
      ${!directory?field('From',`<input name="from" type="date" value="${html(filters.from)}">`)+field('To',`<input name="to" type="date" value="${html(filters.to)}">`):''}
      ${directory?field('Email status',`<select name="email_status">${option('','All emails')}${option('placeholder','Needs email',filters.email_status==='placeholder')}${option('updated','Email on file',filters.email_status==='updated')}</select>`):''}
      ${!context.vendor?field('Vendor',`<select name="vendor_id">${vendorOptions(filters.vendor_id)}</select>`):''}
      <button type="submit" class="secondary">Apply filters</button></form><div id="pmListResults">${listResults()}</div></section>`;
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
      data=list.length?table(['Requirement','Start','Status',...(context.vendor?['Your response']:['Target','Nominated','Assigned','Remaining','Awaiting response','Reported shortfall'])],
        list.map(r=>[(tab==='requirements'&&!context.vendor&&r.state==='draft'&&r.mode==='shared'?
          check('draftChoice',r.id,'<span class="sr-only">Select '+html(r.reference)+'</span>',draftSelection.has(r.id)):'')+button(r.reference,'detail',r.id)+` <strong>${html(r.customer)}</strong>`,
          html(dateTime(r.starts_at,r.timezone)),html(context.vendor?vendorStatus(r):internalStatus(r)),
          ...(context.vendor?[html(vendorCounts(r.invitation))]:[r.required,r.nominations,r.assigned,r.remaining,r.unanswered,r.shortage])])):empty('No requirements match these filters.');
    }
    const drafts=tab==='requirements'&&!context.vendor?list.filter(r=>r.state==='draft'&&r.mode==='shared'):[];
    if(drafts.length||draftSelection.size){
      data=`<div class="pm-actions">${button('Select shared drafts on page','draft-page')}${button('Clear selection','draft-clear')}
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
      peopleFilters={search:'',vendor_id:'',status:'',certified:''};
    }
    requirement=result;
    const url=new URL(location.href);
    url.searchParams.set('pm',id);
    history.replaceState(null,'',url);
    renderDetail();
    if(refresh&&changed&&selection.size) error('This requirement changed. Review the updated data and your selection before saving.');
  }
  function renderDetail() {
    const r=requirement, vendor=context.vendor;
    const editable=!vendor&&!r.past&&r.state!=='cancelled';
    const counts=vendor?vendorCounts(r.invitation):
      `Target ${r.required} · Nominated ${r.nominations} · Assigned ${r.assigned} · Remaining ${r.remaining}`;
    const bookingOnly=vendor&&!r.invitation;
    root.innerHTML=`<section class="panel pm-panel"><div class="pm-heading"><div>
       <p class="hint">${button('Back to requirements','tab',r.past?'history':'requirements')}</p>
       <h2>${html(r.reference)} · ${html(r.customer)}</h2>
       <p class="hint">${html(dateTime(r.starts_at,r.timezone))}${r.ends_at?' – '+html(dateTime(r.ends_at,r.timezone)):''} · ${html(r.timezone)}</p>
       </div><div class="pm-actions">
       ${editable?button('Edit','edit')+(r.state==='draft'?button('Preview & publish','publish','',false):''):''}
       ${!vendor?button('Duplicate','duplicate'):''}${editable?button('Cancel requirement','cancel'):''}</div></div>
       <div class="pm-status"><strong>${html(vendor?vendorStatus(r):internalStatus(r))}</strong><span>${html(counts)}</span>
       ${r.deadline&&!bookingOnly?`<span>Response deadline ${html(dateTime(r.deadline,r.timezone))}</span>`:''}
       ${!r.ends_at&&!vendor?'<span class="hint">End time unknown. Only overlapping known time or identical starts can be checked.</span>':''}</div>
       ${r.instructions?`<p class="pm-notes">${html(r.instructions)}</p>`:''}
       ${r.notes?`<details><summary>Internal notes</summary><p class="pm-notes">${html(r.notes)}</p></details>`:''}</section>
      ${vendor?vendorDetailActions():internalProgress(editable)}
      <section class="panel pm-panel"><div class="pm-heading"><h3>${bookingOnly?'Your bookings':vendor?'Your proctors':'Nominations and assignments'}</h3>
      <div class="pm-actions">${editable&&r.remaining>0?button('Assign directly','direct','',false):''}
      ${r.people.length?button('Download roster CSV','roster-export'):''}</div></div>
      ${editable&&!vendor?`<form data-form="people" class="pm-filters">${search('search',peopleFilters.search)}
        ${field('Vendor',`<select name="vendor_id">${vendorOptions(peopleFilters.vendor_id)}</select>`)}
        ${field('Status',`<select name="status">${option('','All decisions')}${Object.entries(states).filter(([key])=>!['draft','open','cancelled'].includes(key))
          .map(([key,label])=>option(key,label,peopleFilters.status===key)).join('')}</select>`)}
        ${field('Certification',`<select name="certified">${option('','All')}${option('yes','Certified',peopleFilters.certified==='yes')}
          ${option('no','Needs review',peopleFilters.certified==='no')}</select>`)}
        <button type="submit" class="secondary">Apply filters</button>${button('Select all eligible','select-eligible')}</form>`:''}
      <div id="pmRoster">${rosterTable(editable)}</div>
      ${editable?`<div class="pm-actions"><strong id="pmSelected">${selection.size} selected</strong>${button('Preview assignment','assign','',false)}
        ${button('Mark not assigned','not_assigned')}${button('Unassign','unassign')}${button('Clear selection','clear-selection')}</div>`:''}</section>`;
  }
  function shownPeople() {
    const value=peopleFilters.search.toLowerCase().trim();
    return requirement.people.filter(p=>(!value||`${p.name} ${p.reference}`.toLowerCase().includes(value))&&
      (!peopleFilters.vendor_id||p.vendor_id===peopleFilters.vendor_id)&&(!peopleFilters.status||p.status===peopleFilters.status)&&
      (!peopleFilters.certified||(peopleFilters.certified==='yes')===p.certified));
  }
  function rosterTable(editable) {
    const people=shownPeople();
    return people.length?table([...(editable?['Select']:[]),'Proctor',...(context.vendor?[]:['Vendor','Certification']),'Decision','Source'],
      people.map(p=>[...(editable?[check('pmRosterSelection',p.person_id,`<span class="sr-only">Select ${html(p.name)}</span>`,selection.has(p.person_id))]:[]),
        `<strong>${html(p.name)}</strong> <small>${html(p.reference)}</small>`,...(context.vendor?[]:[html(p.vendor),p.certified?'Certified':'Needs review']),
        badge(p.status),p.source==='talview_direct'?'Talview direct':'Vendor nomination'])):empty('No proctors in this view.');
  }
  function internalProgress(editable) {
    const r=requirement;
    return `<section class="panel pm-panel"><div class="pm-heading"><h3>Vendor progress</h3><div class="pm-actions">
      ${editable&&r.mode==='fixed'&&r.state==='open'?button('Reallocate quotas','reallocate'):''}
      ${button('Email queue','outbox')}${button('Activity history','audit')}</div></div>
      ${r.vendors.length?table(['Vendor','Requested','Submitted','Remaining','Response',...(editable?['Actions']:[])],
        r.vendors.map(v=>[html(v.vendor_name),v.quota,v.submitted,Math.max(v.quota-v.submitted,0),
          html(v.closed_at?`No availability for ${v.shortage}`:v.submitted?'Submitted':'Awaiting response'),
          ...(editable?[v.closed_at?button('Reopen','reopen',v.vendor_id):'']:[])])):empty('No vendor invitations.')}</section>`;
  }
  function vendorDetailActions() {
    if(!requirement.invitation?.available||requirement.past) return '';
    return `<section class="panel pm-panel pm-heading"><h3>Nominate proctors</h3><div class="pm-actions">
      ${button('No proctors available','close-response')}${button('Paste or upload','upload')}${button('Search & select','nominate','',false)}</div></section>`;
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
      ${r.id?`<details class="pm-extra"><summary>Additional details</summary>
      <div class="row">${field('End time',`<input name="local_end" type="datetime-local" value="${duplicate?'':html(localInput(r.ends_at,r.timezone))}">`)}
      ${field('Response deadline',`<input name="local_deadline" type="datetime-local" value="${duplicate?'':html(localInput(r.deadline,r.timezone))}">`)}</div>
      ${field('Vendor instructions',`<textarea name="instructions" maxlength="5000">${html(r.instructions)}</textarea>`)}
      ${field('Internal notes',`<textarea name="notes" maxlength="5000">${html(r.notes)}</textarea>`)}</details>`:''}
      <input type="hidden" name="timezone" value="${html(r.timezone||'Asia/Kolkata')}">
      <input type="hidden" name="id" value="${editing?html(r.id):''}"><input type="hidden" name="revision" value="${r.revision||''}">
      <input type="hidden" name="copied_from" value="${duplicate?html(r.id):''}">`,
      'save-requirement',duplicate?'Save duplicate':'Save requirement');
    redrawSlotActions();
  }
  function redrawSlotActions(){
    const rows=dialog.querySelectorAll('[data-slot]');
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
      return change('save_requirement',{...details,...rows[0]});
    }
    const result=await call('quick_requirements',{rows});
    dialog.close();
    toast(`${result.length} drafts saved`);
    await changeTab('requirements');
  }
  function publishShared(){
    const rows=[...draftSelection.values()];
    if(!rows.length) throw Error('Choose shared drafts to publish.');
    if(rows.length>50) throw Error('Select up to 50 drafts per batch.');
    showDialog('Publish shared requirements',`
      ${table(['ID','Customer','Start','Count'],rows.map(r=>[html(r.reference),html(r.customer),html(dateTime(r.starts_at,r.timezone)),r.required]))}
      <h3>Vendors for all ${rows.length} drafts</h3>
      <p class="hint">Each selected vendor can nominate up to the count shown for each slot.</p>
      ${button('Select external vendors','all-vendors')}${button('Clear selection','clear-vendors')}
      <div class="pm-checklist">${context.vendors.filter(v=>v.active).map(v=>
        check('vendor',v.id,html(v.name)+' <small>'+html(v.internal?'Internal':context.manage?
          v.contacts.filter(c=>c.notify).map(c=>c.email).join(', ')||'No notification contacts':'Contacts in vendor settings')+'</small>')).join('')}</div>`,
      'publish-shared','Publish '+rows.length+' requirements');
  }
  function publishForm(reallocate=false) {
    const r=requirement;
    const fixed=r.mode==='fixed';
    const invited=new Map(r.vendors.map(v=>[v.vendor_id,v]));
    const options=context.vendors.filter(v=>reallocate?invited.has(v.id):v.active);
    showDialog(reallocate?'Reallocate fixed quotas':'Preview vendor invitations',`
      <p>${html(r.reference)} · ${html(r.customer)} · ${r.required} required</p>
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
  async function picker(mode) {
    const isDirect=mode==='direct';
    const picked=new Map();
    showDialog(isDirect?'Assign directly':'Nominate proctors',`
      <p class="hint">${isDirect?'Proctors selected here fill this requirement directly. External vendors will see their own confirmed booking in WorkLog.':
        'Search your eligible directory and select one or more proctors.'}</p>
      ${search('candidateSearch')}<div class="pm-actions">${button('Select all results','pick-all')}${button('Clear selection','pick-clear')}
        <strong id="pmPickerCount">0 selected</strong></div><div id="pmCandidates" class="pm-checklist"></div>
      `, 'pick', isDirect?'Preview assignment':'Preview nominations');
    const form=dialog.querySelector('form');
    form.dataset.mode=mode;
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
  function uploadForm() {
    pendingPreview=null;
    showDialog('Paste or upload nominations',`<p class="hint">Paste one email or name per row, or upload a CSV with a Name or Email column.
      Use up to 1,000 rows per batch.</p>
      ${button('Download nomination template','nomination-template')}
      ${field('Names or emails', '<textarea name="entries" placeholder="Paste names or emails"></textarea>')}
      ${field('Nomination CSV','<input name="file" type="file" accept=".csv,text/csv">')}`, 'preview-upload','Preview matches');
  }
  async function previewUpload(form) {
    const rows=parseProctorRows(form.elements.file.files[0]?await form.elements.file.files[0].text():form.elements.entries.value);
    if(!rows.length) throw new Error('Paste names or choose a CSV.');
    const header=rows[0].map(value=>value.toLowerCase());
    const emailIndex=header.findIndex(value=>['email','email address','proctor email'].includes(value));
    const nameIndex=header.findIndex(value=>['name','full name','proctor name'].includes(value));
    const hasHeader=emailIndex>=0||nameIndex>=0;
    const entries=(hasHeader?rows.slice(1):rows).map(row=>{
      if(hasHeader) return row[emailIndex]||row[nameIndex]||'';
      if(row.length!==1) throw new Error('CSV files with multiple columns need a Name or Email header.');
      return row[0];
    });
    if(entries.some(entry=>entry.toLowerCase()==='replace-me@example.test')) throw Error('Replace the example with a proctor email or name.');
    if(!entries.length) throw new Error('There are no data rows to preview.');
    const preview=await call('preview',{id:requirement.id,entries});
    pendingPreview=preview.rows.filter(row=>!row.issue).map(row=>({id:row.person_id,name:row.name}));
    const ready=preview.available&&!preview.excess&&!preview.rows.some(row=>row.issue);
    showDialog('Review CSV matches',`<p>${pendingPreview.length} matched · ${preview.remaining} remaining</p>
      ${!preview.available?'<p class="error">This requirement is closed for nominations.</p>':''}
      ${preview.excess?`<p class="error">Remove ${preview.excess} entries to stay within your quota.</p>`:''}
      ${table(['Row','Entry','Proctor','Result'],preview.rows.map(row=>[row.row,html(row.input),html(row.name),html(row.issue||'Ready')]))}
      ${button('Start a new preview','upload')}`, 'commit-upload',ready?'Submit nominations':'');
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

  function showError(e) {
    const message=errorMessage(e);
    const dialogError=dialog.open&&dialog.querySelector('.pm-dialog-error');
    if(dialogError) {dialogError.textContent=message;dialogError.hidden=false;}
    else error(message);
  }
  async function change(action,args={},message='Saved') {
    const result=await call(action,{id:requirement?.id,revision:requirement?.revision,...args});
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
    const control=event.target.closest('[data-pm]');
    if(!control) return;
    const {pm:command,value}=control.dataset;
    if(command==='dismiss') {dialog.close();return;}
    if(busy) return;
    error();
    try {
      if(command==='tab') await changeTab(value);
      else if(command==='detail') await openDetail(value);
      else if(command==='page') {offset=Math.max(0,offset+Number(value)*50);await loadList();}
      else if(command==='draft-page'||command==='draft-clear'){
        if(command==='draft-clear') draftSelection.clear();
        else for(const row of list) if(row.state==='draft'&&row.mode==='shared') draftSelection.set(row.id,row);
        $('pmListResults').innerHTML=listResults();
      } else if(command==='draft-review') publishShared();
      else if(command==='split-seats'){
        const selected=[...dialog.querySelectorAll('[name=vendor]:checked')];
        const target=Number(dialog.querySelector('[name=required]')?.value||requirement.required);
        if(!selected.length||selected.length>target) throw Error('Choose between one and '+target+' vendors.');
        selected.forEach((box,i)=>dialog.querySelector('[name=quota-'+box.value+']').value=Math.floor(target/selected.length)+Number(i<target%selected.length));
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
      } else if(command==='nomination-template') download('worklog-nominations.csv',[['Email','Name'],['replace-me@example.test','Example Proctor']]);
      else if(command==='all-vendors'||command==='clear-vendors'){
        const ids=new Set(context.vendors.filter(v=>!v.internal&&v.active).map(v=>v.id));
        for(const box of dialog.querySelectorAll('[name=vendor]')) box.checked=command==='all-vendors'&&ids.has(box.value);
      }
      else if(command==='edit') requirementForm(requirement);
      else if(command==='duplicate') requirementForm(requirement,true);
      else if(command==='publish'||command==='reallocate') publishForm(command==='reallocate');
      else if(command==='direct'||command==='nominate') await picker(command);
      else if(command==='pick-all'||command==='pick-clear') {
        const form=dialog.querySelector('form');
        if(command==='pick-all') for(const p of currentCandidates) form.picked.set(p.id,p);
        else form.picked.clear();
        form.paint();
      } else if(command==='select-eligible'||command==='clear-selection') {
        selection=new Set(command==='select-eligible'?shownPeople().filter(p=>p.certified&&!p.conflict&&
          ['pending','standby','review_required','unassigned'].includes(p.status)).map(p=>p.person_id):[]);
        renderDetail();
      } else if(['assign','not_assigned','unassign'].includes(command)) {
        reviewSelection(command,requirement.people.filter(p=>selection.has(p.person_id)).map(p=>({...p,id:p.person_id})));
      } else if(command==='close-response') {
        confirm('close_response','Close my response',
          `Record no availability for your remaining ${requirement.invitation.remaining} places on ${requirement.reference}?`);
      } else if(command==='reopen') {
        confirm('reopen','Reopen vendor response','Allow this vendor to respond again, subject to remaining quota and coverage?',value);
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
        ...requirement.people.map(p=>[p.name,p.reference,p.vendor,states[p.status]||p.status,p.source==='talview_direct'?'Talview direct':'Vendor nomination'])]);
      else if(command==='audit') {
        const rows=await call('audit',{id:requirement.id});
        showDialog('Activity history',rows.length?table(['When','Changed by','Action'],
          rows.map(a=>[html(dateTime(a.at,requirement.timezone)),html(a.actor_name||'Former user'),html(a.action.replaceAll('_',' '))])):empty('No activity yet.'),'none','');
      } else if(command==='outbox') {
        currentOutbox=await call('outbox',{id:requirement.id});
        showDialog('Email queue',currentOutbox.length?table(['Vendor','Recipient','Subject','Status','Actions'],currentOutbox.map(q=>[
          html(q.vendor),html(q.recipient||'Missing contact'),html(q.subject),html(q.state.replaceAll('_',' ')),
          button('Preview','email-preview',q.id)+(q.state==='failed'&&context.manage?button('Retry','retry-email',q.id):'')])):empty('No queued emails.'),'none','');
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
        case 'people': peopleFilters=args;renderDetail();break;
        case 'read-slots': requirementForm({},false,readSlots(await form.elements.file.files[0].text()));break;
        case 'save-requirement': await saveSlots(form,args);break;
        case 'publish-shared': {
          const rows=[...draftSelection.values()].map(({id,revision})=>({id,revision}));
          const vendors=fields.getAll('vendor').map(id=>({id}));
          if(!vendors.length) throw Error('Choose at least one vendor.');
          await call('publish_shared',{rows,vendors});
          dialog.close();
          toast(rows.length+' shared requirements published');
          draftSelection.clear();
          await loadList();
          break;
        }
        case 'publish':
        case 'reallocate': {
          const vendors=fields.getAll('vendor').map(id=>({id,quota:Number(fields.get('quota-'+id))||null}));
          await change(form.dataset.form,{vendors,required:args.required},form.dataset.form==='publish'?'Requirement published':'Quotas updated');
          break;
        }
        case 'pick': reviewSelection(form.dataset.mode==='direct'?'direct_assign':'nominate',[...form.picked.values()]);break;
        case 'commit-decision': {
          const {action,people,revision}=form.decision;
          const ids=people.map(p=>p.id);
          await change(action==='nominate'?'nominate':'decision',{ids,decision:action,revision},
            action==='direct_assign'?'Direct assignment saved':action==='nominate'?'Nominations submitted':'Decisions saved');
          break;
        }
        case 'confirm': await change(args.operation,{vendor_id:args.value});break;
        case 'preview-upload': await previewUpload(form);break;
        case 'commit-upload': await change('nominate',{ids:pendingPreview.map(p=>p.id)},'Nominations submitted');break;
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
    if(!active()||!context||busy||dialog.open||document.hidden||Date.now()-lastChecked<8000) return;
    lastChecked=Date.now();
    try {
      if(requirement) {
        const old=requirement,cycle=generation;
        const current=await call('detail',{id:old.id});
        if(cycle!==generation||!active()||dialog.open||busy||requirement!==old) return;
        if(JSON.stringify(current)===JSON.stringify(old)) return;
        requirement=current;
        if(root.contains(document.activeElement)&&document.activeElement.matches('input:not([type=checkbox]),select,textarea')) {
          error('This requirement changed. Apply your filters to see the latest details.');
        } else {
          renderDetail();
          if(selection.size) error('This requirement changed. Review the updated data and your selection before saving.');
        }
      } else if(tab==='requirements'||tab==='history') await loadList(true);
    } catch(e) {if(active()) error(errorMessage(e));}
  }
  root.addEventListener('change',event=>{
    if(event.target.name==='draftChoice'){
      const id=event.target.value;
      if(event.target.checked) draftSelection.set(id,list.find(r=>r.id===id));
      else draftSelection.delete(id);
      root.querySelector('[data-pm=draft-review]').textContent='Review & publish ('+draftSelection.size+')';
      return;
    }
    if(event.target.name!=='pmRosterSelection') return;
    if(event.target.checked) selection.add(event.target.value);
    else selection.delete(event.target.value);
    $('pmSelected').textContent=`${selection.size} selected`;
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
