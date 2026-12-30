-- Keep the original planner's authorization, eligibility and decision rules in one place.
-- The new entry point adds MS-only slot validation, atomic batch entry and account settings.
create function proctor_management.sync_contact(profile public.adhoc_profiles, organization uuid, opted_in boolean)
returns void language plpgsql set search_path='' as $$
declare
  address text:=lower(trim(profile.email));
  existing_contacts jsonb; updated jsonb;
begin
  if address is null or address !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or address like '%@dummy.com' then
    raise exception 'Vendor contacts need a valid work email';
  end if;
  select v.contacts into strict existing_contacts from proctor_management.vendors v where v.id=organization for update;
  -- Preserve phone numbers and primary/backup roles when a contact predates the login.
  select coalesce(jsonb_agg(c order by pos),'[]') into updated
    from jsonb_array_elements(existing_contacts) with ordinality as t(c,pos)
    where lower(trim(c->>'email'))<>address;
  if jsonb_array_length(updated)>=30 then raise exception 'This vendor already has 30 contacts'; end if;
  update proctor_management.vendors set contacts=updated||jsonb_build_array(
    coalesce((select c from jsonb_array_elements(existing_contacts) c where lower(trim(c->>'email'))=address limit 1),
      jsonb_build_object('role',case when updated='[]' then 'primary' else 'backup' end,'phone',''))
    ||jsonb_build_object('name',profile.display_name,'email',address,'notify',opted_in))
    where id=organization;
end $$;

revoke all on function proctor_management.sync_contact(public.adhoc_profiles,uuid,boolean) from public,anon,authenticated;

create function proctor_management.opt_out(organization uuid, address text)
returns void language sql set search_path='' as $$
  update proctor_management.vendors v set contacts=(select jsonb_agg(
    case when lower(trim(c->>'email'))=lower(trim(address)) then c||'{"notify":false}'::jsonb else c end order by pos)
    from jsonb_array_elements(v.contacts) with ordinality as t(c,pos))
    where v.id=organization and exists(select 1 from jsonb_array_elements(v.contacts) c
      where lower(trim(c->>'email'))=lower(trim(address)) and c->>'notify'='true')
$$;
revoke all on function proctor_management.opt_out(uuid,text) from public,anon,authenticated;

-- Retain the historical contact when a login moves to another vendor or is retired.
create function proctor_management.retire_account_contact() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous_vendor uuid; address text:=lower(trim(old.email));
begin
  select vendor_id into previous_vendor from proctor_management.memberships where user_id=old.id;
  if previous_vendor is not null and (tg_op='DELETE' or not new.active or new.job_role is distinct from 'Vendor') then
    perform proctor_management.opt_out(previous_vendor,address);
    if tg_op='UPDATE' and new.job_role is distinct from 'Vendor' then
      delete from proctor_management.memberships where user_id=old.id;
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function proctor_management.retire_account_contact() from public,anon,authenticated;
create trigger pm_retire_vendor_contact before delete or update of job_role,active on public.adhoc_profiles
  for each row when (old.job_role='Vendor') execute function proctor_management.retire_account_contact();

-- Only the existing User Admin Edge function invokes this after role and tree validation.
-- A vendor account, its module grants, membership and communication preference commit together.
create function adhoc_private.pm_store_vendor_account(
  actor_id uuid, account_id uuid, organization uuid, display_name text, notify boolean, enable_module boolean
) returns void language plpgsql security definer set search_path='' as $$
declare person public.adhoc_profiles;
begin
  if actor_id=account_id or not exists (
    select 1 from public.adhoc_profiles p join public.worklog_user_modules g on g.user_id=p.id
    join public.worklog_modules m on m.key=g.module_key and m.active
    where p.id=actor_id and p.active and p.job_role is distinct from 'Vendor' and 'User Admin'=any(p.job_roles)
      and g.module_key='proctor_management'
  ) then raise exception 'Vendor setup requires User Admin and Proctor Management access' using errcode='42501'; end if;
  if notify is null or enable_module is null then raise exception 'Choose email and access preferences'; end if;
  perform pg_advisory_xact_lock(18273251,1);
  if not exists(select 1 from proctor_management.vendors where id=organization and active and not internal) then
    raise exception 'Choose an active external vendor';
  end if;
  if length(coalesce(trim(display_name),'')) not between 1 and 120 then raise exception 'Enter a full name'; end if;
  update public.adhoc_profiles p set display_name=trim(pm_store_vendor_account.display_name),
    job_role='Vendor',job_roles=array['Vendor']
    where p.id=account_id and p.active and p.role<>'admin' and not ('User Admin'=any(p.job_roles))
    returning * into person;
  if not found then raise exception 'Select an active account without administrator access'; end if;
  delete from public.worklog_user_modules where user_id=account_id
    and (module_key<>'proctor_management' or not enable_module);
  if enable_module then
    insert into public.worklog_user_modules(user_id,module_key) values(account_id,'proctor_management') on conflict do nothing;
  end if;
  perform proctor_management.opt_out(m.vendor_id,person.email) from proctor_management.memberships m
    where m.user_id=account_id and m.vendor_id<>organization;
  insert into proctor_management.memberships(user_id,vendor_id) values(account_id,organization)
    on conflict (user_id) do update set vendor_id=excluded.vendor_id;
  perform proctor_management.sync_contact(person,organization,notify);
  insert into proctor_management.audit(action,actor,details)
    values('save_vendor_account',actor_id,jsonb_build_object('user_id',account_id,'vendor_id',organization,
      'notify',notify,'enabled',enable_module));
end $$;
revoke all on function adhoc_private.pm_store_vendor_account(uuid,uuid,uuid,text,boolean,boolean) from public,anon,authenticated;
grant execute on function adhoc_private.pm_store_vendor_account(uuid,uuid,uuid,text,boolean,boolean) to service_role;
create function public.worklog_save_vendor_account(
  p_actor uuid,p_user uuid,p_vendor uuid,p_name text,p_notify boolean,p_enabled boolean
) returns void language sql security invoker set search_path='' as $$
  select adhoc_private.pm_store_vendor_account(p_actor,p_user,p_vendor,p_name,p_notify,p_enabled)
$$;
revoke all on function public.worklog_save_vendor_account(uuid,uuid,uuid,text,boolean,boolean) from public,anon,authenticated;
grant usage on schema adhoc_private to service_role;
grant execute on function public.worklog_save_vendor_account(uuid,uuid,uuid,text,boolean,boolean) to service_role;

-- The API wrapper checks each new bulk action once and delegates single edits to the existing slot rules.
create function adhoc_private.pm_quick_api(action text,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  ctx jsonb; response jsonb; slot jsonb; slots jsonb; results jsonb:='[]'; selected_name text;
  account public.adhoc_profiles; organization uuid; row_num integer:=0; problem text;
begin
  if action not in ('publish_shared','context','vendor_options','quick_requirements','save_requirement','link_vendor','save_vendor') then
    return adhoc_private.pm_api(action,args);
  end if;
  ctx:=adhoc_private.pm_api('context','{}');
  if action='context' then
    if (ctx->>'manage')::boolean then
      ctx:=jsonb_set(ctx,'{accounts}',(select coalesce(jsonb_agg(item||jsonb_build_object('email',p.email) order by p.display_name),'[]')
        from jsonb_array_elements(ctx->'accounts') item join public.adhoc_profiles p on p.id=(item->>'id')::uuid));
    end if;
    return ctx || jsonb_build_object('ms_customers',case when (ctx->>'vendor')::boolean then '[]'::jsonb else
      (select coalesce(jsonb_agg(name order by lower(name)),'[]'::jsonb) from public.adhoc_customers where active) end);
  end if;
  if (ctx->>'vendor')::boolean then raise exception 'Talview access required' using errcode='42501'; end if;
  if action='vendor_options' then
    if not exists(select 1 from public.adhoc_profiles profile where profile.id=auth.uid()
      and profile.active and 'User Admin'=any(profile.job_roles)) then
      raise exception 'User Admin access required' using errcode='42501';
    end if;
    return jsonb_build_object(
      'vendors',(select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'name',v.name) order by v.name),'[]')
        from proctor_management.vendors v where v.active and not v.internal),
      'links',(select coalesce(jsonb_object_agg(m.user_id,jsonb_build_object('vendorId',v.id,'vendorName',v.name,
        'notify',exists(select 1 from jsonb_array_elements(v.contacts) contact
          where lower(trim(contact->>'email'))=lower(trim(profile.email)) and contact->>'notify'='true'))),'{}')
        from proctor_management.memberships m join public.adhoc_profiles profile on profile.id=m.user_id and profile.job_role='Vendor'
        join proctor_management.vendors v on v.id=m.vendor_id));
  end if;
  if action='publish_shared' then
    slots:=args->'rows';
    if jsonb_typeof(slots) is distinct from 'array' or jsonb_array_length(slots) not between 1 and 50 then
      raise exception 'Select 1 to 50 shared drafts';
    end if;
    perform pg_advisory_xact_lock(18273251,1);
    for slot in select value from jsonb_array_elements(slots) loop
      if not exists(select 1 from proctor_management.requirements q where q.id=(slot->>'id')::uuid
        and q.revision=(slot->>'revision')::bigint and q.state='draft' and q.mode='shared') then
        raise exception 'A selected draft changed. Refresh the list and select the shared drafts again.';
      end if;
      response:=adhoc_private.pm_api('publish',jsonb_build_object('id',slot->>'id',
        'revision',slot->>'revision','vendors',args->'vendors'));
      results:=results||jsonb_build_array(response);
    end loop;
    return results;
  end if;
  if action='link_vendor' or action='save_vendor' then
    if not (ctx->>'manage')::boolean then raise exception 'Vendor settings access required' using errcode='42501'; end if;
    perform pg_advisory_xact_lock(18273251,1);
    if action='save_vendor' then
      if args ? 'original_contacts' and exists(select 1 from proctor_management.vendors v where
        v.id=nullif(args->>'id','')::uuid and v.contacts is distinct from args->'original_contacts') then
        raise exception 'Contacts changed while editing. Reopen vendor settings to review them.';
      end if;
      if exists(select 1 from jsonb_array_elements(args->'contacts') c group by lower(trim(c->>'email')) having count(*)>1) then
        raise exception 'Enter each vendor contact email just once';
      end if;
      return adhoc_private.pm_api(action,args);
    end if;
    select * into strict account from public.adhoc_profiles p where p.id=(args->>'user_id')::uuid and p.active and p.job_role='Vendor' for update;
    organization:=nullif(args->>'vendor_id','')::uuid;
    perform proctor_management.opt_out(m.vendor_id,account.email) from proctor_management.memberships m
      where m.user_id=account.id and m.vendor_id is distinct from organization;
    response:=adhoc_private.pm_api(action,args);
    if organization is not null then
      perform proctor_management.sync_contact(account,organization,coalesce((args->>'notify')::boolean,false));
    end if;
    return response;
  end if;

  if action='quick_requirements' then
    slots:=args->'rows';
    if jsonb_typeof(slots) is distinct from 'array' or jsonb_array_length(slots) not between 1 and 300 then
      raise exception 'Choose 1 to 300 requirement rows';
    end if;
  else
    slots:=jsonb_build_array(args);
  end if;
  for slot in select value from jsonb_array_elements(slots) loop
    row_num:=row_num+1;
    begin
      select c.name into selected_name from public.adhoc_customers c
        where c.active and lower(trim(c.name))=lower(trim(slot->>'customer')) limit 1;
      if selected_name is null and (action='quick_requirements' or not exists(
        select 1 from proctor_management.requirements r where r.id=nullif(slot->>'id','')::uuid and r.customer=slot->>'customer'
      )) then raise exception 'Choose a customer from MS Tracker'; end if;
      if action='quick_requirements' then
        if coalesce(slot->>'mode','') not in ('shared','fixed')
          or coalesce(slot->>'required','') !~ '^[1-9][0-9]{0,4}$' or (slot->>'required')::integer>10000
          or coalesce(slot->>'local_start','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$' then
          raise exception 'Enter a start time, count from 1 to 10000 and Fixed or Shared';
        end if;
        slot:=jsonb_build_object('local_start',slot->>'local_start','required',slot->>'required',
          'mode',slot->>'mode','timezone','Asia/Kolkata');
      end if;
      response:=adhoc_private.pm_api('save_requirement',slot||jsonb_build_object('customer',coalesce(selected_name,slot->>'customer')));
      if action='save_requirement' then return response; end if;
      results:=results||jsonb_build_array(response);
    exception when others then
      get stacked diagnostics problem=message_text;
      if action='save_requirement' then raise; end if;
      raise exception 'Row % — %',row_num,problem;
    end;
  end loop;
  return results;
end $$;

revoke all on function adhoc_private.pm_quick_api(text,jsonb) from public,anon;
grant execute on function adhoc_private.pm_quick_api(text,jsonb) to authenticated;
create or replace function public.proctor_management_api(p_action text,p_args jsonb default '{}') returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_quick_api(p_action,p_args)
$$;
revoke execute on function adhoc_private.pm_api(text,jsonb) from authenticated;
notify pgrst,'reload schema';
