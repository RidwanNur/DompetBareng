create table if not exists public.personal_transfer_entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  wallet_id uuid not null,
  created_by uuid not null references auth.users(id) on delete cascade,
  direction text not null check (direction in ('out', 'in')),
  item text not null,
  amount bigint not null check (amount > 0),
  occurred_at timestamptz not null check (isfinite(occurred_at)),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (wallet_id, workspace_id) references public.wallets(id, workspace_id)
);

create index if not exists personal_transfer_entries_by_wallet_date
  on public.personal_transfer_entries (wallet_id, occurred_at);
create index if not exists personal_transfer_entries_by_workspace_date
  on public.personal_transfer_entries (workspace_id, occurred_at desc, created_at desc, id);

alter table public.personal_transfer_entries enable row level security;
revoke all on public.personal_transfer_entries from public, anon, authenticated, service_role;
grant select on public.personal_transfer_entries to authenticated;

drop policy if exists personal_transfer_entries_select_owner on public.personal_transfer_entries;
create policy personal_transfer_entries_select_owner on public.personal_transfer_entries
  for select to authenticated using (
    created_by = (select auth.uid()) and exists (
      select 1 from public.workspace_members as member
      join public.workspaces as workspace on workspace.id = member.workspace_id
      where workspace.id = personal_transfer_entries.workspace_id
        and workspace.type = 'personal' and workspace.owner_id = member.user_id
        and member.user_id = (select auth.uid())
    )
  );

-- Each side has a separate public id. The pairing and remote wallet label are available only to trusted SQL.
create table if not exists app_private.personal_transfer_operations (
  id uuid primary key default gen_random_uuid(),
  outgoing_entry_id uuid unique references public.personal_transfer_entries(id) on delete set null,
  incoming_entry_id uuid unique references public.personal_transfer_entries(id) on delete set null,
  destination_wallet_name text not null,
  check (outgoing_entry_id <> incoming_entry_id)
);

alter table app_private.personal_transfer_operations enable row level security;
revoke all on app_private.personal_transfer_operations from public, anon, authenticated, service_role;

alter table app_private.telegram_links add column if not exists first_name text;

create or replace function app_private.refresh_telegram_first_name(p_telegram_user_id bigint, p_first_name text)
returns void
language sql
set search_path = ''
as $$
  update app_private.telegram_links as link set first_name = validated.name
  from (select app_private.telegram_first_name(jsonb_build_object('name', left(p_first_name, 160))) as name) as validated
  where link.telegram_user_id = p_telegram_user_id and validated.name <> 'Pasangan'
    and validated.name is distinct from link.first_name;
$$;

create or replace function app_private.telegram_display_first_name(p_user_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select coalesce((
    select nullif(app_private.telegram_first_name(profile.raw_user_meta_data), 'Pasangan')
    from auth.users as profile where profile.id = p_user_id
  ), (
    select link.first_name from app_private.telegram_links as link where link.user_id = p_user_id
  ), 'Pasangan');
$$;

create or replace function app_private.telegram_name_aliases(p_user_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(alias.name order by alias.priority), '[]'::jsonb)
  from (
    select distinct on (lower(candidate.name)) candidate.name, candidate.priority
    from (values
      (app_private.telegram_display_first_name(p_user_id), 1),
      ((select link.first_name from app_private.telegram_links as link where link.user_id = p_user_id), 2)
    ) as candidate(name, priority)
    where candidate.name is not null and candidate.name <> 'Pasangan'
    order by lower(candidate.name), candidate.priority
  ) as alias;
$$;

do $$
begin
  if to_regprocedure('app_private.broadcast_workspace_change()') is not null then
    drop trigger if exists broadcast_workspace_change on public.personal_transfer_entries;
    create trigger broadcast_workspace_change after insert or update or delete on public.personal_transfer_entries
      for each row execute function app_private.broadcast_workspace_change();
  end if;
end;
$$;

create or replace function app_private.telegram_spouse_personal(p_user_id uuid, p_workspace_id uuid)
returns table (household_id uuid, spouse_id uuid, spouse_workspace_id uuid)
language sql
stable
set search_path = ''
as $$
  select household.id, spouse.user_id, destination.id
  from public.workspaces as source
  join public.workspace_members as personal_member
    on personal_member.workspace_id = source.id and personal_member.user_id = p_user_id
  join public.workspace_members as house_member on house_member.user_id = personal_member.user_id
  join public.workspaces as household on household.id = house_member.workspace_id and household.type = 'household'
  join public.workspace_members as spouse on spouse.workspace_id = household.id and spouse.user_id <> house_member.user_id
  join public.workspaces as destination on destination.owner_id = spouse.user_id and destination.type = 'personal'
  join public.workspace_members as spouse_personal
    on spouse_personal.workspace_id = destination.id and spouse_personal.user_id = spouse.user_id
  where source.id = p_workspace_id and source.type = 'personal' and source.owner_id = p_user_id;
$$;

create or replace function app_private.telegram_wallet_context(p_user_id uuid, p_workspace_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with partner as (
    select spouse.user_id
    from public.workspace_members as own
    join public.workspaces as house on house.id = own.workspace_id and house.type = 'household'
    join public.workspace_members as spouse on spouse.workspace_id = house.id and spouse.user_id <> own.user_id
    where own.user_id = p_user_id
  )
  select jsonb_build_object(
    'workspace_type', workspace.type,
    'wallets', (
      select coalesce(jsonb_agg(jsonb_build_object('id', wallet.id, 'name', wallet.name, 'type', wallet.type)
        order by lower(wallet.name), wallet.id), '[]'::jsonb)
      from public.wallets as wallet
      where wallet.workspace_id = workspace.id and wallet.archived_at is null
    ),
    'sender_names', app_private.telegram_name_aliases(p_user_id),
    'partner_names', app_private.telegram_name_aliases((select user_id from partner)),
    'has_partner', exists (select 1 from partner)
  )
  from public.workspaces as workspace
  join public.workspace_members as member on member.workspace_id = workspace.id and member.user_id = p_user_id
  where workspace.id = p_workspace_id and (workspace.type = 'household' or workspace.owner_id = p_user_id);
$$;

create or replace function app_private.normalize_transfer_wallet_name(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(regexp_replace(lower(p_name), '[^[:alnum:]]+', '', 'g'), '');
$$;

create or replace function app_private.telegram_active_wallet_id(p_workspace_id uuid, p_wallet_id jsonb)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  selected_id uuid;
begin
  if jsonb_typeof(p_wallet_id) is distinct from 'string' then
    return null;
  end if;
  selected_id := (p_wallet_id #>> '{}')::uuid;
  return (
    select wallet.id from public.wallets as wallet
    where wallet.id = selected_id and wallet.workspace_id = p_workspace_id and wallet.archived_at is null
  );
exception when invalid_text_representation then
  return null;
end;
$$;

create or replace function app_private.insert_personal_transfer(
  p_source_workspace_id uuid, p_sender_id uuid, p_source_wallet_id uuid,
  p_destination_workspace_id uuid, p_spouse_id uuid, p_destination_type text, p_destination_name text,
  p_sender_name text, p_amount bigint, p_occurred_at timestamptz
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  preferred_name text := case coalesce(p_destination_type, 'bank')
    when 'cash' then 'Tunai' when 'bank' then 'Bank' when 'ewallet' then 'E-Wallet' end;
  target_wallet public.wallets%rowtype;
  target_wallet_id uuid;
  sender_name text;
  spouse_name text;
  outgoing_id uuid;
  incoming_id uuid;
begin
  if preferred_name is null or p_sender_id = p_spouse_id or p_source_workspace_id = p_destination_workspace_id then
    return null;
  end if;
  spouse_name := app_private.telegram_display_first_name(p_spouse_id);
  if p_destination_name is not null then
    select case when count(*) = 1 then (array_agg(wallet.id))[1] end into target_wallet_id
    from public.wallets as wallet
    where wallet.workspace_id = p_destination_workspace_id and wallet.archived_at is null
      and app_private.normalize_transfer_wallet_name(wallet.name) = app_private.normalize_transfer_wallet_name(p_destination_name)
      and (p_destination_type is null or wallet.type = p_destination_type);
  else
    with ranked as (
      select wallet.id, case
        when app_private.normalize_transfer_wallet_name(wallet.name)
          = app_private.normalize_transfer_wallet_name(preferred_name) then 1
        when spouse_name <> 'Pasangan' and lower(spouse_name) = any (
          regexp_split_to_array(lower(wallet.name), '[^[:alnum:]]+')
        ) then 2
        else 3
      end as preference
      from public.wallets as wallet
      where wallet.workspace_id = p_destination_workspace_id and wallet.archived_at is null
        and wallet.type = coalesce(p_destination_type, 'bank')
    )
    select case when count(*) = 1 then (array_agg(ranked.id))[1] end into target_wallet_id
    from ranked where ranked.preference = (select min(candidate.preference) from ranked as candidate);
  end if;
  select wallet.* into target_wallet from public.wallets as wallet
  where wallet.id = target_wallet_id and wallet.workspace_id = p_destination_workspace_id
    and wallet.archived_at is null
  for key share;
  if not found then
    return null;
  end if;

  sender_name := app_private.telegram_display_first_name(p_sender_id);
  if sender_name = 'Pasangan' then
    sender_name := app_private.telegram_first_name(jsonb_build_object('name', p_sender_name));
  end if;
  insert into public.personal_transfer_entries(workspace_id, wallet_id, created_by, direction, item, amount, occurred_at)
  values (p_source_workspace_id, p_source_wallet_id, p_sender_id, 'out', 'Transfer ke ' || spouse_name, p_amount, p_occurred_at)
  returning id into outgoing_id;
  insert into public.personal_transfer_entries(workspace_id, wallet_id, created_by, direction, item, amount, occurred_at)
  values (p_destination_workspace_id, target_wallet.id, p_spouse_id, 'in', 'Transfer dari ' || sender_name, p_amount, p_occurred_at)
  returning id into incoming_id;
  insert into app_private.personal_transfer_operations(outgoing_entry_id, incoming_entry_id, destination_wallet_name)
  values (outgoing_id, incoming_id, target_wallet.name);
  return outgoing_id;
end;
$$;

revoke all on function app_private.telegram_spouse_personal(uuid, uuid),
  app_private.telegram_wallet_context(uuid, uuid), app_private.telegram_active_wallet_id(uuid, jsonb),
  app_private.refresh_telegram_first_name(bigint, text), app_private.telegram_display_first_name(uuid),
  app_private.telegram_name_aliases(uuid), app_private.normalize_transfer_wallet_name(text),
  app_private.insert_personal_transfer(uuid, uuid, uuid, uuid, uuid, text, text, text, bigint, timestamptz)
  from public, anon, authenticated, service_role;

create or replace view public.workspace_ledger_entries with (security_invoker = true) as
  select entry.id, entry.workspace_id, entry.created_by, entry.item, entry.amount, entry.type, entry.category,
    entry.occurred_at, entry.created_at, wallet.id as wallet_id, wallet.name as wallet_name,
    null::uuid as from_wallet_id, null::text as from_wallet_name,
    null::uuid as to_wallet_id, null::text as to_wallet_name
  from public.transactions as entry
  join public.wallets as wallet on wallet.id = entry.wallet_id and wallet.workspace_id = entry.workspace_id
  union all
  select transfer.id, transfer.workspace_id, transfer.created_by, coalesce(nullif(btrim(transfer.note), ''), 'Transfer'),
    transfer.amount, 'transfer', 'Transfer', transfer.occurred_at, transfer.created_at,
    source.id, source.name, source.id, source.name, destination.id, destination.name
  from public.wallet_transfers as transfer
  join public.wallets as source on source.id = transfer.from_wallet_id and source.workspace_id = transfer.workspace_id
  join public.wallets as destination on destination.id = transfer.to_wallet_id and destination.workspace_id = transfer.workspace_id
  union all
  select transfer.id, transfer.workspace_id, transfer.created_by, transfer.item,
    transfer.amount, 'transfer', 'Transfer', transfer.occurred_at, transfer.created_at, wallet.id, wallet.name,
    case when transfer.direction = 'out' then wallet.id end,
    case when transfer.direction = 'out' then wallet.name else 'Pribadi pasangan' end,
    case when transfer.direction = 'in' then wallet.id end,
    case when transfer.direction = 'in' then wallet.name else 'Pribadi pasangan' end
  from public.personal_transfer_entries as transfer
  join public.wallets as wallet on wallet.id = transfer.wallet_id and wallet.workspace_id = transfer.workspace_id;

create or replace function public.get_wallet_balance_snapshot(p_workspace_id uuid, p_before timestamptz)
returns table (
  wallet_id uuid, wallet_name text, wallet_type text, opening_balance text, balance text, archived boolean
)
language sql
stable
security invoker
set search_path = ''
as $$
  select wallet.id, wallet.name, wallet.type, coalesce(opening.amount, 0)::text,
    (coalesce(opening.amount, 0)::numeric + movements.net)::text,
    wallet.archived_at is not null
  from public.wallets as wallet
  left join lateral (
    select snapshot.amount
    from public.wallet_opening_balances as snapshot
    where snapshot.wallet_id = wallet.id and snapshot.workspace_id = wallet.workspace_id
      and (p_before is null or snapshot.effective_at < p_before)
    order by snapshot.effective_at desc, snapshot.id desc
    limit 1
  ) as opening on true
  cross join lateral (
    select coalesce(sum(movement.amount), 0) as net
    from (
      select case entry.type when 'income' then entry.amount else -entry.amount end as amount
      from public.transactions as entry
      where entry.wallet_id = wallet.id and entry.workspace_id = wallet.workspace_id
        and (p_before is null or entry.occurred_at < p_before)
      union all
      select transfer.amount from public.wallet_transfers as transfer
      where transfer.to_wallet_id = wallet.id and transfer.workspace_id = wallet.workspace_id
        and (p_before is null or transfer.occurred_at < p_before)
      union all
      select -transfer.amount from public.wallet_transfers as transfer
      where transfer.from_wallet_id = wallet.id and transfer.workspace_id = wallet.workspace_id
        and (p_before is null or transfer.occurred_at < p_before)
      union all
      select case personal.direction when 'in' then personal.amount else -personal.amount end
      from public.personal_transfer_entries as personal
      where personal.wallet_id = wallet.id and personal.workspace_id = wallet.workspace_id
        and (p_before is null or personal.occurred_at < p_before)
    ) as movement
  ) as movements
  where wallet.workspace_id = p_workspace_id and exists (
    select 1 from public.workspace_members as member
    where member.workspace_id = p_workspace_id and member.user_id = (select auth.uid())
  );
$$;

create or replace function public.apply_wallet_action(
  p_workspace_id uuid, p_operation_id uuid, p_action jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  action_name text := p_action->>'action';
  fingerprint text;
  receipt app_private.wallet_action_receipts%rowtype;
  target_wallet public.wallets%rowtype;
  target_wallet_id uuid;
  source_id uuid;
  destination_id uuid;
  wallet_name text;
  wallet_type text;
  amount_text text;
  result text;
begin
  perform 1 from public.workspace_members
  where workspace_id = p_workspace_id and user_id = account_id
  for key share;
  if not found then
    return 'forbidden';
  end if;

  if p_operation_id is null or jsonb_typeof(p_action) is distinct from 'object' then
    return 'invalid_input';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('wallet-operation:' || account_id::text || ':' || p_operation_id::text, 0));
  fingerprint := encode(sha256(convert_to(p_action::text, 'UTF8')), 'hex');
  select * into receipt from app_private.wallet_action_receipts
  where user_id = account_id and operation_id = p_operation_id;
  if found then
    if receipt.workspace_id is distinct from p_workspace_id or receipt.action_fingerprint <> fingerprint then
      return 'conflict';
    end if;
    return receipt.outcome;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || p_workspace_id::text, 0));

  begin
    if action_name in ('create', 'update') then
      wallet_name := btrim(p_action->>'name');
      wallet_type := p_action->>'type';
      if jsonb_typeof(p_action->'name') is distinct from 'string' or wallet_name !~ '[^[:space:]]'
        or wallet_type is null or wallet_type not in ('cash', 'bank', 'ewallet') then
        return 'invalid_input';
      end if;
    end if;

    if action_name in ('update', 'adjust', 'delete') then
      target_wallet_id := (p_action->>'wallet_id')::uuid;
      select * into target_wallet from public.wallets as wallet
      where wallet.id = target_wallet_id and wallet.workspace_id = p_workspace_id
      for update;
      if not found or (target_wallet.archived_at is not null and action_name <> 'delete') then
        return 'not_found';
      end if;
    end if;

    case action_name
      when 'create' then
        insert into public.wallets (workspace_id, name, type) values (p_workspace_id, wallet_name, wallet_type);
        result := 'created';
      when 'update' then
        update public.wallets set name = wallet_name, type = wallet_type where id = target_wallet_id;
        result := 'updated';
      when 'adjust' then
        amount_text := p_action->>'opening_balance';
        if jsonb_typeof(p_action->'opening_balance') is distinct from 'string'
          or length(amount_text) > 20 or amount_text !~ '^(0|-?[1-9][0-9]*)$' then
          return 'invalid_input';
        end if;
        insert into public.wallet_opening_balances (workspace_id, wallet_id, created_by, amount)
        values (p_workspace_id, target_wallet_id, account_id, amount_text::bigint);
        result := 'adjusted';
      when 'transfer' then
        source_id := (p_action->>'from_wallet_id')::uuid;
        destination_id := (p_action->>'to_wallet_id')::uuid;
        amount_text := p_action->>'amount';
        if source_id is null or destination_id is null or source_id = destination_id
          or jsonb_typeof(p_action->'amount') is distinct from 'string'
          or length(amount_text) > 19 or amount_text !~ '^[1-9][0-9]*$' then
          return 'invalid_input';
        end if;

        if (select count(*) from public.wallets
          where workspace_id = p_workspace_id and id in (source_id, destination_id) and archived_at is null) <> 2 then
          return 'not_found';
        end if;
        insert into public.wallet_transfers (workspace_id, from_wallet_id, to_wallet_id, created_by, amount)
        values (p_workspace_id, source_id, destination_id, account_id, amount_text::bigint);
        result := 'transferred';
      when 'delete' then
        if target_wallet.archived_at is not null
          or exists (select 1 from public.transactions as entry where entry.wallet_id = target_wallet_id)
          or exists (select 1 from public.wallet_opening_balances as opening where opening.wallet_id = target_wallet_id)
          or exists (select 1 from public.personal_transfer_entries as entry where entry.wallet_id = target_wallet_id)
          or exists (
            select 1 from public.wallet_transfers as transfer
            where transfer.from_wallet_id = target_wallet_id or transfer.to_wallet_id = target_wallet_id
          ) then
          update public.wallets set archived_at = coalesce(archived_at, clock_timestamp()) where id = target_wallet_id;
          result := 'archived';
        else
          delete from public.wallets where id = target_wallet_id;
          result := 'deleted';
        end if;
      else
        return 'invalid_input';
    end case;
  exception
    when invalid_text_representation or numeric_value_out_of_range or check_violation then
      return 'invalid_input';
  end;

  insert into app_private.wallet_action_receipts (user_id, operation_id, workspace_id, action_fingerprint, outcome)
  values (account_id, p_operation_id, p_workspace_id, fingerprint, result);
  return result;
end;
$$;

create or replace function public.get_dashboard_summary(p_workspace_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with selected_workspace as (
    select member.workspace_id, member.user_id
    from public.workspace_members as member
    where member.workspace_id = p_workspace_id and member.user_id = (select auth.uid())
  ), local_month as (
    select date_trunc('month', statement_timestamp() at time zone 'Asia/Jakarta') as start_at
  ), month_bounds as (
    select start_at at time zone 'Asia/Jakarta' as start_at,
      (start_at + interval '1 month') at time zone 'Asia/Jakarta' as end_at
    from local_month
  )
  select jsonb_build_object(
    'workspace_id', selected.workspace_id,
    'total_balance', balance_entries.total_balance,
    'wallet_balances', balance_entries.wallet_balances,
    'total_income', totals.income,
    'total_expense', totals.expense,
    'transactions', recent.transactions
  )
  from selected_workspace as selected
  cross join month_bounds as month
  cross join lateral (
    select coalesce(sum(wallet.balance::numeric), 0)::text as total_balance,
      coalesce(jsonb_agg(jsonb_build_object(
        'wallet_id', wallet.wallet_id, 'wallet_name', wallet.wallet_name, 'balance', wallet.balance
      ) order by wallet.wallet_name, wallet.wallet_id) filter (where not wallet.archived), '[]'::jsonb) as wallet_balances
    from public.get_wallet_balance_snapshot(selected.workspace_id, null) as wallet
  ) as balance_entries
  cross join lateral (
    select coalesce(sum(entry.amount) filter (
        where entry.type = 'income' and entry.occurred_at >= month.start_at and entry.occurred_at < month.end_at
      ), 0)::text as income,
      coalesce(sum(entry.amount) filter (
        where entry.type = 'expense' and entry.occurred_at >= month.start_at and entry.occurred_at < month.end_at
      ), 0)::text as expense
    from public.transactions as entry
    where entry.workspace_id = selected.workspace_id
  ) as totals
  cross join lateral (
    select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id', latest.id,
      'item', latest.item,
      'amount', latest.amount::text,
      'type', latest.type,
      'category', latest.category,
      'occurred_at', latest.occurred_at,
      'recorded_by', case when latest.created_by = selected.user_id then 'self' else 'partner' end,
      'wallet_id', latest.wallet_id,
      'wallet_name', latest.wallet_name,
      'cross_direction', case
        when latest.type = 'transfer' and latest.from_wallet_id is null then 'in'
        when latest.type = 'transfer' and latest.to_wallet_id is null then 'out'
      end,
      'from_wallet_id', latest.from_wallet_id, 'from_wallet_name', latest.from_wallet_name,
      'to_wallet_id', latest.to_wallet_id, 'to_wallet_name', latest.to_wallet_name
    )) order by latest.occurred_at desc, latest.created_at desc nulls last, latest.id), '[]'::jsonb) as transactions
    from (
      select entry.* from public.workspace_ledger_entries as entry
      where entry.workspace_id = selected.workspace_id
      order by entry.occurred_at desc, entry.created_at desc nulls last, entry.id
      limit 5
    ) as latest
  ) as recent;
$$;

create or replace function public.get_transaction_history(
  p_workspace_id uuid,
  p_month text,
  p_wallet_id uuid,
  p_category text,
  p_recorder text,
  p_search text,
  p_before_at timestamptz,
  p_before_id uuid,
  p_type text
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  with selected_workspace as (
    select member.workspace_id, member.user_id
    from public.workspace_members as member
    where member.workspace_id = p_workspace_id and member.user_id = (select auth.uid())
  ), requested_month as (
    select case
      when p_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and left(p_month, 4) <> '0000'
      then make_date(left(p_month, 4)::integer, right(p_month, 2)::integer, 1)::timestamp
    end as start_at
  ), month_bounds as (
    select start_at at time zone 'Asia/Jakarta' as start_at,
      (start_at + interval '1 month') at time zone 'Asia/Jakarta' as end_at
    from requested_month
  )
  select jsonb_build_object(
    'workspace_id', selected.workspace_id,
    'wallets', options.wallets,
    'transactions', history.transactions,
    'next_cursor', history.next_cursor
  )
  from selected_workspace as selected
  cross join month_bounds as month
  cross join lateral (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', wallet.id, 'name', wallet.name
    ) order by wallet.name, wallet.id), '[]'::jsonb) as wallets
    from public.wallets as wallet
    where wallet.workspace_id = selected.workspace_id
  ) as options
  cross join lateral (
    with matching as (
      select entry.*,
        case when entry.created_by = selected.user_id then 'self' else 'partner' end as recorded_by
      from public.workspace_ledger_entries as entry
      where entry.workspace_id = selected.workspace_id
        and (p_month is null or (entry.occurred_at >= month.start_at and entry.occurred_at < month.end_at))
        and (p_wallet_id is null or entry.wallet_id = p_wallet_id or entry.to_wallet_id = p_wallet_id)
        and (p_category is null or entry.category = p_category)
        and (p_type is null or entry.type = p_type)
        and (p_recorder is null or p_recorder =
          case when entry.created_by = selected.user_id then 'self' else 'partner' end)
        and (p_search is null
          or strpos(lower(entry.item), lower(p_search)) > 0
          or strpos(lower(entry.category), lower(p_search)) > 0
          or strpos(lower(entry.wallet_name), lower(p_search)) > 0
          or strpos(lower(entry.from_wallet_name), lower(p_search)) > 0
          or strpos(lower(entry.to_wallet_name), lower(p_search)) > 0
        )
        and (
          (p_before_at is null and p_before_id is null)
          or (p_before_at is not null and p_before_id is not null and (
            entry.occurred_at < p_before_at or (entry.occurred_at = p_before_at and entry.id > p_before_id)
          ))
        )
      order by entry.occurred_at desc, entry.id
      limit 26
    ), page as (
      select * from matching order by occurred_at desc, id limit 25
    )
    select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id', entry.id,
      'item', entry.item,
      'amount', entry.amount::text,
      'type', entry.type,
      'category', entry.category,
      'occurred_at', entry.occurred_at,
      'recorded_by', entry.recorded_by,
      'wallet_id', entry.wallet_id,
      'wallet_name', entry.wallet_name,
      'cross_direction', case
        when entry.type = 'transfer' and entry.from_wallet_id is null then 'in'
        when entry.type = 'transfer' and entry.to_wallet_id is null then 'out'
      end,
      'from_wallet_id', entry.from_wallet_id, 'from_wallet_name', entry.from_wallet_name,
      'to_wallet_id', entry.to_wallet_id, 'to_wallet_name', entry.to_wallet_name
    )) order by entry.occurred_at desc, entry.id), '[]'::jsonb) as transactions,
      case when (select count(*) from matching) > 25 then (
        select jsonb_build_object('occurred_at', last_entry.occurred_at, 'id', last_entry.id)
        from page as last_entry
        order by last_entry.occurred_at asc, last_entry.id desc
        limit 1
      ) end as next_cursor
    from page as entry
  ) as history;
$$;

create or replace function app_private.telegram_transaction_receipt(p_account_id uuid, p_transaction_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', entry.id, 'item', entry.item, 'amount', entry.amount::text, 'category', entry.category,
    'type', entry.type, 'occurred_at', entry.occurred_at,
    'workspace_id', workspace.id, 'workspace_name', workspace.name, 'workspace_type', workspace.type,
    'wallet_id', entry.wallet_id, 'wallet_name', entry.wallet_name,
    'from_wallet_id', entry.from_wallet_id, 'from_wallet_name', entry.from_wallet_name,
    'to_wallet_id', entry.to_wallet_id, 'to_wallet_name', coalesce(operation.destination_wallet_name, entry.to_wallet_name),
    'cross_direction', case
      when entry.type = 'transfer' and entry.from_wallet_id is null then 'in'
      when entry.type = 'transfer' and entry.to_wallet_id is null then 'out'
    end,
    'can_move', entry.type <> 'transfer' and exists (
      select 1 from public.workspace_members as other_member
      join public.workspaces as other_workspace on other_workspace.id = other_member.workspace_id
      where other_member.user_id = p_account_id and other_workspace.type <> workspace.type
        and (other_workspace.type = 'household' or other_workspace.owner_id = p_account_id)
    )
  ))
  from public.workspace_ledger_entries as entry
  join public.workspaces as workspace on workspace.id = entry.workspace_id
  join public.workspace_members as member on member.workspace_id = workspace.id and member.user_id = p_account_id
  left join app_private.personal_transfer_operations as operation
    on entry.type = 'transfer' and entry.to_wallet_id is null and operation.outgoing_entry_id = entry.id
  where entry.id = p_transaction_id and entry.created_by = p_account_id
    and (entry.type <> 'transfer' or (entry.from_wallet_id is not null and entry.to_wallet_id is not null)
      or (workspace.type = 'personal' and workspace.owner_id = p_account_id));
$$;

create or replace function public.delete_telegram_transaction(p_telegram_user_id bigint, p_transaction_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid;
  source_workspace_id uuid;
  entry_type text;
begin
  perform pg_advisory_xact_lock(hashtextextended('telegram-input:' || p_telegram_user_id::text, 0));
  select entry.workspace_id, link.user_id, entry.type into source_workspace_id, account_id, entry_type
  from app_private.telegram_links as link
  join public.workspace_ledger_entries as entry on entry.created_by = link.user_id
  join public.workspace_members as member on member.workspace_id = entry.workspace_id and member.user_id = link.user_id
  where link.telegram_user_id = p_telegram_user_id and entry.id = p_transaction_id
    and (entry.type <> 'transfer' or (entry.from_wallet_id is not null and entry.to_wallet_id is not null))
  for key share of member;
  if not found then
    return false;
  end if;

  if entry_type = 'transfer' then
    delete from public.wallet_transfers
    where id = p_transaction_id and workspace_id = source_workspace_id and created_by = account_id;
  else
    delete from public.transactions
    where id = p_transaction_id and workspace_id = source_workspace_id and created_by = account_id;
  end if;
  return found;
end;
$$;

create or replace function public.begin_telegram_input_in_workspace(
  p_telegram_user_id bigint,
  p_telegram_message_id bigint,
  p_reply_to_message_id bigint,
  p_workspace_type text,
  p_daily_limit integer,
  p_update_id bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery app_private.telegram_input_deliveries%rowtype;
  account_id uuid;
  input_workspace_id uuid;
  edit_workspace_id uuid;
  edit_prompt_id bigint;
  edit_target_id uuid;
  existing_draft jsonb;
  next_claim_token uuid;
  attempt_date date;
begin
  if p_telegram_user_id is null or p_telegram_user_id <= 0
    or p_telegram_message_id is null or p_telegram_message_id <= 0
    or p_daily_limit is null or p_daily_limit < 1 or p_update_id < 0 then
    return jsonb_build_object('status', 'not_found');
  end if;

  if p_update_id is not null then
    insert into app_private.telegram_extraction_updates (update_id) values (p_update_id)
    on conflict do nothing;
    if not found then
      return jsonb_build_object('status', 'duplicate');
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('telegram-input:' || p_telegram_user_id::text, 0));
  select * into delivery from app_private.telegram_input_deliveries
  where telegram_user_id = p_telegram_user_id and telegram_message_id = p_telegram_message_id;

  if delivery.completed_at is not null or exists (
    select 1 from app_private.telegram_link_deliveries
    where telegram_user_id = p_telegram_user_id and telegram_message_id = p_telegram_message_id
  ) then
    return jsonb_build_object('status', 'duplicate');
  end if;
  if delivery.lease_until > clock_timestamp() then
    return jsonb_build_object('status', 'busy');
  end if;

  select user_id into account_id from app_private.telegram_links
  where telegram_user_id = p_telegram_user_id;
  if account_id is null then
    perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
    return jsonb_build_object('status', 'unlinked');
  end if;

  if delivery.telegram_message_id is not null then
    if delivery.user_id is distinct from account_id or delivery.workspace_id is null then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'not_found');
    end if;
    input_workspace_id := delivery.workspace_id;
    edit_prompt_id := delivery.edit_prompt_message_id;
  else
    edit_prompt_id := p_reply_to_message_id;
  end if;

  if edit_prompt_id is not null then
    select entry.workspace_id, entry.id, jsonb_build_object(
      'item', entry.item,
      'amount', entry.amount::text,
      'type', entry.type,
      'category', entry.category,
      'wallet_type', wallet.type,
      'wallet_id', wallet.id
    ) into edit_workspace_id, edit_target_id, existing_draft
    from app_private.telegram_edit_prompts as prompt
    join public.transactions as entry on entry.id = prompt.transaction_id
    join public.wallets as wallet on wallet.id = entry.wallet_id
    where prompt.telegram_user_id = p_telegram_user_id and prompt.prompt_message_id = edit_prompt_id
      and prompt.spent_at is null and entry.created_by = account_id;

    if edit_workspace_id is null
      or (input_workspace_id is not null and input_workspace_id <> edit_workspace_id) then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'not_found');
    end if;
    input_workspace_id := edit_workspace_id;

    -- Ambil draf koreksi setelah klaim koreksi sebelumnya selesai atau kedaluwarsa.
    if exists (
      select 1 from app_private.telegram_input_deliveries as active_claim
      join app_private.telegram_edit_prompts as prompt
        on prompt.telegram_user_id = active_claim.telegram_user_id
        and prompt.prompt_message_id = active_claim.edit_prompt_message_id
      where active_claim.telegram_user_id = p_telegram_user_id
        and active_claim.telegram_message_id <> p_telegram_message_id
        and active_claim.completed_at is null and active_claim.lease_until > clock_timestamp()
        and prompt.transaction_id = edit_target_id
    ) then
      return jsonb_build_object('status', 'busy');
    end if;
  elsif input_workspace_id is null and p_workspace_type is not null then
    select workspace.id into input_workspace_id
    from public.workspace_members as member
    join public.workspaces as workspace on workspace.id = member.workspace_id
    where member.user_id = account_id and workspace.type = p_workspace_type
      and (workspace.type = 'household' or workspace.owner_id = account_id);

    if input_workspace_id is null then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'workspace_unavailable');
    end if;
  elsif input_workspace_id is null then
    select coalesce(
      (select workspace_id from app_private.active_workspaces where user_id = account_id),
      (select id from public.workspaces where owner_id = account_id and type = 'personal')
    ) into input_workspace_id;
  end if;

  if not exists (
    select 1 from public.workspace_members
    where workspace_id = input_workspace_id and user_id = account_id
  ) then
    perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
    return jsonb_build_object('status', 'not_found');
  end if;

  attempt_date := (clock_timestamp() at time zone 'Asia/Jakarta')::date;
  if not app_private.has_extraction_capacity(account_id, attempt_date, p_daily_limit) then
    perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
    return jsonb_build_object('status', 'rate_limited');
  end if;

  next_claim_token := gen_random_uuid();
  insert into app_private.telegram_input_deliveries (
    telegram_user_id, telegram_message_id, user_id, workspace_id, edit_prompt_message_id,
    claim_token, lease_until, extraction_update_id, extraction_date
  ) values (
    p_telegram_user_id, p_telegram_message_id, account_id, input_workspace_id, edit_prompt_id,
    next_claim_token, clock_timestamp() + interval '90 seconds', p_update_id, attempt_date
  )
  on conflict (telegram_user_id, telegram_message_id) do update set
    claim_token = excluded.claim_token, lease_until = excluded.lease_until,
    extraction_update_id = excluded.extraction_update_id, extraction_date = excluded.extraction_date;

  return jsonb_strip_nulls(jsonb_build_object(
    'status', 'ready', 'claim_token', next_claim_token, 'existing', existing_draft,
    'wallet_context', app_private.telegram_wallet_context(account_id, input_workspace_id)
  ));
end;
$$;

create or replace function public.get_telegram_quick_report(
  p_telegram_user_id bigint, p_workspace_type text, p_view text, p_month text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  account_id uuid;
  active_workspace_id uuid;
  selected_workspace_id uuid;
  selected_workspace_type text;
  result jsonb;
  local_date date;
  period_start timestamptz;
  period_end timestamptz;
  view_data jsonb;
begin
  if p_view is null or p_view not in ('balance', 'history', 'today', 'monthly')
    or (p_workspace_type is not null and p_workspace_type not in ('personal', 'household'))
    or (p_view = 'monthly' and (
      p_month is null or p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' or left(p_month, 4) = '0000'
    )) then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select link.user_id into account_id from app_private.telegram_links as link
  where link.telegram_user_id = p_telegram_user_id;
  if not found then
    return jsonb_build_object('status', 'unlinked');
  end if;

  if p_workspace_type is null then
    select coalesce(
      (select selection.workspace_id from app_private.active_workspaces as selection where selection.user_id = account_id),
      (select workspace.id from public.workspaces as workspace
        where workspace.owner_id = account_id and workspace.type = 'personal')
    ) into active_workspace_id;
  end if;

  select workspace.id, workspace.type into selected_workspace_id, selected_workspace_type
  from public.workspace_members as member
  join public.workspaces as workspace on workspace.id = member.workspace_id
  where member.user_id = account_id
    and (workspace.type = 'household' or workspace.owner_id = account_id)
    and case when p_workspace_type is null then workspace.id = active_workspace_id
      else workspace.type = p_workspace_type end;
  if not found then
    return jsonb_build_object('status', 'workspace_unavailable');
  end if;

  result := jsonb_build_object('status', 'ok', 'workspace_type', selected_workspace_type, 'has_household', exists (
    select 1 from public.workspace_members as member
    join public.workspaces as workspace on workspace.id = member.workspace_id
    where member.user_id = account_id and workspace.type = 'household'
  ));

  if p_view = 'balance' then
    with wallet_balances as (
      select wallet.id, wallet.name, wallet.type, wallet.archived_at,
        coalesce(opening.amount, 0)::numeric + movements.net as balance
      from public.wallets as wallet
      left join lateral (
        select snapshot.amount from public.wallet_opening_balances as snapshot
        where snapshot.wallet_id = wallet.id and snapshot.workspace_id = selected_workspace_id
        order by snapshot.effective_at desc, snapshot.id desc
        limit 1
      ) as opening on true
      cross join lateral (
        select coalesce(sum(movement.amount), 0) as net from (
          select case entry.type when 'income' then entry.amount else -entry.amount end as amount
          from public.transactions as entry
          where entry.wallet_id = wallet.id and entry.workspace_id = selected_workspace_id
          union all
          select transfer.amount from public.wallet_transfers as transfer
          where transfer.to_wallet_id = wallet.id and transfer.workspace_id = selected_workspace_id
          union all
          select -transfer.amount from public.wallet_transfers as transfer
          where transfer.from_wallet_id = wallet.id and transfer.workspace_id = selected_workspace_id
          union all
          select case personal.direction when 'in' then personal.amount else -personal.amount end
          from public.personal_transfer_entries as personal
          where personal.wallet_id = wallet.id and personal.workspace_id = selected_workspace_id
        ) as movement
      ) as movements
      where wallet.workspace_id = selected_workspace_id
    )
    select jsonb_build_object(
      'total_balance', coalesce(sum(wallet.balance), 0)::text,
      'wallets', coalesce(jsonb_agg(jsonb_build_object(
        'name', wallet.name, 'type', wallet.type, 'balance', wallet.balance::text
      ) order by wallet.name, wallet.id) filter (where wallet.archived_at is null), '[]'::jsonb)
    ) into view_data
    from wallet_balances as wallet;
    return result || view_data;
  end if;

  if p_view in ('history', 'today') then
    if p_view = 'today' then
      local_date := (statement_timestamp() at time zone 'Asia/Jakarta')::date;
      period_start := local_date::timestamp at time zone 'Asia/Jakarta';
      period_end := (local_date + 1)::timestamp at time zone 'Asia/Jakarta';
      select jsonb_build_object(
        'date', to_char(local_date, 'YYYY-MM-DD'),
        'transaction_count', count(*)::integer,
        'total_income', coalesce(sum(entry.amount) filter (where entry.type = 'income'), 0)::text,
        'total_expense', coalesce(sum(entry.amount) filter (where entry.type = 'expense'), 0)::text
      ) into view_data
      from public.workspace_ledger_entries as entry
      where entry.workspace_id = selected_workspace_id
        and entry.occurred_at >= period_start and entry.occurred_at < period_end;
      result := result || view_data;
    end if;

    select jsonb_build_object('transactions', coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'item', recent.item, 'amount', recent.amount::text, 'type', recent.type, 'occurred_at', recent.occurred_at,
      'wallet_name', recent.wallet_name,
      'cross_direction', case
        when recent.type = 'transfer' and recent.from_wallet_id is null then 'in'
        when recent.type = 'transfer' and recent.to_wallet_id is null then 'out'
      end,
      'from_wallet_name', recent.from_wallet_name, 'to_wallet_name', recent.to_wallet_name,
      'creator_name', case
        when selected_workspace_type <> 'household' then null
        when recent.created_by = account_id then 'Kamu'
        else app_private.telegram_display_first_name(creator.user_id)
      end
    )) order by recent.occurred_at desc, recent.created_at desc nulls last, recent.id), '[]'::jsonb)) into view_data
    from (
      select entry.* from public.workspace_ledger_entries as entry
      where entry.workspace_id = selected_workspace_id and (
        p_view = 'history' or (entry.occurred_at >= period_start and entry.occurred_at < period_end)
      )
      order by entry.occurred_at desc, entry.created_at desc nulls last, entry.id
      limit (case when p_view = 'history' then 5 end)
    ) as recent
    left join public.workspace_members as creator on selected_workspace_type = 'household'
      and creator.workspace_id = selected_workspace_id and creator.user_id = recent.created_by
      and creator.user_id <> account_id;
    return result || view_data;
  end if;

  local_date := make_date(left(p_month, 4)::integer, right(p_month, 2)::integer, 1);
  period_start := local_date::timestamp at time zone 'Asia/Jakarta';
  period_end := (local_date + interval '1 month') at time zone 'Asia/Jakarta';

  with scoped_entries as (
    select entry.type, entry.amount, entry.category, entry.created_by
    from public.transactions as entry
    where entry.workspace_id = selected_workspace_id
      and entry.occurred_at >= period_start and entry.occurred_at < period_end
  ), totals as (
    select coalesce(sum(entry.amount) filter (where entry.type = 'income'), 0) as income,
      coalesce(sum(entry.amount) filter (where entry.type = 'expense'), 0) as expense
    from scoped_entries as entry
  ), top_expenses as (
    select entry.category, sum(entry.amount) as total
    from scoped_entries as entry
    where entry.type = 'expense'
    group by entry.category
    order by total desc, entry.category
    limit 3
  ), income_categories as (
    select entry.category, sum(entry.amount) as total
    from scoped_entries as entry
    where entry.type = 'income'
    group by entry.category
    order by total desc, entry.category
    limit 3
  )
  select jsonb_build_object(
    'month', p_month,
    'total_income', totals.income::text,
    'total_expense', totals.expense::text,
    'net_cash_flow', (totals.income - totals.expense)::text,
    'savings_ratio_percent', trim_scale(round(
      (totals.income - totals.expense) * 100.000000000000000000000000000000000000 / nullif(totals.income, 0), 2
    ))::text,
    'top_expenses', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'category', category.category, 'total', category.total::text,
        'percent', trim_scale(round(
          category.total * 100.000000000000000000000000000000000000 / nullif(totals.expense, 0), 2
        ))::text
      ) order by category.total desc, category.category), '[]'::jsonb)
      from top_expenses as category
    ),
    'budgets', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'category', ranked.category, 'spent', ranked.spent::text,
        'monthly_limit', ranked.monthly_limit::text, 'percent', trim_scale(ranked.percent)::text
      ) order by ranked.percent desc, ranked.category), '[]'::jsonb)
      from (
        select budget.*, div(budget.spent * 10000, budget.monthly_limit) * 0.01 as percent
        from app_private.budget_month_spend(selected_workspace_id, local_date) as budget
        order by percent desc, budget.category limit 5
      ) as ranked
    ),
    'income_categories', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'category', category.category, 'total', category.total::text,
        'percent', trim_scale(round(
          category.total * 100.000000000000000000000000000000000000 / nullif(totals.income, 0), 2
        ))::text
      ) order by category.total desc, category.category), '[]'::jsonb)
      from income_categories as category
    )
  ) || case when selected_workspace_type = 'household' then jsonb_build_object('members', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'name', case when member.user_id = account_id then 'Kamu'
        else app_private.telegram_display_first_name(member.user_id) end,
      'total_income', member_totals.income::text,
      'total_expense', member_totals.expense::text
    ) order by (member.user_id = account_id) desc, member.user_id), '[]'::jsonb)
    from public.workspace_members as member
    cross join lateral (
      select coalesce(sum(entry.amount) filter (where entry.type = 'income'), 0) as income,
        coalesce(sum(entry.amount) filter (where entry.type = 'expense'), 0) as expense
      from scoped_entries as entry
      where entry.created_by = member.user_id
    ) as member_totals
    where member.workspace_id = selected_workspace_id
  )) else '{}'::jsonb end into view_data
  from totals;

  return result || view_data;
end;
$$;

create or replace function public.finish_telegram_input(
  p_telegram_user_id bigint,
  p_telegram_message_id bigint,
  p_claim_token uuid,
  p_transactions jsonb,
  p_raw_input text,
  p_occurred_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery app_private.telegram_input_deliveries%rowtype;
  target_id uuid;
  target_wallet_id uuid;
  draft jsonb;
  draft_wallet_id uuid;
  draft_occurred_at timestamptz;
  saved_entry_id uuid;
  from_wallet_id uuid;
  to_wallet_id uuid;
  personal_pair record;
  locked_memberships integer;
  wallet_workspace_id uuid;
  cross_transfer boolean;
  saved_transactions jsonb := '[]'::jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('telegram-input:' || p_telegram_user_id::text, 0));
  select * into delivery from app_private.telegram_input_deliveries
  where telegram_user_id = p_telegram_user_id and telegram_message_id = p_telegram_message_id;

  if not found or delivery.completed_at is not null or p_claim_token is null
    or delivery.claim_token is distinct from p_claim_token or delivery.lease_until <= clock_timestamp() then
    return jsonb_build_object('status', 'obsolete', 'transactions', saved_transactions);
  end if;

  perform 1 from public.workspace_members as member
  join app_private.telegram_links as link on link.user_id = member.user_id
  where member.workspace_id = delivery.workspace_id and member.user_id = delivery.user_id
    and link.telegram_user_id = p_telegram_user_id
  for key share of member;
  if not found then
    perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
    return jsonb_build_object('status', 'not_found', 'transactions', saved_transactions);
  end if;

  if delivery.extraction_date is not null then
    perform app_private.lock_extraction_day(delivery.user_id, delivery.extraction_date);
    if delivery.lease_until <= clock_timestamp() then
      return jsonb_build_object('status', 'obsolete', 'transactions', saved_transactions);
    end if;
  end if;

  if jsonb_typeof(p_transactions) is distinct from 'array' then
    raise exception 'Rincian transaksi tidak valid.' using errcode = '22023';
  end if;

  if delivery.edit_prompt_message_id is not null then
    select entry.id, entry.wallet_id into target_id, target_wallet_id
    from app_private.telegram_edit_prompts as prompt
    join public.transactions as entry on entry.id = prompt.transaction_id
    where prompt.telegram_user_id = p_telegram_user_id
      and prompt.prompt_message_id = delivery.edit_prompt_message_id and prompt.spent_at is null
      and entry.workspace_id = delivery.workspace_id and entry.created_by = delivery.user_id
    for update of entry;
    if not found then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'not_found', 'transactions', saved_transactions);
    end if;
    if jsonb_array_length(p_transactions) > 1 then
      raise exception 'Koreksi harus memuat satu transaksi.' using errcode = '22023';
    end if;
  end if;

  if jsonb_array_length(p_transactions) = 0 then
    perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
    return jsonb_build_object('status', 'empty', 'transactions', saved_transactions);
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_transactions) as drafts(value)
    where drafts.value->>'type' = 'transfer' and drafts.value->'target_spouse' = 'true'::jsonb
  ) then
    select * into personal_pair
    from app_private.telegram_spouse_personal(delivery.user_id, delivery.workspace_id);
    if target_id is not null then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'invalid_transfer', 'transactions', saved_transactions);
    end if;
    if not found then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'partner_unavailable', 'transactions', saved_transactions);
    end if;

    -- Opposite-direction transfers take the same pair and wallet locks. Memberships remain stable through both writes.
    perform pg_advisory_xact_lock(hashtextextended('personal-transfer:' || personal_pair.household_id::text, 0));
    perform 1 from public.workspace_members as member
    where (member.workspace_id = personal_pair.household_id
        and member.user_id in (delivery.user_id, personal_pair.spouse_id))
      or (member.workspace_id = delivery.workspace_id and member.user_id = delivery.user_id)
      or (member.workspace_id = personal_pair.spouse_workspace_id and member.user_id = personal_pair.spouse_id)
    order by member.workspace_id, member.user_id
    for key share;
    get diagnostics locked_memberships = row_count;
    if locked_memberships <> 4 or not exists (
      select 1 from app_private.telegram_spouse_personal(delivery.user_id, delivery.workspace_id) as pair
      where pair.household_id = personal_pair.household_id and pair.spouse_id = personal_pair.spouse_id
        and pair.spouse_workspace_id = personal_pair.spouse_workspace_id
    ) then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'partner_unavailable', 'transactions', saved_transactions);
    end if;

    for wallet_workspace_id in
      select room_id from unnest(array[delivery.workspace_id, personal_pair.spouse_workspace_id]) as rooms(room_id)
      order by room_id
    loop
      perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || wallet_workspace_id::text, 0));
    end loop;
  end if;

  begin
    for draft in select value from jsonb_array_elements(p_transactions) loop
      if jsonb_typeof(draft->'amount') is distinct from 'string'
        or draft->>'amount' !~ '^[1-9][0-9]*$'
        or jsonb_typeof(draft->'item') is distinct from 'string' then
        raise exception 'Nominal atau nama transaksi tidak valid.' using errcode = '22023';
      end if;

      draft_occurred_at := app_private.parse_telegram_transaction_date(draft->'occurred_at');

      if draft->>'type' = 'transfer' then
        cross_transfer := coalesce(draft->'target_spouse' = 'true'::jsonb, false);
        if target_id is not null
          or (draft ? 'target_spouse' and jsonb_typeof(draft->'target_spouse') <> 'boolean')
          or (draft ? 'to_wallet_name' and (not cross_transfer or jsonb_typeof(draft->'to_wallet_name') <> 'string')) then
          raise exception 'Dompet transfer tidak valid.' using errcode = 'DT001';
        end if;

        perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || delivery.workspace_id::text, 0));
        if draft ? 'from_wallet_id' then
          from_wallet_id := app_private.telegram_active_wallet_id(delivery.workspace_id, draft->'from_wallet_id');
          if from_wallet_id is null then
            raise exception 'Dompet asal tidak valid.' using errcode = 'DT002';
          end if;
        else
          from_wallet_id := app_private.find_active_transfer_wallet(delivery.workspace_id, draft->>'from_wallet');
        end if;

        draft_occurred_at := coalesce(draft_occurred_at, p_occurred_at);
        if draft_occurred_at is null or not isfinite(draft_occurred_at) then
          raise exception 'Tanggal transaksi tidak valid.' using errcode = '22023';
        end if;

        if cross_transfer then
          if draft ? 'to_wallet_id' or from_wallet_id is null then
            raise exception 'Dompet transfer tidak valid.' using errcode = 'DT001';
          end if;
          saved_entry_id := app_private.insert_personal_transfer(
            delivery.workspace_id, delivery.user_id, from_wallet_id,
            personal_pair.spouse_workspace_id, personal_pair.spouse_id,
            draft->>'to_wallet', draft->>'to_wallet_name', draft->>'sender_name',
            (draft->>'amount')::bigint, draft_occurred_at
          );
        else
          if draft ? 'to_wallet_id' then
            to_wallet_id := app_private.telegram_active_wallet_id(delivery.workspace_id, draft->'to_wallet_id');
            if to_wallet_id is null then
              raise exception 'Dompet tujuan tidak valid.' using errcode = 'DT002';
            end if;
          else
            to_wallet_id := app_private.find_active_transfer_wallet(delivery.workspace_id, draft->>'to_wallet');
          end if;
          saved_entry_id := app_private.insert_scoped_wallet_transfer(
            delivery.user_id, delivery.workspace_id, from_wallet_id, to_wallet_id,
            (draft->>'amount')::bigint, draft_occurred_at, draft->>'item'
          );
        end if;
        if saved_entry_id is null then
          raise exception 'Dompet transfer tidak valid.' using errcode = 'DT001';
        end if;
      else
        if draft ? 'wallet_id' then
          perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || delivery.workspace_id::text, 0));
          draft_wallet_id := app_private.telegram_active_wallet_id(delivery.workspace_id, draft->'wallet_id');
          if draft_wallet_id is null then
            raise exception 'Dompet transaksi tidak valid.' using errcode = 'DT002';
          end if;
        else
          draft_wallet_id := app_private.resolve_transaction_wallet(
            delivery.workspace_id, draft->>'wallet_type', target_wallet_id
          );
          if draft_wallet_id is null then
            raise exception 'Dompet transaksi tidak tersedia.' using errcode = '22023';
          end if;
        end if;

        if target_id is null then
          draft_occurred_at := coalesce(draft_occurred_at, p_occurred_at);
          if draft_occurred_at is null or not isfinite(draft_occurred_at) then
            raise exception 'Tanggal transaksi tidak valid.' using errcode = '22023';
          end if;

          insert into public.transactions (workspace_id, wallet_id, created_by, item, amount, type, category, occurred_at, raw_input)
          values (
            delivery.workspace_id, draft_wallet_id, delivery.user_id, btrim(draft->>'item'),
            (draft->>'amount')::bigint, draft->>'type', draft->>'category', draft_occurred_at, p_raw_input
          )
          returning id into saved_entry_id;
        else
          update public.transactions set wallet_id = draft_wallet_id, item = btrim(draft->>'item'),
            amount = (draft->>'amount')::bigint, type = draft->>'type', category = draft->>'category',
            occurred_at = coalesce(draft_occurred_at, occurred_at), raw_input = p_raw_input
          where id = target_id returning id into saved_entry_id;
        end if;
      end if;

      saved_transactions := saved_transactions || jsonb_build_array(
        app_private.telegram_transaction_receipt(delivery.user_id, saved_entry_id)
      );
    end loop;
  exception
    when sqlstate 'DT001' then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'invalid_transfer', 'transactions', '[]'::jsonb);
    when sqlstate 'DT002' then
      perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
      return jsonb_build_object('status', 'invalid_wallet', 'transactions', '[]'::jsonb);
  end;

  if target_id is not null then
    update app_private.telegram_edit_prompts set spent_at = clock_timestamp()
    where telegram_user_id = p_telegram_user_id and prompt_message_id = delivery.edit_prompt_message_id;
  end if;

  if delivery.extraction_date is not null then
    perform app_private.record_extraction_success(delivery.user_id, delivery.extraction_date);
  end if;
  perform app_private.complete_telegram_input(p_telegram_user_id, p_telegram_message_id);
  return jsonb_build_object(
    'status', case when target_id is null then 'saved' else 'edited' end, 'transactions', saved_transactions
  );
end;
$$;

create or replace function public.redeem_telegram_link(
  p_token_hash text, p_telegram_user_id bigint, p_telegram_message_id bigint, p_first_name text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  outcome text;
begin
  outcome := public.redeem_telegram_link(p_token_hash, p_telegram_user_id, p_telegram_message_id);
  if outcome = 'linked' then
    perform app_private.refresh_telegram_first_name(p_telegram_user_id, p_first_name);
  end if;
  return outcome;
end;
$$;

create or replace function public.begin_telegram_input_in_workspace(
  p_telegram_user_id bigint, p_telegram_message_id bigint, p_reply_to_message_id bigint,
  p_workspace_type text, p_daily_limit integer, p_update_id bigint, p_first_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  outcome jsonb;
  refreshed_context jsonb;
begin
  outcome := public.begin_telegram_input_in_workspace(
    p_telegram_user_id, p_telegram_message_id, p_reply_to_message_id,
    p_workspace_type, p_daily_limit, p_update_id
  );
  if outcome->>'status' = 'ready' and p_first_name is not null then
    perform app_private.refresh_telegram_first_name(p_telegram_user_id, p_first_name);
    select app_private.telegram_wallet_context(delivery.user_id, delivery.workspace_id) into refreshed_context
    from app_private.telegram_input_deliveries as delivery
    join app_private.telegram_links as link on link.telegram_user_id = delivery.telegram_user_id
      and link.user_id = delivery.user_id
    where delivery.telegram_user_id = p_telegram_user_id and delivery.telegram_message_id = p_telegram_message_id;
    if refreshed_context is not null then
      outcome := jsonb_set(outcome, '{wallet_context}', refreshed_context);
    end if;
  end if;
  return outcome;
end;
$$;

revoke all on function public.redeem_telegram_link(text, bigint, bigint, text),
  public.begin_telegram_input_in_workspace(bigint, bigint, bigint, text, integer, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function public.redeem_telegram_link(text, bigint, bigint, text),
  public.begin_telegram_input_in_workspace(bigint, bigint, bigint, text, integer, bigint, text) to service_role;
