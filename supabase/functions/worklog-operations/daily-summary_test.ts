import {formatDailySummary,type DailySummary} from './daily-summary.ts'
Deno.test('daily summary shows the reporting day, assignments and direct assignments without raw HTML',()=>{
  const data:DailySummary={date:'2027-01-01',requirements:[{id:'req',reference:'TV-001',customer:'A & <B>',starts_at:'2027-01-03T04:00:00Z',timezone:'Asia/Kolkata',
    required:4,vendors:'Sai',actor:'User',at:'2027-01-01T18:29:59Z'}],assignments:[
    {id:'req',reference:'TV-001',customer:'A & <B>',proctor:'<script>',vendor:'Sai',decision:'direct_assign',actor:'User',at:'2026-12-31T18:30:00Z'},
    {id:'req',reference:'TV-001',customer:'A & <B>',proctor:'Other',vendor:'Sai',decision:'unassign',actor:'User',at:'2027-01-01T07:00:00Z'}]}
  const result=formatDailySummary(data)
  if(!result.subject.includes('01 Jan 2027')||!result.body.includes('1 proctor assignments')||
    !result.body.includes('1 other assignment changes')||!result.html.includes('A &amp; &lt;B&gt;')||
    !result.html.includes('&lt;script&gt;')||result.html.includes('<script>')||
    !result.html.includes('Assigned directly')||!result.html.includes('Unassigned'))throw Error('Invalid daily summary')
})
Deno.test('quiet days still produce one concise summary',()=>{
  const result=formatDailySummary({date:'2027-01-01',requirements:[],assignments:[]})
  if(!result.body.includes('0 requirements raised')||result.body.split('No activity recorded.').length!==3)throw Error('Empty activity missing')
})
