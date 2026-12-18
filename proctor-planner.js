import {statuses,minute,dayOf,addDays,dayStart,istInput,parseIST,hhmm,dateLabel,slotLabel,
  textEscape as esc,result,pages,byRequirement,conflictIDs,readPlannerCsv,readRequirementCsv,requirementColumns,proctorColumns,
  directoryKey,emailValid,vendorEmail,vendorMailto,mailShareProgress,loginStatus,loginMetrics} from './proctor-planner-data.js?v=planner-vendor-coverage';

const input=(label,name,value='',attrs='')=>`<label class="field">${label}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;
const select=(label,name,options,value='',attrs='')=>`<label class="field">${label}<select name="${name}" ${attrs}>${options.map(([key,text])=>`<option value="${esc(key)}"${String(value)===String(key)?' selected':''}>${esc(text)}</option>`).join('')}</select></label>`;
const notes=(label,value='')=>`<label class="field">${label}<textarea name="remarks" maxlength="2000">${esc(value)}</textarea></label>`;
const button=(label,action,id='',className='secondary')=>`<button type="button" class="${className}" data-pp-action="${action}" data-id="${esc(id)}">${esc(label)}</button>`;
const statusOptions=Object.entries(statuses);
const excelUrl='https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs';
const chartColors=['#236bc7','#138162','#8854b3','#bd651f','#38629a','#bc4371','#4b7b2a','#765b42'];
const chunks=(rows,size)=>Array.from({length:Math.ceil(rows.length/size)},(_,i)=>rows.slice(i*size,(i+1)*size));
const pageNames={work:'Work',vendor:'Vendor sharing',scheduling:'Scheduling',login:'Login check',dashboard:'Dashboard',entries:'Data entries'};
const mailLabels={pending:'Yet to share',partial:'Partially shared',shared:'Shared'};
const checkLabels={logged:'Logged in',unlogged:'Not logged in',upcoming:'Upcoming'};
const emptySchedule=()=>({requirements:[],assignments:[],mail:new Map()});
const isQueue=page=>page==='vendor'||page==='scheduling';
const isEditingInput=element=>element.matches('input:not([type="checkbox"]),select,textarea');

export function setupProctorPlanner({supabase,csvCell,toast,getGrant,activate}){
  const root=document.getElementById('ppContent'),nav=document.getElementById('proctorPlannerTabs');
  const dialog=document.getElementById('ppDialog'),dialogBody=document.getElementById('ppDialogContent');
  const visible=()=>document.getElementById('proctorPlannerView').classList.contains('active');
  const planner=()=>getGrant()?.module_role==='planner';
  const firstDay=dayOf();
  let workDay=firstDay,tab='work',data=emptySchedule(),customers=[],proctors=[],directory=[],vendors=[];
  let detailId='',allocations=[],drafts=[],busy=new Map(),canManageVendors=false,drill='';
  let vendorMode='';
  let returnTab='work',queueFilters={},queuePage=0,loginFilters=null,loginMode='all',loginPage=0;
  const loginPending=new Set();
  const assigningSlots=new Set();
  let picker={slot:'',query:'',selected:new Set()};
  let settings={login_alert_minutes:10,short_warning_minutes:180},catalogReady=false,channel=null,refreshTimer,clockTimer;
  let loadNumber=0,navigationNumber=0,authGeneration=0,alertDay='',alertRows=[],historyType='requirements',historyPage=0,historyFilters={};
  let dashboardFilters={from:firstDay,to:addDays(firstDay,1),customer:''};
  let loadDashboard=()=>{};
  const table=(key)=>supabase.from('pp_'+key);
  const customer=id=>customers.find(row=>row.id===id);
  const proctor=id=>proctors.find(row=>row.id===id);
  const customerName=row=>directory.find(c=>c.planner_id===row.customer_id)?.name||customer(row.customer_id)?.name||'Customer';
  const matchesCustomer=(row,id)=>!id||row.customer_id===id||directory.find(c=>c.id===id)?.planner_id===row.customer_id;
  const vendorById=id=>vendors.find(row=>row.id===id);
  const rpc=(name,args)=>result(supabase.rpc('pp_'+name,args));
  const slotById=id=>data.requirements.find(row=>row.id===id);
  const mailFor=row=>mailShareProgress(row,data.mail.get(row.id)||[]);
  const mailBadge=status=>`<span class="pp-chip ${status==='shared'?'pp-full':'pp-short'}">${mailLabels[status]}</span>`;
  const requestSummary=mail=>[
    mail.allocated?`${mail.allocated} split seat${mail.allocated===1?'':'s'}`:'',
    mail.fullRequests?`${mail.fullRequests} full request${mail.fullRequests===1?'':'s'}`:'',
  ].filter(Boolean).join(' · ')||'No vendor requests';
  const overlapsText=(person,slot)=>`⚠ ${proctor(person)?.name||'Proctor'} is already assigned to ${slot.customer||customerName(slot)} ${slotLabel(slot)} IST`;
  const customerOptions=(all=false,placeholder=all?'All customers':'Choose a customer')=>[['',placeholder],...directory.map(row=>[row.id,row.name]),
    ...(all?customers.filter(row=>!directory.some(c=>c.planner_id===row.id)).map(row=>[row.id,row.name]):[])];
  const vendorOptions=(current='')=>[['','Choose a vendor'],...vendors.filter(row=>row.active||row.id===current).map(row=>[row.id,row.name])];
  function reportError(error){
    const message=error?.message||'Proctor Planner request failed.';
    if(dialog.open){
      const feedback=dialogBody.querySelector('[data-pp-dialog-error]');
      if(feedback){feedback.textContent=message;feedback.hidden=false;return;}
    }
    toast(message);
  }
  const formValues=form=>Object.fromEntries(new FormData(form));
  const loadingState=text=>`<p class="hint" role="status">${esc(text)}</p>`;

  let catalogLoad;
  function catalog(){
    if(catalogLoad)return catalogLoad;
    const auth=authGeneration;
    const pending=Promise.all([
      pages(()=>table('customers').select('*').order('name').order('id')),
      pages(()=>table('proctors').select('*').order('name').order('id')),
      planner()?result(table('settings').select('login_alert_minutes,short_warning_minutes').eq('id',1).single()):null,
      planner()?rpc('workflow_catalog'):null,
      planner()?pages(()=>table('vendors').select('*').order('name').order('id')):[],
    ]).then(([clients,people,nextSettings,shared,partners])=>{
      if(auth!==authGeneration||!getGrant())return;
      customers=clients;proctors=people;vendors=partners;
      directory=shared?.customers||[];canManageVendors=shared?.manageVendors===true;
      if(nextSettings)settings=nextSettings;
      catalogReady=true;
    }).finally(()=>{if(catalogLoad===pending)catalogLoad=null;});
    catalogLoad=pending;
    return pending;
  }
  function schedule(from,to,withMail=false){
    return scheduleWindow(from?dayStart(from):'',to?dayStart(addDays(to,1)):'',withMail);
  }
  async function scheduleWindow(start,end,withMail=false){
    const requirements=await pages(()=>{
      let query=table('requirements').select('*');
      if(start)query=query.gt('slot_end',start).gte('slot_start',new Date(Date.parse(start)-86400000).toISOString());
      if(end)query=query.lt('slot_start',end);
      return query.order('slot_start').order('id');
    });
    const batches=chunks(requirements.map(row=>row.id),100);
    const [assignments,shares]=await Promise.all([
      Promise.all(batches.map(ids=>pages(()=>table('assignments').select('*').in('requirement_id',ids).order('slot_start').order('id')))),
      withMail?Promise.all(batches.map(ids=>pages(()=>table('vendor_allocations').select('id,requirement_id,seats,shared_at,request_mode').in('requirement_id',ids).order('id')))):[],
    ]);
    return {requirements,assignments:assignments.flat(),mail:byRequirement(shares.flat())};
  }
  function openDialog(title,body){
    document.getElementById('ppDialogTitle').textContent=title;
    dialogBody.innerHTML='<p class="error" data-pp-dialog-error role="alert" hidden></p>'+body;
    if(!dialog.open)dialog.showModal();
  }
  document.getElementById('ppCloseDialog').addEventListener('click',()=>dialog.close());
  function alertList(){
    const now=Date.now(),notice=alertRows.filter(row=>!row.assignment.logged_in&&
      now>=Date.parse(row.slot.slot_start)+settings.login_alert_minutes*minute&&now<Date.parse(row.slot.slot_end));
    document.getElementById('ppAlertDot').hidden=!planner()||!notice.length;
    document.getElementById('ppInbox').innerHTML=planner()&&notice.length?`<section class="panel pp-panel"><h3>Proctor Planner alerts</h3><ul>${notice.map(({slot,assignment})=>
      `<li>${esc(proctor(assignment.proctor_id)?.name)} · ${esc(customerName(slot))} · ${esc(slotLabel(slot))} IST · Not logged in</li>`).join('')}</ul></section>`:'';
  }
  async function refreshAlerts(source){
    if(!planner())return;
    const auth=authGeneration,today=dayOf();
    const current=source??await schedule(today,today);
    if(auth!==authGeneration||!planner())return;
    alertDay=today;
    const slots=new Map(current.requirements.map(slot=>[slot.id,slot]));
    alertRows=current.assignments.map(assignment=>({assignment,slot:slots.get(assignment.requirement_id)})).filter(row=>row.slot);
    alertList();
  }
  const tablesChanged=new Set();
  function connect(){
    if(!planner()||channel)return;
    channel=supabase.channel('pp:planners',{config:{private:true}})
      .on('broadcast',{event:'changed'},event=>{
        tablesChanged.add(event.payload?.table);
        clearTimeout(refreshTimer);
        refreshTimer=setTimeout(async()=>{
          const catalogChanged=[...tablesChanged].some(name=>['pp_customers','pp_proctors','pp_settings','pp_vendors'].includes(name));
          tablesChanged.clear();
          try{
            if(catalogChanged)await catalog();
            const editing=root.contains(document.activeElement)&&isEditingInput(document.activeElement);
            if(visible()&&!((detailId||tab==='settings')&&editing))await refresh();
            else await refreshAlerts();
          }catch(error){if(visible())reportError(error);}
        },250);
      }).subscribe();
  }
  function stopMonitoring(){
    authGeneration++;navigationNumber++;catalogLoad=null;
    if(channel){supabase.removeChannel(channel);channel=null;}
    clearInterval(clockTimer);clockTimer=null;
    clearTimeout(refreshTimer);tablesChanged.clear();catalogReady=false;loadNumber++;alertRows=[];alertDay='';
    data=emptySchedule();customers=[];proctors=[];
    detailId='';allocations=[];drafts=[];directory=[];vendors=[];busy.clear();canManageVendors=false;
    vendorMode='';
    queueFilters={};queuePage=0;loginFilters=null;loginMode='all';loginPage=0;loginPending.clear();
    picker={slot:'',query:'',selected:new Set()};
    assigningSlots.clear();
    bulkRows=[];proctorPreview=[];importPreview=null;
    if(dialog.open)dialog.close();
    root.replaceChildren();
    alertList();
  }
  supabase.auth.onAuthStateChange((_event,session)=>{
    if(!session)stopMonitoring();
  });
  function tick(){
    if(!getGrant())return;
    alertList();
    if(planner()&&alertDay!==dayOf())refreshAlerts().catch(()=>{});
    if(visible()&&tab==='login'&&loginFilters&&!loginPending.size)renderLoginResults(Date.now(),true);
    if(!visible()||tab!=='work'&&!detailId)return;
    for(const badge of root.querySelectorAll('[data-pp-login-start]'))badge.hidden=Date.now()<Date.parse(badge.dataset.ppLoginStart);
    for(const row of root.querySelectorAll('[data-pp-short-start]')){
      const delta=Date.parse(row.dataset.ppShortStart)-Date.now();
      row.classList.toggle('pp-urgent',delta>=0&&delta<=settings.short_warning_minutes*minute);
    }
  }
  function renderWork(){
    const title=planner()?'Slots for '+dateLabel(dayStart(workDay)):'My slots '+(workDay===dayOf()?'today':dateLabel(dayStart(workDay)));
    root.innerHTML=`<div class="pp-work ${planner()?'':'pp-readonly'}">${planner()?`<section class="panel"><h2>Requirement Builder</h2>
      <form data-pp-form="create-requirement">
      ${requirementFields()}<button type="submit">Save requirement</button>
      </form>
      <details class="pp-bulk"><summary>Upload requirements CSV</summary>
      <form data-pp-form="requirements-preview">
      <label class="field">Requirements CSV<input type="file" name="file" accept=".csv,text/csv" required></label>
      <p class="hint">Use one row per slot. Enter Date as 23 Dec 26 and Time as 01:00 PM (IST). Leave duration blank to use the customer default.</p>
      <div class="pp-actions"><button type="submit">Preview CSV</button>${button('Download template','requirements-template')}</div>
      </form><div id="ppBulkPreview" aria-live="polite"></div></details></section>`:''}
      <section class="panel pp-work-slots"><div class="section-heading"><h2 id="ppWorkTitle">${esc(title)}</h2>
      <label class="pp-inline-field">Date <input id="ppWorkDate" type="date" value="${workDay}"></label></div>
      <div id="ppSlots">${loadingState('Loading slots…')}</div></section></div>`;
  }
  function requirementFields(row={}){
    const local=row.slot_start?istInput(row.slot_start):workDay+'T09:00';
    const shared=directory.find(c=>c.planner_id===row.customer_id);
    const selected=shared?.id||row.customer_id;
    return `${select('Customer','customer_id',customerOptions(Boolean(row.id),'Choose a customer'),selected,'required')}
      <div class="row">${input('Exam date','date',local.slice(0,10),'type="date" required')}${input('Slot start (IST)','time',local.slice(11,16),'type="time" required')}</div>
      <div class="row">${input('Duration (minutes)','duration_minutes',row.duration_minutes??60,'type="number" min="1" max="1440" required')}
      ${input('Proctors required','proctors_required',row.proctors_required??1,'type="number" min="1" max="10000" required')}</div>
      ${notes('Remarks',row.remarks)}`;
  }
  function staffing(row,assignments){
    const filled=assignments.length,gap=row.proctors_required-filled;
    return {gap,filled,vendor:assignments.filter(a=>proctor(a.proctor_id)?.type==='vendor').length};
  }
  function assignmentRow(a,row){
    const name=proctor(a.proctor_id)?.name||'Proctor';
    const person=proctor(a.proctor_id);
    const detail=planner()?[person?.email,vendorById(person?.vendor_id)?.name||person?.type].filter(Boolean).join(' · '):'';
    return `<div class="pp-assignment" id="pp-assignment-${esc(a.id)}"><div><strong>${esc(name)}</strong>${detail?` <small>${esc(detail)}</small>`:''}
      ${a.remarks?`<small class="pp-assignment-note">${esc(a.remarks)}</small>`:''}</div>
      ${planner()?'':`<label class="pp-login"><input type="checkbox" data-pp-login="${esc(a.id)}" ${a.logged_in?'checked':''}> Logged in</label>
      ${a.logged_in&&a.logged_in_at?`<small>${esc(dateLabel(a.logged_in_at)+' '+hhmm(a.logged_in_at)+' IST')}</small>`:
      `<span class="pp-chip pp-short" data-pp-login-start="${esc(row.slot_start)}" ${Date.now()<Date.parse(row.slot_start)?'hidden':''}>⚠ Not logged in</span>`}`}
      ${planner()?button('Remove','remove-assignment',a.id,'secondary'):''}</div>`;
  }
  function assignmentPicker(row){
    const free=proctors.filter(p=>p.active&&p.email&&!busy.has(p.id));
    const unavailable=proctors.filter(p=>p.active&&busy.has(p.id));
    if(picker.slot!==row.id)picker={slot:row.id,query:'',selected:new Set()};
    const availableEmails=new Set(free.map(p=>p.email));
    const removed=[...picker.selected].filter(email=>!availableEmails.has(email));
    for(const email of removed)picker.selected.delete(email);
    return `<form data-pp-form="assign-many" data-id="${row.id}">
      ${input('Search available proctors','proctor_search',picker.query,'type="search" placeholder="Name, email, or vendor" autocomplete="off"')}
      <div class="pp-pick-list" role="group" aria-label="Available proctors">${free.map(p=>{
        const vendor=vendorById(p.vendor_id)?.name;
        const search=directoryKey([p.name,p.email,p.type,vendor].filter(Boolean).join(' '));
        return `<label class="pp-login" data-proctor-search="${esc(search)}">
        <input type="checkbox" name="email" value="${esc(p.email)}" ${picker.selected.has(p.email)?'checked':''}>
        <span>${esc(p.name)} <small>${esc(p.email)}${vendor?' · '+esc(vendor):''}</small></span></label>`;
      }).join('')}</div>
      <p class="hint" data-picker-empty hidden>No available proctors match this search.</p>
      ${removed.length?loadingState(`${removed.length} selected proctor${removed.length===1?' is':'s are'} no longer available for this slot.`):''}
      <div class="pp-actions"><button type="submit" disabled>Assign selected</button>
      ${button('Clear selection','clear-proctor-selection')}<span class="hint" data-picker-count role="status"></span></div></form>
      ${unavailable.length?`<details class="pp-busy-list"><summary>Unavailable proctors</summary>${unavailable.map(p=>`<span class="pp-busy">${esc(overlapsText(p.id,busy.get(p.id)))}</span>`).join('')}</details>`:''}`;
  }
  function updatePicker(form){
    const terms=directoryKey(picker.query).split(/\s+/);
    let shown=0,total=0;
    for(const option of form.querySelectorAll('[data-proctor-search]')){
      option.hidden=!terms.every(term=>option.dataset.proctorSearch.includes(term));
      total++;
      if(!option.hidden)shown++;
    }
    const count=picker.selected.size;
    const empty=form.querySelector('[data-picker-empty]');
    empty.hidden=shown>0;
    empty.textContent=total?'No available proctors match this search.':'No available proctors for this slot.';
    form.querySelector('[data-picker-count]').textContent=`${count} selected · ${shown} shown`;
    form.querySelector('[type="submit"]').disabled=!count||assigningSlots.has(form.dataset.id);
    form.querySelector('[data-pp-action="clear-proctor-selection"]').hidden=!count;
  }
  async function availability(row,excludeRequirement,excludeAssignment){
    const rows=await pages(()=>{
      let query=table('assignments').select('proctor_id,slot_start,slot_end,pp_requirements(pp_customers(name))')
        .lt('slot_start',row.slot_end).gt('slot_end',row.slot_start);
      if(excludeRequirement)query=query.neq('requirement_id',excludeRequirement);
      if(excludeAssignment)query=query.neq('id',excludeAssignment);
      return query.order('slot_start').order('id');
    });
    return new Map(rows.map(a=>[a.proctor_id,{...a,customer:a.pp_requirements?.pp_customers?.name||'Customer'}]));
  }
  function renderSlots(){
    const container=root.querySelector('#ppSlots');
    if(!container)return;
    const heading=root.querySelector('#ppWorkTitle');
    heading.textContent=planner()?'Slots for '+dateLabel(dayStart(workDay)):'My slots '+(workDay===dayOf()?'today':dateLabel(dayStart(workDay)));
    if(!data.requirements.length){container.innerHTML=loadingState(planner()?'No slots for this date.':'No assigned slots for this date.');return;}
    const groups=Map.groupBy(data.requirements,row=>row.customer_id);
    const assigned=byRequirement(data.assignments);
    container.innerHTML=[...groups.values()].map(slots=>`<section class="pp-customer-group"><h3>${esc(customerName(slots[0]))}</h3>
      ${slots.map(row=>{
        const people=assigned.get(row.id)||[];
        if(!planner())return `<article class="pp-my-slot"><strong>${esc(slotLabel(row,workDay))} IST</strong>${people.map(a=>assignmentRow(a,row)).join('')}</article>`;
        const mail=mailFor(row);
        const {gap,filled}=staffing(row,people);
        const logged=people.filter(a=>a.logged_in).length;
        const warn=gap>0&&mail.status!=='shared';
        return `<div class="pp-slot" ${warn?`data-pp-short-start="${esc(row.slot_start)}"`:''}>
          <div class="pp-slot-summary"><strong>${esc(slotLabel(row,workDay))} IST</strong>
          <span><small>Vendor mail</small>${mailBadge(mail.status)}</span>
          <span><small>Assigned</small><b>${filled}/${row.proctors_required}</b></span>
          <span><small>Logged in</small><b>${logged}/${filled}</b></span>
          ${button('View progress','open-slot',row.id)}</div></div>`;
      }).join('')}</section>`).join('');
    tick();
  }

  function pageControls(page,count){
    const size=20,last=Math.max(0,Math.ceil(count/size)-1);
    return '<div class="pp-actions pp-pages"><span>'+count+' '+(count===1?'slot':'slots')+
      (last?' · Page '+(page+1)+' of '+(last+1):'')+'</span>'+
      (page?button('Previous','stage-page',String(page-1)):'')+
      (page<last?button('Next','stage-page',String(page+1)):'')+'</div>';
  }
  function renderQueue(){
    const filters=queueFilters[tab]||{from:workDay,to:'',customer:''};
    queueFilters[tab]=filters;
    root.innerHTML=`<section class="panel pp-panel pp-workflow-list"><h2>${pageNames[tab]}</h2>
      <form class="pp-filter" data-pp-form="queue-filter">
      ${input('From date','from',filters.from,'type="date" required')}
      ${input('To date','to',filters.to,'type="date"')}
      ${select('Customer','customer',customerOptions(true),filters.customer)}
      <button>Apply filters</button></form>
      <div id="ppQueueResults">${loadingState('Loading slots…')}</div></section>`;
  }
  function renderQueueResults(){
    const target=root.querySelector('#ppQueueResults');
    if(!target)return;
    const vendorView=tab==='vendor';
    const queue=data.requirements.filter(row=>matchesCustomer(row,queueFilters[tab].customer));
    const assigned=byRequirement(data.assignments);
    queuePage=Math.min(queuePage,Math.max(0,Math.ceil(queue.length/20)-1));
    target.innerHTML=queue.length?`<div class="scroll"><table class="activity pp-stage-table">
      <thead><tr><th>Customer</th><th>Slot (IST)</th><th>Required seats</th>
      <th>${vendorView?'Vendor requests':'Assigned proctors'}</th><th>${vendorView?'Mail status':'Scheduling status'}</th><th>Action</th></tr></thead>
      <tbody>${queue.slice(queuePage*20,queuePage*20+20).map(row=>{
        const mail=mailFor(row);
        const people=assigned.get(row.id)||[];
        const count=people.length;
        const gap=row.proctors_required-count;
        return `<tr><td>${esc(customerName(row))}</td><td>${esc(dateLabel(row.slot_start)+' · '+slotLabel(row))}</td>
          <td>${row.proctors_required}</td><td>${vendorView?requestSummary(mail):renderAssignedNames(people)}</td>
          <td>${vendorView?mailBadge(mail.status):`<span class="pp-chip ${gap>0?'pp-short':'pp-full'}">${gap>0?(count?`${gap} open`:'Unassigned'):gap===0?'Fully scheduled':`${-gap} over`}</span>`}</td>
          <td>${button(vendorView?'Manage sharing':'View / assign',vendorView?'open-vendors':'open-scheduling',row.id)}</td></tr>`;
      }).join('')}</tbody></table></div>${pageControls(queuePage,queue.length)}`:
      loadingState('No slots match these filters.')+(vendorView?'':`<p class="hint">New slots are added in Work.</p>${button('Open Work','open-work')}`);
  }
  function renderAssignedNames(assignments){
    if(!assignments.length)return '<span class="hint">None assigned</span>';
    const names=assignments.map(row=>proctor(row.proctor_id)?.name||'Proctor').sort((a,b)=>a.localeCompare(b));
    const list=items=>`<ul class="pp-roster-names">${items.map(name=>`<li>${esc(name)}</li>`).join('')}</ul>`;
    return list(names.slice(0,3))+(names.length>3?`<details class="pp-roster-more"><summary>${names.length-3} more</summary>${list(names.slice(3))}</details>`:'');
  }
  function fromNow(customer=''){
    return {live:true,from:istInput(new Date().toISOString()),to:'',customer};
  }
  function renderLogin(){
    root.innerHTML=`<section class="panel pp-panel pp-workflow-list"><div class="section-heading">
      <div><h2>Login check</h2><p class="hint" id="ppLoginWindow"></p></div><span id="ppLoginClock"></span></div>
      <form class="pp-filter" data-pp-form="login-range">
      ${input('From (IST)','from',loginFilters.from,'type="datetime-local" required')}
      ${input('To (IST)','to',loginFilters.to,'type="datetime-local"')}
      ${select('Customer','customer',customerOptions(true),loginFilters.customer)}
      <button>Apply range</button>${button('From now','login-now')}${button('Refresh checks','refresh-stage')}</form>
      <div id="ppLoginResults">${loadingState('Loading login checks…')}</div></section>`;
    lastLoginRender='';
  }
  let lastLoginRender='';
  function renderLoginResults(now=Date.now(),onlyChanged=false){
    const target=root.querySelector('#ppLoginResults');
    if(!target||!loginFilters||onlyChanged&&!target.dataset.ready)return;
    target.dataset.ready='true';
    root.querySelector('#ppLoginClock').textContent=dateLabel(now)+' · '+hhmm(now)+' IST';
    root.querySelector('#ppLoginWindow').textContent=loginFilters.slot?'Showing this requirement':
      loginFilters.live?'In-progress and upcoming slots from the current time':'Slots that overlap the selected range';
    const slots=data.requirements.filter(row=>matchesCustomer(row,loginFilters.customer)&&
      (!loginFilters.slot||row.id===loginFilters.slot)&&(!loginFilters.live||Date.parse(row.slot_end)>now));
    const people=byRequirement(data.assignments);
    const totals=loginMetrics(slots,data.assignments,now);
    const states=new Set(Object.keys(checkLabels));
    const groups=slots.map(row=>{
      const assigned=people.get(row.id)||[];
      const filtered=states.has(loginMode)?assigned.filter(a=>loginStatus(a,row,now)===loginMode):assigned;
      return {row,assigned,filtered};
    }).filter(({row,assigned,filtered})=>states.has(loginMode)?filtered.length:
      loginMode==='unfilled'?assigned.length<row.proctors_required:loginMode==='assigned'?assigned.length>0:true);
    loginPage=Math.min(loginPage,Math.max(0,Math.ceil(groups.length/20)-1));
    const keys=[['required','Required seats'],['assigned','Assigned'],['logged','Logged in'],['unlogged','Not logged in'],['upcoming','Upcoming checks'],['unfilled','Unfilled seats']];
    const signature=JSON.stringify([totals,groups.map(({row,filtered})=>[row.id,filtered.map(a=>[a.id,loginStatus(a,row,now)])]),loginPage,loginMode]);
    if(onlyChanged&&signature===lastLoginRender)return;
    lastLoginRender=signature;
    target.innerHTML=`<div class="pp-kpis">${keys.map(([key,label])=>`<button type="button" class="stat pp-kpi" data-pp-action="login-metric"
      data-id="${key}" aria-pressed="${loginMode===key}"><strong>${totals[key]}</strong>${label}</button>`).join('')}</div>
      <div class="pp-actions pp-login-controls"><h3>${loginMode==='all'?'All slots':keys.find(([key])=>key===loginMode)?.[1]||'All slots'}</h3>${loginMode!=='all'?button('Show all slots','login-metric','all'):''}</div>
      ${groups.length?`<div class="pp-login-grid">${groups.slice(loginPage*20,loginPage*20+20).map(({row,assigned,filtered})=>
        `<section class="pp-login-slot"><div class="section-heading"><div><h3>${esc(customerName(row))}</h3><p>${esc(dateLabel(row.slot_start)+' · '+slotLabel(row))} IST</p></div>
        <span>${assigned.filter(a=>a.logged_in).length}/${assigned.length} logged in · ${assigned.length}/${row.proctors_required} assigned</span></div>
        ${filtered.length?filtered.map(a=>{
          const person=proctor(a.proctor_id),name=person?.name||'Proctor',state=loginStatus(a,row,now);
          return `<div class="pp-check-row" id="pp-assignment-${esc(a.id)}"><div><strong>${esc(name)}</strong>
          <small>${esc(vendorById(person?.vendor_id)?.name||person?.type)}</small></div>
          <span class="pp-chip ${state==='logged'?'pp-full':state==='unlogged'?'pp-over':'pp-short'}">${checkLabels[state]}</span>
          <label class="pp-login"><input type="checkbox" data-pp-login="${esc(a.id)}" aria-label="Mark ${esc(name)} logged in" ${a.logged_in?'checked':''} ${loginPending.has(a.id)?'disabled':''}> Confirm login</label>
          <small>${a.logged_in_at?esc(dateLabel(a.logged_in_at)+' · '+hhmm(a.logged_in_at)+' IST'):''}</small></div>`;
        }).join(''):loadingState('No proctors assigned to this slot.')}</section>`).join('')}</div>${pageControls(loginPage,groups.length)}`:loadingState('No slots match this view.')}`;
    if(focusAssignment)focusSlotAssignment();
  }

  function reportFilters(isDashboard){
    const filters=isDashboard?dashboardFilters:historyFilters;
    return `<form class="pp-filter" data-pp-form="${isDashboard?'dashboard-filter':'history-filter'}">
      ${input('From','from',filters.from,'type="date"')}${input('To','to',filters.to,'type="date"')}
      ${select('Customer','customer',customerOptions(true),filters.customer)}
      ${isDashboard?'':select('Proctor','proctor',[['','All proctors'],...proctors.map(p=>[p.id,p.name])],filters.proctor)+
      select('Type','type',[['','All types'],['internal','Internal'],['vendor','Vendor']],filters.type)+
      select('Status','status',[['','All statuses'],['short','Short'],['full','Fully staffed'],['over','Overstaffed'],
        ...statusOptions,['logged','Logged in'],['unlogged','Not logged in']],filters.status)+
      input('Search','search',filters.search,'type="search" placeholder="Customer, proctor, or remarks"')}
      <button type="submit">Apply filters</button></form>`;
  }
  function renderReport(isDashboard){
    root.innerHTML=`<section class="panel pp-panel">${reportFilters(isDashboard)}
      ${isDashboard?'':`<div class="pp-actions pp-history-actions">${button('Requirements','show-history','requirements',historyType==='requirements'?'':'secondary')}
      ${button('Assignments','show-history','assignments',historyType==='assignments'?'':'secondary')}
      ${button('Export CSV','export','csv')}${button('Export Excel','export','xlsx')}${button('Import CSV or Excel','open-import')}</div>`}
      <div id="ppResults">${loadingState('Loading…')}</div></section>`;
  }
  function matchingHistory(){
    const filters=historyFilters,search=String(filters.search||'').trim().toLowerCase();
    const mapped=byRequirement(data.assignments);
    const requirements=data.requirements.filter(row=>{
      const assignments=mapped.get(row.id)||[];
      const {gap}=staffing(row,assignments);
      if(!matchesCustomer(row,filters.customer))return false;
      const people=assignments.filter(a=>(!filters.proctor||a.proctor_id===filters.proctor)&&(!filters.type||proctor(a.proctor_id)?.type===filters.type)&&
        (filters.status==='logged'?a.logged_in:filters.status==='unlogged'?!a.logged_in:true));
      if((filters.proctor||filters.type||['logged','unlogged'].includes(filters.status))&&!people.length)return false;
      if(filters.status==='short'&&gap<=0||filters.status==='full'&&gap!==0||filters.status==='over'&&gap>=0)return false;
      if(filters.status in statuses&&row.vendor_share_status!==filters.status)return false;
      return !search||[customerName(row),row.remarks,slotLabel(row),...people.map(a=>[proctor(a.proctor_id)?.name,a.remarks].join(' '))].join(' ').toLowerCase().includes(search);
    });
    const ids=new Set(requirements.map(row=>row.id));
    const assignments=data.assignments.filter(a=>ids.has(a.requirement_id)&&(!filters.proctor||a.proctor_id===filters.proctor)&&
      (!filters.type||proctor(a.proctor_id)?.type===filters.type)&&(filters.status==='logged'?a.logged_in:filters.status==='unlogged'?!a.logged_in:true));
    return {requirements,assignments};
  }
  function renderHistory(){
    const pane=root.querySelector('#ppResults');
    if(!pane)return;
    const rows=matchingHistory()[historyType],size=30,pagesCount=Math.max(1,Math.ceil(rows.length/size));
    historyPage=Math.min(historyPage,pagesCount-1);
    const isRequirements=historyType==='requirements';
    const columns=isRequirements?['Customer','Slot (IST)','Duration','Required','Vendor status','Remarks']:['Customer and slot (IST)','Proctor','Type','Logged in','Remarks'];
    const content=rows.slice(historyPage*size,(historyPage+1)*size).map(row=>{
      const slot=isRequirements?row:slotById(row.requirement_id);
      const values=isRequirements?[customerName(slot),dateLabel(slot.slot_start)+' · '+slotLabel(slot),slot.duration_minutes,slot.proctors_required,statuses[slot.vendor_share_status],slot.remarks]:
        [customerName(slot)+' · '+dateLabel(slot.slot_start)+' '+slotLabel(slot),proctor(row.proctor_id)?.name,proctor(row.proctor_id)?.type,
          row.logged_in?'Yes'+(row.logged_in_at?' · '+hhmm(row.logged_in_at):''):'No',row.remarks];
      return `<tr>${values.map(value=>`<td>${esc(value)}</td>`).join('')}<td>${button('Edit','inline-edit',row.id)} ${button('Delete',isRequirements?'delete-requirement':'remove-assignment',row.id,'danger')}</td></tr>`;
    }).join('');
    pane.innerHTML=content?`<div class="scroll" role="region" aria-label="Proctor Planner history" tabindex="0"><table class="activity">
      <thead><tr>${columns.map(column=>`<th scope="col">${column}</th>`).join('')}<th scope="col">Actions</th></tr></thead><tbody>${content}</tbody></table></div>
      <div class="pp-actions pp-pages"><span>${rows.length} entries · Page ${historyPage+1} of ${pagesCount}</span>
      ${historyPage?button('Previous','history-page','-1'):''}${historyPage+1<pagesCount?button('Next','history-page','1'):''}</div>`:loadingState('No entries match your filters.');
  }
  const bar=(label,value,max,color='#1769d2',extra='')=>`<div class="pp-bar-row"><span>${esc(label)}</span><div class="pp-bar-track"><span style="--value:${max?value/max*100:0}%;--bar:${color}"></span></div><strong>${esc(extra||value)}</strong></div>`;
  function timeline(slots,assignments){
    const lower=Date.parse(dayStart(dashboardFilters.from)),upper=Date.parse(dayStart(addDays(dashboardFilters.to,1)));
    const step=30*minute,blocks=(upper-lower)/step,byProctor=Map.groupBy(assignments,a=>a.proctor_id);
    const rows=proctors.filter(p=>p.active||byProctor.has(p.id));
    const conflict=conflictIDs(data.assignments);
    const colors=new Map(customers.map((p,i)=>[p.id,chartColors[i%chartColors.length]]));
    const slotMap=new Map(slots.map(slot=>[slot.id,slot]));
    const positions=row=>({first:Math.max(0,(Date.parse(row.slot_start)-lower)/step),last:Math.min(blocks,(Date.parse(row.slot_end)-lower)/step)});
    const blockValues=Array.from({length:blocks},(_,i)=>{
      const begin=lower+i*step,end=begin+step;
      const during=row=>Date.parse(row.slot_start)<end&&Date.parse(row.slot_end)>begin;
      const busy=new Set(data.assignments.filter(during).map(row=>row.proctor_id));
      return [slots.filter(during).reduce((n,r)=>n+r.proctors_required,0),assignments.filter(during).length,
        proctors.filter(p=>p.active&&p.type==='internal'&&!busy.has(p.id)).length];
    });
    const header=Array.from({length:blocks},(_,i)=>`<span title="${esc(dateLabel(lower+i*step)+' '+hhmm(lower+i*step))}">${i%48===0?esc(dateLabel(lower+i*step)):i%2===0?esc(istInput(new Date(lower+i*step).toISOString()).slice(11,16)):''}</span>`).join('');
    const footer=['Required','Booked','Free internal'].map((label,index)=>`<div class="pp-timeline-row"><strong>${label}</strong><div class="pp-blocks">${blockValues.map(a=>`<span>${a[index]}</span>`).join('')}</div></div>`).join('');
    return `<section class="pp-chart"><h3>Proctor timeline · IST</h3><div class="pp-timeline scroll" tabindex="0" role="region" aria-label="30-minute timeline"><div style="--blocks:${blocks}">
      <div class="pp-timeline-row"><strong>Proctor</strong><div class="pp-blocks pp-timeline-axis">${header}</div></div>
      ${rows.map(p=>`<div class="pp-timeline-row"><strong>${esc(p.name)} <small>${esc(p.type)}</small></strong><div class="pp-timeline-track">${(byProctor.get(p.id)||[]).map(a=>{
        const slot=slotMap.get(a.requirement_id),{first,last}=positions(a),label=customerName(slot);
        return `<span class="pp-timeline-bar ${conflict.has(a.id)?'pp-conflict':''}" title="${esc(label+' · '+slotLabel(a)+' IST')}"
          style="left:${first*100/blocks}%;width:${(last-first)*100/blocks}%;background:${colors.get(slot.customer_id)||chartColors[0]}">${esc(label)}</span>`;
      }).join('')}</div></div>`).join('')}${footer}</div></div></section>`;
  }
  loadDashboard=()=>{
    const pane=root.querySelector('#ppResults');
    if(!pane)return;
    const slots=data.requirements.filter(row=>matchesCustomer(row,dashboardFilters.customer));
    const slotMap=new Map(slots.map(row=>[row.id,row]));
    const assignments=data.assignments.filter(a=>slotMap.has(a.requirement_id));
    const people=byRequirement(assignments),required=slots.reduce((n,row)=>n+row.proctors_required,0);
    const gap=slots.reduce((n,row)=>n+Math.max(0,row.proctors_required-(people.get(row.id)||[]).length),0);
    const loginCount=assignments.filter(a=>a.logged_in).length;
    const conflicts=conflictIDs(data.assignments);
    const overlaps=assignments.filter(a=>conflicts.has(a.id));
    const shortages=slots.filter(row=>staffing(row,people.get(row.id)||[]).gap>0);
    const pending=slots.filter(r=>mailFor(r).status!=='shared');
    const vendorSeats=assignments.filter(a=>proctor(a.proctor_id)?.type==='vendor');
    const cards=[
      ['required','Required',required,slots],['assigned','Assigned',assignments.length,assignments],
      ['gap','Gap',gap,shortages],['fill','Fill rate',required?Math.round((required-gap)/required*100)+'%':'—',slots],
      ['vendors','Vendor seats',vendorSeats.length,vendorSeats],
      ['login','Logged-in rate',assignments.length?Math.round(loginCount/assignments.length*100)+'%':'—',assignments],
      ['overlaps','Active overlaps',overlaps.length,overlaps],['pending','Pending vendor shares',pending.length,pending],
    ];
    const selected=cards.find(([key])=>key===drill);
    const drilldown=selected?`<section class="pp-chart" id="ppDashboardDetails"><div class="section-heading"><h3>${esc(selected[1])} details</h3>${button('Close details','close-drill')}</div>
      ${selected[3].length?`<div class="scroll"><table class="activity"><thead><tr><th>Customer</th><th>Slot (IST)</th><th>Details</th><th></th></tr></thead><tbody>
      ${selected[3].map(entry=>{
        const slot=entry.requirement_id?slotById(entry.requirement_id):entry;
        const detail=entry.proctor_id?[proctor(entry.proctor_id)?.name,entry.logged_in?'Logged in':'Not logged in'].filter(Boolean).join(' · '):
          `${slot.proctors_required} required · ${(people.get(slot.id)||[]).length} assigned · ${statuses[slot.vendor_share_status]||statuses.pending}`;
        return `<tr><td>${esc(customerName(slot))}</td><td>${esc(dateLabel(slot.slot_start)+' '+slotLabel(slot))}</td><td>${esc(detail)}</td>
        <td>${button(entry.proctor_id?'View assignment':'Open slot',entry.proctor_id?'open-assignment':'open-slot',entry.id)}</td></tr>`;
      }).join('')}</tbody></table></div>`:loadingState(drill==='overlaps'?'No overlapping assignments in this range.':'No matching entries in this range.')}</section>`:'';
    const byCustomer=[...Map.groupBy(slots,row=>row.customer_id)].map(([id,rows])=>[customer(id)?.name||'Customer',rows.reduce((n,r)=>n+r.proctors_required,0),rows.reduce((n,r)=>n+(people.get(r.id)||[]).length,0)]);
    const demand=Array.from({length:24},(_,hour)=>[String(hour).padStart(2,'0')+':00',0]);
    const lower=Date.parse(dayStart(dashboardFilters.from)),upper=Date.parse(dayStart(addDays(dashboardFilters.to,1)));
    for(const row of slots){
      let start=Math.max(lower,Date.parse(row.slot_start)),end=Math.min(upper,Date.parse(row.slot_end));
      while(start<end){
        const hour=Number(istInput(new Date(start).toISOString()).slice(11,13));
        const next=Math.min(end,Math.floor(start/(60*minute)+.5)*60*minute+30*minute);
        demand[hour][1]+=(next-start)/(60*minute)*row.proctors_required;
        start=next;
      }
    }
    const utilisation=[...Map.groupBy(assignments,a=>a.proctor_id)].map(([id,rows])=>[proctor(id),rows.reduce((n,r)=>n+(Math.min(upper,Date.parse(r.slot_end))-Math.max(lower,Date.parse(r.slot_start)))/3600000,0)]).sort((a,b)=>b[1]-a[1]);
    const maxCustomer=Math.max(1,...byCustomer.flatMap(r=>[r[1],r[2]])),maxDemand=Math.max(1,...demand.map(r=>r[1])),maxUsage=Math.max(1,...utilisation.map(r=>r[1]));
    const now=Date.now();
    const attention=slots.flatMap(row=>{
      const entries=[],start=Date.parse(row.slot_start),end=Date.parse(row.slot_end),current=people.get(row.id)||[];
      const short=row.proctors_required-current.length;
      if(short>0&&start>=now&&start<=now+12*60*minute)entries.push([row,`Short by ${short}`]);
      if(mailFor(row).status!=='shared')entries.push([row,'Vendor share pending']);
      if(start<=now&&end>now)current.filter(a=>!a.logged_in).forEach(a=>entries.push([row,`${proctor(a.proctor_id)?.name||'Proctor'} · Not logged in`]));
      return entries;
    });
    pane.innerHTML=`<div class="pp-kpis">${cards.map(([key,label,value])=>`<button type="button" class="stat pp-kpi" data-pp-action="drill" data-id="${key}" aria-pressed="${key===drill}"><strong>${esc(value)}</strong>${esc(label)}</button>`).join('')}</div>
      ${drilldown}${timeline(slots,assignments)}
      <div class="pp-charts">
      <section class="pp-chart"><h3>Required vs assigned by customer</h3>${byCustomer.map(([name,req,got])=>`<h4>${esc(name)}</h4>${bar('Required',req,maxCustomer)}${bar('Assigned',got,maxCustomer,'#138162')}`).join('')||loadingState('No requirements.')}</section>
      <section class="pp-chart"><h3>Demand by hour (IST)</h3>${demand.map(([hour,value])=>bar(hour,value,maxDemand,'#236bc7',String(+value.toFixed(1)))).join('')}</section>
      <section class="pp-chart"><h3>Utilisation hours per proctor</h3><p class="hint">Blue = Internal · Purple = Vendor</p>${utilisation.map(([p,value])=>bar(p?.name||'Proctor',value,maxUsage,p?.type==='vendor'?'#8854b3':'#236bc7',String(+value.toFixed(1)))).join('')||loadingState('No assignments.')}</section></div>
      <section class="pp-chart"><h3>Needs attention</h3>${attention.length?`<div class="scroll"><table class="activity"><thead><tr><th>Customer</th><th>Slot (IST)</th><th>Issue</th></tr></thead><tbody>${attention.map(([row,issue])=>`<tr><td>${esc(customerName(row))}</td><td>${esc(dateLabel(row.slot_start)+' '+slotLabel(row))}</td><td>${esc(issue)}</td></tr>`).join('')}</tbody></table></div>`:loadingState('No issues in this range.')}</section>`;
  };

  function renderSettings(){
    const listing=(rows,action,description)=>rows.map(row=>`<div class="pp-setting"><div><strong>${esc(row.name)}</strong>
      <small>${esc(description(row))} · ${row.active?'Active':'Inactive'}</small></div>${action?button('Edit',action,row.id):''}</div>`).join('');
    root.innerHTML=`<div class="pp-settings settings-grid">
      <section class="panel"><h2>Customer Directory</h2><p class="hint">Shared with MS Tracker and Reporting Tracker.</p>
      <div class="pp-directory-list">${directory.map(row=>`<div class="pp-setting">${esc(row.name)}</div>`).join('')}</div></section>
      <section class="panel"><div class="section-heading"><h2>Proctor Directory</h2>${button('Add proctor','new-proctor')}</div>
      <div class="pp-directory-list">${listing(proctors,'edit-proctor',row=>[row.email||'Email required',vendorById(row.vendor_id)?.name||row.type].join(' · '))}</div></section>
      <section class="panel"><div class="section-heading"><h2>Vendor Directory</h2>${canManageVendors?button('Add vendor','new-vendor'):''}</div>
      <div class="pp-directory-list">${listing(vendors,canManageVendors?'edit-vendor':'',row=>row.emails.join(', '))||loadingState('No vendors added yet.')}</div></section>
      <section class="panel"><h2>Alerts</h2><form data-pp-form="save-settings">
      ${input('Login alert delay (minutes)','login_alert_minutes',settings.login_alert_minutes,'type="number" min="0" max="1440" required')}
      ${input('Short and unshared warning window (minutes)','short_warning_minutes',settings.short_warning_minutes,'type="number" min="0" max="1440" required')}
      <button>Save settings</button></form></section></div>`;
  }
  function proctorFields(row={}){
    return input('Proctor name','name',row.name,'required maxlength="120"')+
      input('Email','email',row.email,'required type="email" maxlength="254" list="ppProctorEmails"')+
      select('Type','type',[['internal','Internal'],['vendor','Vendor']],row.type||'internal')+
      select('Vendor','vendor_id',vendorOptions(row.vendor_id),row.vendor_id);
  }
  function editCatalog(type,row={}){
    const fields=type==='vendor'?input('Vendor name','name',row.name,'required maxlength="120"')+
      input('Email addresses (comma separated)','emails',row.emails?.join(', '),'required type="email" multiple'):proctorFields(row);
    openDialog((row.id?'Edit ':'Add ')+type,`<form data-pp-form="save-${type}" data-id="${esc(row.id)}">${fields}
      <label class="pp-login"><input name="active" type="checkbox" ${row.active!==false?'checked':''}> Active</label><div class="form-actions"><button>Save</button></div></form>`);
  }
  const emailFor=(slot,vendor,seats,customerLabel=customerName(slot))=>vendorEmail({slot,vendor,seats,customer:customerLabel});
  function renderVendorRequestForm(row,available,remaining){
    const mode=vendorMode||allocations.at(-1)?.request_mode||'split';
    return `<div class="pp-vendor-request"><div class="pp-actions" role="group" aria-label="Vendor request method">
      <button type="button" class="secondary" data-pp-action="vendor-mode" data-id="split" aria-pressed="${mode==='split'}">Split seats</button>
      <button type="button" class="secondary" data-pp-action="vendor-mode" data-id="full" aria-pressed="${mode==='full'}">Full total per vendor</button></div>
      ${mode==='full'?`<form data-pp-form="allocate-full-vendors" data-id="${row.id}">
      <p class="hint">Each selected vendor will be asked for all ${row.proctors_required} required proctors.</p>
      <div class="pp-pick-list" role="group" aria-label="Vendors">${available.map(v=>`<label class="pp-login">
      <input type="checkbox" name="vendor" value="${v.id}"> ${esc(v.name)}</label>`).join('')}</div>
      <button>Add vendor requests</button></form>`:remaining>0?`<form class="pp-actions pp-allocation-form" data-pp-form="allocate-vendor" data-id="${row.id}">
      ${select('Vendor','vendor_id',[['','Choose a vendor'],...available.map(v=>[v.id,v.name])],'','required')}
      ${input('Seats','count',1,`type="number" min="1" max="${remaining}" required`)}<button>Add vendor allocation</button></form>
      <p class="hint">${remaining} seats remain available to split.</p>`:loadingState('All required seats are allocated in the split.')}</div>`;
  }
  function renderVendorAllocations(row){
    const mail=mailShareProgress(row,allocations),remaining=row.proctors_required-mail.allocated;
    const available=vendors.filter(v=>v.active&&!allocations.some(a=>a.vendor_id===v.id));
    return `<section class="panel pp-detail-panel"><div class="section-heading"><div><h2>Vendor breakdown</h2>
      <p class="hint">${row.proctors_required} required · ${requestSummary(mail)}</p></div>${mailBadge(mail.status)}</div>
      ${available.length?renderVendorRequestForm(row,available,remaining):''}
      ${allocations.length?`<div class="scroll"><table class="activity pp-stage-table"><thead><tr>
      <th>Vendor</th><th>Seats</th><th>Mail status</th><th>Email</th></tr></thead><tbody>
      ${allocations.map(a=>{
        const partner=vendorById(a.vendor_id);
        const full=a.request_mode==='full';
        return `<tr><td><strong>${esc(partner?.name||'Vendor')}</strong><small>${esc(partner?.emails.join(', '))}</small></td>
        <td>${a.shared_at||!partner?.active||full?a.seats:`<form class="pp-actions pp-allocation-form" data-pp-form="edit-allocation" data-id="${a.id}">
        ${input('Seats','count',a.seats,`type="number" min="1" max="${remaining+a.seats}" required`)}
        <button class="secondary">Save</button></form>`}<small>${full?'Full total':'Split'}</small></td>
        <td>${mailBadge(a.shared_at?'shared':'pending')}${a.shared_at?`<small>${esc(a.shared_by_name||'')} · ${esc(dateLabel(a.shared_at)+' '+hhmm(a.shared_at))} IST</small>`:''}</td>
        <td><div class="pp-actions">${partner?.active?button('Open email draft','vendor-draft',a.id,''):''}
        ${partner?button('Copy email','vendor-copy',a.id):''}${!a.shared_at?button('Remove','remove-allocation',a.id):''}</div></td></tr>`;
      }).join('')}</tbody></table></div>`:loadingState(vendors.some(v=>v.active)?'No vendors added to this slot yet.':'Add an active vendor in Settings to start allocating seats.')}
      ${drafts.length?`<details class="pp-bulk"><summary>Email draft history</summary><ul>${drafts.map(d=>`<li>${esc(d.actor_name)} · ${esc(dateLabel(d.opened_at)+' '+hhmm(d.opened_at))} IST · ${d.seats} seats · ${esc(d.recipients.join(', '))}</li>`).join('')}</ul></details>`:''}
      <p class="hint">Opening a draft records who shared it and when. Send the message from your email app.</p></section>`;
  }
  function renderVendorCoverage(assignments){
    const assigned=new Map();
    for(const assignment of assignments){
      const id=proctor(assignment.proctor_id)?.vendor_id;
      if(id)assigned.set(id,(assigned.get(id)||0)+1);
    }
    const requests=new Map(allocations.map(a=>[a.vendor_id,a]));
    const vendorIds=[...new Set([...requests.keys(),...assigned.keys()])];
    if(!vendorIds.length)return '';
    return `<section class="panel pp-detail-panel"><h2>Vendor coverage</h2><div class="scroll"><table class="activity pp-stage-table"><thead><tr>
      <th>Vendor</th><th>Requested</th><th>Assigned</th><th>Coverage</th></tr></thead><tbody>
      ${vendorIds.map(id=>{
        const request=requests.get(id),count=assigned.get(id)||0;
        const status=!count?'No proctors assigned':!request?'Assigned':
          count>request.seats?'Above request':count===request.seats?'Covered':'Partially covered';
        return `<tr><td>${esc(vendorById(id)?.name||'Vendor')}</td>
        <td>${request?.seats??'—'}</td><td>${count}</td><td>${status}</td></tr>`;
      }).join('')}</tbody></table></div></section>`;
  }
  function renderScheduling(row,assignments){
    const {gap,filled,vendor}=staffing(row,assignments);
    return `<section class="panel pp-detail-panel"><div class="section-heading"><div><h2>Assigned proctors</h2>
      <p class="hint">${filled} of ${row.proctors_required} assigned · ${filled-vendor} internal · ${vendor} vendor</p></div>
      <div class="pp-actions"><span class="pp-chip ${gap>0?'pp-short':'pp-full'}">${gap>0?gap+' open':gap<0?-gap+' over':'Fully scheduled'}</span>
      ${assignments.some(a=>proctor(a.proctor_id)?.email)?button('Copy assigned emails','copy-assigned-emails',row.id):''}</div></div>
      <div class="pp-assigned-list">${assignments.map(a=>assignmentRow(a,row)).join('')||loadingState('No proctors assigned yet.')}</div></section>
      <section class="panel pp-detail-panel"><div class="section-heading"><h2>Add proctors</h2>${button('Add by email','new-slot-proctor',row.id)}</div>
      ${assignmentPicker(row)}
      <details class="pp-bulk"><summary>Upload proctors CSV</summary><form data-pp-form="proctors-preview" data-id="${row.id}">
      <label class="field">Proctors CSV<input type="file" name="file" accept=".csv,text/csv" required></label>
      <p class="hint">Use an existing email or provide the name and type for new proctors. Vendor proctors need a vendor from Settings.</p>
      <div class="pp-actions"><button>Preview CSV</button>${button('Download template','proctors-template')}</div>
      </form><div id="ppProctorPreview"></div></details></section>${renderVendorCoverage(assignments)}`;
  }
  function renderProgress(row,assignments){
    const mail=mailShareProgress(row,allocations),logged=assignments.filter(a=>a.logged_in).length;
    const vendorAssigned=staffing(row,assignments).vendor;
    const created=row.created_at?dateLabel(row.created_at)+' · '+hhmm(row.created_at)+' IST':'';
    return `<div class="pp-progress">
      <section class="panel pp-detail-panel"><h3>Requirement</h3><strong>${row.proctors_required} proctors required</strong>
      ${created?`<p class="hint">Added ${esc(created)}</p>`:''}
      <div class="pp-actions">${button('Edit slot','edit-requirement',row.id)}${button('Delete slot','delete-requirement',row.id,'danger')}</div></section>
      <section class="panel pp-detail-panel"><h3>Vendor sharing</h3>${mailBadge(mail.status)}
      <p>${requestSummary(mail)} · ${mail.sent}/${allocations.length} vendor emails shared</p>
      ${button('Manage sharing','open-vendors',row.id)}</section>
      <section class="panel pp-detail-panel"><h3>Scheduling</h3><strong>${assignments.length}/${row.proctors_required} assigned</strong>
      ${vendorAssigned?`<p>${vendorAssigned} vendor proctors assigned</p>`:''}${button('Manage assignments','open-scheduling',row.id)}</section>
      <section class="panel pp-detail-panel"><h3>Login check</h3><strong>${logged}/${assignments.length} logged in</strong>
      <p>${Date.parse(row.slot_start)>Date.now()?'Slot is upcoming':`${assignments.length-logged} awaiting login confirmation`}</p>
      ${button('Check this slot','login-slot',row.id)}</section></div>`;
  }
  function renderDetail(){
    const row=slotById(detailId);
    const back=button('Back to '+pageNames[returnTab],'close-slot');
    if(!row){root.innerHTML=`<div class="panel">${back}${loadingState('This slot is no longer available.')}</div>`;return;}
    const assignments=data.assignments.filter(a=>a.requirement_id===row.id);
    const actions=isQueue(tab)?button('View progress','open-slot',row.id):'';
    const body=tab==='vendor'?renderVendorAllocations(row):tab==='scheduling'?renderScheduling(row,assignments):renderProgress(row,assignments);
    root.innerHTML=`<div class="pp-slot-page"><div class="pp-actions">${back}${actions}${button('Refresh slot','refresh-stage')}</div>
      <section class="panel pp-detail-heading"><h2>${esc(customerName(row))}</h2>
      <p>${esc(dateLabel(row.slot_start)+' · '+slotLabel(row))} IST · ${row.duration_minutes} min</p>
      ${row.remarks?`<p class="hint">${esc(row.remarks)}</p>`:''}</section>${body}</div>`;
    const pickerForm=root.querySelector('[data-pp-form="assign-many"]');
    if(pickerForm)updatePicker(pickerForm);
    if(focusAssignment)focusSlotAssignment();
  }
  let focusAssignment='';
  function focusSlotAssignment(){
    const target=document.getElementById('pp-assignment-'+focusAssignment);
    if(target){target.classList.add('pp-focused-assignment');target.scrollIntoView({block:'nearest'});focusAssignment='';}
  }
  async function refreshDetail(request,id){
    const currentTab=tab;
    const [row,people,shares]=await Promise.all([
      result(table('requirements').select('*').eq('id',id).maybeSingle()),
      currentTab==='vendor'?[]:pages(()=>table('assignments').select('*').eq('requirement_id',id).order('id')),
      pages(()=>table('vendor_allocations').select('*').eq('requirement_id',id).order('created_at').order('id')),
    ]);
    const [overlapping,log]=await Promise.all([
      row&&currentTab==='scheduling'?availability(row):new Map(),
      currentTab==='vendor'&&shares.length?result(table('vendor_drafts').select('*').in('allocation_id',shares.map(share=>share.id)).order('opened_at',{ascending:false}).limit(50)):[],
    ]);
    if(request!==loadNumber||detailId!==id||!visible()||!planner())return;
    data={requirements:row?[row]:[],assignments:people,mail:byRequirement(shares)};
    allocations=shares;drafts=log;busy=overlapping;
    renderDetail();
  }
  async function refresh(){
    const request=++loadNumber,currentTab=tab;
    if(detailId&&planner()){
      await refreshDetail(request,detailId);
      if(request===loadNumber&&alertDay!==dayOf())await refreshAlerts();
      return;
    }
    if(currentTab==='settings'){
      if(visible())renderSettings();
      await refreshAlerts();
      return;
    }
    const range=currentTab==='work'?{from:workDay,to:workDay}:currentTab==='dashboard'?dashboardFilters:
      isQueue(currentTab)?queueFilters[currentTab]:historyFilters;
    const withMail=planner()&&['work','vendor','dashboard'].includes(currentTab);
    const next=currentTab==='login'?
      await scheduleWindow(loginFilters.live?new Date().toISOString():parseIST(loginFilters.from),loginFilters.to?parseIST(loginFilters.to):''):
      await schedule(range.from,range.to,withMail);
    if(request!==loadNumber||tab!==currentTab||!getGrant()||!visible())return;
    data=next;
    if(currentTab==='work')renderSlots();
    else if(currentTab==='login')renderLoginResults();
    else if(isQueue(currentTab))renderQueueResults();
    else if(currentTab==='entries')renderHistory();
    else loadDashboard();
    await refreshAlerts(currentTab==='work'&&workDay===dayOf()?next:undefined);
  }

  function updateTabButtons(){
    for(const b of nav.querySelectorAll('[data-pp-tab]')){
      b.hidden=!planner()&&b.dataset.ppTab!=='work';
      const active=b.dataset.ppTab===tab;
      b.classList.toggle('active',active);
      if(active)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
    }
  }
  async function showTab(next,loginRange=null){
    if(!getGrant())return;
    const request=++navigationNumber;
    loadNumber++;
    tab=planner()?next:'work';
    detailId='';
    if(!loginRange)focusAssignment='';
    data=emptySchedule();
    updateTabButtons();
    if(!catalogReady||planner()&&['work','settings'].includes(tab)){
      if(!catalogReady)root.innerHTML=loadingState('Loading Proctor Planner…');
      await catalog();
      if(request!==navigationNumber||!getGrant()||!visible())return;
    }
    if(tab==='work')renderWork();
    else if(tab==='login'){
      loginFilters=loginRange||fromNow();
      loginMode='all';loginPage=0;
      renderLogin();
    }else if(isQueue(tab)){
      queuePage=0;
      renderQueue();
    }
    else if(tab!=='settings')renderReport(tab==='dashboard');
    connect();
    if(!clockTimer)clockTimer=setInterval(tick,30000);
    await refresh();
  }

  async function openSlot(stage,id,assignmentId=''){
    navigationNumber++;
    returnTab=tab;
    tab=stage;
    detailId=id;
    vendorMode='';
    focusAssignment=assignmentId;
    updateTabButtons();
    root.innerHTML=loadingState('Loading slot…');
    await refresh();
  }

  function requirementValues(values){
    return {customer_id:values.customer_id,slot_start:parseIST(values.date+'T'+values.time),
      duration_minutes:Number(values.duration_minutes),proctors_required:Number(values.proctors_required),
      remarks:String(values.remarks||'').trim()};
  }
  async function saveRequirements(rows,existingId){
    try{
      await rpc('save_slot_rows',{p_rows:existingId?[{...rows[0],id:existingId}]:rows});
    }catch(error){
      if(error.code==='23P01'&&existingId){
        const row=rows[0],window={...row,slot_end:new Date(Date.parse(row.slot_start)+row.duration_minutes*minute).toISOString()};
        const busy=await availability(window,existingId);
        const clash=data.assignments.find(a=>a.requirement_id===existingId&&busy.has(a.proctor_id));
        if(clash)throw Error(overlapsText(clash.proctor_id,busy.get(clash.proctor_id)));
        throw Error('This change overlaps another assignment for a proctor in the slot.');
      }
      throw error;
    }
  }
  async function saveAssignment(values,id){
    try{
      await result(id?table('assignments').update(values).eq('id',id):table('assignments').insert(values));
    }catch(error){
      if(error.code==='23P01'){
        const row=slotById(values.requirement_id);
        const clash=row&&(await availability(row,undefined,id)).get(values.proctor_id);
        throw Error(clash?overlapsText(values.proctor_id,clash):'This proctor already has an overlapping assignment.');
      }
      throw error;
    }
  }

  function inlineEdit(control){
    const isRequirement=historyType==='requirements',id=control.dataset.id;
    const row=data[historyType].find(r=>r.id===id),tr=control.closest('tr');
    if(!row||!tr)return;
    const fields=isRequirement?requirementFields(row):
      select('Proctor','proctor_id',proctors.filter(p=>p.active||p.id===row.proctor_id).map(p=>[p.id,p.name]),row.proctor_id,'required')+
      notes('Remarks',row.remarks);
    tr.innerHTML=`<td colspan="${isRequirement?7:6}"><form class="pp-inline-edit" data-pp-form="${isRequirement?'edit-requirement':'edit-assignment'}" data-id="${id}">${fields}
      <div class="form-actions"><button type="submit">Save changes</button>${button('Cancel','cancel-inline')}</div></form></td>`;
    tr.querySelector('select')?.focus();
  }
  function validateDateRange(values,dashboard){
    const {from,to}=values;
    if(dashboard&&(!from||!to))throw Error('Select both dates for the dashboard.');
    if(from&&to&&from>to)throw Error('The end date must be on or after the start date.');
    if(dashboard&&Date.parse(dayStart(to))-Date.parse(dayStart(from))>13*86400000)throw Error('Choose up to 14 days for the timeline.');
  }

  const columns={
    requirements:['Requirement ID','Customer','Slot start IST','Duration minutes','Proctors required','Vendor status','Shared at IST','Received at IST','Remarks'],
    assignments:['Assignment ID','Requirement ID','Customer','Slot start IST','Proctor ID','Proctor','Type','Logged in','Logged in at IST','Remarks'],
  };
  const fileLocal=value=>value?istInput(value).replace('T',' '):'';
  const fileBoolean=value=>value?'Yes':'No';
  const sheetJS=()=>import(excelUrl);
  function exportRows(){
    const rows=matchingHistory()[historyType];
    return [columns[historyType],...rows.map(row=>{
      if(historyType==='requirements')return [row.id,customerName(row),fileLocal(row.slot_start),row.duration_minutes,row.proctors_required,
        row.vendor_share_status,fileLocal(row.shared_at),fileLocal(row.received_at),row.remarks];
      const slot=slotById(row.requirement_id),person=proctor(row.proctor_id);
      return [row.id,row.requirement_id,customerName(slot),fileLocal(slot.slot_start),row.proctor_id,person?.name,person?.type,
        fileBoolean(row.logged_in),fileLocal(row.logged_in_at),row.remarks];
    })];
  }
  async function exportHistory(format){
    const rows=exportRows(),fileName='proctor-planner-'+historyType;
    if(format==='xlsx'){
      const library=await sheetJS(),book=library.utils.book_new();
      library.utils.book_append_sheet(book,library.utils.aoa_to_sheet(rows),historyType);
      library.writeFileXLSX(book,fileName+'.xlsx');
      return;
    }
    downloadCsv(rows,fileName);
  }
  function openImport(){
    openDialog('Import '+historyType,`<form data-pp-form="import-preview" data-id="${historyType}">
      <p class="hint">Use the columns from an export of this table. Existing IDs update those rows. Leave the first ID column blank to add a row.</p>
      <label class="field">CSV or Excel file<input type="file" name="file" accept=".csv,.xlsx" required></label><button>Preview import</button>
      </form><div id="ppImportPreview"></div>`);
  }
  const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const csvUnescape=value=>String(value??'').replace(/^'(?=[\u0000-\u0020]*[=+\-@])/,'');
  async function readImport(file,type){
    if(file.size>4000000)throw Error('Choose a file under 4 MB.');
    const library=await sheetJS(),spreadsheet=library.read(await file.arrayBuffer(),{type:'array',raw:true});
    const matrix=library.utils.sheet_to_json(spreadsheet.Sheets[spreadsheet.SheetNames[0]],{header:1,raw:true,defval:'',blankrows:false});
    const header=matrix.shift()?.map(value=>String(value).trim().replace(/^\uFEFF/,''));
    if(!header||columns[type].some((name,i)=>header[i]!==name))throw Error('Use the export column names and order for '+type+'.');
    if(!matrix.length||matrix.length>500)throw Error('Import between 1 and 500 rows at a time.');
    const ids=new Set(),isCsv=file.name.toLowerCase().endsWith('.csv');
    return matrix.map((cells,index)=>{
      const value=cells.map(v=>isCsv?csvUnescape(v):String(v??''));
      const line=index+2,id=value[0]?.trim()||crypto.randomUUID();
      const fail=message=>{throw Error(`Row ${line} · ${message}`);};
      if(!uuid.test(id)||ids.has(id))fail('Enter a valid, unique ID or leave it blank.');
      ids.add(id);
      const remarks=String(value[columns[type].length-1]||'');
      if(remarks.length>2000)fail('Remarks must be 2,000 characters or fewer.');
      if(type==='requirements'){
        const client=directory.find(row=>directoryKey(row.name)===directoryKey(value[1]))||customers.find(row=>directoryKey(row.name)===directoryKey(value[1]));
        if(!client)fail('Choose an existing customer name.');
        let start;
        try{start=parseIST(value[2]);}catch{fail('Use YYYY-MM-DD HH:MM for the IST start.');}
        const duration=Number(value[3]),required=Number(value[4]);
        if(!Number.isInteger(duration)||duration<1||duration>1440||!Number.isInteger(required)||required<1||required>10000)fail('Check the duration and proctor count.');
        return {id,customer_id:client.id,slot_start:start,duration_minutes:duration,proctors_required:required,remarks};
      }
      const requirement=value[1]?.trim(),proctorId=value[4]?.trim(),name=value[5]?.trim().toLowerCase();
      const people=proctors.filter(row=>proctorId?row.id===proctorId:row.name.trim().toLowerCase()===name);
      if(!uuid.test(requirement)||people.length!==1)fail('Enter an existing requirement ID and a unique proctor ID or name.');
      const login=value[7]?.trim().toLowerCase()||'no';
      if(!['no','yes','true','false','0','1'].includes(login))fail('Logged in must be Yes or No.');
      return {id,requirement_id:requirement,proctor_id:people[0].id,logged_in:['yes','true','1'].includes(login),remarks};
    });
  }

  let bulkRows=[],importPreview=null,proctorPreview=[];
  function downloadCsv(rows,name){
    const file=new Blob(['\uFEFF',rows.map(row=>row.map(csvCell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
    const link=document.createElement('a');
    link.href=URL.createObjectURL(file);link.download=name+'.csv';link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  function parseProctor(email,name,type,vendorName,index=0){
    const key=directoryKey(email),prefix=index?'Row '+index+' · ':'';
    if(!emailValid(key))throw Error(prefix+'Enter a valid proctor email.');
    const existing=proctors.find(p=>p.email===key);
    if(existing)return {email:key,name:existing.name};
    if(!name||name.trim().length>120||!['internal','vendor'].includes(type))throw Error(prefix+'Enter a name and Internal or Vendor type.');
    const designated=vendors.find(v=>v.active&&(v.id===vendorName||directoryKey(v.name)===directoryKey(vendorName)));
    if(type==='vendor'&&!designated)throw Error(prefix+'Choose an active vendor from the directory.');
    return {email:key,name:name.trim(),type,vendor_id:type==='vendor'?designated.id:null};
  }
  async function assignEmails(rows){
    if(!rows.length)throw Error('Select at least one proctor.');
    if(new Set(rows.map(row=>row.email)).size!==rows.length)throw Error('Each proctor email must appear only once.');
    const slot=detailId;
    let approved=0;
    while(true){
      const response=await rpc('add_proctors',{p_requirement:slot,p_rows:rows,p_approved_extra:approved});
      if(response.saved)break;
      if(detailId!==slot)return false;
      if(!Number.isInteger(response.extra)||response.extra<=approved)throw Error('Refresh the slot and try again.');
      const seats=response.extra===1?'extra seat':'extra seats';
      if(!confirm(`This adds ${response.extra} ${seats} beyond the slot requirement. Increase the requirement from ${response.required} to ${response.new_total} and assign the selected proctors?`))return false;
      approved=response.extra;
    }
    await catalog();
    toast(approved?'Requirement increased and proctors assigned.':rows.length===1?'Proctor assigned.':rows.length+' proctors assigned.');
    return true;
  }
  function vendorAction(vendor,action,count){
    return rpc('change_vendor_allocation',{p_requirement:detailId,p_vendor:vendor,p_action:action,p_count:count??null});
  }
  const onClick=async e=>{
    const control=e.target.closest('[data-pp-action]');
    if(!control||!planner()||control.disabled)return;
    const {ppAction:action,id}=control.dataset;
    control.disabled=true;
    try{
      switch(action){
        case 'new-vendor':if(canManageVendors)editCatalog('vendor');return;
        case 'edit-vendor':if(canManageVendors)editCatalog('vendor',vendorById(id));return;
        case 'requirements-template':downloadCsv([requirementColumns],'worklog-requirements-template');return;
        case 'proctors-template':downloadCsv([proctorColumns],'worklog-proctors-template');return;
        case 'drill':drill=id;loadDashboard();document.getElementById('ppDashboardDetails')?.scrollIntoView({block:'nearest'});return;
        case 'close-drill':drill='';loadDashboard();return;
        case 'open-slot':await openSlot('work',id);return;
        case 'open-vendors':await openSlot('vendor',id);return;
        case 'vendor-mode':vendorMode=id;renderDetail();return;
        case 'open-scheduling':await openSlot('scheduling',id);return;
        case 'open-assignment':{
          const assignment=data.assignments.find(a=>a.id===id);
          if(assignment)await openSlot('scheduling',assignment.requirement_id,assignment.id);
          return;
        }
        case 'login-slot':{
          const row=slotById(id);
          if(!row)return;
          const client=directory.find(c=>c.planner_id===row.customer_id);
          await showTab('login',{live:false,from:istInput(row.slot_start),to:istInput(row.slot_end),customer:client?.id||row.customer_id,slot:row.id});
          return;
        }
        case 'close-slot':await showTab(returnTab);return;
        case 'open-work':await showTab('work');return;
        case 'refresh-stage':await refresh();return;
        case 'clear-proctor-selection':{
          const form=control.closest('form');
          picker.selected.clear();
          for(const box of form.querySelectorAll('[name="email"]'))box.checked=false;
          updatePicker(form);
          form.elements.proctor_search.focus();
          return;
        }
        case 'copy-assigned-emails':{
          const emails=data.assignments.filter(a=>a.requirement_id===id).map(a=>proctor(a.proctor_id)?.email).filter(Boolean);
          if(emails.length)await navigator.clipboard.writeText(emails.join('\n'));
          toast('Assigned emails copied.');
          return;
        }
        case 'stage-page':
          if(tab==='login'){loginPage=Number(id);renderLoginResults();}
          else if(isQueue(tab)){queuePage=Number(id);renderQueueResults();}
          return;
        case 'login-metric':loginMode=id;loginPage=0;renderLoginResults();return;
        case 'login-now':
          loginFilters=fromNow();loginMode='all';loginPage=0;
          renderLogin();await refresh();return;
        case 'new-slot-proctor':
          openDialog('Assign a proctor by email',`<form data-pp-form="assign-email" data-id="${id}">
            ${proctorFields()}<datalist id="ppProctorEmails">${proctors.filter(p=>p.active&&p.email).map(p=>`<option value="${esc(p.email)}">${esc(p.name)}</option>`).join('')}</datalist>
            <p class="hint">The name and type are needed only when this email is new to the directory.</p>
            <button>Assign proctor</button></form>`);
          dialogBody.querySelector('[name="name"]').required=false;
          return;
        case 'new-proctor':editCatalog('proctor');return;
        case 'edit-proctor':editCatalog('proctor',proctor(id));return;
        case 'edit-requirement':{
          const row=slotById(id);
          if(row)openDialog('Edit requirement',`<form data-pp-form="edit-requirement" data-id="${id}">${requirementFields(row)}<button>Save changes</button></form>`);
          return;
        }
        case 'delete-requirement':
          if(!confirm('Delete this slot, its assignments, and its vendor allocation history?'))return;
          await result(table('requirements').delete().eq('id',id));
          if(detailId===id){await showTab(returnTab);return;}
          break;
        case 'remove-assignment':
          if(!confirm('Remove this assignment?'))return;
          await result(table('assignments').delete().eq('id',id));
          break;
        case 'vendor-copy':
        case 'vendor-draft':
        case 'remove-allocation':{
          const allocation=allocations.find(a=>a.id===id),slot=slotById(detailId);
          if(!allocation||!slot)return;
          const partner=vendorById(allocation.vendor_id);
          if(action==='remove-allocation'){await vendorAction(allocation.vendor_id,'remove');break;}
          if(action==='vendor-copy'){
            const {subject,body}=emailFor(slot,partner.name,allocation.seats);
            await navigator.clipboard.writeText(`To: ${partner.emails.join(', ')}\r\nCC: managedservices@talview.com\r\nSubject: ${subject}\r\n\r\n${body}`);
            toast('Vendor email template copied.');return;
          }
          const saved=await vendorAction(allocation.vendor_id,'draft');
          window.location.href=vendorMailto(saved.emails,emailFor(slot,saved.vendor,saved.seats));
          toast('Draft opened and share recorded.');break;
        }
        case 'bulk-save':{
          if(!bulkRows.length)return;
          await saveRequirements(bulkRows);
          const dates=[...new Set(bulkRows.map(row=>dayOf(Date.parse(row.slot_start))))].sort();
          workDay=dates.includes(workDay)?workDay:dates[0];
          toast(`${bulkRows.length} requirements saved.`);
          bulkRows=[];
          await catalog();
          await showTab('work');return;
        }
        case 'proctors-save':
          if(!proctorPreview.length)return;
          if(!await assignEmails(proctorPreview))return;
          proctorPreview=[];
          break;
        case 'history-page':historyPage+=Number(id);renderHistory();return;
        case 'show-history':historyType=id;historyPage=0;renderReport(false);renderHistory();return;
        case 'inline-edit':inlineEdit(control);return;
        case 'cancel-inline':renderHistory();return;
        case 'export':await exportHistory(id);return;
        case 'open-import':importPreview=null;openImport();return;
        case 'import-save':
          if(!importPreview)return;
          try{
            if(importPreview.type==='requirements'){await saveRequirements(importPreview.rows);await catalog();}
            else await result(table('assignments').upsert(importPreview.rows,{onConflict:'id'}));
          }
          catch(error){
            if(error.code==='23P01')throw Error('The import has overlapping proctor assignments. No rows were imported.');
            throw error;
          }
          toast(`${importPreview.rows.length} rows imported.`);
          importPreview=null;
          dialog.close();
          break;
        default:return;
      }
      await refresh();
    }catch(error){reportError(error);}
    finally{control.disabled=false;}
  };

  const onSubmit=async e=>{
    const form=e.target,action=form.dataset.ppForm;
    if(!action)return;
    e.preventDefault();
    if(!planner())return;
    const feedback=dialogBody.querySelector('[data-pp-dialog-error]');
    if(feedback)feedback.hidden=true;
    const submitter=e.submitter||form.querySelector('button[type="submit"],button:not([type])');
    if(submitter?.disabled)return;
    if(submitter)submitter.disabled=true;
    const v=formValues(form),id=form.dataset.id;
    try{
      switch(action){
        case 'create-requirement':{
          const requestId=form.dataset.id||crypto.randomUUID();
          form.dataset.id=requestId;
          await saveRequirements([{...requirementValues(v),id:requestId}]);
          delete form.dataset.id;
          if(root.contains(form)){
            workDay=v.date;
            root.querySelector('#ppWorkDate').value=workDay;
            form.elements.remarks.value='';
          }
          await catalog();
          toast('Requirement saved.');break;
        }
        case 'edit-requirement':
          await saveRequirements([requirementValues(v)],id);
          if(dialog.open)dialog.close();
          await catalog();
          toast('Requirement saved.');break;
        case 'requirements-preview':{
          bulkRows=[];
          const target=root.querySelector('#ppBulkPreview');
          target.replaceChildren();
          const rows=await readRequirementCsv(v.file);
          bulkRows=rows.map(({name,slotStart,duration,count,remarks},index)=>{
            const client=directory.find(row=>directoryKey(row.name)===directoryKey(name));
            if(!client)throw Error('Row '+(index+2)+' · Customer must exist in the shared directory.');
            const minutes=Number(duration||client.default_duration_minutes),seats=Number(count);
            if(!Number.isInteger(minutes)||minutes<1||minutes>1440||!Number.isInteger(seats)||seats<1||seats>10000||remarks.length>2000)
              throw Error('Row '+(index+2)+' · Check the duration, seat count, and remarks.');
            return {id:crypto.randomUUID(),customer_id:client.id,slot_start:slotStart,duration_minutes:minutes,proctors_required:seats,remarks};
          });
          target.innerHTML=`<div class="pp-preview scroll"><ul>${bulkRows.map(row=>`<li>${esc(directory.find(c=>c.id===row.customer_id)?.name)} · ${esc(dateLabel(row.slot_start)+' '+hhmm(row.slot_start))} IST · ${row.proctors_required} seats</li>`).join('')}</ul></div>${button(`Save ${bulkRows.length} requirements`,'bulk-save','','')}`;
          return;
        }
        case 'proctors-preview':{
          const target=root.querySelector('#ppProctorPreview');
          proctorPreview=[];
          target.replaceChildren();
          const rows=await readPlannerCsv(v.file,proctorColumns);
          proctorPreview=rows.map(([email,name,type,vendor],i)=>parseProctor(email,name,directoryKey(type),vendor,i+2));
          target.innerHTML=`<div class="pp-preview scroll"><ul>${proctorPreview.map(person=>`<li>${esc(person.name)} · ${esc(person.email)}</li>`).join('')}</ul></div>${button(`Assign ${proctorPreview.length} proctors`,'proctors-save','','')}`;
          return;
        }
        case 'assign-many':{
          if(assigningSlots.has(id))return;
          assigningSlots.add(id);
          try{
            if(!await assignEmails(new FormData(form).getAll('email').map(email=>({email}))))return;
            if(picker.slot===id)picker.selected.clear();
          }finally{assigningSlots.delete(id);}
          break;
        }
        case 'assign-email':
          if(!await assignEmails([parseProctor(v.email,v.name,v.type,v.vendor_id)]))return;
          dialog.close();break;
        case 'allocate-vendor':await vendorAction(v.vendor_id,'allocate',Number(v.count));break;
        case 'allocate-full-vendors':{
          const selected=new FormData(form).getAll('vendor');
          if(!selected.length)throw Error('Select at least one vendor.');
          await rpc('allocate_full_vendors',{p_requirement:id,p_vendors:selected});
          break;
        }
        case 'edit-allocation':{
          const allocation=allocations.find(a=>a.id===id);
          if(allocation)await vendorAction(allocation.vendor_id,'allocate',Number(v.count));
          break;
        }
        case 'edit-assignment':{
          const row=data.assignments.find(a=>a.id===id);
          if(!row)throw Error('This assignment was removed. Refresh the page.');
          await saveAssignment({requirement_id:row.requirement_id,proctor_id:v.proctor_id,remarks:String(v.remarks||'').trim()},id);
          break;
        }
        case 'queue-filter':
          validateDateRange(v,false);
          queueFilters[tab]=v;queuePage=0;break;
        case 'login-range':
          if(v.to&&Date.parse(parseIST(v.to))<=Date.parse(parseIST(v.from)))throw Error('To must be later than From.');
          loginFilters={...v,live:false};loginMode='all';loginPage=0;
          renderLogin();
          break;
        case 'dashboard-filter':validateDateRange(v,true);dashboardFilters=v;drill='';break;
        case 'history-filter':validateDateRange(v,false);historyFilters=v;historyPage=0;break;
        case 'save-settings':
          await result(table('settings').update({login_alert_minutes:Number(v.login_alert_minutes),short_warning_minutes:Number(v.short_warning_minutes)}).eq('id',1));
          await catalog();
          toast('Settings saved.');break;
        case 'save-vendor':
        case 'save-proctor':{
          const isVendor=action==='save-vendor';
          if(isVendor&&!canManageVendors)throw Error('Tier 1 or Tier 2 access is required to manage vendors.');
          if(!isVendor&&v.type==='vendor'&&!v.vendor_id)throw Error('Choose a vendor from the directory.');
          const target=table(isVendor?'vendors':'proctors');
          const values={name:v.name.trim(),active:v.active==='on',...(isVendor?
            {emails:v.emails.split(',').map(email=>email.trim()).filter(Boolean)}:
            {email:directoryKey(v.email),type:v.type,vendor_id:v.type==='vendor'?v.vendor_id:null})};
          await result((id?target.update(values).eq('id',id):target.insert(values)).select('id').single());
          await catalog();
          dialog.close();
          toast(isVendor?'Vendor saved.':'Proctor saved.');break;
        }
        case 'import-preview':{
          importPreview=null;
          const preview=dialogBody.querySelector('#ppImportPreview');
          preview.replaceChildren();
          importPreview={type:id,rows:await readImport(v.file,id)};
          preview.innerHTML=`<p role="status">${importPreview.rows.length} rows ready to import.</p>${button('Confirm import','import-save','','')}`;
          return;
        }
        default:return;
      }
      await refresh();
    }catch(error){
      const preview=action==='requirements-preview'&&root.querySelector('#ppBulkPreview');
      if(preview)preview.innerHTML=`<p class="error" role="alert">${esc(error.message)}</p>`;
      else reportError(error);
    }
    finally{
      if(submitter)submitter.disabled=false;
      if(action==='assign-many'){
        const current=root.querySelector('[data-pp-form="assign-many"]');
        if(current?.dataset.id===id)updatePicker(current);
      }
    }
  };

  root.addEventListener('click',onClick);
  root.addEventListener('submit',onSubmit);
  root.addEventListener('input',event=>{
    const control=event.target;
    if(control.name!=='proctor_search'||control.form?.dataset.ppForm!=='assign-many')return;
    picker.query=control.value;
    updatePicker(control.form);
  });
  dialogBody.addEventListener('click',onClick);
  dialogBody.addEventListener('submit',onSubmit);
  root.addEventListener('change',async event=>{
    const control=event.target;
    if(control.id==='ppWorkDate'&&control.value){
      workDay=control.value;
      refresh().catch(reportError);
      return;
    }
    const kind=control.form?.dataset.ppForm;
    if(control.name==='email'&&kind==='assign-many'){
      if(control.checked)picker.selected.add(control.value);else picker.selected.delete(control.value);
      updatePicker(control.form);
    }
    if(control.name==='customer_id'&&kind==='create-requirement'){
      const selected=directory.find(row=>row.id===control.value);
      if(selected)control.form.elements.duration_minutes.value=selected.default_duration_minutes;
    }
    if(control.name==='file'&&kind==='requirements-preview'){
      bulkRows=[];
      root.querySelector('#ppBulkPreview').replaceChildren();
    }
    if(control.name==='file'&&kind==='proctors-preview'){
      proctorPreview=[];
      root.querySelector('#ppProctorPreview').replaceChildren();
    }
    const loginId=control.dataset.ppLogin;
    if(!loginId||loginPending.has(loginId))return;
    const auth=authGeneration,loginView=tab==='login',checked=control.checked;
    loginPending.add(loginId);
    control.disabled=true;
    try{
      await rpc('mark_logged_in',{p_assignment:loginId,p_logged_in:checked});
      if(auth!==authGeneration)return;
      if(loginView){
        const saved=await result(table('assignments').select('id,logged_in,logged_in_at').eq('id',loginId).maybeSingle());
        if(auth!==authGeneration)return;
        if(saved){
          data.assignments=data.assignments.map(a=>a.id===loginId?{...a,...saved}:a);
          for(const item of alertRows)if(item.assignment.id===loginId)item.assignment={...item.assignment,...saved};
          alertList();
        }
      }else await refresh();
    }catch(error){control.checked=!checked;reportError(error);}
    finally{
      if(auth===authGeneration){
        loginPending.delete(loginId);
        control.disabled=false;
        if(loginView&&tab==='login')renderLoginResults();
      }
    }
  });
  nav.addEventListener('click',event=>{
    const button=event.target.closest('[data-pp-tab]');
    if(button&&!button.hidden)showTab(button.dataset.ppTab).catch(reportError);
  });
  function openProctorPlanner(){
    if(!getGrant())return;
    activate();
    showTab(tab).catch(reportError);
  }
  openProctorPlanner.syncAccess=()=>{
    if(!planner()){stopMonitoring();return;}
    const auth=authGeneration;
    catalog().then(()=>{
      if(auth!==authGeneration||!planner())return;
      connect();
      if(!clockTimer)clockTimer=setInterval(tick,30000);
      if(alertDay!==dayOf()&&!visible())return refreshAlerts();
    }).catch(error=>{if(visible())reportError(error);});
  };
  return openProctorPlanner;
}
