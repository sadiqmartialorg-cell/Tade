-- Keep the original nomination as a historical decision when a vendor changes its roster.
alter table proctor_management.nominations add column withdrawn_at timestamptz,
  add column replaced_by uuid references proctor_management.people(id);
create index pm_withdrawn_req on proctor_management.nominations(requirement_id,vendor_id) where withdrawn_at is not null;

create function proctor_management.workflow_summary(req uuid) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('vendor_id',i.vendor_id,'vendor_name',i.vendor_name,
    'quota',i.quota,'submitted',stats.submitted,'confirmed',stats.confirmed,'shortage',i.shortage,
    'closed_at',i.closed_at,'withdrawn',stats.withdrawn) order by i.vendor_name),'[]')
  from proctor_management.invitations i cross join lateral (
    select count(*) filter(where n.consumes_quota) submitted,
      count(*) filter(where n.status='assigned') confirmed,
      count(*) filter(where n.withdrawn_at is not null) withdrawn
    from proctor_management.nominations n where n.requirement_id=i.requirement_id and n.vendor_id=i.vendor_id
  ) stats where i.requirement_id=req
$$;

revoke all on function proctor_management.workflow_summary(uuid) from public,anon,authenticated;

create function adhoc_private.pm_slot_api(action text,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  ext boolean; scope uuid; r proctor_management.requirements; prev proctor_management.nominations;
  candidate proctor_management.people; data jsonb; cutoff date; change_info jsonb;
begin
  if action is null or action not in ('list','detail','utilization','replace_booking','withdraw_booking','decision') then
    return adhoc_private.pm_directory_api(action,args);
  end if;
  if action in ('withdraw_booking','replace_booking','decision') then
    perform pg_advisory_xact_lock(18273251,1);
  end if;
  ext:=(adhoc_private.pm_api('context','{}')->>'vendor')::boolean;
  if ext then
    select m.vendor_id into strict scope from proctor_management.memberships m
      join proctor_management.vendors v on v.id=m.vendor_id and v.active and not v.internal
      where m.user_id=auth.uid();
  end if;
  if action='list' then
    data:=adhoc_private.pm_api(action,args);
    if ext then return data; end if;
    return (select coalesce(jsonb_agg(item||jsonb_build_object('progress',
      proctor_management.workflow_summary((item->>'id')::uuid)) order by pos),'[]')
      from jsonb_array_elements(data) with ordinality t(item,pos));
  elsif action='utilization' then
    if coalesce(args->>'month','') !~ '^[0-9]{4}-(0[1-9]|1[012])$' then raise exception 'Select a month'; end if;
    cutoff:=((args->>'month')||'-01')::date;
    -- One row per assignment, using the local slot date that determines History.
    return (select coalesce(jsonb_agg(row_data order by starts_at,requirement_id,person_id),'[]') from (
      select q.starts_at,n.requirement_id,n.person_id,jsonb_build_object(
        'person_id',n.person_id,'name',n.person_name,'vendor',n.vendor_name,'vendor_id',n.vendor_id,
        'reference',proctor_management.reference(q.number),'id',q.id,'customer',q.customer,
        'starts_at',q.starts_at,'ends_at',q.ends_at,'timezone',q.timezone,
        'minutes',round(extract(epoch from (q.ends_at-q.starts_at))/60,2),
        'date',(q.starts_at at time zone q.timezone)::date,'source',n.source) row_data
      from proctor_management.nominations n join proctor_management.requirements q on n.requirement_id=q.id
      where q.state<>'cancelled' and n.status='assigned' and n.withdrawn_at is null
        and q.starts_at >= cutoff::timestamptz-interval '2 days'
        and q.starts_at < (cutoff+interval '1 month')::timestamptz+interval '2 days'
        and proctor_management.is_past(q)
        and (q.starts_at at time zone q.timezone)::date>=cutoff
        and (q.starts_at at time zone q.timezone)::date<cutoff+interval '1 month'
        and (not ext or n.vendor_id=scope)
        and (ext or nullif(args->>'vendor_id','') is null or n.vendor_id=(args->>'vendor_id')::uuid)
        and (coalesce(trim(args->>'search'),'')='' or strpos(lower(n.person_name||' '||q.customer||' '||n.vendor_name||' '||
          proctor_management.reference(q.number)),lower(trim(args->>'search')))>0)
      order by q.starts_at,n.requirement_id,n.person_id limit 500 offset greatest(coalesce((args->>'offset')::int,0),0)) slots);
  elsif action='detail' then
    data:=adhoc_private.pm_api('detail',args);
    return data||jsonb_build_object('people',(select coalesce(jsonb_agg(entry||
      jsonb_build_object('withdrawn',n.withdrawn_at is not null,'replacement',p.person_name) order by pos),'[]')
      from jsonb_array_elements(data->'people') with ordinality t(entry,pos)
      join proctor_management.nominations n on n.requirement_id=(data->>'id')::uuid and n.person_id=(entry->>'person_id')::uuid
      left join proctor_management.nominations p on p.requirement_id=n.requirement_id and p.person_id=n.replaced_by
        and p.vendor_id=n.vendor_id where scope is null or n.vendor_id=scope));
  elsif action='decision' then
    if ext then raise exception 'Talview access required' using errcode='42501'; end if;
    if exists(select 1 from proctor_management.nominations n where n.requirement_id=(args->>'id')::uuid
      and n.withdrawn_at is not null and n.person_id::text in (select jsonb_array_elements_text(args->'ids'))) then
      raise exception 'This proctor withdrew. Refresh the slot and select an available proctor.';
    end if;
    return adhoc_private.pm_api(action,args);
  end if;

  if not ext or scope is null then raise exception 'Vendor account required' using errcode='42501'; end if;
  select * into r from proctor_management.requirements q where q.id=(args->>'id')::uuid
    and proctor_management.visible(q,scope) for update;
  if r.id is null or r.state='cancelled' or r.starts_at<=clock_timestamp() then
    raise exception 'This booking is unavailable or already started';
  end if;
  select * into prev from proctor_management.nominations n where n.requirement_id=r.id
    and n.person_id=(args->>'person_id')::uuid and n.vendor_id=scope and n.withdrawn_at is null
    and n.status in ('pending','assigned','standby','review_required') for update;
  if prev.person_id is null or prev.changed_at is distinct from (args->>'updated')::timestamptz then
    raise exception 'Booking unavailable or changed. Refresh before continuing.';
  end if;
  if action='replace_booking' then
    select * into candidate from proctor_management.people p where p.id=(args->>'replacement')::uuid
      and p.vendor_id=scope and proctor_management.eligible(p,r.customer)
      and not proctor_management.conflict(p.id,r)
      and not exists(select 1 from proctor_management.nominations n where n.requirement_id=r.id and n.person_id=p.id);
    if candidate.id is null then raise exception 'Select a new, available, certified proctor from your organization'; end if;
  end if;
  update proctor_management.nominations set consumes_quota=false,status='unassigned',changed_at=now(),
    withdrawn_at=now(),replaced_by=candidate.id where requirement_id=r.id and person_id=prev.person_id;
  if candidate.id is not null then
    insert into proctor_management.nominations(requirement_id,person_id,vendor_id,vendor_name,person_name,source,consumes_quota)
      values(r.id,candidate.id,scope,prev.vendor_name,candidate.name,'vendor',prev.consumes_quota);
  elsif prev.consumes_quota then
    update proctor_management.invitations set closed_at=now(),shortage=greatest(quota-(
      select count(*) from proctor_management.nominations n where n.requirement_id=r.id and n.vendor_id=scope
        and n.consumes_quota),0) where requirement_id=r.id and vendor_id=scope;
  end if;
  perform proctor_management.reconcile(r.id);
  update proctor_management.requirements set revision=revision+1 where id=r.id;
  change_info:=jsonb_build_object('vendor_id',scope,'person_id',prev.person_id,'previous_status',prev.status,'replacement',candidate.id);
  insert into proctor_management.audit(requirement_id,action,details) values (r.id,action,change_info);
  return jsonb_build_object('id',r.id);
end
$$;
revoke all on function adhoc_private.pm_slot_api(text,jsonb) from public,anon;
grant execute on function adhoc_private.pm_slot_api(text,jsonb) to authenticated;
create or replace function public.proctor_management_api(p_action text,p_args jsonb default '{}') returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_slot_api(p_action,p_args)
$$;
revoke execute on function adhoc_private.pm_directory_api(text,jsonb) from authenticated;
notify pgrst,'reload schema';
