create extension if not exists btree_gist with schema extensions;
set local search_path = public, extensions, pg_catalog;

alter table public.worklog_user_modules add column module_role text
  check (module_role is null or (module_key = 'proctor_planner' and module_role in ('planner', 'proctor')));
insert into public.worklog_modules (key, name, sort_order) values ('proctor_planner', 'Proctor Planner', 50);

create table public.pp_customers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  default_duration_minutes integer not null default 60 check (default_duration_minutes between 1 and 1440),
  active boolean not null default true,
  created_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  updated_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index pp_customer_name_key on public.pp_customers (lower(trim(name)));

create table public.pp_proctors (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  email text unique check (email is null or email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'),
  user_id uuid references public.adhoc_profiles(id) on delete set null,
  type text not null check (type in ('internal', 'vendor')),
  vendor_name text check (vendor_name is null or length(vendor_name) <= 120),
  active boolean not null default true,
  created_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  updated_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index pp_proctor_user_idx on public.pp_proctors (user_id);

create table public.pp_requirements (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.pp_customers(id),
  slot_start timestamptz not null,
  duration_minutes integer not null check (duration_minutes between 1 and 1440),
  slot_end timestamptz generated always as (
    ((slot_start at time zone 'UTC') + duration_minutes * interval '1 minute') at time zone 'UTC'
  ) stored,
  proctors_required integer not null check (proctors_required between 1 and 10000),
  vendor_share_status text not null default 'not_needed' check (vendor_share_status in ('not_needed', 'pending', 'shared', 'received')),
  shared_at timestamptz,
  received_at timestamptz,
  remarks text not null default '' check(length(remarks) <= 2000),
  created_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  updated_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index pp_requirements_slot_idx on public.pp_requirements (slot_start, id);
create index pp_requirements_customer_idx on public.pp_requirements (customer_id);

create table public.pp_assignments (
  id uuid primary key default gen_random_uuid(),
  requirement_id uuid not null references public.pp_requirements(id) on delete cascade,
  proctor_id uuid not null references public.pp_proctors(id),
  slot_start timestamptz not null,
  slot_end timestamptz not null,
  logged_in boolean not null default false,
  logged_in_at timestamptz,
  logged_in_marked_by uuid references public.adhoc_profiles(id) on delete set null,
  remarks text not null default '' check(length(remarks) <= 2000),
  created_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  updated_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (slot_start < slot_end),
  constraint pp_proctor_no_overlap exclude using gist
    (proctor_id with =, tstzrange(slot_start, slot_end, '[)') with &&)
);
create index pp_assignment_requirement_idx on public.pp_assignments (requirement_id);
create index pp_assignment_proctor_idx on public.pp_assignments (proctor_id);

create table public.pp_settings (
  id smallint primary key default 1 check(id = 1),
  login_alert_minutes integer not null default 10 check(login_alert_minutes between 0 and 1440),
  short_warning_minutes integer not null default 180 check(short_warning_minutes between 0 and 1440),
  created_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  updated_by uuid references public.adhoc_profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create function adhoc_private.pp_role() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(g.module_role, 'proctor')
  from public.worklog_user_modules g
  join public.worklog_modules m on m.key=g.module_key and m.active
  join public.adhoc_profiles p on p.id=g.user_id and p.active
  where p.id=(select auth.uid()) and g.module_key='proctor_planner';
$$;
create function adhoc_private.pp_owns_proctor(p_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.pp_proctors pr
    join public.adhoc_profiles p on p.id=(select auth.uid()) and p.active
    where pr.id=p_id and (pr.user_id=p.id or (pr.user_id is null and pr.email=lower(trim(p.email))))
  );
$$;
revoke all on function adhoc_private.pp_role(), adhoc_private.pp_owns_proctor(uuid) from public, anon, authenticated;
grant execute on function adhoc_private.pp_role(), adhoc_private.pp_owns_proctor(uuid) to authenticated;

create function adhoc_private.pp_audit() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op='UPDATE' then
    new.id=old.id;
  else
    new.created_by=auth.uid();
    new.created_at=now();
  end if;
  new.updated_by=auth.uid();
  new.updated_at=now();
  return new;
end;
$$;
create function adhoc_private.pp_link_proctor() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.email=nullif(lower(trim(new.email)),'');
  select p.id into new.user_id from public.adhoc_profiles p
    where new.email is not null and lower(trim(p.email))=new.email and p.active
    order by p.id limit 1;
  if new.type='internal' then new.vendor_name=null; end if;
  return new;
end;
$$;
create function adhoc_private.pp_vendor_times() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op='UPDATE' then
    new.shared_at=old.shared_at;
    new.received_at=old.received_at;
    if new.vendor_share_status=old.vendor_share_status then return new; end if;
  end if;
  new.shared_at=case when new.vendor_share_status in ('shared','received') then coalesce(new.shared_at, now()) end;
  new.received_at=case when new.vendor_share_status='received' then now() end;
  return new;
end;
$$;
create function adhoc_private.pp_assignment_window() returns trigger
language plpgsql set search_path = '' as $$
declare
  check_assignment boolean := tg_op='INSERT';
begin
  if tg_op='UPDATE' then
    check_assignment := new.requirement_id is distinct from old.requirement_id or new.proctor_id is distinct from old.proctor_id;
  end if;
  if check_assignment and not exists(select 1 from public.pp_proctors where id=new.proctor_id and active)
    and not (tg_op='INSERT' and exists(select 1 from public.pp_assignments a
      where a.id=new.id and a.proctor_id=new.proctor_id and a.requirement_id=new.requirement_id)) then
    raise exception 'Choose an active proctor';
  end if;
  select r.slot_start,r.slot_end into strict new.slot_start,new.slot_end
  from public.pp_requirements r where r.id=new.requirement_id for share;
  if tg_op='UPDATE' and not check_assignment and new.logged_in is not distinct from old.logged_in then
    new.logged_in_at=old.logged_in_at;
    new.logged_in_marked_by=old.logged_in_marked_by;
  else
    if tg_op='UPDATE' and check_assignment then new.logged_in=false; end if;
    new.logged_in_at=case when new.logged_in then now() end;
    new.logged_in_marked_by=case when new.logged_in then auth.uid() end;
  end if;
  return new;
end;
$$;
create function adhoc_private.pp_reschedule() returns trigger
language plpgsql set search_path = '' as $$
begin
  update public.pp_assignments set slot_start=new.slot_start, slot_end=new.slot_end where requirement_id=new.id;
  return new;
end;
$$;
create function adhoc_private.pp_signal() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(jsonb_build_object('table',tg_table_name),'changed','pp:planners',true);
  return null;
end;
$$;
revoke all on function adhoc_private.pp_audit(), adhoc_private.pp_link_proctor(), adhoc_private.pp_vendor_times(),
  adhoc_private.pp_assignment_window(), adhoc_private.pp_reschedule(), adhoc_private.pp_signal() from public, anon, authenticated;

create trigger pp_proctor_link before insert or update of email,type,vendor_name on public.pp_proctors
  for each row execute function adhoc_private.pp_link_proctor();
create trigger pp_requirement_vendor before insert or update of vendor_share_status on public.pp_requirements
  for each row execute function adhoc_private.pp_vendor_times();
create trigger pp_requirement_reschedule after update on public.pp_requirements
  for each row when (old.slot_start is distinct from new.slot_start or old.slot_end is distinct from new.slot_end)
  execute function adhoc_private.pp_reschedule();
create trigger pp_assignment_window before insert or update of requirement_id,proctor_id,slot_start,slot_end,logged_in on public.pp_assignments
  for each row execute function adhoc_private.pp_assignment_window();

do $$
declare table_name text;
begin
  foreach table_name in array array['pp_customers','pp_proctors','pp_requirements','pp_assignments','pp_settings'] loop
    execute format('alter table public.%I enable row level security',table_name);
    execute format('revoke all on public.%I from public,anon,authenticated',table_name);
    execute format('grant select on public.%I to authenticated',table_name);
    execute format('create policy pp_planner on public.%I for all to authenticated using ((select adhoc_private.pp_role()) = ''planner'') with check ((select adhoc_private.pp_role()) = ''planner'')',table_name);
    execute format('create trigger pp_audit before insert or update on public.%I for each row execute function adhoc_private.pp_audit()',table_name);
    execute format('create trigger pp_signal after insert or update or delete on public.%I for each statement execute function adhoc_private.pp_signal()',table_name);
  end loop;
end
$$;
grant delete on public.pp_customers,public.pp_proctors,public.pp_requirements,public.pp_assignments to authenticated;
grant insert (id,name,default_duration_minutes,active), update (id,name,default_duration_minutes,active) on public.pp_customers to authenticated;
grant insert (id,name,email,type,vendor_name,active), update (id,name,email,type,vendor_name,active) on public.pp_proctors to authenticated;
grant insert (id,customer_id,slot_start,duration_minutes,proctors_required,vendor_share_status,remarks),
  update (id,customer_id,slot_start,duration_minutes,proctors_required,vendor_share_status,remarks) on public.pp_requirements to authenticated;
grant insert (id,requirement_id,proctor_id,logged_in,remarks),
  update (id,requirement_id,proctor_id,slot_start,slot_end,logged_in,remarks) on public.pp_assignments to authenticated;
grant update (login_alert_minutes,short_warning_minutes) on public.pp_settings to authenticated;
create policy pp_own_assignment on public.pp_assignments for select to authenticated
  using ((select adhoc_private.pp_role())='proctor' and adhoc_private.pp_owns_proctor(proctor_id));
create policy pp_own_requirement on public.pp_requirements for select to authenticated
  using ((select adhoc_private.pp_role())='proctor' and exists(
    select 1 from public.pp_assignments a where a.requirement_id=pp_requirements.id));
create policy pp_own_customer on public.pp_customers for select to authenticated
  using ((select adhoc_private.pp_role())='proctor' and exists(
    select 1 from public.pp_requirements r where r.customer_id=pp_customers.id));
create policy pp_own_profile on public.pp_proctors for select to authenticated
  using ((select adhoc_private.pp_role())='proctor' and adhoc_private.pp_owns_proctor(id));
create policy pp_planner_live on realtime.messages for select to authenticated
  using (extension='broadcast' and (select realtime.topic())='pp:planners' and (select adhoc_private.pp_role())='planner');

create function adhoc_private.pp_mark_logged_in(p_assignment uuid,p_logged_in boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  role_name text := adhoc_private.pp_role();
  changed_id uuid;
begin
  if role_name is null or p_logged_in is null then raise exception 'Proctor Planner access required'; end if;
  update public.pp_assignments
    set logged_in=p_logged_in
    where id=p_assignment and (role_name='planner' or adhoc_private.pp_owns_proctor(proctor_id))
    returning id into changed_id;
  if changed_id is null then raise exception 'You can only mark your own assignment'; end if;
end;
$$;
revoke all on function adhoc_private.pp_mark_logged_in(uuid,boolean) from public,anon,authenticated;
grant execute on function adhoc_private.pp_mark_logged_in(uuid,boolean) to authenticated;
create function public.pp_mark_logged_in(p_assignment uuid,p_logged_in boolean) returns void
language sql set search_path = '' as $$
  select adhoc_private.pp_mark_logged_in(p_assignment,p_logged_in);
$$;
revoke all on function public.pp_mark_logged_in(uuid,boolean) from public,anon,authenticated;
grant execute on function public.pp_mark_logged_in(uuid,boolean) to authenticated;

insert into public.pp_settings (id) values (1);
insert into public.pp_customers (name) values
 ('Langchain'),('Learnosity'),('GMAT'),('Mariner Skills'),('DBT'),('Michigan'),('Indiana'),('South Carolina');
insert into public.pp_proctors (name,type) values
 ('Antra','internal'),('Sarada','internal'),('Avinash','internal'),('Aakefa','internal'),('Pooja Kashyap','internal'),
 ('Humera','internal'),('Amarpreet','internal'),('Porinita','internal'),('Gurpreet','internal'),('Sanjay','internal');
