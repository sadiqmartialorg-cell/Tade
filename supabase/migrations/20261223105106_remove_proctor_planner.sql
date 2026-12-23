set local lock_timeout = '5s';

do $$
begin
  if not exists (select 1 from public.worklog_modules where key='proctor_planner' and not active) then
    raise exception 'Proctor Planner must be disabled before removal';
  end if;
  if exists (select 1 from public.worklog_user_modules
      where module_key<>'proctor_planner' and module_role is not null) then
    raise exception 'A different module is using the module role column';
  end if;
end;
$$;

drop policy pp_planner_live on realtime.messages;
delete from realtime.messages where topic='pp:planners' and extension='broadcast';

drop table public.pp_vendor_drafts,
  public.pp_vendor_allocations,
  public.pp_assignments,
  public.pp_requirements,
  public.pp_proctors,
  public.pp_vendors,
  public.pp_customers,
  public.pp_settings;

drop function public.pp_add_proctors(uuid,jsonb,integer),
  public.pp_allocate_full_vendors(uuid,uuid[]),
  public.pp_assign_email_rows(uuid,jsonb),
  public.pp_change_vendor_allocation(uuid,uuid,text,integer),
  public.pp_mark_logged_in(uuid,boolean),
  public.pp_save_slot_rows(jsonb),
  public.pp_workflow_catalog(),
  adhoc_private.pp_add_proctors(uuid,jsonb,integer),
  adhoc_private.pp_allocate_full_vendors(uuid,uuid[]),
  adhoc_private.pp_assign_email_rows(uuid,jsonb),
  adhoc_private.pp_assignment_identity(),
  adhoc_private.pp_assignment_window(),
  adhoc_private.pp_audit(),
  adhoc_private.pp_change_vendor_allocation(uuid,uuid,text,integer),
  adhoc_private.pp_check_seat_total(),
  adhoc_private.pp_guard_assignment_capacity(),
  adhoc_private.pp_link_proctor(),
  adhoc_private.pp_mark_logged_in(uuid,boolean),
  adhoc_private.pp_owns_proctor(uuid),
  adhoc_private.pp_reschedule(),
  adhoc_private.pp_role(),
  adhoc_private.pp_save_slot_rows(jsonb),
  adhoc_private.pp_signal(),
  adhoc_private.pp_sync_full_requests(),
  adhoc_private.pp_tracker_customers(),
  adhoc_private.pp_update_assignment_coverage(),
  adhoc_private.pp_update_proctor_coverage(),
  adhoc_private.pp_vendor_contacts(),
  adhoc_private.pp_vendor_rollup(uuid),
  adhoc_private.pp_vendor_times(),
  adhoc_private.pp_workflow_catalog();

delete from public.worklog_user_modules where module_key='proctor_planner';
delete from public.worklog_modules where key='proctor_planner';
alter table public.worklog_user_modules drop column module_role;
