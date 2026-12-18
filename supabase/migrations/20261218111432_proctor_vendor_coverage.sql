alter table public.pp_vendor_allocations add column request_mode text not null default 'split'
  check (request_mode in ('split','full'));

create or replace function adhoc_private.pp_check_seat_total() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.proctors_required < (select count(*) from public.pp_assignments where requirement_id=new.id) then
    raise exception 'Remove assignments before lowering the total below the assigned proctors';
  end if;
  if new.proctors_required < (select coalesce(sum(seats),0) from public.pp_vendor_allocations
      where requirement_id=new.id and request_mode='split') then
    raise exception 'Reduce the split vendor allocations before lowering the total requirement';
  end if;
  return new;
end;
$$;

create or replace function adhoc_private.pp_vendor_rollup(p_requirement uuid) returns void
language plpgsql security definer set search_path='' as $$
declare
  capacity int;
  previous_state text;
  has_shared boolean;
  has_full_request boolean;
  split_seats int;
  vendor_assigned int;
  next_state text;
begin
  select proctors_required,vendor_share_status into capacity,previous_state
    from public.pp_requirements where id=p_requirement for no key update;
  if not found then return; end if;
  select bool_or(shared_at is not null),bool_or(request_mode='full'),
      coalesce(sum(seats) filter (where request_mode='split'),0)
    into has_shared,has_full_request,split_seats from public.pp_vendor_allocations where requirement_id=p_requirement;
  if has_shared is null then return; end if;
  select count(*) into vendor_assigned
    from public.pp_assignments a
    join public.pp_proctors p on p.id=a.proctor_id
    join public.pp_vendor_allocations v on v.requirement_id=a.requirement_id and v.vendor_id=p.vendor_id
    where a.requirement_id=p_requirement and v.shared_at is not null;
  next_state=case when not has_shared then 'pending'
    when vendor_assigned >= (case when has_full_request then capacity else split_seats end) then 'received'
    when vendor_assigned > 0 then 'partially_received'
    else 'shared' end;
  if next_state is distinct from previous_state then
    update public.pp_requirements set vendor_share_status=next_state where id=p_requirement;
  end if;
end;
$$;

create or replace function adhoc_private.pp_change_vendor_allocation(p_requirement uuid,p_vendor uuid,p_action text,p_count int)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  capacity int;
  planned int;
  requested int;
  mode text;
  allocation public.pp_vendor_allocations%rowtype;
  vendor public.pp_vendors%rowtype;
  actor text;
  opened timestamptz;
begin
  if adhoc_private.pp_role() is distinct from 'planner' then raise exception 'Planner access required'; end if;
  select proctors_required into capacity from public.pp_requirements where id=p_requirement for update;
  if not found then raise exception 'Slot no longer exists'; end if;
  select * into allocation from public.pp_vendor_allocations where requirement_id=p_requirement and vendor_id=p_vendor;
  if p_action in ('allocate','allocate_full') then
    if not exists(select 1 from public.pp_vendors where id=p_vendor and active) then raise exception 'Choose an active vendor'; end if;
    if allocation.shared_at is not null then raise exception 'The requested seats are locked after sharing'; end if;
    mode=case when p_action='allocate_full' then 'full' else 'split' end;
    requested=case when mode='full' then capacity else p_count end;
    if mode='split' then
      select coalesce(sum(seats),0) into planned from public.pp_vendor_allocations
        where requirement_id=p_requirement and vendor_id<>p_vendor and request_mode='split';
      if requested is null or requested<1 or requested>capacity-planned then
        raise exception 'Split vendor allocations must fit within the required seats';
      end if;
    end if;
    insert into public.pp_vendor_allocations(requirement_id,vendor_id,seats,request_mode) values(p_requirement,p_vendor,requested,mode)
      on conflict(requirement_id,vendor_id) do update set seats=excluded.seats,request_mode=excluded.request_mode;
  elsif p_action='remove' then
    if allocation.shared_at is not null then raise exception 'A shared allocation cannot be removed'; end if;
    delete from public.pp_vendor_allocations where id=allocation.id;
  elsif p_action='draft' then
    if allocation.id is null then raise exception 'Allocate seats to this vendor first'; end if;
    select * into vendor from public.pp_vendors where id=p_vendor and active;
    if not found then raise exception 'This vendor is inactive'; end if;
    select display_name into actor from public.adhoc_profiles where id=auth.uid();
    opened=clock_timestamp();
    insert into public.pp_vendor_drafts(allocation_id,actor_id,actor_name,recipients,seats,opened_at)
      values(allocation.id,auth.uid(),actor,vendor.emails,allocation.seats,opened);
    update public.pp_vendor_allocations set shared_at=opened,shared_by_name=actor where id=allocation.id;
  else raise exception 'Vendor coverage is counted from assigned proctors';
  end if;
  perform adhoc_private.pp_vendor_rollup(p_requirement);
  return jsonb_build_object('emails',vendor.emails,'vendor',vendor.name,'seats',allocation.seats);
end;
$$;

create function adhoc_private.pp_allocate_full_vendors(p_requirement uuid,p_vendors uuid[]) returns void
language plpgsql security definer set search_path='' as $$
declare vendor_id uuid;
begin
  if adhoc_private.pp_role() is distinct from 'planner' then raise exception 'Planner access required'; end if;
  if p_vendors is null or cardinality(p_vendors) not between 1 and 100 then raise exception 'Choose 1 to 100 vendors'; end if;
  for vendor_id in select distinct id from unnest(p_vendors) v(id) order by id loop
    perform adhoc_private.pp_change_vendor_allocation(p_requirement,vendor_id,'allocate_full',null);
  end loop;
end;
$$;

create function adhoc_private.pp_sync_full_requests() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists(select 1 from public.pp_vendor_allocations where requirement_id=new.id and request_mode='full' and shared_at is null) then
    update public.pp_vendor_allocations set seats=new.proctors_required
      where requirement_id=new.id and request_mode='full' and shared_at is null;
  end if;
  perform adhoc_private.pp_vendor_rollup(new.id);
  return new;
end;
$$;
create trigger pp_sync_full_requests after update of proctors_required on public.pp_requirements
  for each row when(old.proctors_required is distinct from new.proctors_required)
  execute function adhoc_private.pp_sync_full_requests();

create function adhoc_private.pp_guard_assignment_capacity() returns trigger
language plpgsql set search_path='' as $$
declare capacity int;
begin
  if tg_op='UPDATE' and old.requirement_id=new.requirement_id and old.proctor_id=new.proctor_id then return new; end if;
  select proctors_required into capacity from public.pp_requirements where id=new.requirement_id for update;
  if tg_op='UPDATE' and old.requirement_id=new.requirement_id then return new; end if;
  if (select count(*) from public.pp_assignments where requirement_id=new.requirement_id and id<>new.id)>=capacity then
    raise exception 'This slot is full. Open Scheduling to confirm any extra seats.';
  end if;
  return new;
end;
$$;
create trigger pp_assignment_capacity before insert or update of requirement_id,proctor_id on public.pp_assignments
  for each row execute function adhoc_private.pp_guard_assignment_capacity();

create function adhoc_private.pp_update_assignment_coverage() returns trigger
language plpgsql security definer set search_path='' as $$
declare changed_id uuid;
begin
  if tg_op='INSERT' then
    for changed_id in select distinct requirement_id from inserted_rows order by requirement_id loop
      perform adhoc_private.pp_vendor_rollup(changed_id);
    end loop;
  elsif tg_op='DELETE' then
    for changed_id in select distinct requirement_id from deleted_rows order by requirement_id loop
      perform adhoc_private.pp_vendor_rollup(changed_id);
    end loop;
  else
    for changed_id in
      with moved as (
        select o.requirement_id old_requirement,n.requirement_id new_requirement
        from deleted_rows o join inserted_rows n on n.id=o.id
        where n.requirement_id is distinct from o.requirement_id or n.proctor_id is distinct from o.proctor_id
      )
      select old_requirement from moved union select new_requirement from moved order by 1
    loop
      perform adhoc_private.pp_vendor_rollup(changed_id);
    end loop;
  end if;
  return null;
end;
$$;
create trigger pp_coverage_insert after insert on public.pp_assignments
  referencing new table as inserted_rows for each statement execute function adhoc_private.pp_update_assignment_coverage();
create trigger pp_coverage_delete after delete on public.pp_assignments
  referencing old table as deleted_rows for each statement execute function adhoc_private.pp_update_assignment_coverage();
create trigger pp_coverage_update after update on public.pp_assignments
  referencing old table as deleted_rows new table as inserted_rows for each statement execute function adhoc_private.pp_update_assignment_coverage();

create function adhoc_private.pp_update_proctor_coverage() returns trigger
language plpgsql security definer set search_path='' as $$
declare changed_id uuid;
begin
  for changed_id in select distinct requirement_id from public.pp_assignments where proctor_id=new.id order by requirement_id loop
    perform adhoc_private.pp_vendor_rollup(changed_id);
  end loop;
  return new;
end;
$$;
create trigger pp_proctor_vendor_coverage after update of vendor_id on public.pp_proctors
  for each row when(old.vendor_id is distinct from new.vendor_id)
  execute function adhoc_private.pp_update_proctor_coverage();

create or replace function adhoc_private.pp_assign_email_rows(p_requirement uuid,p_rows jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare
  person record;
  slot public.pp_requirements%rowtype;
  assigned public.pp_proctors%rowtype;
  clash record;
  key_email text;
begin
  if adhoc_private.pp_role() is distinct from 'planner' then raise exception 'Planner access required'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 500 then raise exception 'Add 1 to 500 proctors at a time'; end if;
  select * into slot from public.pp_requirements where id=p_requirement for update;
  if not found then raise exception 'Slot no longer exists'; end if;
  for person in select * from jsonb_to_recordset(p_rows) as r(email text,name text,type text,vendor_id uuid) order by lower(trim(email))
  loop
    key_email=lower(trim(person.email));
    if key_email is null or key_email='' then raise exception 'Every proctor needs an email'; end if;
    select * into assigned from public.pp_proctors where email=key_email;
    if not found then
      if person.type is null or (person.type='vendor' and not exists(select 1 from public.pp_vendors where id=person.vendor_id and active)) then
        raise exception 'Choose Internal or an active vendor for %',key_email;
      end if;
      insert into public.pp_proctors(name,email,type,vendor_id) values(trim(person.name),key_email,person.type,person.vendor_id)
      on conflict(email) do nothing;
      select * into strict assigned from public.pp_proctors where email=key_email;
    end if;
    if not assigned.active then raise exception '% is inactive in the Proctor Directory',assigned.name; end if;
    begin
      insert into public.pp_assignments(requirement_id,proctor_id) values(p_requirement,assigned.id);
    exception when exclusion_violation then
      select a.slot_start,a.slot_end,c.name into clash from public.pp_assignments a
      join public.pp_requirements r on r.id=a.requirement_id join public.pp_customers c on c.id=r.customer_id
      where a.proctor_id=assigned.id and a.slot_start<slot.slot_end and a.slot_end>slot.slot_start
      order by a.slot_start limit 1;
      if found then
        raise exception '% is already assigned to % (% to % IST)',assigned.name,clash.name,
          to_char(clash.slot_start at time zone 'Asia/Kolkata','DD Mon HH24:MI'),
          to_char(clash.slot_end at time zone 'Asia/Kolkata','DD Mon HH24:MI') using errcode='23P01';
      end if;
      raise exception '% has an overlapping assignment',assigned.name using errcode='23P01';
    end;
  end loop;
end;
$$;

create function adhoc_private.pp_add_proctors(p_requirement uuid,p_rows jsonb,p_approved_extra int)
returns jsonb language plpgsql security definer set search_path='' as $$
declare capacity int;
declare assigned int;
declare new_total int;
declare extra int;
begin
  if adhoc_private.pp_role() is distinct from 'planner' then raise exception 'Planner access required'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Add 1 to 500 proctors at a time';
  end if;
  select proctors_required into capacity from public.pp_requirements where id=p_requirement for update;
  if not found then raise exception 'Slot no longer exists'; end if;
  select count(*) into assigned from public.pp_assignments where requirement_id=p_requirement;
  new_total=assigned+jsonb_array_length(p_rows);
  extra=greatest(0,new_total-capacity);
  if new_total>10000 then raise exception 'A slot can have at most 10,000 required seats'; end if;
  if extra>coalesce(p_approved_extra,0) then
    return jsonb_build_object('extra',extra,'required',capacity,'assigned',assigned,'new_total',new_total);
  end if;
  if extra>0 then
    update public.pp_requirements set proctors_required=new_total where id=p_requirement;
  end if;
  perform adhoc_private.pp_assign_email_rows(p_requirement,p_rows);
  return jsonb_build_object('saved',true);
end;
$$;

create function public.pp_allocate_full_vendors(p_requirement uuid,p_vendors uuid[]) returns void
language sql set search_path='' as $$
  select adhoc_private.pp_allocate_full_vendors(p_requirement,p_vendors);
$$;
create function public.pp_add_proctors(p_requirement uuid,p_rows jsonb,p_approved_extra int default 0)
returns jsonb language sql set search_path='' as $$
  select adhoc_private.pp_add_proctors(p_requirement,p_rows,p_approved_extra);
$$;
revoke all on function adhoc_private.pp_sync_full_requests(),adhoc_private.pp_guard_assignment_capacity(),
  adhoc_private.pp_update_assignment_coverage(),adhoc_private.pp_update_proctor_coverage()
  from public,anon,authenticated;
revoke all on function public.pp_allocate_full_vendors(uuid,uuid[]),public.pp_add_proctors(uuid,jsonb,int),
  adhoc_private.pp_allocate_full_vendors(uuid,uuid[]),adhoc_private.pp_add_proctors(uuid,jsonb,int)
  from public,anon,authenticated;
grant execute on function public.pp_allocate_full_vendors(uuid,uuid[]),public.pp_add_proctors(uuid,jsonb,int),
  adhoc_private.pp_allocate_full_vendors(uuid,uuid[]),adhoc_private.pp_add_proctors(uuid,jsonb,int)
  to authenticated;

do $$
declare slot_id uuid;
begin
  for slot_id in select distinct requirement_id from public.pp_vendor_allocations order by requirement_id loop
    perform adhoc_private.pp_vendor_rollup(slot_id);
  end loop;
end;
$$;
