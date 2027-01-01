\set ON_ERROR_STOP on
-- Run on a disposable database with the WorkLog migrations applied.
begin;
insert into public.adhoc_customers(name)
select label from (values ('GMAC'),('GMAT'),('Learnosity'),('Synthetic local form')) fixture(label)
where not exists(select 1 from public.adhoc_customers where name=label);

create function pg_temp.pm_user(i integer) returns uuid language sql as $$
  select ('db923624-be44-4e8b-89b8-'||lpad(i::text,12,'0'))::uuid
$$;
do $$
begin
  if to_regclass('auth.users') is not null then
    insert into auth.users(id) select pg_temp.pm_user(i) from generate_series(1,5) i;
  end if;
end $$;
insert into public.adhoc_profiles(id,display_name,role,active,job_role,job_roles)
values
 (pg_temp.pm_user(1),'Test Talview','employee',true,'Manager','{"Manager","User Admin"}'),
 (pg_temp.pm_user(2),'Test Sai','employee',true,'Vendor','{Vendor}'),
 (pg_temp.pm_user(3),'Test Avner','employee',true,'Vendor','{Vendor}'),
 (pg_temp.pm_user(4),'Test without grant','employee',true,'Manager','{Manager}'),
 (pg_temp.pm_user(5),'Test unlinked','employee',true,'Vendor','{Vendor}');
insert into public.worklog_user_modules(user_id,module_key)
select pg_temp.pm_user(i),'proctor_management' from unnest(array[1,2,3,5]) i;
insert into public.worklog_user_modules(user_id,module_key) values(pg_temp.pm_user(2),'ms_tracker');
insert into proctor_management.memberships(user_id,vendor_id)
select pg_temp.pm_user(case code when 'SAI' then 2 else 3 end),id from proctor_management.vendors where code in ('SAI','AVNER');
update proctor_management.vendors set contacts='[
  {"name":"Test 1","email":"pm-nobody@example.test","role":"primary","notify":true},
  {"name":"Test 2","email":"PM-NOBODY@example.test","role":"backup","notify":true},
  {"name":"Team","email":"team@example.test","role":"backup","notify":true},
  {"name":"Opt out","email":"excluded@example.test","role":"backup","notify":false}
]' where code='SAI';
insert into proctor_management.people(vendor_id,name,email,certifications)
select v.id,p.name,p.email,array['gmat','learnosity'] from proctor_management.vendors v
join (select 'SAI' as code,'Synthetic Sai '||i as name,'pm-sai-'||i||'@example.test' as email
      from generate_series(1,301) i
      union all
      select 'AVNER','Synthetic Avner '||i,'pm-avner-'||i||'@example.test' from generate_series(1,9) i) p using(code);
insert into proctor_management.people(id,vendor_id,name,email,active,certifications)
select pg_temp.pm_user(10),id,'Directory correction','synthetic@dummy.invalid',false,array['metro']
from proctor_management.vendors where code='SAI';
-- History occupies more than one page and includes rows on either side of midnight IST.
insert into proctor_management.requirements(customer,starts_at,required,state)
select 'Synthetic historical',date_trunc('day',now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'
  - make_interval(days=>n),2,'open' from generate_series(1,5000) n;
insert into proctor_management.requirements(customer,starts_at,required,state)
select label,(date_trunc('day',now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')+shift,1,'open'
from (values ('Synthetic midnight yesterday',interval '-1 microsecond'),
             ('Synthetic midnight today',interval '0'),('Synthetic midnight tomorrow',interval '1 day')) t(label,shift);

-- Assigned history must be scoped by vendor and slot-local month.
insert into proctor_management.nominations(requirement_id,person_id,vendor_id,vendor_name,person_name,source,consumes_quota,status)
select r.id,p.id,v.id,v.name,p.name,'vendor',true,'assigned'
from proctor_management.requirements r cross join proctor_management.people p
join proctor_management.vendors v on v.id=p.vendor_id
where r.customer='Synthetic midnight yesterday' and p.email='pm-sai-1@example.test';

create function pg_temp.pm_call(action text,args jsonb default '{}') returns jsonb language sql as $$
  select public.proctor_management_api(action,args)
$$;
create function pg_temp.pm_as(i integer) returns text language sql as $$
  select set_config('request.jwt.claim.sub',pg_temp.pm_user(i)::text,true)
$$;
create function pg_temp.pm_assert(ok boolean,label text) returns void language plpgsql as $$
begin
  if not coalesce(ok,false) then raise exception 'Failed: %',label; end if;
end $$;
create function pg_temp.pm_reject(action text,args jsonb,message text) returns void language plpgsql as $$
begin
  perform pg_temp.pm_call(action,args);
  raise exception 'Unexpected success for %',action;
exception when others then
  if strpos(sqlerrm,message)=0 then raise; end if;
end $$;
create function pg_temp.pm_new(customer text,needed integer,days integer,mode text default 'shared') returns jsonb
language sql as $$
  select pg_temp.pm_call('save_requirement',jsonb_build_object('customer',customer,'required',needed,'mode',mode,
    'starts_at',now()+make_interval(days=>days),'ends_at',now()+make_interval(days=>days,hours=>2),
    'notes','Private test note','instructions','Vendor test instructions'))
$$;

set local role authenticated;
do $$
declare direct jsonb; shared jsonb; fixed jsonb; large jsonb; simultaneous jsonb; other jsonb; detail jsonb;
  sai uuid; avner uuid; members jsonb; ids jsonb; first_id text; direct_person jsonb; result jsonb;
  sale jsonb; avner_ids jsonb; later jsonb; original jsonb;
begin
  perform pg_temp.pm_as(4);
  perform pg_temp.pm_reject('context','{}','not enabled');
  perform pg_temp.pm_as(5);
  perform pg_temp.pm_reject('context','{}','link your vendor');
  perform pg_temp.pm_as(2);
  perform pg_temp.pm_assert(not adhoc_private.worklog_has_module('ms_tracker'),'vendor cannot use retained staff grant');
  perform pg_temp.pm_assert(not has_schema_privilege(current_user,'proctor_management','USAGE'),'vendor cannot use private schema');
  perform pg_temp.pm_as(1);
  result:=pg_temp.pm_call('context');
  select (v->>'id')::uuid into sai from jsonb_array_elements(result->'vendors') v where v->>'code'='SAI';
  select (v->>'id')::uuid into avner from jsonb_array_elements(result->'vendors') v where v->>'code'='AVNER';
  select jsonb_agg(jsonb_build_object('id',v->>'id','quota',7)) into members
    from jsonb_array_elements(result->'vendors') v where (v->>'internal')::boolean is false;
  perform pg_temp.pm_assert(jsonb_array_length(members)=8,'eight seeded external vendors');
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('directory','{"search":"Directory correction","email_status":"placeholder"}'))=1,'staff sees the imported placeholder');
  perform pg_temp.pm_reject('update_proctor_email',jsonb_build_object('id',pg_temp.pm_user(10)),'Linked vendor account');
  perform pg_temp.pm_as(2);
  result:=pg_temp.pm_call('directory','{"search":"Directory correction","email_status":"placeholder"}')->0;
  perform pg_temp.pm_assert(not result ? 'email' and (result->>'placeholder')::boolean,'no address list in vendor response');
  result:=pg_temp.pm_call('proctor_email',result);
  perform pg_temp.pm_assert(result->>'email'='synthetic@dummy.invalid','own record only');
  result:=jsonb_build_object('id',result->>'id','previous_email',result->>'email','email',' Updated@Synthetic.org ',
    'active',true,'name','Modified','certifications','[]'::jsonb,'vendor_id',avner);
  perform pg_temp.pm_reject('update_proctor_email',result||'{"email":"fake@dummy.com"}','non-placeholder');
  perform pg_temp.pm_reject('update_proctor_email',result||'{"email":"fake@dummy.invalid"}','non-placeholder');
  perform pg_temp.pm_reject('update_proctor_email',result||'{"email":"bad address"}','non-placeholder');
  perform pg_temp.pm_reject('update_proctor_email',result||'{"email":"pm-sai-1@example.test"}','non-placeholder');
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_reject('proctor_email',result,'Proctor unavailable');
  perform pg_temp.pm_reject('update_proctor_email',result,'Proctor unavailable');
  perform pg_temp.pm_as(2);
  perform pg_temp.pm_call('update_proctor_email',result);
  perform pg_temp.pm_reject('update_proctor_email',result,'address has changed');
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('directory','{"search":"Directory correction","email_status":"placeholder"}'))=0,'resolved placeholder leaves the filter');
  perform pg_temp.pm_as(1);
  result:=pg_temp.pm_call('directory','{"search":"updated@synthetic.org"}')->0;
  perform pg_temp.pm_assert(result->>'vendor_id'=sai::text and (result->>'active')::boolean=false and result->>'name'='Directory correction'
    and result->>'id'=pg_temp.pm_user(10)::text and result->'certifications'='["metro"]','only email changed and identity retained');
  original:=jsonb_build_object('month',to_char((now() at time zone 'Asia/Kolkata')::date-1,'YYYY-MM'),'search','Synthetic midnight');
  result:=pg_temp.pm_call('utilization',original);
  perform pg_temp.pm_assert(jsonb_array_length(result)=1 and result->0->>'minutes' is null,'history counts past bookings even when duration unknown');
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_assert(pg_temp.pm_call('utilization',original)='[]'::jsonb,'other vendor history is private');
  perform pg_temp.pm_as(2);
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('utilization',original))=1,'own vendor sees historical bookings');
  perform pg_temp.pm_as(1);
  direct:=pg_temp.pm_new('GMAC',2,3);
  direct_person:=pg_temp.pm_call('candidates',direct||'{"search":"pm-sai-1@example.test"}')->0;
  perform pg_temp.pm_assert(direct_person is not null,'GMAC accepts GMAT certification');
  perform pg_temp.pm_call('decision',direct||jsonb_build_object('decision','direct_assign','ids',jsonb_build_array(direct_person->'id')));
  detail:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(detail->>'assigned'='1' and detail->>'nominations'='0' and jsonb_array_length(detail->'vendors')=0,
    'direct assignment fills a seat with no invitation or vendor nomination');
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('outbox',direct))=0,'direct assignment queues no vendor invitation');
  perform pg_temp.pm_as(2);
  detail:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(detail->'invitation'='null' and detail->>'notes' is null and detail->>'instructions'='' and
    detail->'people'->0->>'source'='talview_direct' and detail->'people'->0->>'status'='assigned',
    'vendor sees only its direct booking and no private requirement fields');
  perform pg_temp.pm_assert(detail->>'revision' is null and detail->>'assigned' is null,'vendor cannot see global decision counts');
  perform pg_temp.pm_reject('decision',direct,'Talview access required');
  perform pg_temp.pm_reject('outbox',direct,'Talview access required');
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_reject('detail',direct,'Requirement unavailable');
  perform pg_temp.pm_reject('candidates',direct,'Requirement unavailable');

  perform pg_temp.pm_as(1);
  begin
  perform pg_temp.pm_as(1);
  result:=pg_temp.pm_call('list','{}')->0;
  perform pg_temp.pm_assert(result ? 'progress','staff progress');
  perform pg_temp.pm_as(2);
  result:=pg_temp.pm_call('detail',direct)->'people'->0;
  original:=jsonb_build_object('id',direct->'id','person_id',result->'person_id','updated',result->'updated',
    'replacement',pg_temp.pm_call('candidates',direct)->0->'id');
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_reject('withdraw_booking',original,'unavailable');
  perform pg_temp.pm_as(2);
  perform pg_temp.pm_reject('replace_booking',original||jsonb_build_object('replacement',original->>'person_id'),'certified proctor');
  perform pg_temp.pm_call('replace_booking',original);
  result:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(jsonb_array_length(result->'people')=2 and result->'people'->0->>'withdrawn'='true'
    and result->'people'->1->>'status'='pending','replacement requires staff confirmation');
  perform pg_temp.pm_reject('withdraw_booking',original,'Booking unavailable');
  perform pg_temp.pm_as(1);
  detail:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(detail->>'assigned'='0','replacement releases coverage');
  perform pg_temp.pm_call('decision',detail||jsonb_build_object('decision','assign','ids',jsonb_build_array(original->>'replacement')));
  perform pg_temp.pm_as(2);
  result:=pg_temp.pm_call('detail',direct)->'people'->1;
  perform pg_temp.pm_call('withdraw_booking',jsonb_build_object('id',direct->'id','person_id',result->>'person_id','updated',result->>'updated'));
  perform pg_temp.pm_as(1);
  perform pg_temp.pm_assert(pg_temp.pm_call('detail',direct)->>'assigned'='0','withdrawal releases a confirmed seat');

    raise sqlstate 'PX777';
  exception when sqlstate 'PX777' then null; end;
  perform pg_temp.pm_as(1);
  shared:=pg_temp.pm_new('GMAT',7,4);
  shared:=pg_temp.pm_call('publish',shared||jsonb_build_object('vendors',members));
  perform pg_temp.pm_reject('publish',shared||jsonb_build_object('vendors',members),'cannot be published');
  perform pg_temp.pm_assert((select count(*) from jsonb_array_elements(pg_temp.pm_call('outbox',shared)) row_data
    where row_data->>'recipient'='pm-nobody@example.test,team@example.test')=1,'deduplicated publication recipient');
  perform pg_temp.pm_as(2);
  sale:=pg_temp.pm_call('candidates',shared||'{"search":"Synthetic Sai"}');
  select jsonb_agg(x->'id') into ids from (select value x from jsonb_array_elements(sale) limit 5) p;
  perform pg_temp.pm_call('nominate',shared||jsonb_build_object('ids',ids));
  perform pg_temp.pm_assert(pg_temp.pm_call('detail',shared)->'invitation'->>'remaining'='2','own nominations reduce own quota');
  perform pg_temp.pm_reject('nominate',shared||jsonb_build_object('ids',ids),'Already nominated');
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_assert(pg_temp.pm_call('detail',shared)->'invitation'->>'remaining'='7','quota is independent across vendors');
  select jsonb_agg(x->'id') into avner_ids from (select value x from jsonb_array_elements(pg_temp.pm_call('candidates',shared)) limit 4) p;
  perform pg_temp.pm_call('nominate',shared||jsonb_build_object('ids',avner_ids));
  perform pg_temp.pm_as(1);
  detail:=pg_temp.pm_call('detail',shared);
  select jsonb_agg(x->'person_id') into ids from (select value x from jsonb_array_elements(detail->'people') limit 7) p;
  shared:=pg_temp.pm_call('decision',detail||jsonb_build_object('decision','assign','ids',ids));
  detail:=pg_temp.pm_call('detail',shared);
  perform pg_temp.pm_assert(detail->>'assigned'='7' and (select count(*) from jsonb_array_elements(detail->'people') p where p->>'status'='standby')=2,
    'shared seven assigned and remaining nominations become standby');
  perform pg_temp.pm_reject('decision',shared||jsonb_build_object('decision','direct_assign','ids',ids),'Remove 7 proctors');
  first_id:=ids->>0;
  shared:=pg_temp.pm_call('decision',shared||jsonb_build_object('decision','unassign','ids',jsonb_build_array(first_id)));
  detail:=pg_temp.pm_call('detail',shared);
  perform pg_temp.pm_assert(detail->>'remaining'='1' and (select count(*) from jsonb_array_elements(detail->'people') p where p->>'status'='pending')=2,
    'unassigning reopens coverage without automatically filling it');
  perform pg_temp.pm_reject('decision',shared||jsonb_build_object('revision',(shared->>'revision')::int-1,
    'decision','assign','ids',jsonb_build_array(first_id)),'changed. Refresh');

  other:=pg_temp.pm_new('GMAT',5,5);
  other:=pg_temp.pm_call('publish',other||jsonb_build_object('vendors',members));
  perform pg_temp.pm_as(2);
  sale:=pg_temp.pm_call('preview',other||'{"entries":["pm-sai-1@example.test","pm-sai-2@example.test","pm-avner-1@example.test","pm-sai-2@example.test"]}');
  perform pg_temp.pm_assert(sale->'rows'->2->>'issue'='No match in your directory' and sale->'rows'->3->>'issue'='Duplicate in this batch',
    'bulk preview reports duplicates and excludes other vendors');
  select jsonb_agg(x->'person_id') into ids from jsonb_array_elements(sale->'rows') x where x->>'issue' is null;
  perform pg_temp.pm_call('nominate',other||jsonb_build_object('ids',ids));
  perform pg_temp.pm_as(1);
  detail:=pg_temp.pm_call('detail',other);
  perform pg_temp.pm_call('decision',detail||jsonb_build_object('decision','not_assigned','ids',jsonb_build_array(ids->0)));
  perform pg_temp.pm_as(2);
  perform pg_temp.pm_assert(pg_temp.pm_call('detail',other)->'invitation'->>'remaining'='3','not assigned still consumes quota');
  perform pg_temp.pm_call('nominate',other||jsonb_build_object('ids',jsonb_build_array(
    pg_temp.pm_call('candidates',other||'{"search":"Synthetic Sai 3"}')->0->'id')));
  perform pg_temp.pm_call('close_response',other);
  detail:=pg_temp.pm_call('detail',other);
  perform pg_temp.pm_assert(detail->'invitation'->>'shortage'='2' and detail->'invitation'->>'available'='false','vendor closes only two remaining places');
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_assert(pg_temp.pm_call('detail',other)->'invitation'->>'remaining'='5','other vendor remains open');

  perform pg_temp.pm_as(1);
  fixed:=pg_temp.pm_new('GMAT',7,6,'fixed');
  members:=jsonb_build_array(jsonb_build_object('id',sai,'quota',4),jsonb_build_object('id',avner,'quota',3));
  perform pg_temp.pm_reject('publish',fixed||jsonb_build_object('vendors',jsonb_set(members,'{0,quota}','5')),'quotas must total');
  fixed:=pg_temp.pm_call('publish',fixed||jsonb_build_object('vendors',members));
  perform pg_temp.pm_as(3);
  perform pg_temp.pm_reject('nominate',fixed||jsonb_build_object('ids',avner_ids),'Remove 1 proctors');
  perform pg_temp.pm_as(1);
  fixed:=pg_temp.pm_call('reallocate',fixed||jsonb_build_object('vendors',jsonb_set(jsonb_set(members,'{0,quota}','3'),'{1,quota}','4')));
  perform pg_temp.pm_call('cancel',fixed);
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('outbox',fixed))=2,'reallocation and cancellation keep only the two publication emails');
  detail:=pg_temp.pm_call('detail',direct);
  original:=pg_temp.pm_call('directory','{"search":"pm-sai-1@example.test"}')->0;
  perform pg_temp.pm_call('save_person',original||'{"active":false}');
  detail:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(detail->>'review'='1' and detail->>'assigned'='0','ineligible assignment is preserved and releases coverage');
  perform pg_temp.pm_call('decision',detail||jsonb_build_object('decision','direct_assign','ids',jsonb_build_array(
    pg_temp.pm_call('candidates',direct||'{"search":"pm-avner-1@example.test"}')->0->'id')));
  detail:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(detail->>'assigned'='1' and detail->>'review'='1','replacement preserves booking under review');
  perform pg_temp.pm_call('save_person',original||'{"active":true}');
  detail:=pg_temp.pm_call('detail',direct);
  perform pg_temp.pm_assert(detail->>'assigned'='1' and detail->>'review'='1','eligibility restoration cannot auto-assign');

  perform pg_temp.pm_call('save_requirement',jsonb_build_object('customer','Learnosity','required',1,
    'starts_at',detail->>'starts_at','ends_at',detail->>'ends_at'));
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('list','{"search":"Learnosity"}'))=1,'simultaneous requirements remain separate');
  perform pg_temp.pm_reject('save_requirement',jsonb_build_object('customer','GMAT','required',1,
    'starts_at',detail->>'starts_at'),'already exists');
  later:=pg_temp.pm_call('save_requirement','{"customer":"Synthetic local form","required":2,"timezone":"Asia/Kolkata",
    "local_start":"2090-12-13T09:00","local_end":"2090-12-13T11:00","local_deadline":""}');
  perform pg_temp.pm_assert((pg_temp.pm_call('detail',later)->>'starts_at')::timestamptz='2090-12-13 03:30:00Z'::timestamptz,
    'local date and time form normalized to correct instant');
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('list','{"history":true,"search":"Synthetic midnight"}'))=1 and
    jsonb_array_length(pg_temp.pm_call('list','{"search":"Synthetic midnight"}'))=2,'India midnight divides history and upcoming');
  perform pg_temp.pm_assert(jsonb_array_length(pg_temp.pm_call('list','{"history":true,"search":"Synthetic historical","offset":4950}'))=50 and
    jsonb_array_length(pg_temp.pm_call('list','{"history":true,"search":"Synthetic historical","offset":5000}'))=0,'5,000 historical records paginate without loss');

  large:=pg_temp.pm_new('GMAT',300,10);
  perform pg_temp.pm_call('publish',large||jsonb_build_object('vendors',jsonb_build_array(jsonb_build_object('id',sai))));
  perform pg_temp.pm_as(2);
  select jsonb_agg(x->'id') into ids from (select value x from jsonb_array_elements(pg_temp.pm_call('candidates',large)) limit 300) p;
  perform pg_temp.pm_call('nominate',large||jsonb_build_object('ids',ids));
  perform pg_temp.pm_as(1);
  detail:=pg_temp.pm_call('detail',large);
  perform pg_temp.pm_assert(jsonb_array_length(detail->'people')=300,'300-person nomination transaction');
  select jsonb_agg(x->'person_id') into ids from (select value x from jsonb_array_elements(detail->'people') offset 5) p;
  perform pg_temp.pm_call('decision',detail||jsonb_build_object('decision','assign','ids',ids));
  detail:=pg_temp.pm_call('detail',large);
  perform pg_temp.pm_assert(detail->>'assigned'='295' and detail->>'remaining'='5','295 selected assignments committed together');

  sale:=jsonb_build_object('rows',jsonb_build_array(jsonb_build_object('name','Synthetic import','email','PM-IMPORT@example.test',
    'vendor_id',sai,'certifications',jsonb_build_array('GMAC'))));
  perform pg_temp.pm_assert(pg_temp.pm_call('import_people',sale||'{"dry_run":true}')->0->>'status'='Add','directory import dry run');
  perform pg_temp.pm_call('import_people',sale);
  first_id:=pg_temp.pm_call('directory','{"search":"pm-import@example.test"}')->0->>'id';
  perform pg_temp.pm_call('import_people',sale);
  result:=pg_temp.pm_call('directory','{"search":"pm-import@example.test"}');
  perform pg_temp.pm_assert(jsonb_array_length(result)=1 and result->0->>'id'=first_id,'directory import preserves identity on repeat');
end $$;

reset role;
do $$
declare msg jsonb; slots uuid[];
begin
  perform pg_temp.pm_assert(not has_function_privilege('authenticated','public.pm_claim_email(timestamptz)','execute'),'mail is scheduler only');
  perform pg_temp.pm_assert(public.pm_claim_email(now()+interval '1 day') is null,'activation cutoff');
  perform pg_temp.pm_assert(not has_function_privilege('authenticated','public.pm_claim_publication_email(timestamptz,uuid[])','execute'),'the client cannot claim vendor messages');
  perform pg_temp.pm_assert(public.pm_claim_publication_email(now()-interval '1 minute',null) is null
    and public.pm_claim_publication_email(now()-interval '1 minute',array[gen_random_uuid()]) is null,'publication cannot drain unrelated slots');
  select array_agg(distinct o.requirement_id) into slots from proctor_management.outbox o
    join proctor_management.requirements r on r.id=o.requirement_id and r.state='open'
    where o.event_key='publish' and o.state='queued' and o.recipient='pm-nobody@example.test,team@example.test';
  perform pg_temp.pm_assert(public.pm_claim_publication_email(now()+interval '1 day',slots) is null,'activation cutoff even on immediate delivery');
  msg:=public.pm_claim_publication_email(now()-interval '1 minute',slots);
  perform pg_temp.pm_assert(msg->'recipients'='["pm-nobody@example.test","team@example.test"]'::jsonb,'one vendor envelope');
  perform pg_temp.pm_assert(not exists(select from proctor_management.outbox where event_key<>'publish' and created_at>=now()),'only publication sends vendor mail');
  perform pg_temp.pm_assert(msg->>'body' ~ ' on [0-9]{2} [A-Za-z]{3} [0-9]{4} \| [0-9]{2}:[0-9]{2} [AP]M\.' and
    msg->>'body' like '%Proctor Requirement – %' and msg->>'body' like '%{{WORKLOG_URL}}/?pm=%','publication template');
  perform pg_temp.pm_assert(msg->>'recipient'='pm-nobody@example.test,team@example.test','only opted-in contacts are queued');
  perform pg_temp.pm_assert(public.pm_claim_email(now()-interval '1 minute')->>'id' is distinct from msg->>'id','claimed mail cannot be taken twice');
  perform public.pm_finish_email((msg->>'id')::bigint,'sent','synthetic');
  perform pg_temp.pm_assert(public.pm_publication_totals(slots)->>'accepted'='1','publication response counts accepted messages');
end $$;

do $$
declare
  one jsonb; two jsonb; bad_one jsonb; bad_two jsonb; vendors jsonb; posted jsonb;
  sai uuid; avner uuid; first jsonb; second jsonb; slots uuid[];
begin
  perform pg_temp.pm_as(1);
  select id into sai from proctor_management.vendors where code='SAI';
  select id into avner from proctor_management.vendors where code='AVNER';
  update proctor_management.vendors set contacts=jsonb_build_array(
    jsonb_build_object('email',case code when 'SAI' then 'sai@batch.example.test' else 'avner@batch.example.test' end,'notify',true))
    where code in ('SAI','AVNER');
  one:=pg_temp.pm_new('GMAT',2,75,'fixed');
  two:=pg_temp.pm_new('Learnosity',3,76,'shared');
  vendors:=jsonb_build_array(jsonb_build_object('id',sai,'quota',1),jsonb_build_object('id',avner,'quota',1));
  posted:=public.proctor_management_api('publish_batch',jsonb_build_object('rows',
    jsonb_build_array(one||jsonb_build_object('vendors',vendors),two||jsonb_build_object('vendors',vendors))));
  assert jsonb_array_length(posted)=2;
  slots:=array[(one->>'id')::uuid,(two->>'id')::uuid];
  assert (select count(distinct batch_id)=1 from proctor_management.outbox where requirement_id=any(slots));
  first:=public.pm_claim_publication_email(now()-interval '1 minute',slots);
  second:=public.pm_claim_publication_email(now()-interval '1 minute',slots);
  assert jsonb_array_length(first->'batch')=2 and jsonb_array_length(second->'batch')=2;
  assert first->>'vendor' is distinct from second->>'vendor';
  assert public.pm_claim_publication_email(now()-interval '1 minute',slots) is null;
  perform public.pm_finish_email((first->>'id')::bigint,'sent','synthetic-one-envelope');
  assert (public.pm_publication_totals(slots)->>'accepted')::int=1;
  assert (select count(*) from proctor_management.outbox where requirement_id=any(slots) and state='sent')=2;
  perform public.pm_finish_email((second->>'id')::bigint,'failed',null);
  perform public.proctor_management_api('retry_email',jsonb_build_object(
    'id',(select requirement_id from proctor_management.outbox where id=(second->>'id')::bigint),'message_id',second->>'id'));
  second:=public.pm_claim_publication_email(now()-interval '1 minute',slots);
  assert jsonb_array_length(second->'batch')=1;
  perform public.pm_finish_email((second->>'id')::bigint,'sent','synthetic-retry');
  assert (public.pm_publication_totals(slots)->>'accepted')::int=2;
  assert (select count(*) from proctor_management.outbox where requirement_id=any(slots) and attempts>1)=1;
  bad_one:=pg_temp.pm_new('GMAT',2,80,'fixed');
  bad_two:=pg_temp.pm_new('Learnosity',2,81,'fixed');
  begin
    perform public.proctor_management_api('publish_batch',jsonb_build_object('rows',jsonb_build_array(
      bad_one||jsonb_build_object('vendors',jsonb_build_array(jsonb_build_object('id',sai,'quota',2))),
      bad_two||jsonb_build_object('vendors',jsonb_build_array(jsonb_build_object('id',sai,'quota',1))))));
    raise exception 'Expected invalid fixed quota to reject the batch';
  exception when others then
    if sqlerrm not like '%quotas must total%' then raise; end if;
  end;
  assert (select count(*) from proctor_management.requirements where id in ((bad_one->>'id')::uuid,(bad_two->>'id')::uuid) and state='draft')=2;
  assert not exists(select from proctor_management.outbox where requirement_id in ((bad_one->>'id')::uuid,(bad_two->>'id')::uuid));
  perform pg_temp.pm_as(4);
  perform pg_temp.pm_reject('publish_batch',jsonb_build_object('rows',jsonb_build_array(bad_one||jsonb_build_object('vendors',vendors))),'not enabled');
end $$;
rollback;
