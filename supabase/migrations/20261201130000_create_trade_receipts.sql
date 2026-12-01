create table public.trade_receipts (
  receipt_id uuid primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  record_id uuid not null,
  received_at timestamptz not null default clock_timestamp(),
  manifest jsonb not null
);

create index trade_receipts_owner_record on public.trade_receipts (owner_id, record_id, received_at desc);

alter table public.trade_receipts enable row level security;
revoke all on public.trade_receipts from public, anon, authenticated;
grant select, delete on public.trade_receipts to authenticated;

create policy "Read your own trade receipts"
on public.trade_receipts for select to authenticated
using (owner_id = (select auth.uid()));

create policy "Delete your own trade receipts"
on public.trade_receipts for delete to authenticated
using (owner_id = (select auth.uid()));

create function public.register_trade_receipt(
  p_record_id uuid, p_receipt_id uuid, p_manifest jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_item jsonb;
  v_receipt public.trade_receipts%rowtype;
begin
  if v_owner is null or coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    raise exception 'An authenticated account is required' using errcode = '42501';
  end if;
  if p_receipt_id is null or p_record_id is null or
     jsonb_typeof(p_manifest) is distinct from 'array' or pg_column_size(p_manifest) > 2000 then
    raise exception 'Invalid receipt';
  end if;
  if jsonb_array_length(p_manifest) not between 1 and 6 then
    raise exception 'Invalid attachment count';
  end if;
  for v_item in select value from jsonb_array_elements(p_manifest) loop
    if jsonb_typeof(v_item) is distinct from 'object' or
       jsonb_typeof(v_item -> 'category') is distinct from 'string' or
       jsonb_typeof(v_item -> 'sha256') is distinct from 'string' or
       v_item - 'category' - 'sha256' <> '{}'::jsonb or
       v_item ->> 'category' not in ('listing', 'dm', 'booking', 'payment', 'transfer', 'followup') or
       v_item ->> 'sha256' !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid attachment metadata';
    end if;
  end loop;
  if (select count(distinct value ->> 'category') from jsonb_array_elements(p_manifest)) <> jsonb_array_length(p_manifest) then
    raise exception 'Duplicate attachment categories';
  end if;

  -- Serialize this account's submissions so concurrent requests respect the same limit.
  perform pg_advisory_xact_lock(hashtextextended(v_owner::text, 0));
  select * into v_receipt from public.trade_receipts where receipt_id = p_receipt_id;
  if found then
    if v_receipt.owner_id <> v_owner or v_receipt.record_id <> p_record_id or v_receipt.manifest <> p_manifest then
      raise exception 'Receipt ID unavailable';
    end if;
  else
    if (select count(*) from public.trade_receipts where owner_id = v_owner) >= 100 then
      raise exception 'Account receipt limit reached';
    end if;

    insert into public.trade_receipts (receipt_id, owner_id, record_id, manifest)
    values (p_receipt_id, v_owner, p_record_id, p_manifest)
    on conflict (receipt_id) do nothing
    returning * into v_receipt;
    if not found then
      raise exception 'Receipt ID unavailable';
    end if;
  end if;

  return jsonb_build_object('receipt_id', v_receipt.receipt_id, 'received_at', v_receipt.received_at);
end;
$$;

revoke all on function public.register_trade_receipt(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.register_trade_receipt(uuid, uuid, jsonb) to authenticated;

notify pgrst, 'reload schema';
