create table proctor_management.daily_summaries (
  report_date date primary key,
  state text not null check (state in ('skipped','sending','sent','failed','uncertain')),
  payload jsonb not null default '{}',
  attempts integer not null default 0,
  claimed_at timestamptz,
  completed_at timestamptz,
  provider_reference text
);
alter table proctor_management.daily_summaries enable row level security;
revoke all on proctor_management.daily_summaries from public,anon,authenticated;
-- Begin with today's activity tomorrow morning, without emailing older days at activation.
insert into proctor_management.daily_summaries(report_date,state)
  values ((now() at time zone 'Asia/Kolkata')::date-1,'skipped');

create index pm_audit_summary_date on proctor_management.audit(at,id)
  where action in ('publish','decision','withdraw_booking','replace_booking');

create function adhoc_private.pm_claim_daily_summary(enabled_since timestamptz, as_of timestamptz default now())
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  local_now timestamp:=as_of at time zone 'Asia/Kolkata';
  day date:=local_now::date-1;
  start_at timestamptz:=day::timestamp at time zone 'Asia/Kolkata';
  end_at timestamptz:=(day+1)::timestamp at time zone 'Asia/Kolkata';
  prior proctor_management.daily_summaries; snapshot jsonb;
begin
  if enabled_since is null or enabled_since>as_of or end_at<=enabled_since
    or local_now::time<time '11:00' then return null; end if;
  if not pg_try_advisory_xact_lock(18273251,2) then return null; end if;
  update proctor_management.daily_summaries set state='uncertain',completed_at=as_of
    where report_date=day and state='sending' and claimed_at<as_of-interval '10 minutes';
  select * into prior from proctor_management.daily_summaries where report_date=day for update;
  if found then
    if prior.state<>'failed' or prior.attempts>=3 or prior.completed_at>as_of-interval '15 minutes' then
      return null;
    end if;
    snapshot:=prior.payload;
  else
    with events as materialized (
      select a.* from proctor_management.audit a where a.at>=start_at and a.at<end_at
        and a.action in ('publish','decision','withdraw_booking','replace_booking')
    ), raised as (
      select a.at,r.id,proctor_management.reference(r.number) reference,r.customer,r.starts_at,r.timezone,
        coalesce((a.details->>'required')::int,r.required) required,
        coalesce(p.display_name,'Former user') actor,
        (select string_agg(v.name,', ' order by v.name)
          from jsonb_array_elements(a.details->'vendors') choice
          join proctor_management.vendors v on v.id=(choice->>'id')::uuid) vendors
      from events a join proctor_management.requirements r on r.id=a.requirement_id
      left join public.adhoc_profiles p on p.id=a.actor where a.action='publish'
    ), changes as (
      select a.at,r.id,proctor_management.reference(r.number) reference,r.customer,
        a.details->>'decision' decision,coalesce(n.person_name,p.name,'Removed proctor') proctor,
        coalesce(n.vendor_name,v.name,'Unknown vendor') vendor,
        coalesce(actor.display_name,'Former user') actor
      from events a cross join lateral jsonb_array_elements_text(
        case when jsonb_typeof(a.details->'people')='array' then a.details->'people' else '[]' end) person
      join proctor_management.requirements r on r.id=a.requirement_id
      left join proctor_management.nominations n on n.requirement_id=r.id and n.person_id=person::uuid
      left join proctor_management.people p on p.id=person::uuid
      left join proctor_management.vendors v on v.id=p.vendor_id
      left join public.adhoc_profiles actor on actor.id=a.actor
      where a.action='decision'
      union all
      select a.at,r.id,proctor_management.reference(r.number),r.customer,
        case a.action when 'replace_booking' then 'replacement_requested' else 'withdrawn' end,
        coalesce(n.person_name,p.name,'Removed proctor'),
        coalesce(n.vendor_name,v.name,'Unknown vendor'),coalesce(actor.display_name,'Former user')
      from events a join proctor_management.requirements r on r.id=a.requirement_id
      left join proctor_management.nominations n on n.requirement_id=r.id and n.person_id=(a.details->>'person_id')::uuid
      left join proctor_management.people p on p.id=(a.details->>'person_id')::uuid
      left join proctor_management.vendors v on v.id=p.vendor_id
      left join public.adhoc_profiles actor on actor.id=a.actor
      where a.action in ('withdraw_booking','replace_booking') and a.details->>'previous_status' in ('assigned','review_required')
    )
    select jsonb_build_object('date',day,
      'requirements',coalesce((select jsonb_agg(to_jsonb(r) order by r.at,r.reference) from raised r),'[]'),
      'assignments',coalesce((select jsonb_agg(to_jsonb(c) order by c.at,c.reference,c.proctor) from changes c),'[]'))
    into snapshot;
  end if;
  insert into proctor_management.daily_summaries(report_date,state,payload,attempts,claimed_at)
    values(day,'sending',snapshot,1,as_of)
    on conflict(report_date) do update set state='sending',attempts=daily_summaries.attempts+1,claimed_at=as_of;
  return jsonb_build_object('id',day,'payload',snapshot);
end $$;

create function adhoc_private.pm_finish_daily_summary(day date,outcome text,provider_id text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if outcome is null or outcome not in ('sent','failed','uncertain') then raise exception 'Invalid delivery outcome'; end if;
  update proctor_management.daily_summaries set state=outcome,completed_at=now(),provider_reference=left(provider_id,256)
    where report_date=day and state='sending';
  if not found then raise exception 'Summary is not being sent'; end if;
end $$;
create function public.pm_claim_daily_summary(enabled_since timestamptz)
returns jsonb language sql security invoker set search_path='' as $$
  select adhoc_private.pm_claim_daily_summary(enabled_since)
$$;
create function public.pm_finish_daily_summary(day date,outcome text,provider_id text)
returns void language sql security invoker set search_path='' as $$
  select adhoc_private.pm_finish_daily_summary(day,outcome,provider_id)
$$;
revoke all on function adhoc_private.pm_claim_daily_summary(timestamptz,timestamptz),
  adhoc_private.pm_finish_daily_summary(date,text,text),public.pm_claim_daily_summary(timestamptz),
  public.pm_finish_daily_summary(date,text,text) from public,anon,authenticated;
grant execute on function public.pm_claim_daily_summary(timestamptz),public.pm_finish_daily_summary(date,text,text),
  adhoc_private.pm_claim_daily_summary(timestamptz,timestamptz),adhoc_private.pm_finish_daily_summary(date,text,text) to service_role;
notify pgrst,'reload schema';
