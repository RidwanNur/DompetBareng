create table if not exists public.category_budgets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  category text not null check (category in (
    'Makan & Minum', 'Belanja Harian', 'Transportasi', 'Tagihan & Utilitas',
    'Rumah Tangga', 'Kesehatan', 'Hiburan & Gaya Hidup', 'Pendidikan', 'Sosial & Hadiah', 'Lainnya'
  )),
  monthly_limit bigint not null check (monthly_limit > 0),
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (workspace_id, category)
);

create table if not exists public.transaction_templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120 and name ~ '[^[:space:]]'),
  type text not null,
  amount bigint not null check (amount > 0),
  category text not null,
  wallet_id uuid,
  description text check (char_length(description) <= 400),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  foreign key (wallet_id, workspace_id) references public.wallets(id, workspace_id) on delete set null (wallet_id),
  check (
    (type = 'income' and category in (
      'Gaji', 'Bonus & Tunjangan', 'Usaha / Sampingan', 'Hadiah / Transfer Masuk', 'Lainnya'
    )) or (type = 'expense' and category in (
      'Makan & Minum', 'Belanja Harian', 'Transportasi', 'Tagihan & Utilitas',
      'Rumah Tangga', 'Kesehatan', 'Hiburan & Gaya Hidup', 'Pendidikan', 'Sosial & Hadiah', 'Lainnya'
    ))
  )
);

create index if not exists transaction_templates_by_workspace on public.transaction_templates(workspace_id);
create index if not exists transaction_templates_by_wallet on public.transaction_templates(wallet_id) where wallet_id is not null;
create index if not exists transactions_budget_expense_by_workspace_date
  on public.transactions(workspace_id, occurred_at, category) include (amount) where type = 'expense';

alter table public.category_budgets enable row level security;
alter table public.transaction_templates enable row level security;
revoke all on public.category_budgets, public.transaction_templates from public, anon, authenticated, service_role;
grant select on public.category_budgets, public.transaction_templates to authenticated;

drop policy if exists category_budgets_workspace_member on public.category_budgets;
create policy category_budgets_workspace_member on public.category_budgets for all to authenticated
  using (exists (
    select 1 from public.workspace_members as member
    where member.workspace_id = category_budgets.workspace_id and member.user_id = (select auth.uid())
  ));

drop policy if exists transaction_templates_workspace_member on public.transaction_templates;
create policy transaction_templates_workspace_member on public.transaction_templates for all to authenticated
  using (exists (
    select 1 from public.workspace_members as member
    where member.workspace_id = transaction_templates.workspace_id and member.user_id = (select auth.uid())
  ));

create or replace function public.get_workspace_presets(p_workspace_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'workspace_id', member.workspace_id,
    'budgets', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', budget.id, 'category', budget.category, 'monthly_limit', budget.monthly_limit::text
    ) order by budget.category), '[]'::jsonb)
    from public.category_budgets as budget where budget.workspace_id = member.workspace_id),
    'templates', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', template.id, 'name', template.name, 'type', template.type, 'amount', template.amount::text,
      'category', template.category, 'wallet_id', template.wallet_id, 'description', template.description
    ) order by lower(template.name), template.id), '[]'::jsonb)
    from public.transaction_templates as template where template.workspace_id = member.workspace_id)
  ) from public.workspace_members as member
  where member.workspace_id = p_workspace_id and member.user_id = (select auth.uid());
$$;

create or replace function app_private.lock_preset_member(p_workspace_id uuid, p_account_id uuid)
returns boolean
language sql
set search_path = ''
as $$
  select exists (
    select 1 from public.workspace_members as member
    where member.workspace_id = p_workspace_id and member.user_id = p_account_id
    for key share
  );
$$;

create or replace function public.save_category_budget(p_workspace_id uuid, p_category text, p_monthly_limit text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
begin
  if not app_private.lock_preset_member(p_workspace_id, account_id) then return 'forbidden'; end if;
  if p_category is null or p_monthly_limit is null or p_monthly_limit !~ '^[1-9][0-9]{0,18}$' then
    return 'invalid_input';
  end if;
  insert into public.category_budgets(workspace_id, category, monthly_limit, updated_by)
  values (p_workspace_id, p_category, p_monthly_limit::bigint, account_id)
  on conflict(workspace_id, category) do update set
    monthly_limit = excluded.monthly_limit, updated_by = excluded.updated_by, updated_at = clock_timestamp();
  return 'saved';
exception
  when check_violation or numeric_value_out_of_range then return 'invalid_input';
end;
$$;

create or replace function public.delete_category_budget(p_workspace_id uuid, p_category text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not app_private.lock_preset_member(p_workspace_id, auth.uid()) then return 'forbidden'; end if;
  delete from public.category_budgets where workspace_id = p_workspace_id and category = p_category;
  return case when found then 'deleted' else 'not_found' end;
end;
$$;

create or replace function public.save_transaction_template(
  p_workspace_id uuid, p_template_id uuid, p_name text, p_type text, p_amount text, p_category text,
  p_wallet_id uuid, p_description text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
begin
  if not app_private.lock_preset_member(p_workspace_id, account_id) then return 'forbidden'; end if;
  if p_name is null or p_type is null or p_category is null or p_amount is null or p_amount !~ '^[1-9][0-9]{0,18}$' then
    return 'invalid_input';
  end if;
  if p_wallet_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || p_workspace_id::text, 0));
    perform 1 from public.wallets as wallet
    where wallet.id = p_wallet_id and wallet.workspace_id = p_workspace_id and wallet.archived_at is null
    for key share;
    if not found then return 'invalid_wallet'; end if;
  end if;
  if p_template_id is null then
    insert into public.transaction_templates(workspace_id, name, type, amount, category, wallet_id, description, created_by)
    values (p_workspace_id, btrim(p_name), p_type, p_amount::bigint, p_category, p_wallet_id, nullif(btrim(p_description), ''), account_id);
  else
    update public.transaction_templates as template
    set name = btrim(p_name), type = p_type, amount = p_amount::bigint, category = p_category,
      wallet_id = p_wallet_id, description = nullif(btrim(p_description), ''), updated_at = clock_timestamp()
    where template.id = p_template_id and template.workspace_id = p_workspace_id;
    if not found then return 'not_found'; end if;
  end if;
  return 'saved';
exception
  when check_violation or numeric_value_out_of_range then return 'invalid_input';
end;
$$;

create or replace function public.delete_transaction_template(p_workspace_id uuid, p_template_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not app_private.lock_preset_member(p_workspace_id, auth.uid()) then return 'forbidden'; end if;
  delete from public.transaction_templates where workspace_id = p_workspace_id and id = p_template_id;
  return case when found then 'deleted' else 'not_found' end;
end;
$$;

create or replace function app_private.budget_month_spend(p_workspace_id uuid, p_first_day date)
returns table(category text, monthly_limit bigint, spent numeric)
language sql
stable
set search_path = ''
as $$
  select budget.category, budget.monthly_limit, coalesce(spending.spent, 0)
  from public.category_budgets as budget
  left join (
    select entry.category, sum(entry.amount) as spent
    from public.transactions as entry
    where entry.workspace_id = p_workspace_id and entry.type = 'expense'
      and entry.occurred_at >= (p_first_day::timestamp at time zone 'Asia/Jakarta')
      and entry.occurred_at < ((p_first_day + interval '1 month') at time zone 'Asia/Jakarta')
    group by entry.category
  ) as spending on spending.category = budget.category
  where budget.workspace_id = p_workspace_id;
$$;

create or replace function public.get_telegram_budget_warnings(p_telegram_user_id bigint, p_transaction_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with targets as (
    select distinct entry.workspace_id, date_trunc('month', entry.occurred_at at time zone 'Asia/Jakarta')::date as first_day,
      entry.category
    from app_private.telegram_links as link
    join public.transactions as entry on entry.created_by = link.user_id
    join public.workspace_members as member on member.user_id = link.user_id and member.workspace_id = entry.workspace_id
    where link.telegram_user_id = p_telegram_user_id and entry.type = 'expense' and entry.id = any(p_transaction_ids)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'category', budget.category, 'month', to_char(target.first_day, 'YYYY-MM'),
    'spent', budget.spent::text, 'monthly_limit', budget.monthly_limit::text,
    'percent', div(budget.spent * 100, budget.monthly_limit)::text,
    'level', case when budget.spent >= budget.monthly_limit then 'exceeded' else 'warning' end
  ) order by target.first_day, target.category, target.workspace_id), '[]'::jsonb)
  from targets as target
  join lateral app_private.budget_month_spend(target.workspace_id, target.first_day) as budget
    on budget.category = target.category
  where budget.spent * 5 >= budget.monthly_limit::numeric * 4;
$$;

create table if not exists app_private.telegram_template_uses (
  telegram_user_id bigint not null check (telegram_user_id > 0),
  operation_id text not null check (char_length(operation_id) between 1 and 128),
  user_id uuid not null references auth.users(id) on delete cascade,
  template_id uuid not null,
  primary key (telegram_user_id, operation_id)
);

alter table app_private.telegram_template_uses enable row level security;
revoke all on app_private.telegram_template_uses from public, anon, authenticated, service_role;

create or replace function app_private.preset_active_workspace(p_account_id uuid)
returns uuid
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select selection.workspace_id from app_private.active_workspaces as selection where selection.user_id = p_account_id),
    (select workspace.id from public.workspaces as workspace
      where workspace.owner_id = p_account_id and workspace.type = 'personal')
  );
$$;

create or replace function public.list_telegram_templates(p_telegram_user_id bigint, p_workspace_type text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  account_id uuid;
  active_id uuid;
  active_type text;
begin
  select link.user_id into account_id from app_private.telegram_links as link where link.telegram_user_id = p_telegram_user_id;
  if not found then return jsonb_build_object('status', 'unlinked'); end if;

  select workspace.id, workspace.type into active_id, active_type
  from public.workspaces as workspace
  join public.workspace_members as member on member.workspace_id = workspace.id and member.user_id = account_id
  where workspace.id = app_private.preset_active_workspace(account_id)
    and (p_workspace_type is null or workspace.type = p_workspace_type);
  if not found then return jsonb_build_object('status', 'workspace_unavailable'); end if;

  return jsonb_build_object('status', 'ok', 'workspace_id', active_id, 'workspace_type', active_type, 'templates', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', template.id, 'name', template.name, 'type', template.type, 'amount', template.amount::text
    ) order by lower(template.name), template.id), '[]'::jsonb)
    from public.transaction_templates as template where template.workspace_id = active_id
  ));
end;
$$;

create or replace function public.use_telegram_template(p_telegram_user_id bigint, p_template_id uuid, p_operation_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid;
  active_id uuid;
  locked_active_id uuid;
  previous app_private.telegram_template_uses%rowtype;
  preset public.transaction_templates%rowtype;
  target_wallet_id uuid;
  saved_id uuid;
begin
  if p_telegram_user_id is null or p_telegram_user_id <= 0 or p_template_id is null or p_operation_id is null
    or char_length(p_operation_id) > 128 or btrim(p_operation_id) = '' then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select link.user_id into account_id from app_private.telegram_links as link
  where link.telegram_user_id = p_telegram_user_id for share;
  if not found then return jsonb_build_object('status', 'unlinked'); end if;

  perform pg_advisory_xact_lock(hashtextextended('telegram-template:' || p_telegram_user_id::text || ':' || p_operation_id, 0));
  select * into previous from app_private.telegram_template_uses as receipt
  where receipt.telegram_user_id = p_telegram_user_id and receipt.operation_id = p_operation_id;
  if found then
    return jsonb_build_object('status', case when previous.user_id = account_id and previous.template_id = p_template_id
      then 'duplicate' else 'conflict' end);
  end if;

  active_id := app_private.preset_active_workspace(account_id);
  if not app_private.lock_preset_member(active_id, account_id) then
    return jsonb_build_object('status', 'workspace_unavailable');
  end if;

  insert into app_private.active_workspaces(user_id, workspace_id) values (account_id, active_id)
  on conflict (user_id) do nothing;
  select selection.workspace_id into locked_active_id from app_private.active_workspaces as selection
  where selection.user_id = account_id for share;
  if locked_active_id is distinct from active_id then
    return jsonb_build_object('status', 'workspace_unavailable');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || active_id::text, 0));
  select * into preset from public.transaction_templates as template
  where template.id = p_template_id and template.workspace_id = active_id for share;
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  select wallet.id into target_wallet_id from public.wallets as wallet
  where wallet.workspace_id = active_id and wallet.archived_at is null
  order by (wallet.id = preset.wallet_id) desc nulls last,
    (wallet.type = 'cash' and wallet.name = 'Tunai') desc, (wallet.type = 'cash') desc, wallet.name, wallet.id
  limit 1 for key share;
  if target_wallet_id is null then return jsonb_build_object('status', 'invalid_wallet'); end if;

  insert into public.transactions(workspace_id, wallet_id, created_by, item, amount, type, category, occurred_at, raw_input)
  values (active_id, target_wallet_id, account_id, preset.name, preset.amount, preset.type, preset.category,
    statement_timestamp(), preset.description) returning id into saved_id;

  insert into app_private.telegram_template_uses(telegram_user_id, operation_id, user_id, template_id)
  values (p_telegram_user_id, p_operation_id, account_id, p_template_id);
  return jsonb_build_object('status', 'saved', 'transaction', app_private.telegram_transaction_receipt(account_id, saved_id));
end;
$$;

revoke all on function app_private.lock_preset_member(uuid, uuid), app_private.budget_month_spend(uuid, date),
  app_private.preset_active_workspace(uuid), public.get_workspace_presets(uuid), public.save_category_budget(uuid, text, text),
  public.delete_category_budget(uuid, text), public.save_transaction_template(uuid, uuid, text, text, text, text, uuid, text),
  public.delete_transaction_template(uuid, uuid), public.get_telegram_budget_warnings(bigint, uuid[]),
  public.list_telegram_templates(bigint, text), public.use_telegram_template(bigint, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.get_workspace_presets(uuid), public.save_category_budget(uuid, text, text),
  public.delete_category_budget(uuid, text), public.save_transaction_template(uuid, uuid, text, text, text, text, uuid, text),
  public.delete_transaction_template(uuid, uuid) to authenticated;
grant execute on function public.get_telegram_budget_warnings(bigint, uuid[]), public.list_telegram_templates(bigint, text),
  public.use_telegram_template(bigint, uuid, text) to service_role;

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

create or replace function public.save_pwa_transactions(
  p_workspace_id uuid,
  p_input_id uuid,
  p_transactions jsonb,
  p_raw_input text,
  p_extraction_claim_token uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  receipt app_private.pwa_transaction_inputs%rowtype;
  reservation app_private.pwa_extraction_claims%rowtype;
  draft jsonb;
  draft_wallet_id uuid;
  draft_occurred_at timestamptz;
  saved_count integer;
begin
  perform 1 from public.workspace_members
  where user_id = account_id and workspace_id = p_workspace_id
  for key share;
  if not found then
    return jsonb_build_object('status', 'forbidden', 'count', 0);
  end if;

  if p_input_id is null then
    raise exception 'Identitas input transaksi tidak valid.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('pwa-input:' || account_id::text || ':' || p_input_id::text, 0));

  select * into receipt from app_private.pwa_transaction_inputs
  where user_id = account_id and input_id = p_input_id;
  if found then
    if receipt.workspace_id is distinct from p_workspace_id then
      return jsonb_build_object('status', 'conflict', 'count', 0);
    end if;
    return jsonb_build_object('status', 'duplicate', 'count', receipt.transaction_count);
  end if;

  select * into reservation from app_private.pwa_extraction_claims
  where user_id = account_id and input_id = p_input_id;
  if found and reservation.workspace_id is distinct from p_workspace_id then
    return jsonb_build_object('status', 'conflict', 'count', 0);
  end if;
  if p_extraction_claim_token is not null then
    if reservation.claim_token is distinct from p_extraction_claim_token then
      return jsonb_build_object('status', 'conflict', 'count', 0);
    end if;
    perform app_private.lock_extraction_day(account_id, reservation.extraction_date);
    if reservation.lease_until <= clock_timestamp() then
      return jsonb_build_object('status', 'conflict', 'count', 0);
    end if;
  end if;

  if jsonb_typeof(p_transactions) is distinct from 'array' then
    raise exception 'Rincian transaksi tidak valid.' using errcode = '22023';
  end if;
  saved_count := jsonb_array_length(p_transactions);
  if saved_count = 0 then
    raise exception 'Rincian transaksi belum tersedia.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('workspace-wallets:' || p_workspace_id::text, 0));
  begin
    for draft in select value from jsonb_array_elements(p_transactions) loop
      if jsonb_typeof(draft->'amount') is distinct from 'string'
        or draft->>'amount' !~ '^[1-9][0-9]*$'
        or jsonb_typeof(draft->'item') is distinct from 'string' then
        raise exception 'Nominal atau nama transaksi tidak valid.' using errcode = '22023';
      end if;

      draft_occurred_at := statement_timestamp();
      if p_extraction_claim_token is null and draft ? 'occurred_at' then
        if jsonb_typeof(draft->'occurred_at') is distinct from 'string'
          or length(draft->>'occurred_at') <> 10 then
          raise exception 'Tanggal transaksi tidak valid.' using errcode = '22023';
        end if;
        draft_occurred_at := app_private.parse_telegram_transaction_date(draft->'occurred_at');
        if (draft_occurred_at at time zone 'Asia/Jakarta')::date = (statement_timestamp() at time zone 'Asia/Jakarta')::date then
          draft_occurred_at := statement_timestamp();
        end if;
      end if;

      if draft->>'wallet_id' is not null then
        select wallet.id into draft_wallet_id from public.wallets as wallet
        where wallet.id = (draft->>'wallet_id')::uuid and wallet.workspace_id = p_workspace_id
          and wallet.archived_at is null and wallet.type = draft->>'wallet_type'
        for key share;
        if draft_wallet_id is null then
          raise exception 'Dompet transaksi tidak tersedia.' using errcode = 'DW001';
        end if;
      else
        draft_wallet_id := app_private.resolve_transaction_wallet(
          p_workspace_id, draft->>'wallet_type', null
        );
        if draft_wallet_id is null then
          raise exception 'Dompet transaksi tidak tersedia.' using errcode = '22023';
        end if;
      end if;

      insert into public.transactions (
        workspace_id, wallet_id, created_by, item, amount, type, category, occurred_at, raw_input
      ) values (
        p_workspace_id, draft_wallet_id, account_id, btrim(draft->>'item'), (draft->>'amount')::bigint,
        draft->>'type', draft->>'category', draft_occurred_at, p_raw_input
      );
    end loop;
  exception
    when sqlstate 'DW001' or invalid_text_representation then
      return jsonb_build_object('status', 'invalid_wallet', 'count', 0);
  end;

  insert into app_private.pwa_transaction_inputs (user_id, input_id, workspace_id, transaction_count)
  values (account_id, p_input_id, p_workspace_id, saved_count);

  if p_extraction_claim_token is not null then
    perform app_private.record_extraction_success(account_id, reservation.extraction_date);
    update app_private.pwa_extraction_claims set claim_token = null, extraction_date = null, lease_until = null
    where user_id = account_id and input_id = p_input_id;
  end if;

  return jsonb_build_object('status', 'saved', 'count', saved_count);
end;
$$;
