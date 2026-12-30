// Synthetic Supabase client and headless smoke test. Use only in a disposable copy of index.html.
const id='e84c4224-93c4-4fa4-a7f8-c10fcc29008d';
const proctor={id:'e84c4224-93c4-4fa4-a7f8-c10fcc29008c',name:'Synthetic Sai Proctor',reference:'E84C4224',vendor:'Sai',email:'synthetic@example.test'};
const vendorId='e84c4224-93c4-4fa4-a7f8-c10fcc29008b';
const role=new URL(location.href).searchParams.get('fixture');
const vendor=role==='vendor';
const module={key:'proctor_management',name:'Proctor Management'};
const booked=()=>localStorage.getItem('worklog-pm-booked')==='yes';
const summary=()=>({id,reference:'TV-001',customer:'GMAT',starts_at:'2031-06-03T03:30:00Z',
  timezone:'Asia/Kolkata',state:'draft',filled:booked(),past:false,
  ...(vendor?{invitation:null}:{required:1,nominations:0,assigned:Number(booked()),remaining:Number(!booked()),mode:'shared',
    review:0,revision:booked()?3:2,unanswered:0,shortage:0})});
export function createClient() {
  return {auth:{onAuthStateChange(){},getSession:async()=>({data:{session:{access_token:'synthetic'}}})},
    functions:{invoke:async(name,{body})=>({data:body.action==='bootstrap'?{
      user:{id,name:vendor?'Synthetic vendor':'Synthetic manager',jobRole:vendor?'Vendor':'Manager',
        roles:vendor?['Vendor']:['Manager','User Admin']},modules:role==='ungranted'?[]:[module],config:{},
      sessions:[],serverNow:'2026-12-31T00:00:00Z',
    }:body.action==='list_roles'?[{name:'Vendor',rank:10000,is_access_role:false},{name:'Manager',rank:1,is_access_role:false}]
     :body.action==='list_users'?[]:body.action==='list_modules'?[module]:{items:[],notifications:[]}})},
    rpc:async(name,{p_action:action,p_args:args})=>{
      if(action==='context') return {data:{vendor,manage:!vendor,customers:['GMAT','Reporting only'],ms_customers:['GMAT','Learnosity'],accounts:[],vendors:vendor?[]:[
        {id:vendorId,name:'Sai',code:'SAI',contacts:[],active:true,internal:false}]}};
      if(action==='vendor_options') return {data:{vendors:[{id:vendorId,name:'Sai'}],links:{}}};
      if(action==='quick_requirements') {
        if(args.rows.length!==2||args.rows[0].mode!=='fixed'||args.rows[1].customer!=='Learnosity'||args.rows[0].required!=='2')
          return {error:{message:'Invalid save payload'}};
        localStorage.setItem('worklog-test-rows','2');
        return {data:[{id},{id:vendorId}]};
      }
      if(action==='list') return {data:vendor&&!booked()?[]:[summary()]};
      if(action==='detail') return {data:{...summary(),instructions:'',notes:vendor?'':'Private test note',vendors:[],
        people:booked()?[{person_id:proctor.id,name:proctor.name,reference:proctor.reference,vendor:'Sai',vendor_id:vendorId,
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
    if(role==='quick'){
      localStorage.removeItem('worklog-test-rows');
      await click('New requirement');
      const dlg=document.querySelector('#pmDialog');
      const first=dlg.querySelector('[data-slot]');
      check(first.querySelectorAll('input,select').length===4,'Expected four visible controls');
      check(!first.querySelector('select[name=customer]').textContent.includes('Reporting only'),'Reporting customer mixed into list');
      first.querySelector('[name=local_start]').value='2095-04-22T13:00';
      first.querySelector('[name=customer]').value='GMAT';
      first.querySelector('[name=required]').value=2;
      first.querySelector('[name=mode]').value='fixed';
      await click('+ Add row');
      const next=dlg.querySelectorAll('[data-slot]')[1];
      check(next.querySelector('[name=customer]').value==='GMAT','Row defaults missing');
      next.querySelector('[name=local_start]').value='2095-04-22T14:00';
      next.querySelector('[name=customer]').value='Learnosity';
      await click('Save 2 drafts');
      check(localStorage.getItem('worklog-test-rows')==='2','Bulk entry failed '+dlg.textContent);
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
      await click('TV-001');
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
