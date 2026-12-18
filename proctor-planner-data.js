export const statuses={pending:'Yet to share',shared:'Shared',received:'Received',partially_received:'Partially received'};
export const minute=60000;
const offset=330*minute;
export const dayOf=(ms=Date.now())=>new Date(Number(ms)+offset).toISOString().slice(0,10);
export const addDays=(date,days)=>dayOf(Date.parse(date+'T00:00:00+05:30')+days*86400000);
export const dayStart=date=>date+'T00:00:00+05:30';
export const istInput=value=>new Date(Date.parse(value)+offset).toISOString().slice(0,16);
export function parseIST(value) {
  const valueText=String(value).trim().replace(' ','T');
  if(!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(valueText))throw Error('Enter the date and time in IST.');
  const ms=Date.parse(valueText+'+05:30');
  if(!Number.isFinite(ms)||istInput(new Date(ms).toISOString())!==valueText)throw Error('Enter a valid IST date and time.');
  return new Date(ms).toISOString();
}
const timeFormat=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',hour:'numeric',minute:'2-digit'});
const dateFormat=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'numeric',month:'short',year:'numeric'});
export const hhmm=value=>timeFormat.format(new Date(value));
export const dateLabel=value=>dateFormat.format(new Date(value));
export const slotLabel=(slot,day=dayOf(Date.parse(slot.slot_start)))=>{
  const start=dayOf(Date.parse(slot.slot_start)),end=dayOf(Date.parse(slot.slot_end));
  return (start!==day?dateLabel(slot.slot_start)+' ': '')+hhmm(slot.slot_start)+' – '+(end!==start?dateLabel(slot.slot_end)+' ':'')+hhmm(slot.slot_end);
};
export const overlaps=(a,b)=>Date.parse(a.slot_start)<Date.parse(b.slot_end)&&Date.parse(a.slot_end)>Date.parse(b.slot_start);
export const textEscape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const requirementColumns=['Customer','Slot start IST','Duration minutes','Proctors required','Remarks'];
export const proctorColumns=['Email','Proctor name','Type','Vendor'];
export const vendorCc='managedservices@talview.com';
export const directoryKey=value=>String(value??'').trim().toLowerCase();
export const emailValid=value=>/^[^\s@,;]+@[^\s@,;]+[.][^\s@,;]+$/.test(value);

export async function readPlannerCsv(file,columns){
  if(!file||file.size>4000000||!file.name.toLowerCase().endsWith('.csv'))throw Error('Choose a CSV file under 4 MB.');
  const source=(await file.text()).replace(/^\uFEFF/,'');
  const rows=[];let values=[],value='',quoted=false,closed=false;
  for(let i=0;i<source.length;i++){
    const c=source[i];
    if(quoted){
      if(c!=='"'){value+=c;continue;}
      if(source[i+1]==='"'){value+='"';i++;continue;}
      quoted=false;closed=true;continue;
    }
    if(c===','||c==='\n'||c==='\r'){
      values.push(value.trim());value='';closed=false;
      if(c===',')continue;
      if(c==='\r'&&source[i+1]==='\n')i++;
      if(values.some(Boolean))rows.push(values);
      values=[];continue;
    }
    if(c==='"'&&!value&&!closed){quoted=true;continue;}
    if(closed||c==='"')throw Error('Check the quotation marks in the CSV file.');
    value+=c;
  }
  if(quoted)throw Error('Check the quotation marks in the CSV file.');
  values.push(value.trim());
  if(values.some(Boolean))rows.push(values);
  const header=rows.shift()||[];
  if(header.length!==columns.length||columns.some((col,i)=>directoryKey(col)!==directoryKey(header[i])))throw Error('Use the CSV template column names and order.');
  if(!rows.length||rows.length>500)throw Error('Upload 1 to 500 rows at a time.');
  if(rows.some(row=>row.length>columns.length))throw Error('A row contains extra columns. Put text containing commas inside double quotes.');
  return rows;
}

export function vendorEmail({customer,vendor,seats,slot}){
  const subject='Proctor coverage request | '+customer.replace(/[\r\n]+/g,' ')+' | '+dateLabel(slot.slot_start);
  const body=[
    'Hi '+vendor+' team,','',
    'Could you confirm proctor coverage for the following exam slot?',
    'Customer: '+customer,'Date: '+dateLabel(slot.slot_start),
    'Slot: '+slotLabel(slot)+' IST','Duration: '+slot.duration_minutes+' minutes',
    'Proctors requested from your team: '+seats,'',
    'Please reply with the names and email addresses of the proctors you can provide, and let us know if any seats cannot be covered.',
    '', 'Thank you,','Talview Managed Services',
  ].join('\r\n');
  return {subject,body};
}

export function vendorMailto(emails,{subject,body}){
  return 'mailto:'+emails.map(address=>encodeURIComponent(address).replace('%40','@')).join(',')+
    '?cc='+encodeURIComponent(vendorCc)+'&subject='+encodeURIComponent(subject)+'&body='+encodeURIComponent(body);
}

export async function result(query){
  const {data,error}=await query;
  if(error)throw Object.assign(new Error(error.message),{code:error.code});
  return data;
}
export async function pages(query){
  const rows=[];
  for(let start=0;;start+=500){
    const batch=await result(query().range(start,start+499));
    rows.push(...batch);
    if(batch.length<500)return rows;
  }
}
export function byRequirement(assignments){
  const map=new Map();
  for(const assignment of assignments){
    if(!map.has(assignment.requirement_id))map.set(assignment.requirement_id,[]);
    map.get(assignment.requirement_id).push(assignment);
  }
  return map;
}
export function conflictIDs(assignments){
  const groups=new Map();
  for(const row of assignments){
    if(!groups.has(row.proctor_id))groups.set(row.proctor_id,[]);
    groups.get(row.proctor_id).push(row);
  }
  const ids=new Set();
  for(const rows of groups.values()){
    rows.sort((a,b)=>Date.parse(a.slot_start)-Date.parse(b.slot_start));
    for(let i=0;i<rows.length;i++){
      for(let j=i+1;j<rows.length&&Date.parse(rows[j].slot_start)<Date.parse(rows[i].slot_end);j++){
        ids.add(rows[i].id);ids.add(rows[j].id);
      }
    }
  }
  return ids;
}
