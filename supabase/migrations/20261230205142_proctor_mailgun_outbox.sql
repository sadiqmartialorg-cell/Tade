-- Only the authenticated scheduler's service client can claim mail. Keep past pilot mail inert.
alter table proctor_management.outbox
  drop constraint outbox_state_check,
  add constraint outbox_state_check check (state in ('queued','missing_contact','sending','sent','failed','uncertain')),
  add column claimed_at timestamptz,
  add column provider_reference text;
create index pm_mail_pending on proctor_management.outbox(created_at,id) where state='queued';

create function adhoc_private.pm_claim_email(enabled_since timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item proctor_management.outbox;
begin
  if enabled_since is null or enabled_since>now() then return null; end if;
  -- A worker may have exited after Mailgun accepted a message. Never resend ambiguously.
  update proctor_management.outbox set state='uncertain'
    where state='sending' and claimed_at<now()-interval '10 minutes';
  select o.* into item from proctor_management.outbox o
    join proctor_management.requirements r on r.id=o.requirement_id
    join proctor_management.vendors v on v.id=o.vendor_id
    where o.state='queued' and o.created_at>=enabled_since and v.active and not v.internal
      and r.starts_at>now() and (r.state<>'cancelled' or o.event_key='cancel')
      and (o.event_key<>'publish' or (r.state='open' and coalesce(r.deadline,r.starts_at)>now()))
      and exists(select from jsonb_array_elements(v.contacts) c
        where lower(trim(c->>'email'))=lower(o.recipient) and c->>'notify'='true')
    order by o.created_at,o.id limit 1 for update of o skip locked;
  if item.id is null then return null; end if;
  update proctor_management.outbox set state='sending',claimed_at=now(),attempts=attempts+1 where id=item.id;
  return jsonb_build_object('id',item.id,'recipient',item.recipient,'subject',item.subject,'body',item.body);
end $$;

create function adhoc_private.pm_finish_email(message_id bigint, outcome text, provider_id text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if outcome is null or outcome not in ('sent','failed','uncertain') then raise exception 'Invalid delivery result'; end if;
  update proctor_management.outbox set state=outcome,provider_reference=left(provider_id,256)
    where id=message_id and state='sending';
  if not found then raise exception 'Message is no longer sending'; end if;
end $$;
create function public.pm_claim_email(enabled_since timestamptz) returns jsonb
language sql security invoker set search_path='' as $$ select adhoc_private.pm_claim_email(enabled_since) $$;
create function public.pm_finish_email(message_id bigint, outcome text, provider_id text) returns void
language sql security invoker set search_path='' as $$ select adhoc_private.pm_finish_email(message_id,outcome,provider_id) $$;
revoke all on function adhoc_private.pm_claim_email(timestamptz),adhoc_private.pm_finish_email(bigint,text,text) from public,anon,authenticated;
grant usage on schema adhoc_private to service_role;
grant execute on function adhoc_private.pm_claim_email(timestamptz),adhoc_private.pm_finish_email(bigint,text,text) to service_role;
revoke all on function public.pm_claim_email(timestamptz),public.pm_finish_email(bigint,text,text) from public,anon,authenticated;
grant execute on function public.pm_claim_email(timestamptz),public.pm_finish_email(bigint,text,text) to service_role;
notify pgrst,'reload schema';
