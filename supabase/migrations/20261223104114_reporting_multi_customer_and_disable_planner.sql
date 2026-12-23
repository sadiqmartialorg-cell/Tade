alter table public.reporting_logs add column customer_ids uuid[];

create function adhoc_private.reporting_customer_selection(p_customer_ids uuid[])
returns table(ids uuid[], label text)
language plpgsql set search_path = '' as $$
begin
  if not adhoc_private.worklog_has_module('reporting_tracker') then
    raise exception 'Reporting Tracker access required';
  end if;
  if coalesce(cardinality(p_customer_ids),0)=0 then
    raise exception 'Choose at least one customer';
  end if;

  select array_agg(c.id order by lower(c.name),c.id),string_agg(c.name,', ' order by lower(c.name),c.id)
    into ids,label
  from (select id,name from public.reporting_customers
    where id=any(p_customer_ids) and active order by id for share) c;

  if cardinality(p_customer_ids) is distinct from cardinality(ids) then
    raise exception 'Choose distinct, active customers';
  end if;
  return next;
end;
$$;
revoke all on function adhoc_private.reporting_customer_selection(uuid[]) from public,anon,authenticated;

create function public.reporting_submit_task_customers(
  p_session_id uuid,p_raised_by_id uuid,p_customer_ids uuid[],p_task_id uuid,p_remarks text default ''
)
returns public.reporting_logs language plpgsql security definer set search_path = '' as $$
declare selection record; entry public.reporting_logs;
begin
  select * into selection from adhoc_private.reporting_customer_selection(p_customer_ids);
  entry := public.reporting_submit_task(p_session_id,p_raised_by_id,selection.ids[1],p_task_id,p_remarks);
  update public.reporting_logs set customer_ids=selection.ids,customer_name=selection.label
    where id=entry.id returning * into entry;
  return entry;
end;
$$;

create function public.reporting_submit_manual_task_customers(
  p_raised_by_id uuid,p_customer_ids uuid[],p_task_id uuid,p_work_date date,
  p_started_at timestamptz,p_stopped_at timestamptz,p_remarks text default ''
)
returns public.reporting_logs language plpgsql security definer set search_path = '' as $$
declare selection record; entry public.reporting_logs;
begin
  select * into selection from adhoc_private.reporting_customer_selection(p_customer_ids);
  entry := public.reporting_submit_manual_task(p_raised_by_id,selection.ids[1],p_task_id,p_work_date,p_started_at,p_stopped_at,p_remarks);
  update public.reporting_logs set customer_ids=selection.ids,customer_name=selection.label
    where id=entry.id returning * into entry;
  return entry;
end;
$$;

revoke all on function public.reporting_submit_task_customers(uuid,uuid,uuid[],uuid,text),
  public.reporting_submit_manual_task_customers(uuid,uuid[],uuid,date,timestamptz,timestamptz,text)
  from public,anon,authenticated;
grant execute on function public.reporting_submit_task_customers(uuid,uuid,uuid[],uuid,text),
  public.reporting_submit_manual_task_customers(uuid,uuid[],uuid,date,timestamptz,timestamptz,text)
  to authenticated;

update public.worklog_modules set active=false where key='proctor_planner';
