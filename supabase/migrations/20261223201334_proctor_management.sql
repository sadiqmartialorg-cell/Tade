-- No module grants, login memberships, or outbound email are enabled by this migration.
insert into public.worklog_modules(key,name,sort_order) values ('proctor_management','Proctor Management',50);
insert into public."Work_log_roles"(name,rank,is_access_role)
values ('Vendor',10000,false)
on conflict (name) do nothing;

create schema proctor_management;
revoke all on schema proctor_management from public, anon, authenticated;

create table proctor_management.vendors (
  id uuid primary key default gen_random_uuid(), name text not null check (length(trim(name)) between 1 and 120),
  code text not null unique check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,23}$'),
  active boolean not null default true, internal boolean not null default false,
  contacts jsonb not null default '[]' check (jsonb_typeof(contacts)='array')
);
create unique index pm_vendor_name on proctor_management.vendors (lower(trim(name)));
insert into proctor_management.vendors(name,code,internal) values
 ('Sai','SAI',false),('Avner','AVNER',false),('ATS','ATS',false),('A&M','AM',false),
 ('Awign','AWIGN',false),('TSN','TSN',false),('1P1','1P1',false),('Felidea','FELIDEA',false),
 ('Talview Direct','TALVIEW',true);
create table proctor_management.memberships (
  user_id uuid primary key references public.adhoc_profiles(id) on delete cascade,
  vendor_id uuid not null references proctor_management.vendors(id)
);
create table proctor_management.people (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references proctor_management.vendors(id),
  name text not null check (length(trim(name)) between 1 and 160),
  email text not null unique check (email=lower(trim(email)) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  active boolean not null default true, certifications text[] not null default '{}'
);
create index pm_people_vendor on proctor_management.people(vendor_id,lower(name),id);
create function proctor_management.customer_key(value text) returns text
language sql immutable strict set search_path='' as $$
  select case lower(trim(value)) when 'gmac' then 'gmat' else lower(trim(value)) end
$$;

create table proctor_management.requirements (
  id uuid primary key default gen_random_uuid(), number bigint generated always as identity unique,
  customer text not null check (length(trim(customer)) between 1 and 160),
  starts_at timestamptz not null, ends_at timestamptz, timezone text not null default 'Asia/Kolkata',
  required integer not null check (required between 1 and 10000),
  mode text not null default 'shared' check (mode in ('shared','fixed')),
  state text not null default 'draft' check (state in ('draft','open','cancelled')),
  deadline timestamptz, instructions text not null default '', notes text not null default '',
  revision bigint not null default 1, created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  check (ends_at is null or ends_at>starts_at), check (deadline is null or deadline<=starts_at)
);
create index pm_requirements_starts on proctor_management.requirements(starts_at,id);
create unique index pm_requirements_customer_slot on proctor_management.requirements
  (proctor_management.customer_key(customer),starts_at) where state<>'cancelled';
create table proctor_management.invitations (
  requirement_id uuid not null references proctor_management.requirements(id),
  vendor_id uuid not null references proctor_management.vendors(id),
  vendor_name text not null, quota integer not null check (quota between 1 and 10000),
  closed_at timestamptz, shortage integer not null default 0 check (shortage>=0),
  primary key(requirement_id,vendor_id)
);
create index pm_invitations_vendor on proctor_management.invitations(vendor_id,requirement_id);
create table proctor_management.nominations (
  requirement_id uuid not null references proctor_management.requirements(id),
  person_id uuid not null references proctor_management.people(id),
  vendor_id uuid not null references proctor_management.vendors(id),
  vendor_name text not null, person_name text not null,
  source text not null check (source in ('vendor','talview_direct')),
  consumes_quota boolean not null, certification_at_booking boolean not null default true,
  status text not null default 'pending' check (status in ('pending','assigned','standby','not_assigned','review_required','unassigned')),
  created_at timestamptz not null default now(), changed_at timestamptz not null default now(),
  primary key(requirement_id,person_id)
);
create index pm_nominations_vendor on proctor_management.nominations(vendor_id,requirement_id);
create index pm_nominations_booking on proctor_management.nominations(person_id,requirement_id) where status in ('assigned','review_required');
create table proctor_management.audit (
  id bigint generated always as identity primary key, requirement_id uuid references proctor_management.requirements(id),
  actor uuid default auth.uid(), action text not null, details jsonb not null default '{}',
  at timestamptz not null default now()
);
create index pm_audit_requirement on proctor_management.audit(requirement_id,id desc);
create table proctor_management.outbox (
  id bigint generated always as identity primary key,
  requirement_id uuid not null references proctor_management.requirements(id),
  vendor_id uuid not null references proctor_management.vendors(id),
  event_key text not null, recipient text not null, subject text not null, body text not null,
  state text not null check (state in ('queued','missing_contact','sent','failed')),
  attempts integer not null default 0, created_at timestamptz not null default now(),
  unique(requirement_id,vendor_id,event_key,recipient)
);
alter table proctor_management.vendors enable row level security;
alter table proctor_management.memberships enable row level security;
alter table proctor_management.people enable row level security;
alter table proctor_management.requirements enable row level security;
alter table proctor_management.invitations enable row level security;
alter table proctor_management.nominations enable row level security;
alter table proctor_management.audit enable row level security;
alter table proctor_management.outbox enable row level security;

create function proctor_management.reference(number bigint) returns text
language sql immutable strict set search_path='' as $$
  select 'TV-' || lpad(number::text,greatest(3,length(number::text)),'0')
$$;
create function proctor_management.is_past(r proctor_management.requirements) returns boolean
language sql stable strict set search_path='' as $$
  select (r.starts_at at time zone r.timezone)::date < (now() at time zone r.timezone)::date
$$;
create function proctor_management.eligible(p proctor_management.people, customer text) returns boolean
language sql stable strict set search_path='' as $$
  select p.active and proctor_management.customer_key(customer)=any(p.certifications)
    and exists(select 1 from proctor_management.vendors v where v.id=p.vendor_id and v.active)
$$;
create function proctor_management.conflict(person uuid,r proctor_management.requirements) returns boolean
language sql stable strict set search_path='' as $$
  select exists (
    select 1 from proctor_management.nominations n
    join proctor_management.requirements other on other.id=n.requirement_id
    where n.person_id=person and n.requirement_id<>r.id
      and n.status in ('assigned','review_required') and other.state<>'cancelled'
      and tstzrange(other.starts_at,coalesce(other.ends_at,other.starts_at+interval '1 microsecond'),'[)')
       && tstzrange(r.starts_at,coalesce(r.ends_at,r.starts_at+interval '1 microsecond'),'[)')
  )
$$;

create function proctor_management.metrics(r proctor_management.requirements) returns jsonb
language sql stable strict set search_path='' as $$
  select jsonb_build_object('nominations',count(*) filter (where n.consumes_quota),
    'assigned',count(*) filter (where n.status='assigned'),
    'review',count(*) filter (where n.status='review_required'),
    'remaining',greatest(r.required-count(*) filter (where n.status='assigned'),0))
  from proctor_management.nominations n where n.requirement_id=r.id
$$;

create function proctor_management.reconcile(p_requirement uuid) returns void
language plpgsql set search_path='' as $$
declare r proctor_management.requirements; filled boolean;
begin
  select * into strict r from proctor_management.requirements where id=p_requirement;
  filled := (proctor_management.metrics(r)->>'remaining')::integer=0;
  update proctor_management.nominations n
    set status=case when filled then 'standby' else 'pending' end, changed_at=now()
    from proctor_management.people p
    where n.requirement_id=r.id and n.person_id=p.id and n.vendor_id=p.vendor_id
      and proctor_management.eligible(p,r.customer)
      and n.status=case when filled then 'pending' else 'standby' end;
end
$$;

create function proctor_management.review_eligibility() returns void
language plpgsql set search_path='' as $$
declare affected uuid;
begin
  for affected in
    with changed as (
      update proctor_management.nominations n set status='review_required',changed_at=now()
      from proctor_management.requirements r,proctor_management.people p
      where n.requirement_id=r.id and n.person_id=p.id and n.status='assigned' and r.state<>'cancelled'
        and not proctor_management.is_past(r)
        and (n.vendor_id<>p.vendor_id or not proctor_management.eligible(p,r.customer))
      returning n.requirement_id,n.person_id
    ), audited as (
      insert into proctor_management.audit(requirement_id,action,details)
      select requirement_id,'review_eligibility',jsonb_build_object('person_id',person_id) from changed
      returning requirement_id
    )
    select distinct requirement_id from audited
  loop
    update proctor_management.requirements set revision=revision+1 where id=affected;
    perform proctor_management.reconcile(affected);
  end loop;
end
$$;

create function proctor_management.queue(r proctor_management.requirements, target uuid, event text, decision text default '') returns void
language plpgsql set search_path='' as $$
declare v proctor_management.vendors; c record; quota integer; headline text; message text; recipients integer:=0; local_start text;
begin
  select * into strict v from proctor_management.vendors where id=target;
  if v.internal then return; end if;
  select i.quota into quota from proctor_management.invitations i where i.requirement_id=r.id and i.vendor_id=v.id;
  local_start := to_char(r.starts_at at time zone r.timezone,'DD Mon YYYY, HH12:MI AM') || ' ' || r.timezone;
  headline := format('%s %s | %s | %s',case event
    when 'publish' then 'Proctor request' when 'cancel' then 'Cancelled proctor request'
    else 'Proctor update' end,proctor_management.reference(r.number),r.customer,
    case when event='publish' then format('%s %s | %s',quota,case when quota=1 then 'proctor' else 'proctors' end,local_start)
      else local_start end);
  message := format('Hi %s team,%s%s %s at %s.%s%s%s%s{{WORKLOG_URL}}/?pm=%s',v.name,E'\n\n',
    proctor_management.reference(r.number),r.customer,local_start,
    case when event='publish' then format(' Please nominate up to %s certified proctors. Use No proctors available if you cannot fill the request.',quota) else ' '||decision end,
    case when r.deadline is not null and event='publish' then ' Reply by '||to_char(r.deadline at time zone r.timezone,'DD Mon YYYY, HH12:MI AM')||' '||r.timezone||'.' else '' end,
    case when event='publish' and r.instructions<>'' then E'\n\n'||r.instructions else '' end,
    E'\n\n',r.id);
  for c in select distinct lower(trim(value->>'email')) as email from jsonb_array_elements(v.contacts)
    where coalesce((value->>'notify')::boolean,true) and value->>'email' ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
      and lower(trim(value->>'email')) not like '%@dummy.com'
  loop
    recipients:=recipients+1;
    insert into proctor_management.outbox(requirement_id,vendor_id,event_key,recipient,subject,body,state)
      values(r.id,v.id,event,c.email,headline,message,'queued') on conflict do nothing;
  end loop;
  if recipients=0 then
    insert into proctor_management.outbox(requirement_id,vendor_id,event_key,recipient,subject,body,state)
      values(r.id,v.id,event,'',headline,message,'missing_contact') on conflict do nothing;
  end if;
end
$$;

create function proctor_management.summary(r proctor_management.requirements,scope uuid) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('id',r.id,'reference',proctor_management.reference(r.number),'customer',r.customer,
    'starts_at',r.starts_at,'ends_at',r.ends_at,'timezone',r.timezone,'deadline',
    case when scope is null or exists(select 1 from proctor_management.invitations i
      where i.requirement_id=r.id and i.vendor_id=scope and r.state<>'draft') then r.deadline end,
    'local_date',(r.starts_at at time zone r.timezone)::date,'state',r.state,'revision',r.revision,
    'filled',(m->>'remaining')::integer=0 and (scope is null or exists(
      select 1 from proctor_management.invitations i where i.requirement_id=r.id and i.vendor_id=scope and r.state<>'draft')),
    'past',proctor_management.is_past(r),
    'invitation',(select jsonb_build_object('quota',i.quota,'closed_at',i.closed_at,'shortage',i.shortage,
      'submitted',n.submitted,'remaining',greatest(i.quota-n.submitted,0),
      'available',r.state='open' and not proctor_management.is_past(r) and i.closed_at is null
      and (r.deadline is null or r.deadline>now()) and (m->>'remaining')::integer>0 and n.submitted<i.quota)
      from proctor_management.invitations i
      cross join lateral (select count(*) submitted from proctor_management.nominations n
        where n.requirement_id=r.id and n.vendor_id=i.vendor_id and n.consumes_quota) n
      where i.requirement_id=r.id and i.vendor_id=scope and r.state<>'draft'))
    || case when scope is null then m || jsonb_build_object('required',r.required,'mode',r.mode,
      'unanswered',(select count(*) from proctor_management.invitations i where i.requirement_id=r.id
        and i.closed_at is null and not exists(select 1 from proctor_management.nominations n
          where n.requirement_id=r.id and n.vendor_id=i.vendor_id and n.consumes_quota)),
      'shortage',(select coalesce(sum(i.shortage),0) from proctor_management.invitations i where i.requirement_id=r.id))
      else '{}'::jsonb end
  from proctor_management.metrics(r) m
$$;

create function proctor_management.visible(r proctor_management.requirements, scope uuid) returns boolean
language sql stable set search_path='' as $$
  select scope is null or (r.state<>'draft' and exists (
    select 1 from proctor_management.invitations i where i.requirement_id=r.id and i.vendor_id=scope
  )) or exists (
    select 1 from proctor_management.nominations n where n.requirement_id=r.id and n.vendor_id=scope
  )
$$;

create function proctor_management.preview(r proctor_management.requirements, scope uuid, entries jsonb) returns jsonb
language sql stable set search_path='' as $$
  with input as (
    select ordinality as row_number,trim(value) as entry from jsonb_array_elements_text(entries) with ordinality
  ), matched as (
    select input.*, candidate.id,candidate.name,candidate.active,candidate.certifications,candidate.matches,
      n.status as existing_status, i.closed_at
    from input
    left join lateral (
      select p.*,coalesce(nullif(count(*) filter (where proctor_management.eligible(p,r.customer)) over(),0),
        count(*) over()) as matches from proctor_management.people p where p.vendor_id=scope
        and (case when strpos(input.entry,'@')>0 then p.email=lower(input.entry)
          else lower(p.name)=lower(input.entry) end)
      order by proctor_management.eligible(p,r.customer) desc,p.id limit 1
    ) candidate on true
    left join proctor_management.nominations n on n.requirement_id=r.id and n.person_id=candidate.id
    left join proctor_management.invitations i on i.requirement_id=r.id and i.vendor_id=scope
  ), outcomes as (
    select *, case
      when matches is null then 'No match in your directory'
      when matches>1 then 'Ambiguous name. Use an exact email.'
      when existing_status in ('assigned','review_required') then 'Already assigned'
      when existing_status is not null then 'Already nominated'
      when not active then 'Inactive proctor'
      when not proctor_management.customer_key(r.customer)=any(certifications) then 'Certification required'
      when proctor_management.conflict(id,r) then 'Conflicts with a confirmed booking'
      when row_number() over(partition by id order by row_number)>1 then 'Duplicate in this batch'
      else null end as issue
    from matched
  )
  select coalesce(jsonb_agg(jsonb_build_object('row',row_number,'input',entry,
    'person_id',case when issue is null then id end,'name',case when matches=1 then name end,'issue',issue)
    order by row_number),'[]') from outcomes
$$;

create function adhoc_private.pm_api(action text, args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid(); account public.adhoc_profiles; scope uuid; manage boolean;
  r proctor_management.requirements; p proctor_management.people; v proctor_management.vendors;
  invitation proctor_management.invitations; result jsonb; stats jsonb; selection jsonb;
  ids uuid[]; target uuid; item jsonb; operation text; ids_count integer;
  requested integer; available integer; page_offset integer; term text;
  normalized_email text; certifications text[]; schedule_changed boolean;
begin
  if actor is null or not adhoc_private.worklog_has_module('proctor_management') then
    raise exception 'Proctor Management is not enabled for this account' using errcode='42501';
  end if;
  select * into strict account from public.adhoc_profiles where id=actor and active;
  if account.job_role='Vendor' then
    select m.vendor_id into scope from proctor_management.memberships m
      join proctor_management.vendors vendor on vendor.id=m.vendor_id and vendor.active and not vendor.internal
      where m.user_id=actor;
    if scope is null then raise exception 'Ask a WorkLog administrator to link your vendor account' using errcode='42501'; end if;
  end if;
  manage:=scope is null and (coalesce(adhoc_private.adhoc_settings_tier()<=2,false) or
    coalesce('User Admin'=any(account.job_roles),false));
  term:=lower(trim(coalesce(args->>'search','')));
  page_offset:=greatest(0,least(1000000,coalesce((args->>'offset')::integer,0)));

  if action='context' then
    return jsonb_build_object('vendor',scope is not null,'manage',manage,
      'customers',case when scope is null then (select coalesce(jsonb_agg(name order by name),'[]') from (
        select name from public.adhoc_customers where active union select name from public.reporting_customers where active
      ) c) else '[]'::jsonb end,
      'vendors',case when scope is null then (select jsonb_agg(jsonb_build_object(
        'id',vendor.id,'name',vendor.name,'code',vendor.code,'active',vendor.active,'internal',vendor.internal,
        'contacts',case when manage then vendor.contacts else '[]'::jsonb end) order by vendor.name)
        from proctor_management.vendors vendor) else '[]'::jsonb end,
      'accounts',case when manage then (select coalesce(jsonb_agg(jsonb_build_object('id',profile.id,'name',profile.display_name,
        'vendor_id',m.vendor_id) order by profile.display_name),'[]') from public.adhoc_profiles profile
        left join proctor_management.memberships m on m.user_id=profile.id
        where profile.job_role='Vendor' and profile.active) else '[]'::jsonb end);
  elsif action='list' then
    return (select coalesce(jsonb_agg(case when scope is null then proctor_management.summary(req,scope)
      else proctor_management.summary(req,scope)-'revision' end order by req.starts_at,req.id),'[]')
      from (select q.* from proctor_management.requirements q where proctor_management.visible(q,scope)
        and proctor_management.is_past(q)=coalesce((args->>'history')::boolean,false)
        and (scope is null or q.state<>'draft' or exists(select 1 from proctor_management.nominations n
          where n.requirement_id=q.id and n.vendor_id=scope))
        and (term='' or strpos(lower(q.customer||' '||proctor_management.reference(q.number)),term)>0)
        and (nullif(args->>'from','') is null or (q.starts_at at time zone q.timezone)::date >= (args->>'from')::date)
        and (nullif(args->>'to','') is null or (q.starts_at at time zone q.timezone)::date <= (args->>'to')::date)
        and (scope is not null or nullif(args->>'vendor_id','') is null
          or exists(select 1 from proctor_management.invitations i where i.requirement_id=q.id and i.vendor_id=(args->>'vendor_id')::uuid)
          or exists(select 1 from proctor_management.nominations n where n.requirement_id=q.id and n.vendor_id=(args->>'vendor_id')::uuid))
        order by q.starts_at,q.id limit 50 offset page_offset) req);
  elsif action='directory' then
    return (select coalesce(jsonb_agg(row_data order by lower(name),id),'[]') from (
      select person.id,person.name,jsonb_build_object('id',person.id,'name',person.name,'active',person.active,
        'reference',upper(left(person.id::text,8)),'certifications',person.certifications,'vendor',vendor.name,
        'vendor_id',person.vendor_id) || case when scope is null then jsonb_build_object('email',person.email,
          'placeholder',person.email like '%@dummy.com') else '{}'::jsonb end as row_data
      from proctor_management.people person join proctor_management.vendors vendor on vendor.id=person.vendor_id
      where (scope is null or person.vendor_id=scope)
        and (scope is not null or nullif(args->>'vendor_id','') is null or person.vendor_id=(args->>'vendor_id')::uuid)
        and (term='' or strpos(lower(person.name||' '||left(person.id::text,8)||
          case when scope is null then ' '||person.email else '' end),term)>0)
      order by lower(person.name),person.id limit 50 offset page_offset) directory);
  end if;

  -- Serialize module writes, including changes to eligibility across multiple slots.
  -- Reads and previews use MVCC. The submitted selection is checked again under this lock.
  if action not in ('detail','candidates','preview','audit','outbox') then
    perform pg_advisory_xact_lock(18273251,1);
  end if;

  if action in ('save_vendor','link_vendor','save_person','import_people') then
    if not manage then raise exception 'Proctor Management settings access required' using errcode='42501'; end if;
    if action='save_vendor' then
      selection:=coalesce(args->'contacts','[]');
      if jsonb_typeof(selection)<>'array' or jsonb_array_length(selection)>30 then raise exception 'Enter up to 30 contacts'; end if;
      if exists(select 1 from jsonb_array_elements(selection) contact
        where length(trim(coalesce(contact->>'name','')))=0 or
          lower(trim(coalesce(contact->>'email',''))) !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
          or lower(trim(contact->>'email')) like '%@dummy.com'
          or coalesce(contact->>'role','') not in ('primary','backup')
          or jsonb_typeof(contact->'notify') is distinct from 'boolean') then
        raise exception 'Each contact needs a name, a valid email, a contact role and an email preference';
      end if;
      target:=coalesce(nullif(args->>'id','')::uuid,gen_random_uuid());
      insert into proctor_management.vendors(id,name,code,active,contacts)
        values(target,trim(args->>'name'),upper(trim(args->>'code')),coalesce((args->>'active')::boolean,true),selection)
      on conflict(id) do update set name=excluded.name,code=excluded.code,active=excluded.active,contacts=excluded.contacts;
      perform proctor_management.review_eligibility();
    elsif action='link_vendor' then
      target:=(args->>'user_id')::uuid;
      if not exists(select 1 from public.adhoc_profiles profile where profile.id=target and profile.active and profile.job_role='Vendor') then
        raise exception 'Select an active WorkLog account with the Vendor role';
      end if;
      if nullif(args->>'vendor_id','') is null then
        delete from proctor_management.memberships where user_id=target;
      else
        if not exists(select 1 from proctor_management.vendors vendor where vendor.id=(args->>'vendor_id')::uuid
            and vendor.active and not vendor.internal) then raise exception 'Select an active external vendor'; end if;
        insert into proctor_management.memberships(user_id,vendor_id) values(target,(args->>'vendor_id')::uuid)
          on conflict(user_id) do update set vendor_id=excluded.vendor_id;
      end if;
    else
      selection:=case when action='save_person' then jsonb_build_array(args) else args->'rows' end;
      if coalesce(jsonb_typeof(selection),'null')<>'array' or jsonb_array_length(selection) not between 1 and 1000 then
        raise exception 'Choose 1 to 1,000 directory rows';
      end if;
      if action='import_people' and exists(select 1 from jsonb_array_elements(selection) x group by lower(trim(x->>'email')) having count(*)>1) then
        raise exception 'Remove duplicate email addresses in the file';
      end if;
      result:='[]';
      for item in select value from jsonb_array_elements(selection) with ordinality order by ordinality loop
        normalized_email:=lower(trim(coalesce(item->>'email','')));
        target:=nullif(item->>'id','')::uuid;
        if action='import_people' then select id into target from proctor_management.people where email=normalized_email; end if;
        target:=coalesce(target,gen_random_uuid());
        select array(select distinct proctor_management.customer_key(value)
          from jsonb_array_elements_text(coalesce(item->'certifications','[]')) where trim(value)<>'') into certifications;
        if normalized_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or
          length(trim(coalesce(item->>'name',''))) not between 1 and 160 or not exists(
            select 1 from proctor_management.vendors vendor where vendor.id=(item->>'vendor_id')::uuid) then
          raise exception 'Each proctor needs a name, a valid email and a vendor';
        end if;
        if exists(select 1 from proctor_management.people person where person.email=normalized_email and person.id<>target) then
          raise exception 'This email is already in the directory';
        end if;
        if coalesce((args->>'dry_run')::boolean,false) then
          result:=result||jsonb_build_array(jsonb_build_object('email',normalized_email,'status',
            case when exists(select 1 from proctor_management.people where id=target) then 'Update' else 'Add' end));
        else
          insert into proctor_management.people(id,vendor_id,name,email,active,certifications)
            values(target,(item->>'vendor_id')::uuid,trim(item->>'name'),normalized_email,coalesce((item->>'active')::boolean,true),certifications)
          on conflict(id) do update set vendor_id=excluded.vendor_id,name=excluded.name,email=excluded.email,
            active=excluded.active,certifications=excluded.certifications;
        end if;
      end loop;
      if coalesce((args->>'dry_run')::boolean,false) then return result; end if;
      perform proctor_management.review_eligibility();
    end if;
    insert into proctor_management.audit(action,details) values(action,jsonb_build_object('id',target,
      'vendor_id',args->>'vendor_id','imported',case when action='import_people' then jsonb_array_length(selection) end));
    return jsonb_build_object('id',target);
  end if;

  if nullif(args->>'id','') is not null then
    select * into r from proctor_management.requirements where id=(args->>'id')::uuid;
    if r.id is null or not proctor_management.visible(r,scope) then
      raise exception 'Requirement unavailable' using errcode='42501';
    end if;
  end if;

  if action in ('detail','candidates','preview','audit','outbox') then
    if r.id is null then raise exception 'Choose a requirement'; end if;
    if action='audit' or action='outbox' then
      if scope is not null then raise exception 'Talview access required' using errcode='42501'; end if;
      if action='audit' then return (select coalesce(jsonb_agg(to_jsonb(log) order by log.id desc),'[]') from (
        select a.id,a.actor,profile.display_name actor_name,a.action,a.details,a.at from proctor_management.audit a
        left join public.adhoc_profiles profile on profile.id=a.actor where a.requirement_id=r.id
        order by a.id desc limit 50 offset page_offset) log); end if;
      return (select coalesce(jsonb_agg(to_jsonb(mail) order by mail.id desc),'[]') from (
        select o.id,o.event_key,o.recipient,o.subject,o.body,o.state,o.attempts,vendor.name as vendor
        from proctor_management.outbox o join proctor_management.vendors vendor on vendor.id=o.vendor_id
        where o.requirement_id=r.id order by o.id desc limit 50 offset page_offset) mail);
    elsif action='preview' then
      if scope is null then raise exception 'Vendor account required' using errcode='42501'; end if;
      if jsonb_typeof(args->'entries') is distinct from 'array' or jsonb_array_length(args->'entries')>1000 then
        raise exception 'Use batches of up to 1,000 proctors';
      end if;
      stats:=proctor_management.summary(r,scope)->'invitation';
      result:=proctor_management.preview(r,scope,args->'entries');
      available:=coalesce((stats->>'remaining')::integer,0);
      select count(*) into ids_count from jsonb_array_elements(result) row_data where row_data->>'issue' is null;
      return jsonb_build_object('rows',result,'remaining',available,'available',coalesce((stats->>'available')::boolean,false),
        'excess',greatest(ids_count-available,0));
    elsif action='candidates' then
      return (select coalesce(jsonb_agg(data order by lower(name),id),'[]') from (
        select person.id,person.name,jsonb_build_object('id',person.id,'name',person.name,
          'reference',upper(left(person.id::text,8)),'vendor',vendor.name) ||
          case when scope is null then jsonb_build_object('email',person.email) else '{}'::jsonb end data
        from proctor_management.people person join proctor_management.vendors vendor on vendor.id=person.vendor_id
        where (scope is null or person.vendor_id=scope) and proctor_management.eligible(person,r.customer)
          and (term='' or strpos(lower(person.name||' '||left(person.id::text,8)||
            case when scope is null then ' '||person.email else '' end),term)>0)
          and not proctor_management.conflict(person.id,r)
          and not exists(select 1 from proctor_management.nominations n where n.requirement_id=r.id and n.person_id=person.id
            and (scope is not null or n.vendor_id<>person.vendor_id or n.status not in ('pending','standby','unassigned')))
        order by lower(person.name),person.id limit 1000 offset page_offset) candidates);
    end if;
    result:=proctor_management.summary(r,scope) || jsonb_build_object(
      'instructions',case when scope is null or (r.state<>'draft' and exists(
        select 1 from proctor_management.invitations i where i.requirement_id=r.id and i.vendor_id=scope
      )) then r.instructions else '' end,
      'people',(select coalesce(jsonb_agg(jsonb_build_object('person_id',n.person_id,'name',n.person_name,
        'reference',upper(left(n.person_id::text,8)),'status',n.status,'source',n.source,'vendor',n.vendor_name,'vendor_id',n.vendor_id,
        'certified',case when proctor_management.is_past(r) then n.certification_at_booking
          else n.vendor_id=person.vendor_id and proctor_management.eligible(person,r.customer) end,
        'conflict',not proctor_management.is_past(r) and proctor_management.conflict(person.id,r),
        'updated',n.changed_at) order by n.created_at,n.person_name,n.person_id),'[]')
        from proctor_management.nominations n join proctor_management.people person on person.id=n.person_id
        where n.requirement_id=r.id and (scope is null or n.vendor_id=scope)));
    if scope is not null then return result-'revision'; end if;
    return result || jsonb_build_object('notes',r.notes,
      'vendors',(select coalesce(jsonb_agg(to_jsonb(inv) order by inv.vendor_name),'[]') from (
        select i.vendor_id,i.vendor_name,i.quota,i.closed_at,i.shortage,
          (select count(*) from proctor_management.nominations n where n.requirement_id=r.id and n.vendor_id=i.vendor_id and n.consumes_quota) submitted
        from proctor_management.invitations i where i.requirement_id=r.id) inv));
  end if;

  if scope is not null then
    if action not in ('nominate','close_response') then raise exception 'Talview access required' using errcode='42501'; end if;
    if r.id is null or r.state<>'open' or proctor_management.is_past(r) then raise exception 'This requirement is closed'; end if;
    select * into invitation from proctor_management.invitations where requirement_id=r.id and vendor_id=scope;
    if invitation.vendor_id is null or invitation.closed_at is not null then raise exception 'Your response is closed'; end if;
    if r.deadline<=now() then raise exception 'The response deadline has passed'; end if;
    stats:=proctor_management.summary(r,scope);
    available:=(stats->'invitation'->>'remaining')::integer;
    if (stats->>'filled')::boolean then raise exception 'Requirement filled'; end if;
    if action='close_response' then
      if available<=0 then raise exception 'Your vendor is already at its limit'; end if;
      update proctor_management.invitations set closed_at=now(),shortage=available
        where requirement_id=r.id and vendor_id=scope;
      result:=jsonb_build_object('vendor_id',scope,'shortage',available);
    else
      if jsonb_typeof(args->'ids') is distinct from 'array' or jsonb_array_length(args->'ids') not between 1 and 1000 then
        raise exception 'Select 1 to 1,000 proctors';
      end if;
      ids:=array(select distinct value::uuid from jsonb_array_elements_text(args->'ids'));
      if cardinality(ids)<>jsonb_array_length(args->'ids') then raise exception 'Remove duplicate selections'; end if;
      if exists(select 1 from proctor_management.nominations n
          where n.requirement_id=r.id and n.person_id=any(ids) and n.vendor_id=scope and n.status in ('assigned','review_required')) then
        raise exception 'Already assigned. Refresh the requirement and review your selection.';
      end if;
      if exists(select 1 from proctor_management.nominations n where n.requirement_id=r.id and n.person_id=any(ids) and n.vendor_id=scope) then
        raise exception 'Already nominated. Refresh the requirement and review your selection.';
      end if;
      if cardinality(ids)>available then raise exception 'Remove % proctors to stay within your quota',cardinality(ids)-available; end if;
      if (select count(*) from proctor_management.people person where person.id=any(ids) and person.vendor_id=scope
          and proctor_management.eligible(person,r.customer) and not proctor_management.conflict(person.id,r)
          and not exists(select 1 from proctor_management.nominations n where n.requirement_id=r.id and n.person_id=person.id))<>cardinality(ids)
        then raise exception 'A selection is no longer available. Refresh the requirement and review your selection.'; end if;
      insert into proctor_management.nominations(requirement_id,person_id,vendor_id,vendor_name,person_name,source,consumes_quota)
        select r.id,person.id,scope,invitation.vendor_name,person.name,'vendor',true
        from proctor_management.people person where person.id=any(ids);
      result:=jsonb_build_object('vendor_id',scope,'people',ids);
    end if;
  else
    if r.id is not null and action<>'retry_email' then
      if proctor_management.is_past(r) then raise exception 'History is read-only'; end if;
      if r.state='cancelled' then raise exception 'This requirement was cancelled'; end if;
      if (args->>'revision')::bigint is distinct from r.revision then
        raise exception 'This requirement changed. Refresh it and review your selection before saving.';
      end if;
    end if;
    if action='save_requirement' then
      if not exists(select 1 from pg_timezone_names where name=coalesce(nullif(args->>'timezone',''),'Asia/Kolkata')) then
        raise exception 'Enter a valid timezone, such as Asia/Kolkata';
      end if;
      if args ? 'local_start' then
        args:=args || jsonb_build_object(
          'starts_at', (args->>'local_start')::timestamp at time zone (args->>'timezone'),
          'ends_at', nullif(args->>'local_end','')::timestamp at time zone (args->>'timezone'),
          'deadline', nullif(args->>'local_deadline','')::timestamp at time zone (args->>'timezone'));
      end if;
      if r.id is not null then
        if (select count(*) from proctor_management.nominations n where n.requirement_id=r.id and n.status='assigned')
            > (args->>'required')::integer then raise exception 'Unassign bookings before reducing the target below confirmed coverage'; end if;
        if exists(select 1 from proctor_management.nominations n where n.requirement_id=r.id and n.status in ('assigned','review_required'))
          and (r.starts_at is distinct from (args->>'starts_at')::timestamptz or
               r.ends_at is distinct from nullif(args->>'ends_at','')::timestamptz or
               r.timezone is distinct from coalesce(nullif(args->>'timezone',''),'Asia/Kolkata') or
               r.customer is distinct from trim(args->>'customer')) then
          raise exception 'Unassign confirmed or held bookings before changing the slot or customer';
        end if;
        if r.state='open' and r.mode='fixed' and
          (select sum(quota) from proctor_management.invitations where requirement_id=r.id) is distinct from (args->>'required')::bigint then
          raise exception 'Use Reallocate quotas to change a published fixed allocation';
        end if;
        if r.state='open' and r.mode='shared' and exists(select 1 from proctor_management.nominations n
          where n.requirement_id=r.id and n.consumes_quota group by n.vendor_id having count(*)>(args->>'required')::integer) then
          raise exception 'The new target would be below an existing vendor submission count';
        end if;
      end if;
      if exists(select 1 from proctor_management.requirements other
        where other.id is distinct from r.id and other.state<>'cancelled'
          and proctor_management.customer_key(other.customer)=proctor_management.customer_key(args->>'customer')
          and other.starts_at=(args->>'starts_at')::timestamptz) then
        raise exception 'A requirement already exists for this customer and start time';
      end if;
      schedule_changed:=r.id is not null and (r.starts_at is distinct from (args->>'starts_at')::timestamptz or
        r.ends_at is distinct from nullif(args->>'ends_at','')::timestamptz or r.customer is distinct from trim(args->>'customer')
        or r.required is distinct from (args->>'required')::integer or r.deadline is distinct from nullif(args->>'deadline','')::timestamptz);
      insert into proctor_management.requirements(id,customer,starts_at,ends_at,timezone,required,mode,deadline,instructions,notes)
        values(coalesce(r.id,gen_random_uuid()),trim(args->>'customer'),(args->>'starts_at')::timestamptz,
          nullif(args->>'ends_at','')::timestamptz,coalesce(nullif(args->>'timezone',''),'Asia/Kolkata'),
          (args->>'required')::integer,coalesce(args->>'mode','shared'),nullif(args->>'deadline','')::timestamptz,
          coalesce(args->>'instructions',''),coalesce(args->>'notes',''))
      on conflict(id) do update set customer=excluded.customer,starts_at=excluded.starts_at,ends_at=excluded.ends_at,
        timezone=excluded.timezone,required=excluded.required,mode=case when requirements.state='draft' then excluded.mode else requirements.mode end,
        deadline=excluded.deadline,instructions=excluded.instructions,notes=excluded.notes returning * into r;
      if proctor_management.is_past(r) then raise exception 'Choose today or a future local date'; end if;
      if r.state='draft' and nullif(args->>'copied_from','') is not null then
        insert into proctor_management.invitations(requirement_id,vendor_id,vendor_name,quota)
          select r.id,i.vendor_id,i.vendor_name,case when r.mode='shared' then r.required else i.quota end
          from proctor_management.invitations i join proctor_management.vendors vendor on vendor.id=i.vendor_id and vendor.active
          where i.requirement_id=(args->>'copied_from')::uuid on conflict do nothing;
      end if;
      if r.state='open' and r.mode='shared' then
        update proctor_management.invitations set quota=r.required where requirement_id=r.id;
      end if;
      if r.state='open' and schedule_changed then
        for target in select vendor_id from proctor_management.invitations where requirement_id=r.id
          union select vendor_id from proctor_management.nominations where requirement_id=r.id and status in ('assigned','review_required')
        loop perform proctor_management.queue(r,target,'schedule-'||r.revision,'The requirement changed. Open WorkLog for current details.'); end loop;
      end if;
      result:=jsonb_build_object('customer',r.customer,'required',r.required,'starts_at',r.starts_at);
    else
      if r.id is null then raise exception 'Choose a requirement'; end if;
      if action in ('publish','reallocate') then
        if (action='publish' and r.state<>'draft') or (action='reallocate' and (r.state<>'open' or r.mode<>'fixed')) then
          raise exception 'This requirement cannot be published or reallocated in its current state';
        end if;
        selection:=args->'vendors';
        if jsonb_typeof(selection) is distinct from 'array' or jsonb_array_length(selection) not between 1 and 100 then
          raise exception 'Select at least one vendor';
        end if;
        if exists(select 1 from jsonb_array_elements(selection) x group by x->>'id' having count(*)>1) then
          raise exception 'Select each vendor only once';
        end if;
        requested:=coalesce((args->>'required')::integer,r.required);
        if action='publish' and requested<>r.required then raise exception 'Save the requirement target before publishing'; end if;
        if r.mode='fixed' and (select sum((x->>'quota')::integer) from jsonb_array_elements(selection) x) is distinct from requested::bigint then
          raise exception 'Fixed vendor quotas must total %',requested;
        end if;
        if (proctor_management.metrics(r)->>'assigned')::integer>requested then
          raise exception 'The target cannot be lower than confirmed coverage';
        end if;
        if action='publish' then
          delete from proctor_management.invitations where requirement_id=r.id;
        elsif not exists (select 1 from proctor_management.invitations i where i.requirement_id=r.id) then
          raise exception 'No fixed allocation to reallocate';
        elsif exists(select 1 from proctor_management.invitations i where i.requirement_id=r.id
           and not exists(select 1 from jsonb_array_elements(selection) x where (x->>'id')::uuid=i.vendor_id)) then
          raise exception 'Include every invited vendor when reallocating';
        end if;
        for item in select value from jsonb_array_elements(selection) loop
          select * into v from proctor_management.vendors where id=(item->>'id')::uuid;
          if v.id is null or (not v.active and action='publish') then raise exception 'Select available vendors'; end if;
          available:=case when r.mode='shared' then r.required else (item->>'quota')::integer end;
          if available is null or available<=0 then raise exception 'Each invited vendor needs a positive quota'; end if;
          if available<(select count(*) from proctor_management.nominations n
            where n.requirement_id=r.id and n.vendor_id=v.id and n.consumes_quota) then
            raise exception 'Quota for % is lower than existing submissions',v.name;
          end if;
          insert into proctor_management.invitations(requirement_id,vendor_id,vendor_name,quota)
            values(r.id,v.id,v.name,available) on conflict(requirement_id,vendor_id) do update set quota=excluded.quota;
          perform proctor_management.queue(r,v.id,case when action='publish' then 'publish' else 'quotas-'||r.revision end,
            format('Your updated nomination quota is %s.',available));
        end loop;
        update proctor_management.requirements set required=requested,state='open' where id=r.id returning * into r;
        result:=jsonb_build_object('vendors',selection,'required',requested);
      elsif action='cancel' then
        update proctor_management.requirements set state='cancelled' where id=r.id returning * into r;
        for target in select vendor_id from proctor_management.invitations where requirement_id=r.id
          union select vendor_id from proctor_management.nominations where requirement_id=r.id and status in ('assigned','review_required')
        loop perform proctor_management.queue(r,target,'cancel','This requirement was cancelled in WorkLog.'); end loop;
        result:='{}';
      elsif action='reopen' then
        update proctor_management.invitations set closed_at=null,shortage=0 where requirement_id=r.id
          and vendor_id=(args->>'vendor_id')::uuid and closed_at is not null;
        if not found then raise exception 'This vendor response is already open'; end if;
        result:=jsonb_build_object('vendor_id',args->>'vendor_id');
      elsif action='retry_email' then
        if not manage then raise exception 'Proctor Management settings access required' using errcode='42501'; end if;
        update proctor_management.outbox set state='queued' where requirement_id=r.id and id=(args->>'message_id')::bigint and state='failed';
        if not found then raise exception 'This message is not eligible for retry'; end if;
        result:=jsonb_build_object('message_id',args->>'message_id');
      elsif action='decision' then
        operation:=args->>'decision';
        if operation is null or operation not in ('assign','direct_assign','not_assigned','unassign') then raise exception 'Choose a decision'; end if;
        if jsonb_typeof(args->'ids') is distinct from 'array' or jsonb_array_length(args->'ids') not between 1 and 1000 then
          raise exception 'Select 1 to 1,000 proctors';
        end if;
        ids:=array(select distinct value::uuid from jsonb_array_elements_text(args->'ids'));
        if cardinality(ids)<>jsonb_array_length(args->'ids') then raise exception 'Remove duplicate selections'; end if;
        if operation in ('assign','direct_assign') then
          available:=(proctor_management.metrics(r)->>'remaining')::integer;
          if cardinality(ids)>available then raise exception 'Remove % proctors to stay within the target',cardinality(ids)-available; end if;
          if (select count(*) from proctor_management.people person
            left join proctor_management.nominations n on n.requirement_id=r.id and n.person_id=person.id
            where person.id=any(ids) and proctor_management.eligible(person,r.customer)
              and not proctor_management.conflict(person.id,r)
              and (n.person_id is not null and n.vendor_id=person.vendor_id and n.status in ('pending','standby','unassigned','review_required')
                  or n.person_id is null and operation='direct_assign'))<>cardinality(ids) then
            raise exception 'A selection conflicts, is ineligible, or already has a decision. Refresh and review the exact selection.';
          end if;
          insert into proctor_management.nominations(requirement_id,person_id,vendor_id,vendor_name,person_name,
              source,consumes_quota,status,certification_at_booking)
            select r.id,person.id,vendor.id,vendor.name,person.name,'talview_direct',false,'assigned',true
            from proctor_management.people person join proctor_management.vendors vendor on vendor.id=person.vendor_id
            where person.id=any(ids)
          on conflict(requirement_id,person_id) do update set status='assigned',changed_at=now(),certification_at_booking=true;
        else
          update proctor_management.nominations n set status=case when operation='unassign' then 'unassigned' else 'not_assigned' end,
            changed_at=now()
            where n.requirement_id=r.id and n.person_id=any(ids) and
              (operation='unassign' and n.status in ('assigned','review_required') or
               operation='not_assigned' and n.status in ('pending','standby'));
          get diagnostics ids_count=row_count;
          if ids_count<>cardinality(ids) then raise exception 'Some decisions changed. Refresh and review your selection.'; end if;
        end if;
        for target,item in
          select n.vendor_id,jsonb_agg(n.person_name order by n.person_name)
          from proctor_management.nominations n where n.requirement_id=r.id and n.person_id=any(ids) group by n.vendor_id
        loop
          -- Sharing the booking in WorkLog is independent of vendor invitations or email.
          if operation<>'direct_assign' then
            perform proctor_management.queue(r,target,'decision-'||r.revision,
              format('%s: %s',replace(initcap(operation),'_',' '),(select string_agg(value,', ') from jsonb_array_elements_text(item))));
          end if;
        end loop;
        result:=jsonb_build_object('decision',operation,'people',ids,'held_bookings',
          (select coalesce(jsonb_agg(n.person_id),'[]') from proctor_management.nominations n
           where n.requirement_id=r.id and n.status='review_required'));
      else
        raise exception 'Unknown Proctor Management action';
      end if;
    end if;
  end if;
  if action<>'retry_email' then
    perform proctor_management.reconcile(r.id);
    update proctor_management.requirements set revision=revision+1 where id=r.id returning * into r;
  end if;
  insert into proctor_management.audit(requirement_id,action,details) values(r.id,action,result);
  return jsonb_build_object('id',r.id,'reference',proctor_management.reference(r.number),
    'revision',case when scope is null then r.revision end);
end
$$;

revoke all on function adhoc_private.pm_api(text,jsonb) from public,anon;
grant execute on function adhoc_private.pm_api(text,jsonb) to authenticated;
create function public.proctor_management_api(p_action text,p_args jsonb default '{}') returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_api(p_action,p_args)
$$;
revoke all on function public.proctor_management_api(text,jsonb) from public,anon;
grant execute on function public.proctor_management_api(text,jsonb) to authenticated;

-- A Vendor account cannot use older modules, even if a staff grant remains after a role change.
create or replace function adhoc_private.worklog_has_module(p_key text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from public.worklog_user_modules g
    join public.adhoc_profiles p on p.id=g.user_id
    join public.worklog_modules m on m.key=g.module_key
    where g.user_id=(select auth.uid()) and g.module_key=p_key and p.active and m.active
      and (p.job_role is distinct from 'Vendor' or p_key='proctor_management')
      and (p.role='admin' or exists(select 1 from unnest(p.job_roles) as r(name) where r.name<>'User Admin'))
  );
$$;
create function adhoc_private.worklog_is_vendor() returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.adhoc_profiles where id=(select auth.uid()) and job_role='Vendor')
$$;
revoke all on function adhoc_private.worklog_is_vendor() from public,anon;
grant execute on function adhoc_private.worklog_is_vendor() to authenticated;
create policy worklog_vendor_profiles_read on public.adhoc_profiles as restrictive for select to authenticated
  using (id=(select auth.uid()) or not (select adhoc_private.worklog_is_vendor()));
create policy worklog_vendor_profiles_write on public.adhoc_profiles as restrictive for update to authenticated
  using (not (select adhoc_private.worklog_is_vendor()))
  with check (not (select adhoc_private.worklog_is_vendor()));
notify pgrst,'reload schema';
