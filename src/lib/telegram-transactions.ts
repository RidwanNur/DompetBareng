import "server-only";

import type { TelegramTransferDraft } from "@/lib/gemini";
import { createAdminClient } from "@/lib/supabase/admin";
import { TelegramCallError, telegramRpcError } from "@/lib/telegram-diagnostics";
import type { TelegramWalletContext } from "@/lib/telegram-wallets";
import { isUuid } from "@/lib/workspaces";
import { WALLET_TYPES, type Rupiah, type TransactionDraft, type WorkspaceType } from "@/types/database";

type TelegramInput = {
  userId: number;
  messageId: number;
  updateId?: number;
  firstName?: string;
  replyToPromptId?: number;
  workspaceType?: WorkspaceType;
};

type InputClaim =
  | { status: "ready"; claim_token: string; existing?: TransactionDraft & { wallet_id?: string }; wallet_context?: TelegramWalletContext }
  | { status: "unlinked" | "duplicate" | "busy" | "rate_limited" | "not_found" | "workspace_unavailable" };

export type TelegramTransactionDraft = (
  (TransactionDraft & { wallet_id?: string }) |
  (TelegramTransferDraft & { from_wallet_id?: string; to_wallet_id?: string; target_spouse?: true; sender_name?: string })
) & { occurred_at?: string };

type TransactionReceiptDetails = {
  id: string;
  item: string;
  amount: Rupiah;
  occurred_at: string;
  category: string;
  workspace_id: string;
  workspace_name: string;
  workspace_type: WorkspaceType;
  wallet_id: string;
  wallet_name: string;
  can_move: boolean;
};
export type TransactionReceipt = TransactionReceiptDetails & (
  | { type: TransactionDraft["type"] }
  | {
    type: "transfer";
    can_move: false;
    cross_direction?: "out" | "in";
    from_wallet_id?: string | null;
    from_wallet_name: string;
    to_wallet_id?: string | null;
    to_wallet_name: string;
  }
);

type InputResult = {
  status: "saved" | "edited" | "empty" | "obsolete" | "not_found" | "invalid_transfer" | "invalid_wallet" | "partner_unavailable";
  transactions: TransactionReceipt[];
};

function inputKey({ userId, messageId }: TelegramInput) {
  return { p_telegram_user_id: userId, p_telegram_message_id: messageId };
}

function readWalletContext(value: unknown): TelegramWalletContext | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TelegramCallError("Konteks dompet Telegram tidak valid.", "TELEGRAM_WALLET_CONTEXT_INVALID");
  }
  const { workspace_type, wallets, sender_names, partner_names, has_partner } = value as Record<string, unknown>;
  const isName = (name: unknown): name is string => typeof name === "string" && Boolean(name.trim());
  if ((workspace_type !== "personal" && workspace_type !== "household") ||
    !Array.isArray(sender_names) || !sender_names.every(isName) ||
    !Array.isArray(partner_names) || !partner_names.every(isName) ||
    typeof has_partner !== "boolean" || !Array.isArray(wallets)) {
    throw new TelegramCallError("Konteks dompet Telegram tidak valid.", "TELEGRAM_WALLET_CONTEXT_INVALID");
  }
  const namedWallets = (wallets as unknown[]).map((wallet) => {
    if (typeof wallet !== "object" || wallet === null) {
      throw new TelegramCallError("Konteks dompet Telegram tidak valid.", "TELEGRAM_WALLET_CONTEXT_INVALID");
    }
    const { id, name, type } = wallet as Record<string, unknown>;
    const walletType = WALLET_TYPES.find((kind) => type === kind);
    if (!isUuid(id) || !isName(name) || !walletType) {
      throw new TelegramCallError("Konteks dompet Telegram tidak valid.", "TELEGRAM_WALLET_CONTEXT_INVALID");
    }
    return { id, name, type: walletType };
  });
  return { workspace_type, wallets: namedWallets, sender_names, partner_names, has_partner };
}

export async function beginTelegramInput(input: TelegramInput, dailyLimit: number): Promise<InputClaim> {
  const { data, error } = await createAdminClient().rpc("begin_telegram_input_in_workspace", {
    ...inputKey(input),
    p_reply_to_message_id: input.replyToPromptId ?? null,
    p_workspace_type: input.workspaceType ?? null,
    p_daily_limit: dailyLimit,
    p_update_id: input.updateId ?? null,
    ...(input.firstName && { p_first_name: input.firstName }),
  });
  if (error) throw telegramRpcError("begin_telegram_input_in_workspace", error);
  if (data?.status === "ready" && typeof data.claim_token === "string") {
    return { status: "ready", claim_token: data.claim_token, existing: data.existing ?? undefined,
      wallet_context: readWalletContext(data.wallet_context) };
  }
  if (["unlinked", "duplicate", "busy", "rate_limited", "not_found", "workspace_unavailable"].includes(data?.status)) return data;
  throw new TelegramCallError("Respons klaim Telegram tidak valid.", "TELEGRAM_CLAIM_INVALID");
}

export function isTelegramTransactionReceipt(value: unknown): value is TransactionReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  const validDetails = (
    isUuid(receipt.id) &&
    typeof receipt.item === "string" &&
    typeof receipt.amount === "string" && /^[1-9][0-9]*$/.test(receipt.amount) &&
    typeof receipt.occurred_at === "string" && Number.isFinite(Date.parse(receipt.occurred_at)) &&
    typeof receipt.category === "string" &&
    isUuid(receipt.workspace_id) &&
    typeof receipt.workspace_name === "string" &&
    (receipt.workspace_type === "personal" || receipt.workspace_type === "household") &&
    isUuid(receipt.wallet_id) &&
    typeof receipt.wallet_name === "string" &&
    typeof receipt.can_move === "boolean"
  );
  if (!validDetails) return false;
  if (receipt.type === "transfer") {
    if (receipt.can_move !== false || typeof receipt.from_wallet_name !== "string" || typeof receipt.to_wallet_name !== "string") return false;
    if (receipt.cross_direction === "out") return isUuid(receipt.from_wallet_id) && receipt.to_wallet_id == null;
    if (receipt.cross_direction === "in") return receipt.from_wallet_id == null && isUuid(receipt.to_wallet_id);
    return receipt.cross_direction == null && isUuid(receipt.from_wallet_id) && isUuid(receipt.to_wallet_id) &&
      receipt.from_wallet_id !== receipt.to_wallet_id;
  }
  return receipt.type === "income" || receipt.type === "expense";
}

export async function finishTelegramInput(
  input: TelegramInput,
  claimToken: string,
  transactions: TelegramTransactionDraft[],
  rawInput: string | null,
  occurredAt: string,
): Promise<InputResult> {
  const { data, error } = await createAdminClient().rpc("finish_telegram_input", {
    ...inputKey(input),
    p_claim_token: claimToken,
    p_transactions: transactions,
    p_raw_input: rawInput,
    p_occurred_at: occurredAt,
  });
  if (error) throw telegramRpcError("finish_telegram_input", error);
  if (
    !["saved", "edited", "empty", "obsolete", "not_found", "invalid_transfer", "invalid_wallet", "partner_unavailable"].includes(data?.status) ||
    !Array.isArray(data.transactions)
  ) {
    throw new TelegramCallError("Status penyimpanan Telegram tidak valid.", "TELEGRAM_SAVE_RESULT_INVALID", "validate_receipt");
  }
  if (!data.transactions.every(isTelegramTransactionReceipt)) {
    const missingMetadata = data.transactions.some((entry: unknown) => typeof entry === "object" && entry !== null &&
      (!("type" in entry) || !("occurred_at" in entry)));
    const detail = missingMetadata ? "Respons penyimpanan kehilangan tipe atau tanggal. Periksa migrasi tanggal dan tipe transaksi."
      : "Detail transaksi pada respons penyimpanan tidak valid.";
    throw new TelegramCallError(detail, "TELEGRAM_RECEIPT_INVALID", "validate_receipt");
  }
  return data;
}

export async function getTelegramTransactionReceipts(userId: number, transactionIds: string[]): Promise<TransactionReceipt[]> {
  const { data, error } = await createAdminClient().rpc("get_telegram_transaction_receipts", {
    p_telegram_user_id: userId,
    p_transaction_ids: transactionIds,
  });
  if (error) throw telegramRpcError("get_telegram_transaction_receipts", error);
  if (!Array.isArray(data) || !data.every(isTelegramTransactionReceipt)) {
    throw new TelegramCallError("Respons ringkasan Telegram tidak valid.", "TELEGRAM_RECEIPT_INVALID");
  }
  return data;
}

export async function flipTelegramTransaction(
  userId: number, transactionId: string, targetType: TransactionDraft["type"], operationId: string,
): Promise<TransactionReceipt | null> {
  const { data, error } = await createAdminClient().rpc("flip_telegram_transaction", {
    p_telegram_user_id: userId,
    p_transaction_id: transactionId,
    p_target_type: targetType,
    p_operation_id: operationId,
  });
  if (!error && (data?.status === "flipped" || data?.status === "already_flipped") && isTelegramTransactionReceipt(data.transaction)) {
    return data.transaction;
  }
  if (!error && ["not_found", "invalid_input", "conflict"].includes(data?.status)) return null;
  throw new Error("Tipe transaksi Telegram belum bisa diubah.");
}

export async function getTelegramWorkspaceState(userId: number): Promise<{ active_workspace_type: WorkspaceType; has_household: boolean } | null> {
  const { data, error } = await createAdminClient().rpc("get_telegram_workspace_state", { p_telegram_user_id: userId });
  if (error) throw new Error("Ruang Telegram belum bisa dibaca.");
  if (data === null) return null;
  if (
    (data?.active_workspace_type !== "personal" && data?.active_workspace_type !== "household") ||
    typeof data.has_household !== "boolean"
  ) {
    throw new Error("Status ruang Telegram tidak valid.");
  }
  return { active_workspace_type: data.active_workspace_type, has_household: data.has_household };
}

export async function setTelegramWorkspace(userId: number, workspaceType: WorkspaceType) {
  const { data, error } = await createAdminClient().rpc("set_telegram_workspace", {
    p_telegram_user_id: userId,
    p_workspace_type: workspaceType,
  });
  const outcome = (["ok", "unlinked", "workspace_unavailable"] as const).find((status) => status === data);
  if (error || !outcome) throw new Error("Ruang default Telegram belum bisa diubah.");
  return outcome;
}

export async function releaseTelegramInput(input: TelegramInput, claimToken: string) {
  const { error } = await createAdminClient().rpc("release_telegram_input", {
    ...inputKey(input),
    p_claim_token: claimToken,
  });
  if (error) throw telegramRpcError("release_telegram_input", error);
}

export async function getTelegramEditTarget(userId: number, transactionId: string) {
  const { data, error } = await createAdminClient().rpc("get_telegram_edit_target", {
    p_telegram_user_id: userId,
    p_transaction_id: transactionId,
  });
  if (error || (typeof data !== "string" && data !== null)) {
    throw new Error("Transaksi Telegram belum bisa dibaca.");
  }
  return data;
}

export async function saveTelegramEditPrompt(userId: number, promptMessageId: number, transactionId: string) {
  const { data, error } = await createAdminClient().rpc("save_telegram_edit_prompt", {
    p_telegram_user_id: userId,
    p_prompt_message_id: promptMessageId,
    p_transaction_id: transactionId,
  });
  if (error || typeof data !== "boolean") throw new Error("Permintaan koreksi belum bisa disimpan.");
  return data;
}

export async function deleteTelegramTransaction(userId: number, transactionId: string) {
  const { data, error } = await createAdminClient().rpc("delete_telegram_transaction", {
    p_telegram_user_id: userId,
    p_transaction_id: transactionId,
  });
  if (error) throw telegramRpcError("delete_telegram_transaction", error);
  if (typeof data !== "boolean") throw new TelegramCallError("Respons penghapusan Telegram tidak valid.", "TELEGRAM_DELETE_INVALID");
  return data;
}
