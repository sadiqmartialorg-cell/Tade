-- Run only on a disposable database with the WorkLog migrations applied.
\set ON_ERROR_STOP on
begin;
do $$
declare r proctor_management.requirements; v uuid; person uuid; report jsonb;
begin
  insert into proctor_management.requirements(customer,starts_at,required,state)
    values('Daily summary test','2031-01-10T10:00:00Z',3,'open') returning * into r;
  select id into v from proctor_management.vendors where code='SAI';
  insert into proctor_management.people(vendor_id,name,email,certifications)
    values(v,'Test proctor','digest@example.test','{gmat}') returning id into person;
  insert into proctor_management.audit(requirement_id,action,details,at) values
    (r.id,'publish',jsonb_build_object('required',3,'vendors',jsonb_build_array(jsonb_build_object('id',v))),'2031-01-01T18:30:00Z'),
    (r.id,'decision',jsonb_build_object('decision','direct_assign','people',jsonb_build_array(person)),'2031-01-02T18:29:59Z'),
    (r.id,'decision',jsonb_build_object('decision','assign','people',jsonb_build_array(person)),'2031-01-02T18:30:00Z');
  assert adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-03T05:29:59Z') is null;
  report:=adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-03T05:30:00Z');
  assert report->>'id'='2031-01-02';
  assert jsonb_array_length(report->'payload'->'requirements')=1;
  assert jsonb_array_length(report->'payload'->'assignments')=1;
  assert report->'payload'->'assignments'->0->>'decision'='direct_assign';
  assert report->'payload'->'assignments'->0->>'proctor'='Test proctor';
  assert adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-03T05:30:01Z') is null;
  perform adhoc_private.pm_finish_daily_summary('2031-01-02','sent','synthetic');
  assert adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-03T06:30:00Z') is null;
  assert not has_function_privilege('authenticated','public.pm_claim_daily_summary(timestamptz)','execute');
  report:=adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-04T05:30:00Z');
  assert report->>'id'='2031-01-03';
  assert jsonb_array_length(report->'payload'->'requirements')=0;
  assert jsonb_array_length(report->'payload'->'assignments')=1;
  assert adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-04T05:41:00Z') is null;
  assert (select state='uncertain' from proctor_management.daily_summaries where report_date='2031-01-03');
  report:=adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-05T05:30:00Z');
  assert report->>'id'='2031-01-04';
  assert jsonb_array_length(report->'payload'->'assignments')=0;
  perform adhoc_private.pm_finish_daily_summary('2031-01-04','failed',null);
  update proctor_management.daily_summaries set completed_at='2031-01-05T05:30:00Z' where report_date='2031-01-04';
  assert adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-05T05:44:00Z') is null;
  assert adhoc_private.pm_claim_daily_summary('2031-01-01','2031-01-05T05:45:01Z') is not null;
end $$;
select report_date,state,attempts from proctor_management.daily_summaries order by report_date;
rollback;
