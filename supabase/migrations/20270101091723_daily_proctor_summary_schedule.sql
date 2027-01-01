create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
-- Only these newly installed request tables contain integration headers and responses.
revoke all on net.http_request_queue,net._http_response from public,anon,authenticated;

do $$
begin
  if not exists(select from vault.secrets where name='worklog_daily_summary_token') then
    perform vault.create_secret(replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''),
      'worklog_daily_summary_token','Authorizes only the daily WorkLog proctor summary');
  end if;
end $$;
create function public.pm_daily_summary_authorized(token text)
returns boolean language sql stable security definer set search_path='' as $$
  select token is not null and length(token)=64 and exists(
    select from vault.decrypted_secrets s where s.name='worklog_daily_summary_token' and s.decrypted_secret=token)
$$;
revoke all on function public.pm_daily_summary_authorized(text) from public,anon,authenticated;
grant execute on function public.pm_daily_summary_authorized(text) to service_role;

create function adhoc_private.pm_daily_summary_wakeup() returns bigint
language plpgsql security definer set search_path='' as $$
declare credential text;
begin
  select decrypted_secret into strict credential from vault.decrypted_secrets where name='worklog_daily_summary_token';
  return net.http_post(
    url:='https://edlpujkyxjcubvjdcmle.supabase.co/functions/v1/worklog-operations',
    headers:=jsonb_build_object('Content-Type','application/json','x-worklog-summary-token',credential),
    body:='{"action":"daily_proctor_summary"}'::jsonb,timeout_milliseconds:=15000);
end $$;
revoke all on function adhoc_private.pm_daily_summary_wakeup() from public,anon,authenticated,service_role;
-- pg_cron schedules in UTC. 05:30 UTC is 11:00 Asia/Kolkata.
select cron.schedule('worklog-proctor-daily-summary','30 5 * * *','select adhoc_private.pm_daily_summary_wakeup()');
notify pgrst,'reload schema';
