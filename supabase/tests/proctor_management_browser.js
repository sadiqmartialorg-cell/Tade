// Synthetic Supabase client and headless smoke test. Use only in a disposable copy of index.html.
const id='e84c4224-93c4-4fa4-a7f8-c10fcc29008d';
const proctor={id:'e84c4224-93c4-4fa4-a7f8-c10fcc29008c',name:'Synthetic Sai Proctor',reference:'E84C4224',vendor:'Sai',email:'synthetic@example.test'};
const vendorId='e84c4224-93c4-4fa4-a7f8-c10fcc29008b';
const role=new URL(location.href).searchParams.get('fixture');
const vendor=role==='entry'||role==='changes'||role==='vendor'||role==='email'||role==='directory-vendor';
let correction='temporary@dummy.invalid';
const module={key:'proctor_management',name:'Proctor Management'};
const booked=()=>localStorage.getItem('worklog-pm-booked')==='yes';
const summary=()=>({id,reference:'TV-001',customer:'GMAT',starts_at:'2031-06-03T03:30:00Z',
  timezone:'Asia/Kolkata',state:role==='entry'||role==='changes'?'open':'draft',filled:booked(),past:false,
  ...(role==='compact'?{state:'open',progress:
    ['1P1','A&M','ATS','Avner','Awign','Felidea','Sai','TSN'].map((vendor_name,i)=>({
      vendor_id:vendorId,vendor_name,quota:4,submitted:i===3?4:0,confirmed:0,
      closed_at:i===6?'2031-06-01':null,shortage:i===6?4:0,withdrawn:0,
    }))}:{}),
  ...(vendor?{invitation:role==='entry'?{available:true,remaining:2,quota:2,submitted:0}:null}:{required:role==='roster'?6:1,nominations:0,assigned:Number(booked()),remaining:role==='roster'?6:Number(!booked()),mode:role==='compact'?'fixed':'shared',
    review:0,revision:booked()?3:2,unanswered:0,shortage:0})});
export function createClient() {
  return {auth:{onAuthStateChange(){},getSession:async()=>({data:{session:{access_token:'synthetic'}}})},
    functions:{invoke:async(name,{body})=>{
      if(role==='batch'&&body.action==='publish_batch'){
        const rows=body.args.rows;
        if(rows.length!==2||rows[0].vendors[0]?.id!==vendorId||rows[0].vendors[0]?.quota!==2||
          rows[1].vendors[0]?.id!==vendorId||rows[1].vendors[0]?.quota!==null) return {error:{message:'Quota must total 2'}};
        sessionStorage.setItem('worklog-batch-published','yes');
        return {data:{saved:rows,mail:{accepted:1,pending:0,missing:0,check:0}}};
      }
      if(role==='notify'&&body.action==='publish'){
        if(name!=='worklog-operations'||body.args.id!==id||body.args.vendors.length!==1||body.args.vendors[0].id!==vendorId)
          return {error:{message:'Wrong publication scope'}};
        sessionStorage.setItem('worklog-test-published',String(Number(sessionStorage.getItem('worklog-test-published'))+1));
        return {data:{saved:{id,revision:3},mail:{accepted:2,pending:0,missing:1,check:0}}};
      }
      return {data:body.action==='bootstrap'?{
      user:{id,name:vendor?'Synthetic vendor':'Synthetic manager',jobRole:vendor?'Vendor':'Manager',
        roles:vendor?['Vendor']:['Manager','User Admin']},modules:role==='ungranted'?[]:[module],config:{},
      sessions:[],serverNow:'2026-12-31T00:00:00Z',
    }:body.action==='list_roles'?[{name:'Vendor',rank:10000,is_access_role:false},{name:'Manager',rank:1,is_access_role:false}]
     :body.action==='list_users'?[]:body.action==='list_modules'?[module]:{items:[],notifications:[]}}
    }},
    rpc:async(name,{p_action:action,p_args:args})=>{
      if(action==='context') return {data:{vendor,manage:!vendor,customers:['GMAT','Reporting only'],ms_customers:['GMAT','Learnosity'],accounts:[],vendors:vendor?[]:[
        {id:vendorId,name:'Sai',code:'SAI',contacts:[],active:true,internal:false}]}};
      if(action==='directory'&&role?.startsWith('directory-')){
        const rows=Array.from({length:51},(_,i)=>({...proctor,id:'person-'+i,reference:'P'+i,name:'Candidate '+i,
          email:vendor?undefined:'candidate'+i+'@example.test',certifications:['gmat'],active:true,placeholder:false}));
        return {data:(args.search?rows.filter(p=>p.name===args.search):rows).slice(args.offset||0,(args.offset||0)+50)};
      }
      if(action==='directory') return {data:[{...proctor,email:undefined,certifications:['gmat'],active:true,placeholder:correction.endsWith('@dummy.invalid')}]};
      if(action==='proctor_email'&&args.id===proctor.id) return {data:{id:proctor.id,name:proctor.name,email:correction,placeholder:correction.endsWith('@dummy.invalid')}};
      if(action==='update_proctor_email'&&args.id===proctor.id&&args.previous_email===correction&&args.email==='updated@synthetic.org'){
        correction=args.email;
        return {data:{id:proctor.id}};
      }
      if(action==='vendor_options') return {data:{vendors:[{id:vendorId,name:'Sai'}],links:{}}};
      if(action==='save_requirement'&&args.id===id&&args.local_start==='2031-06-04T00:15'&&args.timezone==='Asia/Kolkata') {
        localStorage.setItem('worklog-slot-saved','yes');
        return {data:{id}};
      }
      if(action==='quick_requirements') {
        if(args.rows.length!==2||args.rows[0].local_start!=='2095-04-22T13:00'||args.rows[1].local_start!=='2095-04-22T14:00'
          ||args.rows[0].mode!=='fixed'||args.rows[1].customer!=='Learnosity'||args.rows[0].required!=='2')
          return {error:{message:'Invalid save payload'}};
        localStorage.setItem('worklog-test-rows','2');
        return {data:[{id,reference:'TV-001',revision:2},{id:vendorId,reference:'TV-002',revision:2}]};
      }
      if(action==='utilization') return {data:[{person_id:proctor.id,name:proctor.name,vendor:proctor.vendor,
        minutes:90,date:args.month+'-05',starts_at:'2031-06-03T03:30:00Z',timezone:'Asia/Kolkata',reference:'TV-001'}]};
      if(action==='reopen'&&role==='compact'){
        if(args.id===id&&args.revision===summary().revision&&args.vendor_id===vendorId){
          sessionStorage.setItem('worklog-test-reopened','yes');
          return {data:{id}};
        }
        return {error:{message:'Wrong slot or vendor'}};
      }
      if(action==='list') return {data:vendor&&!booked()&&!['changes','entry'].includes(role)?[]:[summary()]};
      if(action==='detail') return {data:{...summary(),instructions:'',notes:vendor?'':'Private test note',vendors:[],
        people:role==='roster'?Array.from({length:7},(_,i)=>({person_id:String(i),name:'Candidate '+i,reference:'R'+i,
          vendor:i<4?'Sai':'Other',status:'pending',certified:i!==5,withdrawn:i===6})):booked()||role==='changes'?[{person_id:proctor.id,name:proctor.name,reference:proctor.reference,vendor:'Sai',vendor_id:vendorId,
          source:'talview_direct',status:'assigned',certified:true}]:[]}};
      if(action==='candidates') return {data:[proctor]};
      if(action==='decision'&&args.decision==='direct_assign'&&args.ids.length===1&&args.ids[0]===proctor.id&&args.revision===2) {
        localStorage.setItem('worklog-pm-booked','yes');
        return {data:{id,revision:3}};
      }
      return {error:{message:'Unexpected fixture call '+action}};
    }};
}

window.addEventListener('DOMContentLoaded',async()=>{
  const check=(ok,label)=>{if(!ok)throw Error(label);};
  const delay=()=>new Promise(resolve=>setTimeout(resolve,40));
  const button=label=>Array.from((document.querySelector('dialog[open]')||document).querySelectorAll('button')).find(node=>!node.closest('[hidden]')&&node.textContent.trim()===label);
  async function click(label) {
    for(let tries=0;tries<20&&!button(label);tries++) await delay();
    const target=button(label);
    check(target,'Missing button '+label);
    target.click();
    await delay();
  }
  try {
    if(role?.startsWith('directory-')){
      let captured;
      const objectUrl=URL.createObjectURL;
      URL.createObjectURL=blob=>{captured=blob;return objectUrl(blob)};
      HTMLAnchorElement.prototype.click=function(){};
      const command=async name=>{
        document.querySelector('[data-pm="'+name+'"]').click();
        await delay();
      };
      const apply=async()=>{
        document.querySelector('[data-form=list]').requestSubmit();
        await delay();
      };
      if(!vendor){
        const status=document.querySelector('.pm-requirement-status');
        check(status?.textContent==='Draft'&&getComputedStyle(status).borderTopWidth==='1px','Missing noticeable status');
        const form=document.querySelector('[data-form=list]');
        form.elements.search.value='GMAT';
        form.elements.from.value='2031-06-01';
        await apply();
        await command('clear-filters');
        check(!document.querySelector('[data-form=list]').elements.search.value&&
          !document.querySelector('[data-form=list]').elements.from.value,'Requirement filters not cleared');
        await command('detail');
        check(document.querySelector('.pm-slot-summary .pm-requirement-status'),'Detail missing status pill');
      }
      document.querySelector('#pmTabs [data-value=directory]').click();
      await delay();
      await command('page');
      check(document.querySelector('.pm-pager').textContent.includes('51–51'),'Directory pagination missing');
      await command('clear-filters');
      check(document.querySelector('.pm-pager').textContent.includes('1–50'),'Clear did not reset pagination');
      document.querySelector('[data-form=list]').elements.search.value='Candidate 50';
      await apply();
      await command('directory-export');
      const filtered=await captured.text();
      check(filtered.split('\r\n').length===2&&filtered.includes('Candidate 50'),'Filtered directory export incorrect');
      await command('clear-filters');
      await command('directory-export');
      const all=await captured.text();
      check(all.split('\r\n').length===52&&all.includes('Candidate 50'),'Export dropped later pages');
      check(all.includes('GMAT / GMAC')&&all.includes('Email on file'),'Directory metadata missing');
      check(vendor?!all.includes('@example.test'):all.includes('candidate50@example.test'),'Directory email visibility incorrect');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='notify'){
      sessionStorage.removeItem('worklog-test-published');
      await click('TV-001 GMAT');
      await click('Review & publish');
      check(!document.querySelector('#pmDialog').open&&document.querySelector('.pm-publish-review'),'Review should be a full page');
      check(!sessionStorage.getItem('worklog-test-published'),'Review alone sent an invitation');
      await click('Publish requirement');
      check(sessionStorage.getItem('worklog-test-published')==='1','Expected one on-publish request');
      check(document.body.textContent.includes('2 accepted by Mailgun')&&document.body.textContent.includes('1 missing vendor contact'),'Missing mail feedback');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='roster'){
      await click('TV-001 GMAT');
      const head=document.querySelector('#pmRoster th input[type=checkbox]');
      const selected=()=>document.querySelectorAll('[name=pmRosterSelection]:checked').length;
      const filter=document.querySelector('#pmRosterSearch');
      check(head&&!head.checked&&!head.indeterminate,'Header checkbox missing or checked');
      head.click();
      check(selected()===6&&head.checked,'Select all should exclude withdrawn bookings');
      document.querySelector('[name=pmRosterSelection]').click();
      check(!head.checked&&head.indeterminate&&selected()===5,'Mixed selection missing');
      head.click();
      head.click();
      check(!selected()&&!head.indeterminate,'Deselect all failed');
      filter.value='sai';
      filter.dispatchEvent(new Event('input'));
      head.click();
      check(selected()===4&&head.checked,'Hidden nominees included');
      filter.value='';
      filter.dispatchEvent(new Event('input'));
      check(head.indeterminate&&selected()===4,'Filtered choices lost');
      await click('Clear selection');
      check(!head.checked&&!head.indeterminate&&!selected(),'Clear selection did not reset header');
      await click('Select eligible');
      check(selected()===5&&head.indeterminate,'Eligibility bypassed');
      filter.value='no matches';
      filter.dispatchEvent(new Event('input'));
      check(head.disabled&&!selected(),'Empty filter permits hidden assignment');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='compact'){
      const chart=document.querySelector('[data-pm=progress]');
      check(chart?.querySelectorAll('.pm-vendor-bar').length===8,'Missing vendor columns');
      const row=chart.closest('tr');
      check(row.offsetHeight<=65,'Row too tall '+row.offsetHeight);
      const fullBar=chart.querySelectorAll('.pm-bar-track span')[3];
      check(fullBar.offsetHeight===fullBar.parentElement.offsetHeight&&fullBar.offsetHeight>0,'Full bar missing');
      check(chart.querySelector('.pm-bar-track span').offsetHeight===0,'Empty response has a fill');
      chart.click();
      await delay();
      check(document.querySelectorAll('#pmDialog tbody tr').length===8,'Missing breakdown');
      check(button('Reopen')&&button('Reallocate quotas'),'Response actions missing');
      await click('Reallocate quotas');
      check(document.querySelector('#pmDialog form').dataset.form==='reallocate','Quota editor missing');
      await click('Close');
      chart.click();
      await delay();
      await click('Reopen');
      sessionStorage.removeItem('worklog-test-reopened');
      await click('Reopen vendor response');
      check(sessionStorage.getItem('worklog-test-reopened')==='yes','Wrong requirement for reopen');
      const detail=button('TV-001 GMAT');
      check(detail?.getAttribute('aria-label')==='Open requirement TV-001 GMAT','Missing requirement action');
      check(getComputedStyle(detail,'::after').content!=='none','Missing chevron');
      detail.closest('tr').cells[1].click();
      await delay();
      const header=document.querySelector('.pm-slot-summary');
      check(header&&header.offsetHeight<(innerWidth<1000?185:122),'Header too tall '+header?.offsetHeight);
      const more=header.querySelector('summary');
      more.click();
      check(header.offsetHeight<(innerWidth<1000?205:135)&&button('Email queue'),'More actions expanded the header '+header.offsetHeight);
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='changes'){
      await click('TV-001 GMAT');
      await click('Replace');
      check(document.querySelector('#pmDialog [name=replacement]')?.options.length===2,'Missing substitute');
      await click('Close');
      await click('Back out');
      check(button('Confirm backout'),'Missing confirmation before releasing a booking');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='entry'){
      await click('TV-001 GMAT');
      const field=document.querySelector('#pmFind');
      check(field?.closest('tr'),'Missing inline search');
      field.focus();
      await delay();
      field.value='synthetic';
      field.dispatchEvent(new Event('input'));
      document.querySelector('[data-add]').click();
      await click('Submit 1 selected');
      check(document.querySelector('#pmDialog').textContent.includes(proctor.name),'Nomination missing');
      await click('Close');
      await click('Upload CSV');
      const file=new DataTransfer();
      file.items.add(new File(['Proctor ID,Proctor name\r\n'+proctor.id+','+proctor.name],'team.csv',{type:'text/csv'}));
      document.querySelector('#pmDialog [name=file]').files=file.files;
      await click('Review nominations');
      for(let i=0;i<20&&!button('Submit nominations');i++) await delay();
      check(button('Submit nominations'),'Missing certified file review');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='month'){
      await click('History');
      await click('Monthly utilization');
      await delay();
      check(document.querySelector('#pmReport')?.textContent.includes(proctor.name),'Monthly totals missing');
      check(document.querySelector('#pmReport').report.summary[1][4]==='1.50','Incorrect scheduled hours');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='email'){
      await click('Directory');
      await click('Add email');
      const form=document.querySelector('#pmDialog form');
      check(form.elements.email.value===''&&form.querySelectorAll('input').length===1,'Email-only correction required');
      form.elements.email.value='updated@synthetic.org';
      await click('Save email');
      check(correction==='updated@synthetic.org','Change not persisted');
      check(!document.querySelector('#pmContent').textContent.includes(correction),'Directory disclosed email list');
      await click('Edit email');
      check(document.querySelector('#pmDialog [name=email]').value===correction,'Editor missing current email');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='slots'){
      const dlg=document.querySelector('#pmDialog');
      await click('Import CSV');
      const file=new DataTransfer();
      file.items.add(new File(['Date,Start time,Customer name,Count,Allocation\r\n23 Dec 2095,01:00 PM,GMAT,2,Fixed\r\n24/12/2095,00:05,Learnosity,3,Shared'], 'requirements.csv',{type:'text/csv'}));
      dlg.querySelector('[name=file]').files=file.files;
      await click('Review rows');
      for(let i=0;i<30&&!dlg.querySelector('[data-slot]');i++) await delay();
      const rows=dlg.querySelectorAll('[data-slot]');
      check(rows.length===2&&rows[0].querySelector('[name=start_date]').value==='2095-12-23'
        &&rows[0].querySelector('[name=start_time]').value==='13:00'&&rows[1].querySelector('[name=start_time]').value==='00:05','Split date/time import failed');
      const close=document.querySelector('#pmDialog [aria-label=Close]');
      check(close?.querySelector('svg')&&close.title==='Close','Missing accessible close icon');
      await click('Close');
      await click('TV-001 GMAT');
      await click('Edit');
      const date=dlg.querySelector('[name=start_date]'),time=dlg.querySelector('[name=start_time]');
      check(date.value==='2031-06-03'&&time.value==='09:00','Expected original IST start on edit');
      date.value='2031-06-04';
      time.value='00:15';
      localStorage.removeItem('worklog-slot-saved');
      await click('Save requirement');
      check(localStorage.getItem('worklog-slot-saved')==='yes','Edited slot missing');
      check(button('Keep as draft')&&button('Publish requirement'),'Missing save to review step');
      await click('Keep as draft');
      check(button('Review & publish'),'No review action on saved draft');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='quick'||role==='batch'){
      localStorage.removeItem('worklog-test-rows');
      await click('New requirement');
      const dlg=document.querySelector('#pmDialog');
      const first=dlg.querySelector('[data-slot]');
      check(first.querySelectorAll('input,select').length===5,'Expected separate date and time controls');
      check(!first.querySelector('select[name=customer]').textContent.includes('Reporting only'),'Reporting customer mixed into list');
      first.querySelector('[type=date][name=start_date]').value='2095-04-22';
      first.querySelector('[type=time][name=start_time]').value='13:00';
      first.querySelector('[name=customer]').value='GMAT';
      first.querySelector('[name=required]').value=2;
      first.querySelector('[name=mode]').value='fixed';
      await click('+ Add row');
      const next=dlg.querySelectorAll('[data-slot]')[1];
      check(next.querySelector('[name=customer]').value==='GMAT','Row defaults missing');
      check(next.querySelector('[name=start_date]').value==='2095-04-22'&&!next.querySelector('[name=start_time]').value,'Carry forward the date only');
      next.querySelector('[name=start_time]').value='14:00';
      next.querySelector('[name=customer]').value='Learnosity';
      if(role==='batch') next.querySelector('[name=mode]').value='shared';
      await click('Save 2 drafts');
      check(localStorage.getItem('worklog-test-rows')==='2','Bulk entry failed '+dlg.textContent);
      check(button('Keep as drafts'),'Bulk review missing');
      if(role==='batch'){
        const review=document.querySelector('[data-form=publish-batch]');
        check(review&&!dlg.open&&review.querySelectorAll('[data-review-slot]').length===2,'Batch review must be one full page');
        const quota=review.querySelector('[data-batch-vendor]');
        document.querySelector('[name=vendor]').click();
        check(quota.disabled&&quota.closest('label').hidden,'Deselected vendor still has an active quota');
        document.querySelector('[name=vendor]').click();
        await click('Split evenly');
        check(quota.value==='2','Fixed quota split failed');
        quota.value='1';
        await click('Publish 2 requirements');
        check(!sessionStorage.getItem('worklog-batch-published')&&review.isConnected,'Failed publish lost the review page');
        quota.value='2';
        await click('Publish 2 requirements');
        check(sessionStorage.getItem('worklog-batch-published')==='yes','Mixed allocation publication missing');
        check(!document.querySelector('.pm-publish-review')&&!dlg.open&&document.querySelector('#pmError').hidden,'Successful batch did not return to requirements');
        document.body.setAttribute('data-pm-test','PASS');
        return;
      }
      await click('Keep as drafts');
      document.querySelector('#usersNav').click();await delay();
      for(let i=0;i<30&&document.querySelector('#openCreateUserButton').disabled;i++) await delay();
      document.querySelector('#openCreateUserButton').click();
      const roleInput=document.querySelector('#newUserRole');
      roleInput.value='Vendor';
      roleInput.dispatchEvent(new Event('change',{bubbles:true}));
      const vendorSelect=document.querySelector('#newUserVendor');
      check(vendorSelect.required&&vendorSelect.options[1].textContent==='Sai','Vendor dropdown missing');
      check(!document.querySelector('#newUserVendorNotify').checked&&document.querySelector('#newUserAdmin').disabled,'Wrong account preferences');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    if(role==='internal') {
      localStorage.removeItem('worklog-pm-booked');
      await click('TV-001 GMAT');
      await click('Assign directly');
      await click('Select all results');
      await click('Preview assignment');
      check(document.querySelector('#pmDialog').textContent.includes('Synthetic Sai Proctor'),'Exact selection missing');
      await click('Confirm direct assignment');
      check(booked(),'Missing stored direct assignment');
      check(document.querySelector('#pmContent').textContent.includes('Talview direct'),'Missing internal assignment');
      location.href=location.pathname+'?fixture=vendor&pm='+id;
      return;
    }
    await delay();
    if(role==='ungranted') {
      check(document.querySelector('#proctorManagementNav').hidden,'Ungranted staff can see the module');
      check(document.querySelector('#pmError').textContent.includes('not enabled'),'Deep link did not reject access');
      document.body.setAttribute('data-pm-test','PASS');
      return;
    }
    const text=document.querySelector('#pmContent').textContent;
    check(text.includes('Talview booking')&&text.includes('Synthetic Sai Proctor')&&text.includes('Assigned'),'Missing own vendor booking');
    check(!text.includes('Private test note')&&!text.includes('Nominate proctors'),'Booking exposed private notes or nomination controls');
    check(document.querySelector('#usersNav').hidden,'Vendor can see Users');
    document.body.setAttribute('data-pm-test','PASS');
  } catch (error) { document.body.setAttribute('data-pm-test','FAIL '+error.message); }
});
