import {statuses,minute,dayOf,addDays,dayStart,istInput,parseIST,hhmm,dateLabel,slotLabel,
  textEscape as esc,parsePaste,result,pages,byRequirement,conflictIDs} from './proctor-planner-data.js';

const input=(label,name,value='',attrs='')=>`<label class="field">${label}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;
const select=(label,name,options,value='',attrs='')=>`<label class="field">${label}<select name="${name}" ${attrs}>${options.map(([key,text])=>`<option value="${esc(key)}"${String(value)===String(key)?' selected':''}>${esc(text)}</option>`).join('')}</select></label>`;
const notes=(label,value='')=>`<label class="field">${label}<textarea name="remarks" maxlength="2000">${esc(value)}</textarea></label>`;
const button=(label,action,id='',className='secondary')=>`<button type="button" class="${className}" data-pp-action="${action}" data-id="${esc(id)}">${esc(label)}</button>`;
const statusOptions=Object.entries(statuses);
const excelUrl='https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs';
const chartColors=['#236bc7','#138162','#8854b3','#bd651f','#38629a','#bc4371','#4b7b2a','#765b42'];
const chunks=(rows,size)=>Array.from({length:Math.ceil(rows.length/size)},(_,i)=>rows.slice(i*size,(i+1)*size));

export function setupProctorPlanner({supabase,csvCell,toast,getGrant,activate}){
  const root=document.getElementById('ppContent'),nav=document.getElementById('proctorPlannerTabs');
  const dialog=document.getElementById('ppDialog'),dialogBody=document.getElementById('ppDialogContent');
  const visible=()=>document.getElementById('proctorPlannerView').classList.contains('active');
  const planner=()=>getGrant()?.module_role==='planner';
  const firstDay=dayOf();
  let workDay=firstDay,tab='work',data={requirements:[],assignments:[]},customers=[],proctors=[];
  let settings={login_alert_minutes:10,short_warning_minutes:180},catalogReady=false,channel=null,refreshTimer,clockTimer;
  let loadNumber=0,authGeneration=0,alertDay='',alertRows=[],historyType='requirements',historyPage=0,historyFilters={};
  let dashboardFilters={from:firstDay,to:addDays(firstDay,1),customer:''};
  const expanded=new Set(),busyBySlot=new Map();
  let loadDashboard=()=>{};
  const table=(key)=>supabase.from('pp_'+key);
  const customer=id=>customers.find(row=>row.id===id);
  const proctor=id=>proctors.find(row=>row.id===id);
  const customerName=row=>customer(row.customer_id)?.name||'Customer';
  const slotById=id=>data.requirements.find(row=>row.id===id);
  const overlapsText=(person,slot)=>`⚠ ${proctor(person)?.name||'Proctor'} is already assigned to ${slot.customer||customerName(slot)} ${slotLabel(slot)} IST`;
  const customerOptions=(all=false)=>[['',all?'All customers':'Choose a customer'],...customers.filter(row=>all||row.active).map(row=>[row.id,row.name])];
  const reportError=error=>toast(error?.message||'Proctor Planner request failed.');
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
    ]).then(([clients,people,nextSettings])=>{
      if(auth!==authGeneration||!getGrant())return;
      customers=clients;proctors=people;
      if(nextSettings)settings=nextSettings;
      catalogReady=true;
    }).finally(()=>{if(catalogLoad===pending)catalogLoad=null;});
    catalogLoad=pending;
    return pending;
  }
  async function schedule(from,to){
    const requirements=await pages(()=>{
      let query=table('requirements').select('*');
      if(from)query=query.gt('slot_end',dayStart(from)).gte('slot_start',dayStart(addDays(from,-1)));
      if(to)query=query.lt('slot_start',dayStart(addDays(to,1)));
      return query.order('slot_start').order('id');
    });
    const assignments=(await Promise.all(chunks(requirements.map(row=>row.id),100)
      .map(ids=>pages(()=>table('assignments').select('*').in('requirement_id',ids).order('slot_start').order('id'))))).flat();
    return {requirements,assignments};
  }
  function openDialog(title,body){
    document.getElementById('ppDialogTitle').textContent=title;
    dialogBody.innerHTML=body;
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
          const catalogChanged=[...tablesChanged].some(name=>['pp_customers','pp_proctors','pp_settings'].includes(name));
          tablesChanged.clear();
          busyBySlot.clear();pendingPickers.clear();
          try{
            if(catalogChanged)await catalog();
            if(visible()&&(tab!=='settings'||!root.contains(document.activeElement)))await refresh();
            else await refreshAlerts();
          }catch(error){if(visible())reportError(error);}
        },250);
      }).subscribe();
  }
  function stopMonitoring(){
    authGeneration++;catalogLoad=null;
    if(channel){supabase.removeChannel(channel);channel=null;}
    clearInterval(clockTimer);clockTimer=null;
    clearTimeout(refreshTimer);tablesChanged.clear();catalogReady=false;loadNumber++;alertRows=[];alertDay='';
    data={requirements:[],assignments:[]};customers=[];proctors=[];
    expanded.clear();busyBySlot.clear();pendingPickers.clear();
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
    if(!visible()||tab!=='work')return;
    for(const badge of root.querySelectorAll('[data-pp-login-start]'))badge.hidden=Date.now()<Date.parse(badge.dataset.ppLoginStart);
    for(const row of root.querySelectorAll('[data-pp-short-start]')){
      const delta=Date.parse(row.dataset.ppShortStart)-Date.now();
      row.classList.toggle('pp-urgent',delta>=0&&delta<=settings.short_warning_minutes*minute);
    }
  }
  function renderWork(){
    const workingTitle=planner()?'Slots for '+dateLabel(dayStart(workDay)):'My slots '+(workDay===dayOf()?'today':dateLabel(dayStart(workDay)));
    root.innerHTML=`<div class="pp-work ${planner()?'':'pp-readonly'}">${planner()?`<section class="panel"><h2>Requirement Builder</h2>
      <form id="ppRequirementsForm" data-pp-form="create-requirement">${requirementFields({},true)}
      <div class="form-actions"><button type="submit">Save requirement</button></div></form>
      <details class="pp-bulk"><summary>Bulk paste</summary><form data-pp-form="bulk-preview">
      ${select('Customer','customer_id',customerOptions(),'','required')}
      <label class="field">Requirements<textarea name="lines" placeholder="18 DEC 26 5:30 AM  2 Proctor required" required></textarea></label>
      <button type="submit" class="secondary">Preview</button></form><div id="ppBulkPreview"></div></details></section>`:''}
      <section class="panel pp-work-slots"><div class="section-heading"><h2 id="ppWorkTitle">${esc(workingTitle)}</h2>
      <label class="pp-inline-field">Date <input id="ppWorkDate" type="date" value="${workDay}"></label></div>
      ${planner()?button('Copy requirement for vendor','copy-vendor'):''}<div id="ppSlots">${loadingState('Loading slots…')}</div></section></div>`;
  }
  function requirementFields(row={},allowCustomerAdd=false){
    const local=row.slot_start?istInput(row.slot_start):workDay+'T08:00';
    return `<div class="pp-customer-field">${select('Customer','customer_id',customerOptions(Boolean(row.id)),row.customer_id,'required')}${allowCustomerAdd?button('+ Add customer','new-customer'):''}</div>
      <div class="row">${input('Exam date','date',local.slice(0,10),'type="date" required')}${input('Slot start (IST)','time',local.slice(11,16),'type="time" required')}</div>
      <div class="row">${input('Duration (minutes)','duration_minutes',row.duration_minutes??60,'type="number" min="1" max="1440" required')}
      ${input('Proctors required','proctors_required',row.proctors_required??1,'type="number" min="1" max="10000" required')}</div>
      ${select('Vendor share status','vendor_share_status',statusOptions,row.vendor_share_status||'not_needed')}${notes('Remarks',row.remarks)}`;
  }
  function staffing(row,assignments){
    const filled=assignments.length,gap=row.proctors_required-filled;
    return {gap,filled,vendor:assignments.filter(a=>proctor(a.proctor_id)?.type==='vendor').length};
  }
  function assignmentRow(a,row){
    const name=proctor(a.proctor_id)?.name||'Proctor';
    const detail=planner()?proctor(a.proctor_id)?.type||'':'';
    return `<div class="pp-assignment"><div><strong>${esc(name)}</strong>${detail?` <small>${esc(detail)}</small>`:''}
      ${a.remarks?`<small class="pp-assignment-note">${esc(a.remarks)}</small>`:''}</div>
      <label class="pp-login"><input type="checkbox" data-pp-login="${esc(a.id)}" ${a.logged_in?'checked':''}> Logged in</label>
      ${a.logged_in?`<small>${esc(dateLabel(a.logged_in_at)+' '+hhmm(a.logged_in_at)+' IST')}</small>`:
      `<span class="pp-chip pp-short" data-pp-login-start="${esc(row.slot_start)}" ${Date.now()<Date.parse(row.slot_start)?'hidden':''}>⚠ Not logged in</span>`}
      ${planner()?button('Remove','remove-assignment',a.id,'secondary'):''}</div>`;
  }
  const assignmentPicker=row=>{
    const busy=busyBySlot.get(row.id);
    if(!busy)return loadingState('Checking availability…');
    const options=[['','Choose a proctor'],...proctors.filter(p=>p.active&&!busy.has(p.id)).map(p=>[p.id,p.name+' · '+p.type])];
    const conflicts=proctors.filter(p=>p.active&&busy.has(p.id)).map(p=>`<span class="pp-busy" title="${esc(overlapsText(p.id,busy.get(p.id)))}">${esc(p.name)} · ${esc(busy.get(p.id).customer)} ${esc(slotLabel(busy.get(p.id)))} IST</span>`).join('');
    return `<form class="pp-inline-form" data-pp-form="assign" data-id="${esc(row.id)}">
      ${select('Assign proctor','proctor_id',options,'','required')}<button type="submit" ${options.length<2?'disabled':''}>Assign</button></form>
      ${conflicts?`<details class="pp-busy-list"><summary>Unavailable proctors</summary>${conflicts}</details>`:''}`;
  };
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
    container.innerHTML=[...groups].map(([id,slots])=>`<section class="pp-customer-group"><h3>${esc(customer(id)?.name||'Customer')}</h3>
      ${slots.map(row=>{
        const people=assigned.get(row.id)||[];
        if(!planner())return `<article class="pp-my-slot"><strong>${esc(slotLabel(row,workDay))} IST</strong>${people.map(a=>assignmentRow(a,row)).join('')}</article>`;
        const {gap,filled,vendor}=staffing(row,people);
        const status=gap>0?`Short by ${gap}`:gap<0?`Over by ${-gap}`:'Fully staffed';
        const warn=gap>0&&['not_needed','pending'].includes(row.vendor_share_status);
        return `<details class="pp-slot" data-pp-slot="${esc(row.id)}" ${warn?`data-pp-short-start="${esc(row.slot_start)}"`:''} ${expanded.has(row.id)?'open':''}>
          <summary class="pp-slot-summary"><strong>${esc(slotLabel(row,workDay))} IST</strong>
          <span>Required <b>${row.proctors_required}</b></span><span>Assigned <b>${filled}</b> <small>${filled-vendor} internal · ${vendor} vendor</small></span>
          <span>Gap <b>${Math.max(gap,0)}</b></span><span>${esc(statuses[row.vendor_share_status])}</span><span class="pp-chip ${gap>0?'pp-short':gap<0?'pp-over':'pp-full'}">${status}</span></summary>
          <div class="pp-slot-details">${people.map(a=>assignmentRow(a,row)).join('')||loadingState('No proctors assigned yet.')}
          <div data-pp-picker="${esc(row.id)}">${assignmentPicker(row)}</div>
          ${row.remarks?`<p class="hint">${esc(row.remarks)}</p>`:''}
          <div class="pp-actions">${!['shared','received'].includes(row.vendor_share_status)?button('Mark shared with vendor','mark-shared',row.id):''}
          ${row.vendor_share_status==='shared'?button('Mark received','mark-received',row.id):''}
          ${button('Edit','edit-requirement',row.id)}${button('Delete','delete-requirement',row.id,'danger')}</div></div></details>`;
      }).join('')}</section>`).join('');
    tick();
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
      if(filters.customer&&row.customer_id!==filters.customer)return false;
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
    const conflict=conflictIDs(assignments);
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
    const slots=data.requirements.filter(row=>!dashboardFilters.customer||row.customer_id===dashboardFilters.customer);
    const slotMap=new Map(slots.map(row=>[row.id,row]));
    const assignments=data.assignments.filter(a=>slotMap.has(a.requirement_id));
    const people=byRequirement(assignments),required=slots.reduce((n,row)=>n+row.proctors_required,0);
    const gap=slots.reduce((n,row)=>n+Math.max(0,row.proctors_required-(people.get(row.id)||[]).length),0);
    const loginCount=assignments.filter(a=>a.logged_in).length;
    const cards=[['Required',required],['Assigned',assignments.length],['Gap',gap],['Fill rate',required?Math.round((required-gap)/required*100)+'%':'—'],
      ['Vendor seats',assignments.filter(a=>proctor(a.proctor_id)?.type==='vendor').length],['Logged-in rate',assignments.length?Math.round(loginCount/assignments.length*100)+'%':'—'],
      ['Active overlaps',conflictIDs(assignments).size],['Pending vendor shares',slots.filter(r=>r.vendor_share_status==='pending').length]];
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
      if(row.vendor_share_status==='pending')entries.push([row,'Vendor share pending']);
      if(start<=now&&end>now)current.filter(a=>!a.logged_in).forEach(a=>entries.push([row,`${proctor(a.proctor_id)?.name||'Proctor'} · Not logged in`]));
      return entries;
    });
    pane.innerHTML=`<div class="pp-kpis">${cards.map(([label,value])=>`<div class="stat"><strong>${value}</strong>${label}</div>`).join('')}</div>
      ${timeline(slots,assignments)}
      <div class="pp-charts">
      <section class="pp-chart"><h3>Required vs assigned by customer</h3>${byCustomer.map(([name,req,got])=>`<h4>${esc(name)}</h4>${bar('Required',req,maxCustomer)}${bar('Assigned',got,maxCustomer,'#138162')}`).join('')||loadingState('No requirements.')}</section>
      <section class="pp-chart"><h3>Demand by hour (IST)</h3>${demand.map(([hour,value])=>bar(hour,value,maxDemand,'#236bc7',String(+value.toFixed(1)))).join('')}</section>
      <section class="pp-chart"><h3>Utilisation hours per proctor</h3><p class="hint">Blue = Internal · Purple = Vendor</p>${utilisation.map(([p,value])=>bar(p?.name||'Proctor',value,maxUsage,p?.type==='vendor'?'#8854b3':'#236bc7',String(+value.toFixed(1)))).join('')||loadingState('No assignments.')}</section></div>
      <section class="pp-chart"><h3>Needs attention</h3>${attention.length?`<div class="scroll"><table class="activity"><thead><tr><th>Customer</th><th>Slot (IST)</th><th>Issue</th></tr></thead><tbody>${attention.map(([row,issue])=>`<tr><td>${esc(customerName(row))}</td><td>${esc(dateLabel(row.slot_start)+' '+slotLabel(row))}</td><td>${esc(issue)}</td></tr>`).join('')}</tbody></table></div>`:loadingState('No issues in this range.')}</section>`;
  };

  function renderSettings(){
    const listing=(rows,action,description)=>rows.map(row=>`<div class="pp-setting"><div><strong>${esc(row.name)}</strong>
      <small>${esc(description(row))} · ${row.active?'Active':'Inactive'}</small></div>${button('Edit',action,row.id)}</div>`).join('');
    root.innerHTML=`<div class="pp-settings settings-grid"><section class="panel"><div class="section-heading"><h2>Customers</h2>${button('Add customer','new-customer')}</div>
      ${listing(customers,'edit-customer',row=>row.default_duration_minutes+' min default')}</section>
      <section class="panel"><div class="section-heading"><h2>Proctors</h2>${button('Add proctor','new-proctor')}</div>
      ${listing(proctors,'edit-proctor',row=>[row.type,row.vendor_name,row.email].filter(Boolean).join(' · '))}</section>
      <section class="panel"><h2>Alerts</h2><form data-pp-form="save-settings">
      ${input('Login alert delay (minutes)','login_alert_minutes',settings.login_alert_minutes,'type="number" min="0" max="1440" required')}
      ${input('Short and unshared warning window (minutes)','short_warning_minutes',settings.short_warning_minutes,'type="number" min="0" max="1440" required')}
      <button>Save settings</button></form></section></div>`;
  }
  function editCatalog(type,row={}){
    const fields=type==='customer'?input('Default duration (minutes)','default_duration_minutes',row.default_duration_minutes??60,'type="number" min="1" max="1440" required'):
      input('Email','email',row.email,'type="email" maxlength="254"')+select('Type','type',[['internal','Internal'],['vendor','Vendor']],row.type||'internal')+
      input('Vendor name','vendor_name',row.vendor_name,'maxlength="120"');
    openDialog((row.id?'Edit ':'Add ')+type,`<form data-pp-form="save-${type}" data-id="${esc(row.id)}">${input('Name','name',row.name,'required maxlength="120"')}
      ${fields}<label class="pp-login"><input name="active" type="checkbox" ${row.active!==false?'checked':''}> Active</label><div class="form-actions"><button>Save</button></div></form>`);
  }
  async function refresh(){
    const request=++loadNumber,currentTab=tab;
    if(currentTab==='settings'){
      if(visible())renderSettings();
      await refreshAlerts();
      return;
    }
    const range=currentTab==='work'?{from:workDay,to:workDay}:currentTab==='dashboard'?dashboardFilters:historyFilters;
    const next=await schedule(range.from,range.to);
    if(request!==loadNumber||tab!==currentTab||!getGrant()||!visible())return;
    data=next;
    if(currentTab==='work'){
      renderSlots();
      await Promise.all(next.requirements.filter(row=>planner()&&expanded.has(row.id)).map(row=>loadPicker(row)));
    }else if(currentTab==='entries')renderHistory();
    else loadDashboard();
    await refreshAlerts(currentTab==='work'&&workDay===dayOf()?next:undefined);
  }

  async function showTab(next){
    if(!getGrant())return;
    tab=planner()?next:'work';
    for(const b of nav.querySelectorAll('[data-pp-tab]')){
      b.hidden=!planner()&&b.dataset.ppTab!=='work';
      const active=b.dataset.ppTab===tab;
      b.classList.toggle('active',active);
      if(active)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');
    }
    if(!catalogReady){
      root.innerHTML=loadingState('Loading Proctor Planner…');
      await catalog();
      if(!getGrant()||!visible())return;
    }
    if(tab==='work')renderWork();
    else if(tab!=='settings')renderReport(tab==='dashboard');
    connect();
    if(!clockTimer)clockTimer=setInterval(tick,30000);
    await refresh();
  }

  const pendingPickers=new Map();
  async function loadPicker(row){
    if(busyBySlot.has(row.id)||pendingPickers.has(row.id))return;
    const request=loadNumber,loading=availability(row);
    pendingPickers.set(row.id,loading);
    try{
      const busy=await loading;
      if(request!==loadNumber||!visible()||tab!=='work')return;
      busyBySlot.set(row.id,busy);
      const picker=root.querySelector(`[data-pp-picker="${row.id}"]`);
      if(picker)picker.innerHTML=assignmentPicker(row);
    }catch(error){
      if(request!==loadNumber)return;
      const picker=root.querySelector(`[data-pp-picker="${row.id}"]`);
      if(picker)picker.innerHTML=loadingState(error.message);
    }finally{
      if(pendingPickers.get(row.id)===loading)pendingPickers.delete(row.id);
    }
  }

  function requirementValues(values){
    return {customer_id:values.customer_id,slot_start:parseIST(values.date+'T'+values.time),
      duration_minutes:Number(values.duration_minutes),proctors_required:Number(values.proctors_required),
      vendor_share_status:values.vendor_share_status,remarks:String(values.remarks||'').trim()};
  }
  async function saveRequirements(rows,existingId){
    try{
      if(existingId)await result(table('requirements').update(rows[0]).eq('id',existingId));
      else await result(table('requirements').insert(rows));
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
      `<label class="pp-login"><input name="logged_in" type="checkbox" ${row.logged_in?'checked':''}> Logged in</label>`+notes('Remarks',row.remarks);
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
    const file=new Blob(['\uFEFF',rows.map(row=>row.map(csvCell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
    const link=document.createElement('a');
    link.href=URL.createObjectURL(file);
    link.download=fileName+'.csv';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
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
        const client=customers.find(row=>row.name.trim().toLowerCase()===value[1]?.trim().toLowerCase());
        if(!client)fail('Choose an existing customer name.');
        let start;
        try{start=parseIST(value[2]);}catch{fail('Use YYYY-MM-DD HH:MM for the IST start.');}
        const duration=Number(value[3]),required=Number(value[4]),status=value[5]?.trim().toLowerCase()||'not_needed';
        if(!Number.isInteger(duration)||duration<1||duration>1440||!Number.isInteger(required)||required<1||required>10000||!Object.hasOwn(statuses,status))fail('Check the duration, proctor count, and vendor status.');
        return {id,customer_id:client.id,slot_start:start,duration_minutes:duration,proctors_required:required,vendor_share_status:status,remarks};
      }
      const requirement=value[1]?.trim(),proctorId=value[4]?.trim(),name=value[5]?.trim().toLowerCase();
      const people=proctors.filter(row=>proctorId?row.id===proctorId:row.name.trim().toLowerCase()===name);
      if(!uuid.test(requirement)||people.length!==1)fail('Enter an existing requirement ID and a unique proctor ID or name.');
      const login=value[7]?.trim().toLowerCase()||'no';
      if(!['no','yes','true','false','0','1'].includes(login))fail('Logged in must be Yes or No.');
      return {id,requirement_id:requirement,proctor_id:people[0].id,logged_in:['yes','true','1'].includes(login),remarks};
    });
  }

  let bulkRows=[],importPreview=null;
  const onClick=async e=>{
    const control=e.target.closest('[data-pp-action]');
    if(!control||!planner()||control.disabled)return;
    const {ppAction:action,id}=control.dataset;
    control.disabled=true;
    try{
      switch(action){
        case 'new-customer':editCatalog('customer');return;
        case 'edit-customer':editCatalog('customer',customer(id));return;
        case 'new-proctor':editCatalog('proctor');return;
        case 'edit-proctor':editCatalog('proctor',proctor(id));return;
        case 'edit-requirement':{
          const row=slotById(id);
          if(row)openDialog('Edit requirement',`<form data-pp-form="edit-requirement" data-id="${id}">${requirementFields(row)}<button>Save changes</button></form>`);
          return;
        }
        case 'delete-requirement':
          if(!confirm('Delete this requirement and its assignments?'))return;
          await result(table('requirements').delete().eq('id',id));
          break;
        case 'remove-assignment':
          if(!confirm('Remove this assignment?'))return;
          await result(table('assignments').delete().eq('id',id));
          break;
        case 'mark-shared':
        case 'mark-received':
          await result(table('requirements').update({vendor_share_status:action==='mark-shared'?'shared':'received'}).eq('id',id));
          break;
        case 'copy-vendor':{
          const people=byRequirement(data.assignments);
          const rows=data.requirements.flatMap(row=>{
            const {gap}=staffing(row,people.get(row.id)||[]);
            return gap>0?[`${customerName(row)} · ${dateLabel(row.slot_start)} · ${slotLabel(row)} IST · ${row.duration_minutes} min · ${gap} proctor${gap===1?'':'s'} needed`]:[];
          });
          if(!rows.length){toast('No short slots to copy.');return;}
          await navigator.clipboard.writeText(rows.join('\n'));
          toast('Vendor requirements copied.');return;
        }
        case 'bulk-save':
          if(!bulkRows.length)return;
          await saveRequirements(bulkRows);
          bulkRows=[];
          root.querySelector('[name="lines"]').value='';
          root.querySelector('#ppBulkPreview').replaceChildren();
          toast('Requirements saved.');
          break;
        case 'history-page':historyPage+=Number(id);renderHistory();return;
        case 'show-history':historyType=id;historyPage=0;renderReport(false);renderHistory();return;
        case 'inline-edit':inlineEdit(control);return;
        case 'cancel-inline':renderHistory();return;
        case 'export':await exportHistory(id);return;
        case 'open-import':importPreview=null;openImport();return;
        case 'import-save':
          if(!importPreview)return;
          try{await result(table(importPreview.type).upsert(importPreview.rows,{onConflict:'id'}));}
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
      busyBySlot.clear();pendingPickers.clear();
      await refresh();
    }catch(error){reportError(error);}
    finally{control.disabled=false;}
  };

  const onSubmit=async e=>{
    const form=e.target,action=form.dataset.ppForm;
    if(!action)return;
    e.preventDefault();
    if(!planner())return;
    const submitter=e.submitter||form.querySelector('button[type="submit"],button:not([type])');
    if(submitter?.disabled)return;
    if(submitter)submitter.disabled=true;
    const v=formValues(form),id=form.dataset.id;
    try{
      switch(action){
        case 'create-requirement':
        case 'edit-requirement':
          await saveRequirements([requirementValues(v)],id);
          if(dialog.open)dialog.close();
          if(action==='create-requirement'){
            workDay=v.date;
            root.querySelector('#ppWorkDate').value=workDay;
            form.elements.remarks.value='';
          }
          toast('Requirement saved.');break;
        case 'bulk-preview':{
          const client=customer(v.customer_id);
          if(!client?.active)throw Error('Choose an active customer.');
          bulkRows=parsePaste(v.lines).map(row=>({...row,customer_id:client.id,duration_minutes:client.default_duration_minutes}));
          root.querySelector('#ppBulkPreview').innerHTML=`<div class="pp-preview scroll"><ul>${bulkRows.map(row=>`<li>${esc(dateLabel(row.slot_start))} · ${esc(hhmm(row.slot_start))} IST · ${row.proctors_required} required</li>`).join('')}</ul></div>${button(`Save ${bulkRows.length} requirements`,'bulk-save','','')}`;
          return;
        }
        case 'assign':await saveAssignment({requirement_id:id,proctor_id:v.proctor_id});break;
        case 'edit-assignment':{
          const row=data.assignments.find(a=>a.id===id);
          if(!row)throw Error('This assignment was removed. Refresh the page.');
          await saveAssignment({requirement_id:row.requirement_id,proctor_id:v.proctor_id,remarks:String(v.remarks||'').trim(),logged_in:v.logged_in==='on'},id);
          break;
        }
        case 'dashboard-filter':validateDateRange(v,true);dashboardFilters=v;break;
        case 'history-filter':validateDateRange(v,false);historyFilters=v;historyPage=0;break;
        case 'save-settings':
          await result(table('settings').update({login_alert_minutes:Number(v.login_alert_minutes),short_warning_minutes:Number(v.short_warning_minutes)}).eq('id',1));
          await catalog();
          toast('Settings saved.');break;
        case 'save-customer':
        case 'save-proctor':{
          const isCustomer=action==='save-customer',target=table(isCustomer?'customers':'proctors');
          const values={name:v.name.trim(),active:v.active==='on',...(isCustomer?
            {default_duration_minutes:Number(v.default_duration_minutes)}:{email:v.email.trim()||null,type:v.type,vendor_name:v.vendor_name.trim()||null})};
          const saved=await result((id?target.update(values).eq('id',id):target.insert(values)).select('id').single());
          await catalog();
          dialog.close();
          if(isCustomer&&tab==='work'){
            const main=root.querySelector('#ppRequirementsForm');
            for(const input of root.querySelectorAll('select[name="customer_id"]')){
              const selected=input===main?.elements.customer_id&&values.active?saved.id:input.value;
              input.replaceChildren(...customerOptions().map(([value,label])=>new Option(label,value,false,value===selected)));
              input.dispatchEvent(new Event('change',{bubbles:true}));
            }
          }
          toast(isCustomer?'Customer saved.':'Proctor saved.');break;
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
      busyBySlot.clear();pendingPickers.clear();
      await refresh();
    }catch(error){reportError(error);}
    finally{if(submitter)submitter.disabled=false;}
  };

  root.addEventListener('click',onClick);
  root.addEventListener('submit',onSubmit);
  dialogBody.addEventListener('click',onClick);
  dialogBody.addEventListener('submit',onSubmit);
  root.addEventListener('toggle',event=>{
    const {ppSlot:id}=event.target.dataset;
    if(!id||!planner()||!visible()||tab!=='work')return;
    if(event.target.open){
      expanded.add(id);
      const row=slotById(id);
      if(row)loadPicker(row);
    }else expanded.delete(id);
  },true);
  root.addEventListener('input',event=>{
    const form=event.target.closest('[data-pp-form="bulk-preview"]');
    if(!form)return;
    bulkRows=[];
    root.querySelector('#ppBulkPreview').replaceChildren();
  });
  root.addEventListener('change',async event=>{
    const control=event.target;
    if(control.id==='ppWorkDate'&&control.value){
      workDay=control.value;
      busyBySlot.clear();pendingPickers.clear();
      refresh().catch(reportError);
      return;
    }
    if(control.name==='customer_id'&&control.form?.id==='ppRequirementsForm'){
      const client=customer(control.value);
      if(client)control.form.elements.duration_minutes.value=client.default_duration_minutes;
    }
    if(!control.dataset.ppLogin)return;
    control.disabled=true;
    try{
      await result(supabase.rpc('pp_mark_logged_in',{p_assignment:control.dataset.ppLogin,p_logged_in:control.checked}));
      await refresh();
    }catch(error){control.checked=!control.checked;reportError(error);}
    finally{control.disabled=false;}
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
