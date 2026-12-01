import "server-only";

import { createClient } from "@/lib/supabase/server";
import { isUuid } from "@/lib/workspaces";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  type DashboardSummary,
  type DashboardTransaction,
  type Rupiah,
} from "@/types/database";

const unreadableSummary = "Data beranda tidak dapat dibaca.";
const latestTransactionLimit = 5;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRupiah(value: unknown): value is Rupiah {
  return typeof value === "string" && value === value.trim() && /^(?:0|-?[1-9][0-9]*)$/.test(value);
}

function isNonnegativeRupiah(value: unknown): value is Rupiah {
  return isRupiah(value) && !value.startsWith("-");
}

function validCategory<T extends string>(value: unknown, categories: readonly T[]): value is T {
  return categories.some((category) => category === value);
}

export function readLedgerEntry(value: unknown): DashboardTransaction {
  if (!isObject(value)) throw new Error(unreadableSummary);

  const { id, item, amount, type, category, occurred_at, recorded_by, wallet_name } = value;
  if (
    !isUuid(id) ||
    typeof item !== "string" ||
    !item.trim() ||
    !isNonnegativeRupiah(amount) ||
    amount === "0" ||
    typeof occurred_at !== "string" ||
    occurred_at !== occurred_at.trim() ||
    !timestampPattern.test(occurred_at) ||
    !Number.isFinite(Date.parse(occurred_at)) ||
    (recorded_by !== "self" && recorded_by !== "partner")
  ) {
    throw new Error(unreadableSummary);
  }

  const entry = { id, item, amount, occurred_at, recorded_by } as const;
  if (type === "transfer" && category === "Transfer") {
    const { from_wallet_id, to_wallet_id, from_wallet_name, to_wallet_name, cross_direction } = value;
    if (typeof from_wallet_name !== "string" || !from_wallet_name.trim() ||
        typeof to_wallet_name !== "string" || !to_wallet_name.trim()) throw new Error(unreadableSummary);

    const transfer = { ...entry, type, category, from_wallet_name, to_wallet_name } as const;
    if (cross_direction === "out" && isUuid(from_wallet_id) && to_wallet_id == null) {
      return { ...transfer, cross_direction, from_wallet_id, to_wallet_id: null };
    }
    if (cross_direction === "in" && from_wallet_id == null && isUuid(to_wallet_id)) {
      return { ...transfer, cross_direction, from_wallet_id: null, to_wallet_id };
    }
    if (cross_direction == null && isUuid(from_wallet_id) && isUuid(to_wallet_id) && from_wallet_id !== to_wallet_id) {
      return { ...transfer, from_wallet_id, to_wallet_id };
    }
    throw new Error(unreadableSummary);
  }
  if (typeof wallet_name !== "string" || !wallet_name.trim()) throw new Error(unreadableSummary);
  const transaction = { ...entry, wallet_name };
  if (type === "income" && validCategory(category, INCOME_CATEGORIES)) {
    return { ...transaction, type, category };
  }
  if (type === "expense" && validCategory(category, EXPENSE_CATEGORIES)) {
    return { ...transaction, type, category };
  }
  throw new Error(unreadableSummary);
}

function readSummary(value: unknown, workspaceId: string): DashboardSummary {
  if (!isObject(value)) throw new Error(unreadableSummary);

  const { workspace_id, total_balance, total_income, total_expense, transactions, wallet_balances = [] } = value;
  if (
    workspace_id !== workspaceId ||
    !isRupiah(total_balance) ||
    !isNonnegativeRupiah(total_income) ||
    !isNonnegativeRupiah(total_expense) ||
    !Array.isArray(transactions) || !Array.isArray(wallet_balances) ||
    transactions.length > latestTransactionLimit
  ) {
    throw new Error(unreadableSummary);
  }

  const recent = transactions.map(readLedgerEntry);
  const balances = wallet_balances.map((wallet: unknown) => {
    if (!isObject(wallet) || !isUuid(wallet.wallet_id) || typeof wallet.wallet_name !== "string" ||
        !wallet.wallet_name.trim() || !isRupiah(wallet.balance)) throw new Error(unreadableSummary);
    return { wallet_id: wallet.wallet_id, wallet_name: wallet.wallet_name, balance: wallet.balance };
  });
  const idSet = new Set<string>();
  let mostRecentAt = Infinity;
  for (const transaction of recent) {
    const id = transaction.id.toLowerCase();
    const occurredAt = Date.parse(transaction.occurred_at);
    if (idSet.has(id) || occurredAt > mostRecentAt) {
      throw new Error(unreadableSummary);
    }
    idSet.add(id);
    mostRecentAt = occurredAt;
  }

  return {
    workspace_id,
    total_balance,
    total_income,
    total_expense,
    wallet_balances: balances,
    transactions: recent,
  };
}

export async function getDashboardSummary(workspaceId: string): Promise<DashboardSummary> {
  if (!isUuid(workspaceId)) throw new Error(unreadableSummary);

  const normalizedId = workspaceId.toLowerCase();
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_dashboard_summary", { p_workspace_id: normalizedId });
  if (error) throw new Error(unreadableSummary);

  return readSummary(data, normalizedId);
}
