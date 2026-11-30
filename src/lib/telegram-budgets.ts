import "server-only";

import { formatRupiah } from "@/lib/format";
import { createAdminClient } from "@/lib/supabase/admin";
import { TelegramCallError, telegramRpcError } from "@/lib/telegram-diagnostics";
import { isTelegramReportMonth } from "@/lib/telegram-report-date";
import { EXPENSE_CATEGORIES, type Rupiah } from "@/types/database";

const positive = /^[1-9][0-9]*$/;

function readWarning(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const category = EXPENSE_CATEGORIES.find((option) => option === row.category);
  const { spent, monthly_limit: limit, level } = row;
  if (!category || !isTelegramReportMonth(row.month) ||
    typeof spent !== "string" || !positive.test(spent) ||
    typeof limit !== "string" || !positive.test(limit) ||
    (level !== "warning" && level !== "exceeded")) return null;
  return { category, spent: spent as Rupiah, limit: limit as Rupiah, level };
}

export async function getTelegramBudgetWarnings(userId: number, transactionIds: string[]) {
  if (!transactionIds.length) return [];
  const { data, error } = await createAdminClient().rpc("get_telegram_budget_warnings", {
    p_telegram_user_id: userId,
    p_transaction_ids: transactionIds,
  });
  if (error) throw telegramRpcError("get_telegram_budget_warnings", error);
  if (!Array.isArray(data) || data.length > transactionIds.length) {
    throw new TelegramCallError("Respons peringatan anggaran tidak valid.", "TELEGRAM_BUDGET_RESPONSE_INVALID");
  }
  return data.map((value: unknown) => {
    const warning = readWarning(value);
    if (!warning) throw new TelegramCallError("Respons peringatan anggaran tidak valid.", "TELEGRAM_BUDGET_RESPONSE_INVALID");
    const ratio = BigInt(warning.spent) * 100n / BigInt(warning.limit);
    const percent = new Intl.NumberFormat("id-ID").format(ratio) + "%";
    const amounts = `${formatRupiah(warning.spent).replace(/\s/g, "")} / ${formatRupiah(warning.limit).replace(/\s/g, "")}`;
    return warning.level === "exceeded"
      ? `🚨 Anggaran ${warning.category} melebihi batas (${percent} · ${amounts}).`
      : `⚠️ Anggaran ${warning.category} sudah terpakai ${percent} (${amounts}).`;
  });
}
