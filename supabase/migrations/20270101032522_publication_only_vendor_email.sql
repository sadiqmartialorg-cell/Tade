create or replace function proctor_management.queue(r proctor_management.requirements, target uuid, event text, decision text default '') returns void
language plpgsql set search_path='' as $$
declare v proctor_management.vendors; quota integer; headline text; message text; recipients text; local_start text;
begin
  -- Only the initial invitation is emailable. Fail closed for new event types.
  if event is distinct from 'publish' then return; end if;
  select * into strict v from proctor_management.vendors where id=target;
  if v.internal then return; end if;
  -- Serialize the vendor event even if contacts change between calls.
  perform 1 from proctor_management.requirements where id=r.id for update;
  if exists(select from proctor_management.outbox
    where requirement_id=r.id and vendor_id=target and event_key=event) then return; end if;
  select i.quota into quota from proctor_management.invitations i where i.requirement_id=r.id and i.vendor_id=v.id;
  local_start := to_char(r.starts_at at time zone r.timezone,'DD Mon YYYY, HH12:MI AM') || ' ' || r.timezone;
  headline := format('Requirement raised | %s | %s | %s %s | %s',
    proctor_management.reference(r.number),r.customer,quota,
    case when quota=1 then 'proctor' else 'proctors' end,local_start);
  message := format(E'Hi %s team,\n\nWe have raised requirement %s for %s on %s. Kindly help us fill this requirement immediately in the portal {{WORKLOG_URL}}/?pm=%s.\n\nProctor Requirement – %s %s – %s Certified',
    v.name,proctor_management.reference(r.number),r.customer,
    to_char(r.starts_at at time zone r.timezone,'DD Mon YYYY" | "HH12:MI AM'),r.id,quota,
    case when quota=1 then 'Proctor' else 'Proctors' end,r.customer);
  if r.deadline is not null then
    message := message || E'\nReply by: '||to_char(r.deadline at time zone r.timezone,'DD Mon YYYY, HH12:MI AM')||' '||r.timezone;
  end if;
  if r.instructions<>'' then message:=message||E'\n\n'||r.instructions; end if;
  message:=message||E'\n\nThank you\n\nRegards,\nManaged Services Team, Talview';

  select string_agg(email,',' order by email) into recipients
    from proctor_management.team_contacts(v.contacts) email;
  insert into proctor_management.outbox(requirement_id,vendor_id,event_key,recipient,subject,body,state)
    values(r.id,v.id,event,coalesce(recipients,''),headline,message,
      case when recipients is null then 'missing_contact' else 'queued' end)
    on conflict do nothing;
end
$$;

create or replace function adhoc_private.pm_claim_mail(enabled_since timestamptz, publication_ids uuid[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item proctor_management.outbox; addresses text[];
begin
  if enabled_since is null or enabled_since>now() then return null; end if;
  -- A worker may have exited after Mailgun accepted a message. Never resend ambiguously.
  update proctor_management.outbox set state='uncertain'
    where state='sending' and claimed_at<now()-interval '10 minutes';
  select o.* into item from proctor_management.outbox o
    join proctor_management.requirements r on r.id=o.requirement_id
    join proctor_management.vendors v on v.id=o.vendor_id
    where o.state='queued' and o.created_at>=enabled_since and v.active and not v.internal
      -- The immediate publisher, fallback scheduler and manual retries share this guard.
      and o.event_key='publish' and r.state='open'
      and r.starts_at>now() and coalesce(r.deadline,r.starts_at)>now()
      and exists(select from proctor_management.team_contacts(v.contacts) email
        where email=any(string_to_array(o.recipient,',')))
      and (publication_ids is null or o.requirement_id=any(publication_ids))
    order by o.created_at,o.id limit 1 for update of o skip locked;
  if item.id is null then return null; end if;
  -- Intersect the original vendor snapshot with current notification preferences.
  select array_agg(distinct email order by email) into addresses
    from proctor_management.vendors v cross join lateral proctor_management.team_contacts(v.contacts) email
    where v.id=item.vendor_id and v.active and not v.internal and email=any(string_to_array(item.recipient,','));
  if addresses is null then return null; end if;
  update proctor_management.outbox set state='sending',recipient=array_to_string(addresses,','),claimed_at=now(),attempts=attempts+1 where id=item.id;
  return jsonb_build_object('id',item.id,'recipient',array_to_string(addresses,','),'recipients',addresses,'subject',item.subject,'body',item.body);
end $$;
