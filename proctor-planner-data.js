export const statuses={not_needed:'Not needed',pending:'Pending',shared:'Shared',received:'Received'};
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
const months=['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
export function parsePaste(text) {
  const lines=text.split(/\r?\n/).map((raw,index)=>({raw:raw.trim(),line:index+1})).filter(row=>row.raw);
  if(!lines.length)throw Error('Paste at least one requirement.');
  if(lines.length>500)throw Error('Paste up to 500 requirements at a time.');
  return lines.map(({raw,line})=>{
    const match=raw.match(/^(\d{1,2})\s+([A-Z]{3})\s+(\d{2}|\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)\s+(\d+)(?:\s+PROCTORS?(?:\s+REQUIRED)?)?$/i);
    if(!match)throw Error('Check the date, time and proctor count on line '+line+'.');
    const [,day,month,year,hour,minutes,half,count]=match;
    const monthNumber=months.indexOf(month.toUpperCase())+1;
    if(!monthNumber||Number(hour)<1||Number(hour)>12||Number(count)<1||Number(count)>10000)throw Error('Check the values on line '+line+'.');
    const hour24=Number(hour)%12+(half.toUpperCase()==='PM'?12:0);
    const local=(year.length===2?'20'+year:year)+'-'+String(monthNumber).padStart(2,'0')+'-'+day.padStart(2,'0')+'T'+String(hour24).padStart(2,'0')+':'+minutes;
    try{return {slot_start:parseIST(local),proctors_required:Number(count)};}
    catch{throw Error('Check the date and time on line '+line+'.');}
  });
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
