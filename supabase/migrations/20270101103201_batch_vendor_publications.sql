alter table proctor_management.outbox add column batch_id uuid,add column delivery_id uuid;
create index pm_outbox_batch on proctor_management.outbox(batch_id,vendor_id) where batch_id is not null;
create index pm_outbox_delivery on proctor_management.outbox(delivery_id) where delivery_id is not null;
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
  insert into proctor_management.outbox(requirement_id,vendor_id,event_key,recipient,subject,body,state,batch_id)
    values(r.id,v.id,event,coalesce(recipients,''),headline,message,
      case when recipients is null then 'missing_contact' else 'queued' end,
      nullif(current_setting('worklog.publication_batch',true),'')::uuid)
    on conflict do nothing;
end
$$;


create or replace function adhoc_private.pm_claim_mail(enabled_since timestamptz, publication_ids uuid[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item proctor_management.outbox; addresses text[]; ids bigint[]; envelope uuid:=gen_random_uuid(); batch jsonb; vendor text;
begin
  if enabled_since is null or enabled_since>now() then return null; end if;
  -- Keep a whole publication batch under one claim even when several sender lanes compete.
  if not pg_try_advisory_xact_lock(18273251,3) then return null; end if;
  update proctor_management.outbox set state='uncertain'
    where state='sending' and claimed_at<now()-interval '10 minutes';
  select o.* into item from proctor_management.outbox o
    join proctor_management.requirements r on r.id=o.requirement_id
    join proctor_management.vendors v on v.id=o.vendor_id
    where o.state='queued' and o.created_at>=enabled_since and v.active and not v.internal
      and o.event_key='publish' and r.state='open' and r.starts_at>now() and coalesce(r.deadline,r.starts_at)>now()
      and exists(select from proctor_management.team_contacts(v.contacts) email
        where email=any(string_to_array(o.recipient,',')))
      and (publication_ids is null or o.requirement_id=any(publication_ids))
    order by o.created_at,o.id limit 1 for update of o skip locked;
  if item.id is null then return null; end if;
  select array_agg(email order by email),max(v.name) into addresses,vendor
    from proctor_management.vendors v cross join lateral proctor_management.team_contacts(v.contacts) email
    where v.id=item.vendor_id and v.active and not v.internal and email=any(string_to_array(item.recipient,','));
  if addresses is null then return null; end if;
  select array_agg(locked.id) into ids from (
    select o.id from proctor_management.outbox o join proctor_management.requirements r on r.id=o.requirement_id
    where (o.id=item.id or (item.batch_id is not null and o.batch_id=item.batch_id))
      and o.vendor_id=item.vendor_id and o.recipient=item.recipient
      and o.state='queued' and o.event_key='publish' and o.created_at>=enabled_since
      and r.state='open' and r.starts_at>now() and coalesce(r.deadline,r.starts_at)>now()
      and (publication_ids is null or o.requirement_id=any(publication_ids))
    order by o.id for update of o
  ) locked;
  select jsonb_agg(jsonb_build_object('id',r.id,'reference',proctor_management.reference(r.number),
    'customer',r.customer,'starts_at',r.starts_at,'timezone',r.timezone,'required',i.quota,
    'deadline',r.deadline,'instructions',r.instructions) order by r.starts_at,r.number) into batch
    from proctor_management.outbox o join proctor_management.requirements r on r.id=o.requirement_id
    join proctor_management.invitations i on i.requirement_id=r.id and i.vendor_id=o.vendor_id
    where o.id=any(ids);
  update proctor_management.outbox set state='sending',recipient=array_to_string(addresses,','),claimed_at=now(),
    attempts=attempts+1,delivery_id=envelope where id=any(ids);
  return jsonb_build_object('id',item.id,'recipient',array_to_string(addresses,','),'recipients',addresses,
    'subject',item.subject,'body',item.body,'batch',batch,'vendor',vendor);
end $$;
create or replace function adhoc_private.pm_finish_email(message_id bigint,outcome text,provider_id text) returns void
language plpgsql security definer set search_path='' as $$
declare envelope uuid;
begin
  if outcome is null or outcome not in ('sent','failed','uncertain') then raise exception 'Invalid delivery result'; end if;
  select delivery_id into envelope from proctor_management.outbox where id=message_id and state='sending' for update;
  if not found then raise exception 'Message is no longer sending'; end if;
  update proctor_management.outbox set state=outcome,provider_reference=left(provider_id,256)
    where state='sending' and (id=message_id or (envelope is not null and delivery_id=envelope));
end $$;
create or replace function adhoc_private.pm_publication_totals(publication_ids uuid[]) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'accepted',count(distinct coalesce(delivery_id::text,'legacy:'||id::text)) filter(where state='sent'),
    'pending',count(distinct coalesce(batch_id::text||':'||vendor_id::text,'legacy:'||id::text)) filter(where state in ('queued','sending')),
    'check',count(distinct coalesce(delivery_id::text,'legacy:'||id::text)) filter(where state in ('failed','uncertain')),
    'missing',count(distinct coalesce(batch_id::text||':'||vendor_id::text,'legacy:'||id::text)) filter(where state='missing_contact')
  ) from proctor_management.outbox where event_key='publish' and requirement_id=any(publication_ids)
$$;
create function adhoc_private.pm_batch_api(action text,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare row jsonb; results jsonb:='[]'; previous_batch text:=current_setting('worklog.publication_batch',true);
begin
  if action is null or action not in ('publish_shared','publish_batch') then return adhoc_private.pm_slot_api(action,args); end if;
  perform pg_advisory_xact_lock(18273251,1);
  perform set_config('worklog.publication_batch',gen_random_uuid()::text,true);
  if action='publish_shared' then
    results:=adhoc_private.pm_slot_api(action,args);
  else
    if jsonb_typeof(args->'rows') is distinct from 'array' or jsonb_array_length(args->'rows') not between 1 and 300 then
      raise exception 'Select 1 to 300 saved drafts';
    end if;
    if exists(select from jsonb_array_elements(args->'rows') x group by x->>'id' having count(*)>1) then
      raise exception 'Select each requirement once';
    end if;
    for row in select value from jsonb_array_elements(args->'rows') loop
      results:=results||jsonb_build_array(adhoc_private.pm_slot_api('publish',row));
    end loop;
  end if;
  perform set_config('worklog.publication_batch',coalesce(previous_batch,''),true);
  return results;
end $$;
revoke all on function adhoc_private.pm_batch_api(text,jsonb) from public,anon;
grant execute on function adhoc_private.pm_batch_api(text,jsonb) to authenticated;
create or replace function public.proctor_management_api(p_action text,p_args jsonb default '{}') returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_batch_api(p_action,p_args)
$$;
revoke execute on function adhoc_private.pm_slot_api(text,jsonb) from authenticated;
notify pgrst,'reload schema';
