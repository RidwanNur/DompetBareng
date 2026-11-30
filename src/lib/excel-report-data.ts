import "server-only";

import { isHistoryMonth } from "@/lib/history-filters";
import type { createClient } from "@/lib/supabase/server";
import { isTransactionDate } from "@/lib/transaction-date";
import { isUuid } from "@/lib/workspaces";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  type ExpenseCategory,
  type IncomeCategory,
  type Rupiah,
  type WalletBalance,
  type WorkspaceType,
} from "@/types/database";

type MonthlyTotals = {
  month: string;
  total_income: Rupiah;
  total_expense: Rupiah;
  net_cash_flow: Rupiah;
  total_transfer: Rupiah;
};

export type ExcelTransaction = {
  id: string;
  date: string;
  type: "income" | "expense" | "transfer";
  category: IncomeCategory | ExpenseCategory | "Transfer";
  item: string;
  wallet_name: string;
  amount: Rupiah;
  creator_name?: string;
};

export type MonthlyExcelData = MonthlyTotals & {
  workspace_id: string;
  workspace_name: string;
  workspace_type: WorkspaceType;
  previous_month: MonthlyTotals | null;
  budgets: { category: ExpenseCategory; monthly_limit: Rupiah }[];
  wallet_balances: (WalletBalance & { archived: boolean })[];
  analysis_narrative: string | null;
  members?: { name: string }[];
  transactions: ExcelTransaction[];
};

type ExportTarget = { p_workspace_id: string; p_month: string };
type ReportClient = Pick<Awaited<ReturnType<typeof createClient>>, "rpc">;

export class ExcelExportError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export const excelExportUnavailable = "Laporan Excel belum bisa disiapkan. Coba lagi.";

export function readExcelExportTarget(workspaceId: unknown, month: unknown): ExportTarget {
  if (!isUuid(workspaceId)) throw new ExcelExportError(400, "Ruang laporan tidak valid.");
  if (!isHistoryMonth(month)) throw new ExcelExportError(400, "Bulan laporan tidak valid. Gunakan format YYYY-MM.");
  return { p_workspace_id: workspaceId.toLowerCase(), p_month: month };
}

function invalidResponse(): never {
  throw new ExcelExportError(503, excelExportUnavailable);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalidResponse();
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) return invalidResponse();
  return value;
}

function label(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return invalidResponse();
  return value;
}

function money(value: unknown, kind: "nonnegative" | "signed" | "positive" = "nonnegative"): Rupiah {
  if (typeof value !== "string" || value !== value.trim() || !/^(?:0|-?[1-9]\d*)$/.test(value) ||
      (kind !== "signed" && value.startsWith("-")) || (kind === "positive" && value === "0")) return invalidResponse();
  return value as Rupiah;
}

function readTotals(data: Record<string, unknown>): MonthlyTotals {
  if (!isHistoryMonth(data.month)) return invalidResponse();
  return {
    month: data.month,
    total_income: money(data.total_income),
    total_expense: money(data.total_expense),
    net_cash_flow: money(data.net_cash_flow, "signed"),
    total_transfer: money(data.total_transfer),
  };
}

function readTransaction(value: unknown, month: string, names?: ReadonlySet<string>): ExcelTransaction {
  const data = record(value);
  const { id, date, type, creator_name } = data;
  if (!isUuid(id) || !isTransactionDate(date) || !date.startsWith(month + "-") ||
      (type !== "income" && type !== "expense" && type !== "transfer")) return invalidResponse();

  const choices = type === "income" ? INCOME_CATEGORIES : type === "expense" ? EXPENSE_CATEGORIES : ["Transfer"] as const;
  const category = choices.find((name) => name === data.category);
  if (!category || (names && (typeof creator_name !== "string" || !names.has(creator_name)))) return invalidResponse();

  return {
    id, date, type, category,
    item: label(data.item), wallet_name: label(data.wallet_name), amount: money(data.amount, "positive"),
    ...(names && typeof creator_name === "string" && { creator_name }),
  };
}

export async function getMonthlyExcelData(supabase: ReportClient, target: ExportTarget): Promise<MonthlyExcelData> {
  const { data: result, error } = await supabase.rpc("get_monthly_export_data", target);
  if (error) return invalidResponse();
  if (result === null) throw new ExcelExportError(403, "Anda tidak tergabung dalam ruang ini.");

  const data = record(result);
  const { workspace_id, workspace_type, analysis_narrative } = data;
  if (workspace_id !== target.p_workspace_id || data.month !== target.p_month ||
      (workspace_type !== "personal" && workspace_type !== "household") ||
      (analysis_narrative !== null && typeof analysis_narrative !== "string")) return invalidResponse();

  const members = workspace_type === "household" ? list(data.members).map((entry) => ({ name: label(record(entry).name) })) : undefined;
  const names = members && new Set(members.map(({ name }) => name));
  return {
    ...readTotals(data), workspace_id, workspace_type,
    workspace_name: label(data.workspace_name),
    previous_month: data.previous_month === null ? null : readTotals(record(data.previous_month)),
    budgets: list(data.budgets).map((entry) => {
      const budget = record(entry);
      const category = EXPENSE_CATEGORIES.find((name) => name === budget.category);
      if (!category) return invalidResponse();
      return { category, monthly_limit: money(budget.monthly_limit, "positive") };
    }),
    wallet_balances: list(data.wallet_balances).map((entry) => {
      const wallet = record(entry);
      const { wallet_id, archived } = wallet;
      if (!isUuid(wallet_id) || typeof archived !== "boolean") return invalidResponse();
      return { wallet_id, wallet_name: label(wallet.wallet_name), balance: money(wallet.balance, "signed"), archived };
    }),
    analysis_narrative,
    ...(members && { members }),
    transactions: list(data.transactions).map((entry) => readTransaction(entry, target.p_month, names)),
  };
}
