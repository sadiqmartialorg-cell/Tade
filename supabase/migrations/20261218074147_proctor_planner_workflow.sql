-- WorkLog's tracker directories supply customer names; Planner keeps a reference for history.
alter table public.pp_customers add column tracker_customer_id uuid unique;
create function adhoc_private.pp_tracker_customers()
returns table(id uuid,name text) language sql stable set search_path='' as $$
  select distinct on (lower(trim(source.name))) source.id,source.name
  from (
    select id,name,1 as priority from public.adhoc_customers where active
    union all
    select id,name,2 from public.reporting_customers where active
  ) source
  order by lower(trim(source.name)),source.priority,source.id;
$$;
revoke all on function adhoc_private.pp_tracker_customers() from public,anon,authenticated;

create function adhoc_private.pp_workflow_catalog() returns jsonb
language sql stable security definer set search_path='' as $$
  select case when adhoc_private.pp_role()='planner' then jsonb_build_object(
    'manageVendors',coalesce(adhoc_private.adhoc_settings_tier()<=2,false),
    'customers',coalesce((
      select jsonb_agg(jsonb_build_object('id',d.id,'name',d.name,'planner_id',p.id,
        'default_duration_minutes',coalesce(p.default_duration_minutes,60),'active',true) order by d.name)
      from adhoc_private.pp_tracker_customers() d
      left join lateral (
        select c.id,c.default_duration_minutes from public.pp_customers c
        where c.tracker_customer_id=d.id or lower(trim(c.name))=lower(trim(d.name))
        order by (c.tracker_customer_id=d.id) desc nulls last limit 1
      ) p on true
    ),'[]'::jsonb)
  ) else '{}'::jsonb end;
$$;

create function adhoc_private.pp_save_slot_rows(p_rows jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare
  entry record;
  directory record;
  client_id uuid;
  old_client uuid;
begin
  if adhoc_private.pp_role() is distinct from 'planner' then raise exception 'Planner access required'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Save 1 to 500 requirements at a time';
  end if;
  for entry in select * from jsonb_to_recordset(p_rows) as r(id uuid,customer_id uuid,slot_start timestamptz,
    duration_minutes int,proctors_required int,remarks text)
  loop
    select customer_id into old_client from public.pp_requirements where id=entry.id;
    if old_client=entry.customer_id then
      client_id=old_client;
    else
      select * into directory from adhoc_private.pp_tracker_customers() d where d.id=entry.customer_id;
      if not found then raise exception 'Choose an active customer from the WorkLog directory'; end if;
      select c.id into client_id from public.pp_customers c
      where c.tracker_customer_id=directory.id or lower(trim(c.name))=lower(trim(directory.name))
      order by (c.tracker_customer_id=directory.id) desc nulls last limit 1;
      if not found then
        insert into public.pp_customers(name,tracker_customer_id) values(directory.name,directory.id)
          on conflict (lower(trim(name))) do update set tracker_customer_id=excluded.tracker_customer_id
          returning id into client_id;
      end if;
    end if;
    insert into public.pp_requirements(id,customer_id,slot_start,duration_minutes,proctors_required,remarks)
      values (coalesce(entry.id,gen_random_uuid()),client_id,entry.slot_start,entry.duration_minutes,entry.proctors_required,coalesce(entry.remarks,''))
      on conflict (id) do update set customer_id=excluded.customer_id,slot_start=excluded.slot_start,
        duration_minutes=excluded.duration_minutes,proctors_required=excluded.proctors_required,remarks=excluded.remarks;
  end loop;
end;
$$;
-- Preserve seed references without creating entries in either tracker.
update public.pp_customers c set tracker_customer_id=d.id
from adhoc_private.pp_tracker_customers() d where lower(trim(c.name))=lower(trim(d.name));

alter table public.pp_requirements drop constraint pp_requirements_vendor_share_status_check;
alter table public.pp_requirements add constraint pp_requirements_vendor_share_status_check
  check (vendor_share_status in ('pending','shared','received','partially_received','not_needed'));
alter table public.pp_requirements alter column vendor_share_status set default 'pending';
update public.pp_requirements set vendor_share_status='pending' where vendor_share_status='not_needed';
create or replace function adhoc_private.pp_vendor_times() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op='UPDATE' then
    new.shared_at=old.shared_at;
    new.received_at=old.received_at;
    if new.vendor_share_status=old.vendor_share_status then return new; end if;
  end if;
  new.shared_at=case when new.vendor_share_status in ('shared','partially_received','received') then coalesce(new.shared_at,now()) end;
  new.received_at=case when new.vendor_share_status='received' then now() end;
  return new;
end;
$$;

create table public.pp_vendors (
  id uuid primary key default gen_random_uuid(),
  name text not null check(length(trim(name)) between 1 and 120),
  emails text[] not null check(cardinality(emails) between 1 and 10),
  active boolean not null default true,
  created_by uuid references public.adhoc_profiles(id) on delete set null,
  updated_by uuid references public.adhoc_profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index pp_vendors_name_key on public.pp_vendors(lower(trim(name)));
create function adhoc_private.pp_vendor_contacts() returns trigger
language plpgsql set search_path='' as $$
begin
  if exists(select 1 from unnest(new.emails) a(email)
    where a.email is null or trim(a.email) !~* '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9-]+([.][a-z0-9-]+)+$') then
    raise exception 'Enter valid vendor email addresses';
  end if;
  new.emails=array(select distinct lower(trim(a.email)) from unnest(new.emails) a(email) order by 1);
  return new;
end;
$$;
revoke all on function adhoc_private.pp_vendor_contacts() from public,anon,authenticated;
create trigger pp_vendor_contacts before insert or update of emails on public.pp_vendors
for each row execute function adhoc_private.pp_vendor_contacts();
create trigger pp_audit before insert or update on public.pp_vendors for each row execute function adhoc_private.pp_audit();
create trigger pp_signal after insert or update on public.pp_vendors for each statement execute function adhoc_private.pp_signal();

alter table public.pp_proctors add column vendor_id uuid references public.pp_vendors(id);
create index pp_proctor_vendor_idx on public.pp_proctors(vendor_id) where vendor_id is not null;
alter table public.pp_proctors add constraint pp_proctor_email_required check(email is not null) not valid;
alter table public.pp_proctors add constraint pp_proctor_vendor_required
  check ((type='vendor')=(vendor_id is not null)) not valid;

-- New and re-assigned proctors must have an email in the directory.
create function adhoc_private.pp_assignment_identity() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op='UPDATE' and old.proctor_id=new.proctor_id and old.requirement_id=new.requirement_id then return new; end if;
  if not exists(select 1 from public.pp_proctors where id=new.proctor_id and email is not null) then
    raise exception 'Add a unique email in the Proctor Directory before assigning this proctor';
  end if;
  return new;
end;
$$;
revoke all on function adhoc_private.pp_assignment_identity() from public,anon,authenticated;
create trigger pp_assignment_identity before insert or update of proctor_id,requirement_id on public.pp_assignments
for each row execute function adhoc_private.pp_assignment_identity();

create table public.pp_vendor_allocations (
  id uuid primary key default gen_random_uuid(),
  requirement_id uuid not null references public.pp_requirements(id) on delete cascade,
  vendor_id uuid not null references public.pp_vendors(id),
  seats integer not null check(seats between 1 and 10000),
  received integer not null default 0 check(received between 0 and seats),
  shared_at timestamptz,
  shared_by_name text,
  created_by uuid references public.adhoc_profiles(id) on delete set null,
  updated_by uuid references public.adhoc_profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(requirement_id,vendor_id)
);
create index pp_vendor_allocations_vendor_idx on public.pp_vendor_allocations(vendor_id);
create table public.pp_vendor_drafts (
  id uuid primary key default gen_random_uuid(),
  allocation_id uuid not null references public.pp_vendor_allocations(id) on delete cascade,
  actor_id uuid references public.adhoc_profiles(id) on delete set null,
  actor_name text not null,
  recipients text[] not null,
  seats integer not null,
  opened_at timestamptz not null default clock_timestamp()
);
create index pp_vendor_drafts_allocation_idx on public.pp_vendor_drafts(allocation_id,opened_at desc);

alter table public.pp_vendors enable row level security;
alter table public.pp_vendor_allocations enable row level security;
alter table public.pp_vendor_drafts enable row level security;
revoke all on public.pp_vendors,public.pp_vendor_allocations,public.pp_vendor_drafts from public,anon,authenticated;
grant select on public.pp_vendors,public.pp_vendor_allocations,public.pp_vendor_drafts to authenticated;
grant insert (name,emails,active), update (name,emails,active) on public.pp_vendors to authenticated;
grant insert(vendor_id),update(vendor_id) on public.pp_proctors to authenticated;
revoke insert(vendor_share_status),update(vendor_share_status) on public.pp_requirements from authenticated;
create policy pp_vendor_read on public.pp_vendors for select to authenticated using ((select adhoc_private.pp_role())='planner');
create policy pp_vendor_insert on public.pp_vendors for insert to authenticated
  with check ((select adhoc_private.pp_role())='planner' and (select adhoc_private.adhoc_settings_tier())<=2);
create policy pp_vendor_update on public.pp_vendors for update to authenticated
  using ((select adhoc_private.pp_role())='planner' and (select adhoc_private.adhoc_settings_tier())<=2)
  with check ((select adhoc_private.pp_role())='planner' and (select adhoc_private.adhoc_settings_tier())<=2);
create policy pp_allocation_read on public.pp_vendor_allocations for select to authenticated using ((select adhoc_private.pp_role())='planner');
create policy pp_draft_read on public.pp_vendor_drafts for select to authenticated using ((select adhoc_private.pp_role())='planner');
create trigger pp_audit before insert or update on public.pp_vendor_allocations for each row execute function adhoc_private.pp_audit();
create trigger pp_signal after insert or update or delete on public.pp_vendor_allocations for each statement execute function adhoc_private.pp_signal();

create function adhoc_private.pp_check_seat_total() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.proctors_required < (select coalesce(sum(seats),0) from public.pp_vendor_allocations where requirement_id=new.id) then
    raise exception 'Reduce the vendor allocations before lowering the total requirement';
  end if;
  return new;
end;
$$;
revoke all on function adhoc_private.pp_check_seat_total() from public,anon,authenticated;
create trigger pp_check_seat_total before update of proctors_required on public.pp_requirements
for each row when(old.proctors_required is distinct from new.proctors_required) execute function adhoc_private.pp_check_seat_total();

create function adhoc_private.pp_vendor_rollup(p_requirement uuid) returns void
language sql set search_path='' as $$
  update public.pp_requirements set vendor_share_status=(
    select case
      when count(shared_at)=0 then 'pending'
      when sum(received)=sum(seats) then 'received'
      when sum(received)>0 then 'partially_received'
      else 'shared' end
    from public.pp_vendor_allocations where requirement_id=p_requirement
  ) where id=p_requirement;
$$;
revoke all on function adhoc_private.pp_vendor_rollup(uuid) from public,anon,authenticated;

create function adhoc_private.pp_change_vendor_allocation(p_requirement uuid,p_vendor uuid,p_action text,p_count int)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  capacity int;
  planned int;
  allocation public.pp_vendor_allocations%rowtype;
  vendor public.pp_vendors%rowtype;
  actor text;
  opened timestamptz;
begin
  if adhoc_private.pp_role() is distinct from 'planner' then raise exception 'Planner access required'; end if;
  select proctors_required into capacity from public.pp_requirements where id=p_requirement for update;
  if not found then raise exception 'Slot no longer exists'; end if;
  select * into allocation from public.pp_vendor_allocations where requirement_id=p_requirement and vendor_id=p_vendor;
  case p_action
  when 'allocate' then
    if not exists(select 1 from public.pp_vendors where id=p_vendor and active) then raise exception 'Choose an active vendor'; end if;
    if allocation.shared_at is not null then raise exception 'The requested seats are locked after sharing'; end if;
    select coalesce(sum(seats),0) into planned from public.pp_vendor_allocations where requirement_id=p_requirement and vendor_id<>p_vendor;
    if p_count is null or p_count<1 or p_count+planned>capacity then raise exception 'Vendor allocations exceed the required seats or are below one'; end if;
    insert into public.pp_vendor_allocations(requirement_id,vendor_id,seats) values(p_requirement,p_vendor,p_count)
    on conflict(requirement_id,vendor_id) do update set seats=excluded.seats;
  when 'remove' then
    if allocation.shared_at is not null then raise exception 'A shared allocation cannot be removed'; end if;
    delete from public.pp_vendor_allocations where id=allocation.id;
  when 'receive' then
    if allocation.shared_at is null or p_count is null or p_count<0 or p_count>allocation.seats then
      raise exception 'Open the vendor draft before recording received seats and use a count within the allocation';
    end if;
    update public.pp_vendor_allocations set received=p_count where id=allocation.id;
  when 'draft' then
    if allocation.id is null then raise exception 'Allocate seats to this vendor first'; end if;
    select * into vendor from public.pp_vendors where id=p_vendor and active;
    if not found then raise exception 'This vendor is inactive'; end if;
    select display_name into actor from public.adhoc_profiles where id=auth.uid();
    opened=clock_timestamp();
    insert into public.pp_vendor_drafts(allocation_id,actor_id,actor_name,recipients,seats,opened_at)
      values(allocation.id,auth.uid(),actor,vendor.emails,allocation.seats,opened);
    update public.pp_vendor_allocations set shared_at=opened,shared_by_name=actor where id=allocation.id;
  else raise exception 'Unknown vendor action';
  end case;
  perform adhoc_private.pp_vendor_rollup(p_requirement);
  return jsonb_build_object('emails',vendor.emails,'vendor',vendor.name,'seats',allocation.seats);
end;
$$;

create function adhoc_private.pp_assign_email_rows(p_requirement uuid,p_rows jsonb) returns void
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
  select * into slot from public.pp_requirements where id=p_requirement for share;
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

create function public.pp_workflow_catalog() returns jsonb language sql stable set search_path='' as $$
  select adhoc_private.pp_workflow_catalog();
$$;
create function public.pp_save_slot_rows(p_rows jsonb) returns void language sql set search_path='' as $$
  select adhoc_private.pp_save_slot_rows(p_rows);
$$;
create function public.pp_change_vendor_allocation(p_requirement uuid,p_vendor uuid,p_action text,p_count int default null)
returns jsonb language sql set search_path='' as $$
  select adhoc_private.pp_change_vendor_allocation(p_requirement,p_vendor,p_action,p_count);
$$;
create function public.pp_assign_email_rows(p_requirement uuid,p_rows jsonb) returns void language sql set search_path='' as $$
  select adhoc_private.pp_assign_email_rows(p_requirement,p_rows);
$$;
revoke all on function
  public.pp_workflow_catalog(),public.pp_save_slot_rows(jsonb),public.pp_change_vendor_allocation(uuid,uuid,text,int),public.pp_assign_email_rows(uuid,jsonb),
  adhoc_private.pp_workflow_catalog(),adhoc_private.pp_save_slot_rows(jsonb),adhoc_private.pp_change_vendor_allocation(uuid,uuid,text,int),adhoc_private.pp_assign_email_rows(uuid,jsonb)
  from public,anon,authenticated;
grant execute on function
  public.pp_workflow_catalog(),public.pp_save_slot_rows(jsonb),public.pp_change_vendor_allocation(uuid,uuid,text,int),public.pp_assign_email_rows(uuid,jsonb),
  adhoc_private.pp_workflow_catalog(),adhoc_private.pp_save_slot_rows(jsonb),adhoc_private.pp_change_vendor_allocation(uuid,uuid,text,int),adhoc_private.pp_assign_email_rows(uuid,jsonb)
  to authenticated;
