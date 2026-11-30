create or replace function public.get_monthly_export_data(p_workspace_id uuid, p_month text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  workspace_name text;
  workspace_type text;
  local_start date;
  previous_start date;
  period_start timestamptz;
  period_end timestamptz;
  previous_period_start timestamptz;
  snapshot jsonb;
begin
  if p_month is null or p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' or left(p_month, 4) = '0000' then
    return null;
  end if;

  select workspace.name, workspace.type into workspace_name, workspace_type
  from public.workspaces as workspace
  join public.workspace_members as member on member.workspace_id = workspace.id
  where workspace.id = p_workspace_id and member.user_id = account_id
    and (workspace.type = 'household' or workspace.owner_id = account_id);
  if not found then
    return null;
  end if;

  local_start := make_date(left(p_month, 4)::integer, right(p_month, 2)::integer, 1);
  period_start := local_start::timestamp at time zone 'Asia/Jakarta';
  period_end := (local_start + interval '1 month') at time zone 'Asia/Jakarta';
  if local_start > date '0001-01-01' then
    previous_start := (local_start - interval '1 month')::date;
    previous_period_start := previous_start::timestamp at time zone 'Asia/Jakarta';
  end if;

  with month_entries as (
    select entry.* from public.workspace_ledger_entries as entry
    where entry.workspace_id = p_workspace_id
      and entry.occurred_at >= period_start and entry.occurred_at < period_end
  ), totals as (
    select coalesce(sum(entry.amount) filter (where entry.type = 'income'), 0) as income,
      coalesce(sum(entry.amount) filter (where entry.type = 'expense'), 0) as expense,
      coalesce(sum(entry.amount) filter (where entry.type = 'transfer'), 0) as transfer
    from month_entries as entry
  ), previous_totals as (
    select count(*) as entries,
      coalesce(sum(entry.amount) filter (where entry.type = 'income'), 0) as income,
      coalesce(sum(entry.amount) filter (where entry.type = 'expense'), 0) as expense,
      coalesce(sum(entry.amount) filter (where entry.type = 'transfer'), 0) as transfer
    from public.workspace_ledger_entries as entry
    where entry.workspace_id = p_workspace_id and previous_period_start is not null
      and entry.occurred_at >= previous_period_start and entry.occurred_at < period_start
  ), member_names as (
    select member.user_id, coalesce(nullif(app_private.telegram_first_name(profile.raw_user_meta_data), 'Pasangan'), 'Anggota') as name
    from public.workspace_members as member
    left join auth.users as profile on profile.id = member.user_id
    where workspace_type = 'household' and member.workspace_id = p_workspace_id
  ), member_labels as (
    select member.user_id,
      case when count(*) over (partition by lower(member.name)) = 1 then member.name
        else member.name || ' (' || row_number() over (partition by lower(member.name) order by member.user_id) || ')'
      end as name
    from member_names as member
  ), creator_labels as (
    select member.user_id, member.name from member_labels as member
    union all
    select null::uuid, 'Pencatat lama'
    where workspace_type = 'household' and exists (
      select 1 from month_entries as entry
      where not exists (select 1 from member_labels as member where member.user_id = entry.created_by)
    )
  )
  select jsonb_build_object(
    'workspace_id', p_workspace_id,
    'workspace_name', workspace_name,
    'workspace_type', workspace_type,
    'month', p_month,
    'total_income', totals.income::text,
    'total_expense', totals.expense::text,
    'net_cash_flow', (totals.income - totals.expense)::text,
    'total_transfer', totals.transfer::text,
    'previous_month', case when previous_totals.entries > 0 then jsonb_build_object(
      'month', to_char(previous_start, 'YYYY-MM'),
      'total_income', previous_totals.income::text,
      'total_expense', previous_totals.expense::text,
      'net_cash_flow', (previous_totals.income - previous_totals.expense)::text,
      'total_transfer', previous_totals.transfer::text
    ) end,
    'budgets', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'category', budget.category, 'monthly_limit', budget.monthly_limit::text
      ) order by budget.category), '[]'::jsonb)
      from public.category_budgets as budget where budget.workspace_id = p_workspace_id
    ),
    'wallet_balances', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'wallet_id', wallet.wallet_id, 'wallet_name', wallet.wallet_name, 'balance', wallet.balance, 'archived', wallet.archived
      ) order by wallet.archived, wallet.wallet_name, wallet.wallet_id), '[]'::jsonb)
      from public.get_wallet_balance_snapshot(p_workspace_id, null) as wallet
    ),
    'analysis_narrative', (
      select cache.summary_text from public.ai_health_cache as cache
      where cache.workspace_id = p_workspace_id and cache.month = p_month
    ),
    'transactions', (
      select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', entry.id,
        'date', to_char((entry.occurred_at at time zone 'Asia/Jakarta')::date, 'YYYY-MM-DD'),
        'type', entry.type,
        'category', entry.category,
        'item', entry.item,
        'wallet_name', case when entry.type = 'transfer'
          then entry.from_wallet_name || ' → ' || entry.to_wallet_name else entry.wallet_name end,
        'amount', entry.amount::text,
        'creator_name', case when workspace_type = 'household' then coalesce(member.name, 'Pencatat lama') end
      )) order by (entry.occurred_at at time zone 'Asia/Jakarta')::date, entry.created_at asc nulls last, entry.id),
        '[]'::jsonb)
      from month_entries as entry
      left join member_labels as member on member.user_id = entry.created_by
    )
  ) || case when workspace_type = 'household' then jsonb_build_object('members', (
    select coalesce(jsonb_agg(jsonb_build_object('name', member.name)
      order by (member.user_id is null), lower(member.name), member.user_id), '[]'::jsonb)
    from creator_labels as member
  )) else '{}'::jsonb end into snapshot
  from totals cross join previous_totals;

  return snapshot;
end;
$$;

revoke all on function public.get_monthly_export_data(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.get_monthly_export_data(uuid, text) to authenticated;
