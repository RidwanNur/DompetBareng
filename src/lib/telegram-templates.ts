import "server-only";

import { formatRupiah } from "@/lib/format";
import { createAdminClient } from "@/lib/supabase/admin";
import { TelegramCallError, telegramRpcError } from "@/lib/telegram-diagnostics";
import { isTelegramTransactionReceipt, type TransactionReceipt } from "@/lib/telegram-transactions";
import { isUuid } from "@/lib/workspaces";
import type { Rupiah, WorkspaceType } from "@/types/database";

type Template = { id: string; name: string; type: "income" | "expense"; amount: Rupiah };
type ListResult =
  | { status: "ok"; workspaceType: WorkspaceType; templates: Template[] }
  | { status: "unlinked" | "workspace_unavailable" };
type UseResult =
  | { status: "saved"; transaction: TransactionReceipt }
  | { status: "duplicate" | "unlinked" | "workspace_unavailable" | "not_found" | "invalid_wallet" | "invalid_input" | "conflict" };

function invalidResult() {
  return new TelegramCallError("Respons template Telegram tidak valid.", "TELEGRAM_TEMPLATE_RESPONSE_INVALID");
}

function readTemplate(value: unknown): Template {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidResult();
  const { id, name, type, amount } = value as Record<string, unknown>;
  if (!isUuid(id) || typeof name !== "string" || !name.trim() || (type !== "income" && type !== "expense") ||
    typeof amount !== "string" || !/^[1-9][0-9]*$/.test(amount)) throw invalidResult();
  return { id, name, type, amount: amount as Rupiah };
}

export async function getTelegramTemplates(userId: number, requestedWorkspace?: WorkspaceType): Promise<ListResult> {
  const { data, error } = await createAdminClient().rpc("list_telegram_templates", {
    p_telegram_user_id: userId,
    p_workspace_type: requestedWorkspace ?? null,
  });
  if (error) throw telegramRpcError("list_telegram_templates", error);
  if (data?.status === "unlinked" || data?.status === "workspace_unavailable") return { status: data.status };
  const workspaceType = data?.workspace_type;
  if (data?.status !== "ok" || (workspaceType !== "personal" && workspaceType !== "household") ||
    (requestedWorkspace && requestedWorkspace !== workspaceType) || !isUuid(data.workspace_id) || !Array.isArray(data.templates)) {
    throw invalidResult();
  }
  return { status: "ok", workspaceType, templates: data.templates.map(readTemplate) };
}

export async function useTelegramTemplate(userId: number, templateId: string, operationId: string): Promise<UseResult> {
  const { data, error } = await createAdminClient().rpc("use_telegram_template", {
    p_telegram_user_id: userId,
    p_template_id: templateId,
    p_operation_id: operationId,
  });
  if (error) throw telegramRpcError("use_telegram_template", error);
  if (data?.status === "saved" && isTelegramTransactionReceipt(data.transaction) && data.transaction.type !== "transfer") {
    return { status: "saved", transaction: data.transaction };
  }
  const status = (["duplicate", "unlinked", "workspace_unavailable", "not_found", "invalid_wallet", "invalid_input", "conflict"] as const)
    .find((outcome) => outcome === data?.status);
  if (status) return { status };
  throw invalidResult();
}

const groupedInteger = new Intl.NumberFormat("id-ID");

function templateAmount(amount: Rupiah) {
  const value = BigInt(amount);
  if (value % 1_000_000n === 0n) return `Rp${groupedInteger.format(value / 1_000_000n)}jt`;
  if (value % 1_000n === 0n) return `Rp${groupedInteger.format(value / 1_000n)}rb`;
  return formatRupiah(amount).replace(/\s/g, "");
}

export function telegramTemplateButton(template: Template) {
  const name = template.name.replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  const label = name.length <= 40 ? name : name.slice(0, 39).replace(/[\uD800-\uDBFF]$/, "") + "…";
  return {
    text: `⚡ ${label} · ${template.type === "income" ? "+" : "-"}${templateAmount(template.amount)}`,
    callback_data: `template:${template.id}`,
  };
}
