-- Directory email corrections keep the same proctor ID, bookings and certifications.
create function proctor_management.is_placeholder(address text) returns boolean
language sql immutable strict set search_path='' as $$
  select lower(trim(address)) ~ '@(dummy[.]com|([^.@]+[.])*invalid|([^.@]+[.])*test|example[.](com|net|org))$'
$$;
revoke all on function proctor_management.is_placeholder(text) from public,anon,authenticated;

create function adhoc_private.pm_directory_api(action text,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  scope uuid; person proctor_management.people; normalized text;
  needs_email boolean; term text; page_offset integer; external boolean;
begin
  if action is null or action not in ('directory','proctor_email','update_proctor_email') then
    return adhoc_private.pm_quick_api(action,args);
  end if;
  if action='update_proctor_email' then perform pg_advisory_xact_lock(18273251,1); end if;
  -- The same module, active profile and active organization checks apply to every request.
  external:=(adhoc_private.pm_api('context','{}')->>'vendor')::boolean;
  if external then
    select m.vendor_id into strict scope from proctor_management.memberships m
      join proctor_management.vendors v on m.vendor_id=v.id and v.active and not v.internal
      where m.user_id=auth.uid();
  end if;

  if action='directory' then
    term:=lower(trim(coalesce(args->>'search','')));
    page_offset:=greatest(0,least(1000000,coalesce((args->>'offset')::integer,0)));
    needs_email:=case args->>'email_status' when 'placeholder' then true when 'updated' then false end;
    return (select coalesce(jsonb_agg(info order by lower(name),id),'[]') from (
      select p.id,p.name,jsonb_build_object('id',p.id,'name',p.name,'active',p.active,
        'reference',upper(left(p.id::text,8)),'certifications',p.certifications,'vendor',v.name,
        'vendor_id',p.vendor_id,'placeholder',proctor_management.is_placeholder(p.email))
        ||case when external then '{}'::jsonb else jsonb_build_object('email',p.email) end as info
      from proctor_management.people p join proctor_management.vendors v on v.id=p.vendor_id
      where (not external or p.vendor_id=scope)
        and (external or nullif(args->>'vendor_id','') is null or p.vendor_id=(args->>'vendor_id')::uuid)
        and (needs_email is null or proctor_management.is_placeholder(p.email)=needs_email)
        and (term='' or strpos(lower(p.name||' '||left(p.id::text,8)||
          case when external then '' else ' '||p.email end),term)>0)
      order by lower(p.name),p.id limit 50 offset page_offset) directory);
  end if;

  if not external or scope is null then raise exception 'Linked vendor account required' using errcode='42501'; end if;
  if action='update_proctor_email' then
    select * into person from proctor_management.people p
      where p.id=(args->>'id')::uuid and p.vendor_id=scope for update;
  else
    select * into person from proctor_management.people p
      where p.id=(args->>'id')::uuid and p.vendor_id=scope;
  end if;
  if person.id is null then raise exception 'Proctor unavailable' using errcode='42501'; end if;
  if action='proctor_email' then
    return jsonb_build_object('id',person.id,'name',person.name,'email',person.email,
      'placeholder',proctor_management.is_placeholder(person.email));
  end if;
  if lower(trim(args->>'previous_email')) is distinct from person.email then
    raise exception 'This address has changed. Reopen the editor to see the current email.';
  end if;
  normalized:=lower(trim(coalesce(args->>'email','')));
  if length(normalized)>254 or length(split_part(normalized,'@',1))>64
    or normalized !~ '^[a-z0-9!#$%&''*+/=?^_{}|~.-]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?([.][a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
    or normalized like '.%' or normalized like '%.@%' or strpos(normalized,'..')>0
    or proctor_management.is_placeholder(normalized) then
    raise exception 'Enter a valid, non-placeholder email address.';
  end if;
  if normalized<>person.email then
    begin
      update proctor_management.people p set email=normalized where p.vendor_id=scope and p.id=person.id;
    exception when unique_violation then
      raise exception 'This address is unavailable. Check the spelling or contact Talview.';
    end;
    insert into proctor_management.audit(action,details) values('update_proctor_email',
      jsonb_build_object('id',person.id,'vendor_id',scope,'replaced_placeholder',proctor_management.is_placeholder(person.email)));
  end if;
  return jsonb_build_object('id',person.id);
end $$;
revoke all on function adhoc_private.pm_directory_api(text,jsonb) from public,anon;
grant execute on function adhoc_private.pm_directory_api(text,jsonb) to authenticated;
create or replace function public.proctor_management_api(p_action text,p_args jsonb default '{}') returns jsonb
language sql security invoker set search_path='' as $$
  select adhoc_private.pm_directory_api(p_action,p_args)
$$;
revoke execute on function adhoc_private.pm_quick_api(text,jsonb) from authenticated;
notify pgrst,'reload schema';
