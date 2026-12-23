create function adhoc_private.worklog_edit_entry(
  p_module text,p_id uuid,p_expected_updated_at timestamptz,p_changes jsonb
)
returns void language plpgsql security definer set search_path='' as $$
declare
  entry record;
  allowed_keys text[] := array['workDate','startedAt','stoppedAt','remarks','taskId'];
  new_date date;
  new_start timestamptz;
  new_stop timestamptz;
  new_duration bigint;
  paused_seconds bigint;
  new_department uuid;
  new_department_name text;
  new_task uuid;
  new_task_name text;
  new_customer uuid;
  new_customer_name text;
  customer_selection record;
  new_customer_ids uuid[];
  new_raiser uuid;
  new_raiser_name text;
begin
  if p_module is null or p_module not in ('ms_tracker','reporting_tracker')
      or not coalesce(adhoc_private.worklog_has_module(p_module),false) then
    raise exception 'This tracker is not enabled for your account';
  end if;

  if p_module='ms_tracker' then
    allowed_keys := allowed_keys || array['departmentId','customerId'];
    select * into entry from public.adhoc_logs
      where id=p_id and owner_id=(select auth.uid()) for update;
  else
    allowed_keys := allowed_keys || array['raisedById','customerIds'];
    select * into entry from public.reporting_logs
      where id=p_id and owner_id=(select auth.uid()) for update;
  end if;
  if not found then raise exception 'You can only edit entries you submitted'; end if;
  if entry.updated_at is distinct from p_expected_updated_at then
    raise exception 'This entry changed. Reopen it to edit the latest version';
  end if;
  if jsonb_typeof(p_changes) is distinct from 'object' or p_changes='{}'::jsonb
     or p_changes-allowed_keys<>'{}'::jsonb then
    raise exception 'Choose valid fields to update';
  end if;

  new_date := case when p_changes?'workDate' then (p_changes->>'workDate')::date else entry.work_date end;
  if new_date is null or not isfinite(new_date) then raise exception 'Choose a valid work date'; end if;
  new_start := entry.started_at;
  new_stop := entry.ended_at;
  new_duration := entry.duration_seconds;
  if p_changes?'startedAt' or p_changes?'stoppedAt' then
    if p_changes?'startedAt' then new_start := (p_changes->>'startedAt')::timestamptz; end if;
    if p_changes?'stoppedAt' then new_stop := (p_changes->>'stoppedAt')::timestamptz; end if;
    if new_start is null or new_stop is null or not isfinite(new_start) or not isfinite(new_stop)
       or new_stop<=new_start or new_stop>clock_timestamp()+interval '1 minute' then
      raise exception 'Choose valid completed start and stop times';
    end if;
    paused_seconds := case when entry.started_at is not null and entry.ended_at is not null
      and isfinite(entry.started_at) and isfinite(entry.ended_at)
      then greatest(0,floor(extract(epoch from (entry.ended_at-entry.started_at)))::bigint-entry.duration_seconds)
      else 0 end;
    new_duration := floor(extract(epoch from (new_stop-new_start)))::bigint-paused_seconds;
    if new_duration<1 or new_duration>2147483647 then
      raise exception 'The updated times must leave at least one second of logged work after pauses';
    end if;
  end if;

  new_customer := entry.customer_id;
  new_customer_name := entry.customer_name;
  new_task := entry.task_id;
  new_task_name := entry.task_name;
  new_department := entry.department_id;
  new_department_name := entry.department_name;
  if p_module='ms_tracker' then
    if p_changes?'departmentId' then
      select id,name into new_department,new_department_name from public.adhoc_departments
        where id=(p_changes->>'departmentId')::uuid and active;
      if not found then raise exception 'Choose an active department'; end if;
    end if;
    if p_changes?'customerId' then
      select id,name into new_customer,new_customer_name from public.adhoc_customers
        where id=(p_changes->>'customerId')::uuid and active;
      if not found then raise exception 'Choose an active customer'; end if;
    end if;
    if p_changes?'taskId' then
      select id,name into new_task,new_task_name from public.adhoc_tasks
        where id=(p_changes->>'taskId')::uuid and active;
      if not found then raise exception 'Choose an active task'; end if;
    end if;
    update public.adhoc_logs set
      work_date=new_date,started_at=new_start,ended_at=new_stop,duration_seconds=new_duration,
      remarks=case when p_changes?'remarks' then coalesce(p_changes->>'remarks','') else entry.remarks end,
      department_id=new_department,department_name=new_department_name,
      customer_id=new_customer,customer_name=new_customer_name,task_id=new_task,task_name=new_task_name
      where id=p_id and owner_id=(select auth.uid());
  else
    new_customer_ids := entry.customer_ids;
    new_raiser := entry.raised_by_id;
    new_raiser_name := entry.raised_by_name;
    if p_changes?'customerIds' then
      select * into customer_selection from adhoc_private.reporting_customer_selection(
        array(select value::uuid from jsonb_array_elements_text(p_changes->'customerIds'))
      );
      new_customer_ids := customer_selection.ids;
      new_customer := new_customer_ids[1];
      new_customer_name := customer_selection.label;
    end if;
    if p_changes?'raisedById' then
      select p.id,p.name,d.id,d.name into new_raiser,new_raiser_name,new_department,new_department_name
        from public.reporting_people p join public.reporting_departments d on d.id=p.department_id
        where p.id=(p_changes->>'raisedById')::uuid and p.active and d.active;
      if not found then raise exception 'Choose an active requirement raiser'; end if;
    end if;
    if p_changes?'taskId' then
      select id,name into new_task,new_task_name from public.reporting_tasks
        where id=(p_changes->>'taskId')::uuid and active;
      if not found then raise exception 'Choose an active task'; end if;
    end if;
    update public.reporting_logs set
      work_date=new_date,started_at=new_start,ended_at=new_stop,duration_seconds=new_duration,
      remarks=case when p_changes?'remarks' then coalesce(p_changes->>'remarks','') else entry.remarks end,
      department_id=new_department,department_name=new_department_name,
      customer_id=new_customer,customer_ids=new_customer_ids,customer_name=new_customer_name,
      task_id=new_task,task_name=new_task_name,raised_by_id=new_raiser,raised_by_name=new_raiser_name
      where id=p_id and owner_id=(select auth.uid());
  end if;
end;
$$;

create function public.worklog_edit_entry(
  p_module text,p_id uuid,p_expected_updated_at timestamptz,p_changes jsonb
)
returns void language sql set search_path='' as $$
  select adhoc_private.worklog_edit_entry(p_module,p_id,p_expected_updated_at,p_changes);
$$;

revoke all on function public.worklog_edit_entry(text,uuid,timestamptz,jsonb),
  adhoc_private.worklog_edit_entry(text,uuid,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.worklog_edit_entry(text,uuid,timestamptz,jsonb),
  adhoc_private.worklog_edit_entry(text,uuid,timestamptz,jsonb) to authenticated;
