-- The scheduler drains the whole queue. The publish request can claim only
-- invitations for requirements returned by its own committed publish operation.
create function adhoc_private.pm_claim_mail(enabled_since timestamptz, publication_ids uuid[]) returns jsonb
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
      and (publication_ids is null or (o.event_key='publish' and o.requirement_id=any(publication_ids)))
    order by o.created_at,o.id limit 1 for update of o skip locked;
  if item.id is null then return null; end if;
  update proctor_management.outbox set state='sending',claimed_at=now(),attempts=attempts+1 where id=item.id;
  return jsonb_build_object('id',item.id,'recipient',item.recipient,'subject',item.subject,'body',item.body);
end $$;

create or replace function adhoc_private.pm_claim_email(enabled_since timestamptz) returns jsonb
language sql security definer set search_path='' as $$
  select adhoc_private.pm_claim_mail(enabled_since,null)
$$;

create function public.pm_claim_publication_email(enabled_since timestamptz, publication_ids uuid[]) returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_claim_mail(enabled_since,coalesce(publication_ids,'{}'::uuid[]))
$$;

create function adhoc_private.pm_publication_totals(publication_ids uuid[]) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'accepted',count(*) filter(where state='sent'),
    'pending',count(*) filter(where state in ('queued','sending')),
    'check',count(*) filter(where state in ('failed','uncertain')),
    'missing',count(*) filter(where state='missing_contact')
  ) from proctor_management.outbox
  where event_key='publish' and requirement_id=any(publication_ids)
$$;
create function public.pm_publication_totals(publication_ids uuid[]) returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_publication_totals(publication_ids)
$$;

revoke all on function adhoc_private.pm_claim_mail(timestamptz,uuid[]),adhoc_private.pm_publication_totals(uuid[]),
  public.pm_claim_publication_email(timestamptz,uuid[]),public.pm_publication_totals(uuid[]) from public,anon,authenticated;
grant execute on function adhoc_private.pm_claim_mail(timestamptz,uuid[]),adhoc_private.pm_publication_totals(uuid[]),
  public.pm_claim_publication_email(timestamptz,uuid[]),public.pm_publication_totals(uuid[]) to service_role;
notify pgrst,'reload schema';
