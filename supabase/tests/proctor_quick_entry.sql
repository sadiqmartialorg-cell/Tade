\set ON_ERROR_STOP on
-- Disposable staging fixtures. Every profile, grant, contact and draft rolls back.
begin;
do $$
begin
  if to_regclass('auth.users') is not null then
    insert into auth.users(id) select ('dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a0'||i)::uuid from generate_series(1,3) i;
  end if;
end $$;
insert into public.adhoc_profiles(id,display_name,email,role,active,job_role,job_roles) values
  ('dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a01','Pilot admin','admin@example.test','employee',true,'Manager','{"Manager","User Admin"}'),
  ('dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a02','Pilot user','pilot@example.test','employee',true,'Vendor','{Vendor}'),
  ('dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a03','Staff','staff@example.test','employee',true,'Team Lead','{"Team Lead"}');
insert into public.worklog_user_modules(user_id,module_key) select id,'proctor_management' from public.adhoc_profiles
  where id in ('dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a01','dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a03');
insert into public.adhoc_customers(name) values ('Synthetic MS');
insert into public.reporting_customers(name) values ('Synthetic Reporting');
create function pg_temp.pm(action text,args jsonb default '{}') returns jsonb language sql as $$
  select public.proctor_management_api(action,args)
$$;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Failed check %',label; end if; end $$;
do $$
declare
  staff uuid:='dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a03';
  admin_id uuid:='dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a01';
  person uuid:='dc441a4c-0c5f-40c4-9bfe-bbfbe96c7a02';
  first_org uuid; next_org uuid; internal_org uuid; settings jsonb; rows jsonb; result jsonb;
begin
  select id into first_org from proctor_management.vendors where code='SAI';
  select id into next_org from proctor_management.vendors where code='AVNER';
  select id into internal_org from proctor_management.vendors where internal;
  perform pg_temp.expect(not has_function_privilege('authenticated','public.worklog_save_vendor_account(uuid,uuid,uuid,text,boolean,boolean)','EXECUTE'),'vendor setup is Edge-only');
  perform pg_temp.expect(not has_function_privilege('authenticated','adhoc_private.pm_api(text,jsonb)','EXECUTE'),'wrapper cannot be bypassed');
  begin
    perform public.worklog_save_vendor_account(staff,person,first_org,'Pilot user',true,true);
    raise exception 'Staff unexpectedly gained account management';
  exception when insufficient_privilege then null; end;
  begin
    perform public.worklog_save_vendor_account(admin_id,person,internal_org,'Pilot user',true,true);
    raise exception 'Internal vendor accepted';
  exception when others then if sqlerrm not like '%active external%' then raise; end if; end;
  perform public.worklog_save_vendor_account(admin_id,person,first_org,'New user',false,false);
  perform pg_temp.expect(not exists(select 1 from public.worklog_user_modules where user_id=person),'grant is opt-in');
  perform pg_temp.expect((select contacts->0->>'email'='pilot@example.test' and contacts->0->>'notify'='false'
    from proctor_management.vendors where id=first_org),'email added as disabled contact');
  perform public.worklog_save_vendor_account(admin_id,person,first_org,'Updated name',true,true);
  perform pg_temp.expect((select jsonb_array_length(contacts)=1 and contacts->0->>'name'='Updated name'
    and contacts->0->>'notify'='true' from proctor_management.vendors where id=first_org),'same email updated once');
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  execute 'set local role authenticated';
  settings:=pg_temp.pm('vendor_options');
  perform pg_temp.expect(settings->'links'->(person::text)->>'vendorId'=first_org::text
    and settings->'links'->(person::text)->>'notify'='true','edit shows membership and consent');
  perform pg_temp.expect(pg_temp.pm('context')->'accounts'->0->>'email'='pilot@example.test','link form has the login address');
  perform pg_temp.expect(pg_temp.pm('context')->'ms_customers' ? 'Synthetic MS' and
    not pg_temp.pm('context')->'ms_customers' ? 'Synthetic Reporting','only MS customers available');
  perform set_config('request.jwt.claim.sub',person::text,true);
  perform pg_temp.expect(pg_temp.pm('context')->'ms_customers'='[]','external customers hidden');
  begin perform pg_temp.pm('vendor_options');raise exception 'vendor can see all account links';
    exception when insufficient_privilege then null;end;
  begin perform pg_temp.pm('quick_requirements','{"rows":[]}');raise exception 'vendor can create requirements';
    exception when insufficient_privilege then null;end;
  execute 'reset role';
  perform public.worklog_save_vendor_account(admin_id,person,next_org,'Updated name',true,true);
  perform pg_temp.expect((select contacts->0->>'notify'='false' from proctor_management.vendors where id=first_org),'old vendor switched off');
  perform pg_temp.expect((select contacts->0->>'notify'='true' from proctor_management.vendors where id=next_org),'new vendor opted in');

  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  execute 'set local role authenticated';
  rows:='[{"customer":"Synthetic MS","local_start":"2096-04-30T13:00","required":"7","mode":"shared"},
           {"customer":"Synthetic Reporting","local_start":"2096-04-30T14:00","required":"3","mode":"shared"}]';
  begin perform pg_temp.pm('quick_requirements',jsonb_build_object('rows',rows));raise exception 'Reporting-only customer accepted';
    exception when others then if sqlerrm not like 'Row 2%MS Tracker%' then raise; end if; end;
  perform pg_temp.expect(pg_temp.pm('list','{"search":"Synthetic MS"}')='[]','no partial drafts');
  rows:=jsonb_set(rows,'{1,customer}','"Synthetic MS"');
  result:=pg_temp.pm('quick_requirements',jsonb_build_object('rows',rows));
  perform pg_temp.expect(jsonb_array_length(result)=2 and pg_temp.pm('detail',result->0)->>'required'='7','two drafts');
  perform pg_temp.expect((pg_temp.pm('detail',result->0)->>'starts_at')::timestamptz='2096-04-30T07:30Z'::timestamptz,'IST conversion');
  perform pg_temp.pm('publish_shared',jsonb_build_object('rows',result,'vendors',jsonb_build_array(jsonb_build_object('id',next_org))));
  perform pg_temp.expect(pg_temp.pm('detail',result->0)->>'state'='open' and pg_temp.pm('detail',result->1)->>'state'='open','bulk publication');
  execute 'reset role';
  perform pg_temp.expect((select count(*) from proctor_management.outbox where recipient='pilot@example.test')=2,'one message per published requirement');
  update public.adhoc_profiles set active=false where id=person;
  perform pg_temp.expect((select contacts->0->>'notify'='false' from proctor_management.vendors where id=next_org),'deactivation turns off email');
end $$;
rollback;
