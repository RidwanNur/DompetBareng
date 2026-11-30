alter table public.wallet_transfers
  add column if not exists note text,
  add column if not exists created_at timestamptz;
alter table public.wallet_transfers alter column created_at set default clock_timestamp();

create index if not exists wallet_transfers_by_workspace_recorded_date
  on public.wallet_transfers (workspace_id, occurred_at desc, created_at desc nulls last, id);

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
  join public.wallets as destination on destination.id = transfer.to_wallet_id and destination.workspace_id = transfer.workspace_id;

revoke all on public.workspace_ledger_entries from public, anon, authenticated, service_role;
grant select on public.workspace_ledger_entries to authenticated;

create table if not exists app_private.wallet_transfer_inputs (
  user_id uuid not null references auth.users(id) on delete cascade,
  input_id uuid not null,
  workspace_id uuid references public.workspaces(id) on delete set null,
  request_fingerprint text not null,
  transfer_id uuid not null,
  primary key (user_id, input_id)
);

alter table app_private.wallet_transfer_inputs enable row level security;
revoke all on app_private.wallet_transfer_inputs from public, anon, authenticated, service_role;

create index if not exists wallet_transfer_inputs_by_workspace
  on app_private.wallet_transfer_inputs (workspace_id) where workspace_id is not null;

create or replace function app_private.insert_scoped_wallet_transfer(
  p_user_id uuid, p_workspace_id uuid, p_from_wallet_id uuid, p_to_wallet_id uuid,
  p_amount bigint, p_occurred_at timestamptz, p_note text
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  matched_wallets integer;
  inserted_id uuid;
begin
  if p_from_wallet_id is null or p_to_wallet_id is null or p_from_wallet_id = p_to_wallet_id then
    return null;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || p_workspace_id::text, 0));
  perform 1 from public.wallets as wallet
  where wallet.workspace_id = p_workspace_id and wallet.archived_at is null
    and wallet.id in (p_from_wallet_id, p_to_wallet_id)
  order by wallet.id
  for key share;
  get diagnostics matched_wallets = row_count;
  if matched_wallets <> 2 then
    return null;
  end if;

  insert into public.wallet_transfers (
    workspace_id, from_wallet_id, to_wallet_id, created_by, amount, occurred_at, note
  ) values (
    p_workspace_id, p_from_wallet_id, p_to_wallet_id, p_user_id, p_amount, p_occurred_at, nullif(btrim(p_note), '')
  ) returning id into inserted_id;
  return inserted_id;
end;
$$;

create or replace function app_private.find_active_transfer_wallet(p_workspace_id uuid, p_wallet_type text)
returns uuid
language sql
stable
set search_path = ''
as $$
  select wallet.id from public.wallets as wallet
  where wallet.workspace_id = p_workspace_id and wallet.archived_at is null and wallet.type = p_wallet_type
  order by (wallet.name = case p_wallet_type
    when 'cash' then 'Tunai' when 'bank' then 'Bank' when 'ewallet' then 'E-Wallet' end) desc, wallet.name, wallet.id
  limit 1;
$$;

create or replace function public.save_pwa_transfer(
  p_workspace_id uuid, p_input_id uuid, p_from_wallet_id uuid, p_to_wallet_id uuid,
  p_amount text, p_occurred_at timestamptz, p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  previous app_private.wallet_transfer_inputs%rowtype;
  fingerprint text;
  saved_transfer_id uuid;
begin
  perform 1 from public.workspace_members
  where user_id = account_id and workspace_id = p_workspace_id
  for key share;
  if not found then
    return jsonb_build_object('status', 'forbidden');
  end if;

  if p_input_id is null or p_amount is null or length(p_amount) > 19 or p_amount !~ '^[1-9][0-9]*$'
    or p_occurred_at is null or not isfinite(p_occurred_at) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('pwa-transfer:' || account_id::text || ':' || p_input_id::text, 0));
  fingerprint := encode(sha256(convert_to(jsonb_build_object(
    'source', p_from_wallet_id, 'target', p_to_wallet_id, 'amount', p_amount,
    'time', extract(epoch from p_occurred_at), 'note', nullif(btrim(p_note), '')
  )::text, 'UTF8')), 'hex');

  select * into previous from app_private.wallet_transfer_inputs
  where user_id = account_id and input_id = p_input_id;
  if found then
    if previous.workspace_id is distinct from p_workspace_id or previous.request_fingerprint <> fingerprint then
      return jsonb_build_object('status', 'conflict');
    end if;
    return jsonb_build_object('status', 'duplicate', 'transfer_id', previous.transfer_id);
  end if;

  begin
    saved_transfer_id := app_private.insert_scoped_wallet_transfer(
      account_id, p_workspace_id, p_from_wallet_id, p_to_wallet_id,
      p_amount::bigint, p_occurred_at, p_note
    );
  exception
    when numeric_value_out_of_range then
      return jsonb_build_object('status', 'invalid_input');
  end;
  if saved_transfer_id is null then
    return jsonb_build_object('status', 'invalid_wallet');
  end if;

  insert into app_private.wallet_transfer_inputs (user_id, input_id, workspace_id, request_fingerprint, transfer_id)
  values (account_id, p_input_id, p_workspace_id, fingerprint, saved_transfer_id);
  return jsonb_build_object('status', 'saved', 'transfer_id', saved_transfer_id);
end;
$$;

create or replace function public.delete_history_transfer(p_workspace_id uuid, p_transfer_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
begin
  perform 1 from public.workspace_members where user_id = account_id and workspace_id = p_workspace_id
  for key share;
  if not found then
    return 'not_found';
  end if;

  delete from public.wallet_transfers
  where id = p_transfer_id and workspace_id = p_workspace_id and created_by = account_id;
  if found then
    return 'deleted';
  end if;
  return 'not_found';
end;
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

revoke all on function app_private.insert_scoped_wallet_transfer(uuid, uuid, uuid, uuid, bigint, timestamptz, text),
  app_private.find_active_transfer_wallet(uuid, text), public.save_pwa_transfer(uuid, uuid, uuid, uuid, text, timestamptz, text),
  public.delete_history_transfer(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.save_pwa_transfer(uuid, uuid, uuid, uuid, text, timestamptz, text),
  public.delete_history_transfer(uuid, uuid) to authenticated;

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
      'wallet_name', latest.wallet_name,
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
    'to_wallet_id', entry.to_wallet_id, 'to_wallet_name', entry.to_wallet_name,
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
  where entry.id = p_transaction_id and entry.created_by = p_account_id;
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

  begin
    for draft in select value from jsonb_array_elements(p_transactions) loop
      if jsonb_typeof(draft->'amount') is distinct from 'string'
        or draft->>'amount' !~ '^[1-9][0-9]*$'
        or jsonb_typeof(draft->'item') is distinct from 'string' then
        raise exception 'Nominal atau nama transaksi tidak valid.' using errcode = '22023';
      end if;

      draft_occurred_at := app_private.parse_telegram_transaction_date(draft->'occurred_at');

      if draft->>'type' = 'transfer' then
        if target_id is not null or draft->>'from_wallet' is null or draft->>'to_wallet' is null
          or draft->>'from_wallet' = draft->>'to_wallet' then
          raise exception 'Dompet transfer tidak valid.' using errcode = 'DT001';
        end if;

        perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || delivery.workspace_id::text, 0));
        from_wallet_id := app_private.find_active_transfer_wallet(delivery.workspace_id, draft->>'from_wallet');
        to_wallet_id := app_private.find_active_transfer_wallet(delivery.workspace_id, draft->>'to_wallet');
        draft_occurred_at := coalesce(draft_occurred_at, p_occurred_at);
        if draft_occurred_at is null or not isfinite(draft_occurred_at) then
          raise exception 'Tanggal transaksi tidak valid.' using errcode = '22023';
        end if;

        saved_entry_id := app_private.insert_scoped_wallet_transfer(
          delivery.user_id, delivery.workspace_id, from_wallet_id, to_wallet_id,
          (draft->>'amount')::bigint, draft_occurred_at, draft->>'item'
        );
        if saved_entry_id is null then
          raise exception 'Dompet transfer tidak valid.' using errcode = 'DT001';
        end if;
      else
        draft_wallet_id := app_private.resolve_transaction_wallet(
          delivery.workspace_id, draft->>'wallet_type', target_wallet_id
        );
        if draft_wallet_id is null then
          raise exception 'Dompet transaksi tidak tersedia.' using errcode = '22023';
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
      'from_wallet_name', recent.from_wallet_name, 'to_wallet_name', recent.to_wallet_name,
      'creator_name', case
        when selected_workspace_type <> 'household' then null
        when recent.created_by = account_id then 'Kamu'
        else app_private.telegram_first_name(profile.raw_user_meta_data)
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
      and creator.user_id <> account_id
    left join auth.users as profile on profile.id = creator.user_id;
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
        else app_private.telegram_first_name(profile.raw_user_meta_data) end,
      'total_income', member_totals.income::text,
      'total_expense', member_totals.expense::text
    ) order by (member.user_id = account_id) desc, member.user_id), '[]'::jsonb)
    from public.workspace_members as member
    left join auth.users as profile on profile.id = member.user_id and member.user_id <> account_id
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
