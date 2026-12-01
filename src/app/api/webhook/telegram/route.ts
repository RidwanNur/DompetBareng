import { getDailyAiLimit } from "@/lib/ai-quota";
import { formatRupiah } from "@/lib/format";
import { GeminiUnavailableError, InvalidTelegramTransferError, parseTransactions } from "@/lib/gemini";
import {
  answerTelegramCallback,
  downloadTelegramImage,
  editTelegramMessage,
  expectsTelegramTransfer,
  getTelegramWorkspacePageUrl,
  hasTelegramTransferWallets,
  hashTelegramLinkToken,
  readTelegramCallback,
  readTelegramLinkCommand,
  readTelegramMessage,
  readTelegramQuickCommand,
  readTelegramTransactionType,
  readTelegramWorkspaceCommand,
  readTelegramWorkspaceTags,
  sendTelegramMessage,
  setTelegramDashboardMenu,
  telegramEditPromptPrefix,
  TelegramImageInputError,
  telegramMessageReply,
  telegramWorkspaceLabels,
  verifyTelegramWebhook,
  type TelegramInlineKeyboard,
  type TelegramInputType,
} from "@/lib/telegram";
import { redeemTelegramLink, type TelegramLinkResult } from "@/lib/telegram-link";
import { getTelegramBudgetWarnings } from "@/lib/telegram-budgets";
import { logTelegramFailure } from "@/lib/telegram-diagnostics";
import { getTelegramQuickReport, renderTelegramQuickReport } from "@/lib/telegram-quick-reports";
import { parseTelegramReportMonth } from "@/lib/telegram-report-date";
import { getTelegramTemplates, telegramTemplateButton, useTelegramTemplate } from "@/lib/telegram-templates";
import {
  resolveTelegramCashFlowWallet,
  resolveTelegramTransferWallets,
  TelegramWalletChoiceError,
  telegramSenderNames,
  telegramTransferRecipient,
  type TelegramNamedWallet,
} from "@/lib/telegram-wallets";
import {
  beginTelegramInput,
  deleteTelegramTransaction,
  finishTelegramInput,
  flipTelegramTransaction,
  getTelegramEditTarget,
  getTelegramTransactionReceipts,
  getTelegramWorkspaceState,
  releaseTelegramInput,
  saveTelegramEditPrompt,
  setTelegramWorkspace,
  type TransactionReceipt,
  type TelegramTransactionDraft,
} from "@/lib/telegram-transactions";
import { currentTransactionDate, readExplicitTransactionDates, stripTransactionDates } from "@/lib/transaction-date";
import { moveTransaction } from "@/lib/transaction-move";
import type { WorkspaceType } from "@/types/database";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

const replies: Record<Exclude<TelegramLinkResult, "duplicate">, string> = {
  linked: "Telegram Terhubung",
  already_linked: "Akun DompetBareng ini sudah terhubung ke Telegram.",
  telegram_in_use: "Telegram ini sudah terhubung ke akun DompetBareng lain.",
  invalid: "Tautan ini sudah tidak berlaku. Buat tautan baru di DompetBareng.",
};

type TelegramMessage = NonNullable<ReturnType<typeof readTelegramMessage>>;
type TelegramCallback = NonNullable<ReturnType<typeof readTelegramCallback>>;
type TelegramQuickCommand = NonNullable<ReturnType<typeof readTelegramQuickCommand>>;

const missingTransaction = "Transaksi tidak ditemukan atau tidak dapat diubah.";
const connectTelegram = "Hubungkan akun Telegram dari DompetBareng terlebih dahulu.";
const householdUnavailable = "Ruang Rumah Tangga belum tersedia. Buka halaman Ruang di PWA untuk membuat atau bergabung.";
const workspaceKeyboard: TelegramInlineKeyboard = [[
  { text: "Pribadi", callback_data: "workspace:personal" },
  { text: "Rumah Tangga", callback_data: "workspace:household" },
]];
const quickMenu: TelegramInlineKeyboard = [
  [{ text: "Saldo", callback_data: "quick:balance" }, { text: "Laporan Bulan Ini", callback_data: "quick:monthly" }],
  [{ text: "5 Riwayat", callback_data: "quick:history" }, { text: "Hari Ini", callback_data: "quick:today" }],
  [{ text: "Ganti Ruang", callback_data: "quick:workspace" }, { text: "⚡ Template", callback_data: "quick:templates" }],
];
const invalidMonth = "Format bulan belum valid. Coba /laporan bulan lalu, /laporan nov 2026, /laporan 10/2026, atau /laporan 2026-10.";
const aiUnavailable = "Layanan AI sedang sibuk sementara. Silakan kirim ulang pesan ini beberapa saat lagi atau catat lewat PWA.";
const processingFailed = "Permintaan belum dapat diproses. Periksa riwayat sebelum mencoba lagi.";
const transactionTypeLabels = { income: "Pemasukan", expense: "Pengeluaran", transfer: "Transfer" };
const transferHelp = "Tulis nominal dan dua dompet yang berbeda. Contoh: tarik tunai 500rb dari bank.";
const linkedPartnerRequired = "Transfer ke pasangan memerlukan akun pasangan yang terhubung melalui ruang Rumah Tangga.";
const templateUnavailable = "Template tidak tersedia untuk ruang aktif. Gunakan /ruang untuk beralih.";
const maximumMessageLength = 4096;
const receiptDate = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Jakarta" });

function emptyResponse() {
  return new Response(null, { headers });
}

function reply(userId: number, text: string, keyboard?: TelegramInlineKeyboard) {
  return Response.json(telegramMessageReply(userId, text, keyboard), { headers });
}

function replyWithoutHousehold(userId: number) {
  const url = getTelegramWorkspacePageUrl();
  return reply(userId, householdUnavailable, url ? [[{ text: "Buka Ruang", url }]] : undefined);
}

function displayText(value: string, limit: number) {
  if (value.length <= limit) return value;
  return value.slice(0, Math.max(0, limit - 1)).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function transactionMessage(transactions: TransactionReceipt[]) {
  const lineBudget = Math.floor((maximumMessageLength - Math.max(0, transactions.length - 1) * 2) / Math.max(1, transactions.length));
  const lines = transactions.map((entry) => {
    const date = receiptDate.format(new Date(entry.occurred_at));
    if (entry.type === "transfer") {
      const amount = formatRupiah(entry.amount).replace(/\s/g, "");
      const workspace = displayText(entry.workspace_name.replace(/\s+/g, " ").trim(), 48);
      const heading = `Tercatat! [${entry.cross_direction ? "Transfer Lintas Ruang" : "Transfer"}] - ${amount} [${workspace}]\n`;
      const roomLine = entry.cross_direction === "out" ? "\nRuang: Pribadi kamu → Pribadi pasangan"
        : entry.cross_direction === "in" ? "\nRuang: Pribadi pasangan → Pribadi kamu" : "";
      const dateLine = `${roomLine}\nTanggal: ${date}`;
      const walletBudget = Math.floor((lineBudget - heading.length - dateLine.length - 3) / 2);
      const source = displayText(entry.from_wallet_name.replace(/\s+/g, " ").trim(), walletBudget);
      const destination = displayText(entry.to_wallet_name.replace(/\s+/g, " ").trim(), walletBudget);
      return `${heading}${source} → ${destination}${dateLine}`;
    }
    const item = entry.item.replace(/\s+/g, " ").trim();
    const wallet = entry.wallet_name.replace(/\s+/g, " ").trim();
    const sign = entry.type === "income" ? "+" : "-";
    const nominal = sign + formatRupiah(entry.amount).replace(/\s/g, "");
    const details = ` - ${nominal} (${entry.category}) [${telegramWorkspaceLabels[entry.workspace_type]}] · `;
    const dateLine = `\n${transactionTypeLabels[entry.type]} · Tanggal: ${date}`;
    const labelBudget = lineBudget - "Tercatat! ".length - details.length - dateLine.length;
    const walletLabel = displayText(wallet, Math.max(Math.floor(labelBudget / 2), labelBudget - item.length));
    return `Tercatat! ${displayText(item, labelBudget - walletLabel.length)}${details}${walletLabel}${dateLine}`;
  });
  const keyboard: TelegramInlineKeyboard = transactions.flatMap((entry) => {
    const { id, type, workspace_type, can_move } = entry;
    if (type === "transfer") return entry.cross_direction ? [] : [[{ text: "Hapus", callback_data: `delete:${id}` }]];
    const nextType = type === "income" ? "expense" : "income";
    const nextWorkspace = workspace_type === "personal" ? "household" : "personal";
    return [
      [{ text: "Edit", callback_data: `edit:${id}` }, { text: "Hapus", callback_data: `delete:${id}` }],
      [
        ...(can_move ? [{ text: `Pindah ke ${telegramWorkspaceLabels[nextWorkspace]}`, callback_data: `move:${nextWorkspace}:${id}` }] : []),
        { text: `Ubah ke ${transactionTypeLabels[nextType]}`, callback_data: `flip:${nextType}:${id}` },
      ],
    ];
  });
  return { text: lines.join("\n\n"), keyboard };
}

async function receiptWithWarnings(userId: number, transactions: TransactionReceipt[], recorded: TransactionReceipt[]) {
  const { text, keyboard } = transactionMessage(transactions);
  const expenseIds = recorded.filter(({ type }) => type === "expense").map(({ id }) => id);
  const lines = await getTelegramBudgetWarnings(userId, expenseIds).catch((error: unknown) => {
    logTelegramFailure("[telegram] budget lookup failed", "budget_warnings", error);
    return [];
  });
  if (!lines.length) return { text, keyboard };
  const warnings = lines.join("\n");
  const body = text + "\n\n" + warnings;
  return body.length <= maximumMessageLength ? { text: body, keyboard } : { text, keyboard, overflowWarnings: warnings };
}

async function replyWithTransactions(userId: number, transactions: TransactionReceipt[]) {
  const { text, keyboard, overflowWarnings } = await receiptWithWarnings(userId, transactions, transactions);
  if (overflowWarnings) {
    try {
      await sendTelegramMessage(userId, text, { reply_markup: { inline_keyboard: keyboard } });
      return reply(userId, overflowWarnings);
    } catch (error) {
      logTelegramFailure("[telegram] receipt send failed", "send_receipt", error);
    }
  }
  return reply(userId, text, keyboard.length ? keyboard : undefined);
}

function walletChoices(userId: number, wallets: TelegramNamedWallet[]) {
  const options = wallets.slice(0, 16).map(({ name }) => "• " + displayText(name.replace(/\s+/g, " ").trim(), 80));
  const text = "Dompet belum dapat dipilih. Kirim ulang dengan nama dompet yang lengkap.";
  return reply(userId, options.length ? text + "\n\nDompet aktif:\n" + options.join("\n") : text);
}

function workspaceStatus(workspaceType: WorkspaceType) {
  return `Ruang default: ${telegramWorkspaceLabels[workspaceType]}.`;
}

async function handleWorkspaceCommand(userId: number, workspaceType: WorkspaceType | null) {
  if (workspaceType === null) {
    const state = await getTelegramWorkspaceState(userId);
    return state ? reply(userId, workspaceStatus(state.active_workspace_type), workspaceKeyboard) : reply(userId, connectTelegram);
  }

  const result = await setTelegramWorkspace(userId, workspaceType);
  if (result === "workspace_unavailable") return replyWithoutHousehold(userId);
  if (result === "unlinked") return reply(userId, connectTelegram);
  return reply(userId, workspaceStatus(workspaceType), workspaceKeyboard);
}

function replyQuickMenu(userId: number, help = false) {
  const menu = "Akses cepat DompetBareng\nPilih menu di bawah. Gunakan tag #pribadi atau #rt pada perintah untuk memilih ruang.";
  const examples = "\n\nContoh pemasukan: gaji 5jt bank atau +500rb bonus #rt.\nTanggal lampau: bensin 50rb 15/11/2026 atau makan 25rb kemarin.\nTransfer antar-dompet: transfer 3.5jt bank ridwan ke bank hanin, tarik tunai 500rb dari bank, atau topup ewallet 300rb dari bank.\nGunakan /template untuk mencatat transaksi rutin dengan satu ketukan.";
  return reply(userId, menu + (help ? examples : ""), quickMenu);
}

async function replyTemplateList(userId: number, workspaceType?: WorkspaceType) {
  const result = await getTelegramTemplates(userId, workspaceType);
  if (result.status === "unlinked") return reply(userId, connectTelegram);
  if (result.status !== "ok") return reply(userId, templateUnavailable);
  if (!result.templates.length) {
    const url = getTelegramWorkspacePageUrl();
    return reply(userId, "Belum ada template di ruang ini. Buat template dari menu Ruang di PWA.",
      url ? [[{ text: "Buka Ruang", url }]] : undefined);
  }

  const heading = `Template Cepat · ${telegramWorkspaceLabels[result.workspaceType]}\nPilih template untuk langsung mencatat transaksi hari ini.`;
  const keyboard = result.templates.map((template) => [telegramTemplateButton(template)]);
  const buttonsPerMessage = 40;
  let offset = 0;
  while (offset + buttonsPerMessage < keyboard.length) {
    await sendTelegramMessage(userId, heading, { reply_markup: { inline_keyboard: keyboard.slice(offset, offset + buttonsPerMessage) } });
    offset += buttonsPerMessage;
  }
  return reply(userId, heading, keyboard.slice(offset));
}

async function replyQuickReport(query: Parameters<typeof getTelegramQuickReport>[0], editMessageId?: number) {
  const result = await getTelegramQuickReport(query);
  const { userId } = query;
  if (result.status === "unlinked") return reply(userId, connectTelegram);
  if (result.status === "workspace_unavailable") return replyWithoutHousehold(userId);
  if (result.status !== "ok") return reply(userId, query.view === "monthly" ? invalidMonth : "Ringkasan belum bisa dibuka.");

  const { messages, keyboard } = renderTelegramQuickReport(result.report);
  if (editMessageId !== undefined) {
    await editTelegramMessage(userId, editMessageId, messages[0], keyboard ?? []);
    return emptyResponse();
  }

  // Daftar dompet yang panjang tetap bisa dikirim dalam beberapa pesan.
  const last = messages.length - 1;
  for (const text of messages.slice(0, last)) await sendTelegramMessage(userId, text);
  return reply(userId, messages[last], keyboard);
}

function handleQuickCommand({ userId, view, help, workspaceType, argument, conflicts }: TelegramQuickCommand) {
  if (view === "menu") return replyQuickMenu(userId, help);
  if (conflicts) return reply(userId, "Pilih satu tag ruang, #pribadi atau #rt.");
  if (view === "monthly") {
    const month = parseTelegramReportMonth(argument);
    return month ? replyQuickReport({ userId, view, workspaceType, month }) : reply(userId, invalidMonth);
  }
  if (argument) return reply(userId, "Tambahkan tag #pribadi atau #rt untuk memilih ruang.");
  if (view === "templates") return replyTemplateList(userId, workspaceType);
  return replyQuickReport({ userId, view, workspaceType });
}

async function handleQuickCallback({ queryId, userId, messageId, view, month, workspaceType }: Extract<TelegramCallback, { action: "quick" }>) {
  const acknowledged = answerTelegramCallback(queryId).catch(() => {});
  try {
    if (view === "workspace") return await handleWorkspaceCommand(userId, null);
    if (view === "menu") return replyQuickMenu(userId);
    if (view === "templates") return await replyTemplateList(userId, workspaceType);
    if (view === "monthly") {
      const selectedMonth = month ?? parseTelegramReportMonth("");
      return selectedMonth
        ? await replyQuickReport({ userId, view, workspaceType, month: selectedMonth }, month ? messageId : undefined)
        : reply(userId, invalidMonth);
    }
    return await replyQuickReport({ userId, view, workspaceType });
  } finally {
    await acknowledged;
  }
}

async function handleWorkspaceCallback({ queryId, userId, messageId, workspaceType }: Extract<TelegramCallback, { action: "workspace" }>) {
  const result = await setTelegramWorkspace(userId, workspaceType);
  await answerTelegramCallback(queryId).catch(() => {});
  if (result === "workspace_unavailable") return replyWithoutHousehold(userId);
  if (result === "unlinked") return reply(userId, connectTelegram);
  await editTelegramMessage(userId, messageId, workspaceStatus(workspaceType), workspaceKeyboard).catch(() => {});
  return emptyResponse();
}

async function handleMove({ queryId, userId, messageId, transactionId, targetWorkspaceType, messageTransactionIds }: Extract<TelegramCallback, { action: "move" }>) {
  const moved = await moveTransaction({
    channel: "telegram",
    telegramUserId: userId,
    transactionId,
    targetWorkspaceType,
    operationId: queryId,
  });
  if (!("transaction" in moved)) {
    const text = moved.status === "invalid_wallet"
      ? "Dompet aktif di ruang tujuan belum tersedia."
      : "Transaksi tidak dapat dipindahkan.";
    await answerTelegramCallback(queryId, text).catch(() => {});
    return emptyResponse();
  }

  await answerTelegramCallback(queryId, `Transaksi dipindahkan ke ${telegramWorkspaceLabels[moved.transaction.workspace_type]}.`).catch(() => {});
  return refreshTransactionReply(userId, messageId, messageTransactionIds);
}

async function refreshTransactionReply(
  userId: number, messageId: number, messageTransactionIds: string[], recorded: TransactionReceipt[] = [],
) {
  const transactions = await getTelegramTransactionReceipts(userId, messageTransactionIds);
  if (transactions.length) {
    const { text, keyboard, overflowWarnings } = await receiptWithWarnings(userId, transactions, recorded);
    await editTelegramMessage(userId, messageId, text, keyboard);
    if (overflowWarnings) return reply(userId, overflowWarnings);
  }
  return emptyResponse();
}

async function handleFlip({ queryId, userId, messageId, transactionId, targetType, messageTransactionIds }: Extract<TelegramCallback, { action: "flip" }>) {
  const transaction = await flipTelegramTransaction(userId, transactionId, targetType, queryId);
  const confirmation = transaction ? `Tipe transaksi: ${transactionTypeLabels[transaction.type]}.` : missingTransaction;
  await answerTelegramCallback(queryId, confirmation).catch(() => {});
  return transaction ? refreshTransactionReply(userId, messageId, messageTransactionIds, [transaction]) : emptyResponse();
}

async function handleTemplate({ userId, queryId, templateId }: Extract<TelegramCallback, { action: "template" }>) {
  const acknowledged = answerTelegramCallback(queryId).catch(() => {});
  try {
    const result = await useTelegramTemplate(userId, templateId, queryId);
    switch (result.status) {
      case "saved": return await replyWithTransactions(userId, [result.transaction]);
      case "duplicate": return emptyResponse();
      case "unlinked": return reply(userId, connectTelegram);
      case "invalid_wallet": return reply(userId, "Dompet aktif untuk template belum tersedia. Periksa pengaturan dompet di PWA.");
      default: return reply(userId, templateUnavailable);
    }
  } finally {
    await acknowledged;
  }
}

async function handleCallback(callback: TelegramCallback) {
  if (callback.action === "quick") return handleQuickCallback(callback);
  if (callback.action === "workspace") return handleWorkspaceCallback(callback);
  if (callback.action === "move") return handleMove(callback);
  if (callback.action === "flip") return handleFlip(callback);
  if (callback.action === "template") return handleTemplate(callback);

  const { queryId, userId, transactionId, action } = callback;
  if (action === "delete") {
    const deleted = await deleteTelegramTransaction(userId, transactionId);
    await answerTelegramCallback(queryId, deleted ? "Transaksi dihapus." : missingTransaction);
    return emptyResponse();
  }

  const item = await getTelegramEditTarget(userId, transactionId);
  if (!item) {
    await answerTelegramCallback(queryId, missingTransaction);
    return emptyResponse();
  }

  // Prompt koreksi tetap bisa dikirim bila Telegram sudah menutup notifikasi tombol.
  await answerTelegramCallback(queryId).catch(() => {});
  const prompt = await sendTelegramMessage(
    userId,
    `${telegramEditPromptPrefix}: ${item}\nBalas pesan ini dengan perubahan transaksi.`,
    { reply_markup: { force_reply: true, input_field_placeholder: "Tulis perubahan transaksi" } },
  );
  await saveTelegramEditPrompt(userId, prompt.message_id, transactionId);
  return emptyResponse();
}

async function handleInput(
  message: TelegramMessage & { workspaceType?: WorkspaceType },
  parsedText: string | undefined,
  forcedType: TelegramInputType | undefined,
) {
  let stage = "claim_input";
  let claimToken: string | undefined;

  try {
    const limit = getDailyAiLimit();
    const claim = await beginTelegramInput(message, limit);
    switch (claim.status) {
      case "duplicate":
      case "busy": return emptyResponse();
      case "unlinked": return reply(message.userId, connectTelegram);
      case "workspace_unavailable": return replyWithoutHousehold(message.userId);
      case "not_found": return reply(message.userId, missingTransaction);
      case "rate_limited":
        return reply(message.userId, `Kuota input AI harian Telegram tercapai (${limit}/${limit}). Catat manual lewat PWA atau coba lagi besok.`);
    }
    if (claim.status !== "ready") return emptyResponse();
    claimToken = claim.claim_token;

    stage = "parse_date";
    const sentAt = new Date(message.date * 1000);
    const occurredAt = Number.isFinite(sentAt.getTime()) ? sentAt : new Date();
    const referenceDate = currentTransactionDate(occurredAt);
    const explicitDates = readExplicitTransactionDates(parsedText, referenceDate);
    const walletContext = claim.wallet_context && {
      ...claim.wallet_context,
      sender_names: telegramSenderNames(claim.wallet_context.sender_names, message.firstName),
    };
    const recipient = walletContext && (!forcedType || forcedType === "transfer")
      ? telegramTransferRecipient(parsedText, walletContext) : undefined;
    const partnerTransfer = recipient === "partner";
    const resolvedType = forcedType ?? (partnerTransfer ? "transfer" : recipient === "outside" ? "expense" : undefined);
    if (recipient === "unlinked_partner") {
      await finishTelegramInput(message, claimToken, [], message.text ?? null, occurredAt.toISOString());
      claimToken = undefined;
      return reply(message.userId, linkedPartnerRequired);
    }
    let incompleteTransfer = false;
    let walletsToChoose: TelegramNamedWallet[] | undefined;
    let drafts: TelegramTransactionDraft[];
    try {
      stage = "download_image";
      const image = message.photo ? await downloadTelegramImage(message.photo) : undefined;
      stage = "gemini_extract";
      const predictions = await parseTransactions({
        telegram: true, text: parsedText, image, existing: claim.existing, forcedType: resolvedType, referenceDate,
        expectsTransfer: expectsTelegramTransfer(parsedText), walletContext, partnerTransfer,
      });
      stage = "normalize_drafts";
      drafts = predictions.map(({ transaction_date: extractedDate, ...draft }) => {
        const explicitDate = explicitDates.find((date) => date === extractedDate) ?? explicitDates[0];
        const date = explicitDate ?? (image ? extractedDate : undefined);
        const cleanType = readTelegramTransactionType(readTelegramWorkspaceTags(draft.item).text);
        const item = stripTransactionDates(cleanType.text ?? "") || transactionTypeLabels[draft.type];
        const occurred = date ? { occurred_at: date } : {};
        if (draft.type === "transfer") {
          if (recipient === "outside") throw new InvalidTelegramTransferError();
          if (walletContext) {
            const wallets = resolveTelegramTransferWallets(walletContext, parsedText, partnerTransfer, draft, predictions.length === 1);
            return { type: "transfer", amount: draft.amount, item, ...occurred, ...wallets,
              ...("target_spouse" in wallets && walletContext.sender_names[0] && { sender_name: walletContext.sender_names[0] }) };
          }
          if (!hasTelegramTransferWallets(parsedText, draft.from_wallet, draft.to_wallet, predictions.length === 1)) {
            throw new InvalidTelegramTransferError();
          }
          return { ...draft, item, ...occurred };
        }

        const { wallet_name: hint, ...flow } = draft;
        const wallet = walletContext && resolveTelegramCashFlowWallet(walletContext, flow.wallet_type, parsedText, hint,
          Boolean(claim.existing && claim.existing.wallet_type === flow.wallet_type), predictions.length === 1);
        return { ...flow, item, ...occurred, ...(wallet && { wallet_id: wallet.id, wallet_type: wallet.type }) };
      });
    } catch (error) {
      if (error instanceof InvalidTelegramTransferError) incompleteTransfer = true;
      else if (error instanceof TelegramWalletChoiceError) walletsToChoose = error.wallets;
      else if (!(error instanceof TelegramImageInputError)) throw error;
      drafts = [];
    }

    stage = "save_transaction";
    const result = await finishTelegramInput(
      message,
      claimToken,
      drafts,
      message.text ?? null,
      occurredAt.toISOString(),
    );
    claimToken = undefined;

    stage = "build_reply";
    switch (result.status) {
      case "saved":
      case "edited":
        return await replyWithTransactions(message.userId, result.transactions);
      case "invalid_transfer":
        return reply(message.userId, partnerTransfer ? "Transfer ke pasangan belum dapat dicatat. Pastikan dompet tujuan aktif dan dapat dipilih." : transferHelp);
      case "partner_unavailable":
        return reply(message.userId, "Ruang Pribadi pasangan belum tersedia. Pastikan pasangan sudah terhubung melalui ruang Rumah Tangga.");
      case "invalid_wallet":
        return walletChoices(message.userId, walletContext?.wallets ?? []);
      case "empty":
        if (walletsToChoose) return walletChoices(message.userId, walletsToChoose);
        return reply(message.userId, incompleteTransfer ? transferHelp : claim.existing
          ? "Koreksi belum terbaca. Balas pesan koreksi dengan perubahan yang ingin disimpan."
          : "Transaksi belum terbaca. Kirim teks dengan nominal atau foto struk yang jelas.");
      case "not_found":
        return reply(message.userId, missingTransaction);
      case "obsolete":
        return emptyResponse();
    }
  } catch (error) {
    logTelegramFailure("[telegram] input processing failed", stage, error);
    if (claimToken) {
      await releaseTelegramInput(message, claimToken).catch((releaseError: unknown) => {
        logTelegramFailure("[telegram] input claim release failed", "release_claim", releaseError);
      });
    }
    if (error instanceof GeminiUnavailableError) return reply(message.userId, aiUnavailable);
    return reply(message.userId, processingFailed);
  }
}

export async function POST(request: Request) {
  if (!verifyTelegramWebhook(request.headers)) {
    return new Response(null, { status: 401, headers });
  }

  let update: unknown;
  try {
    update = await request.json();
  } catch {
    return emptyResponse();
  }

  let userId: number | undefined;
  let callbackId: string | undefined;
  let stage = "dispatch";
  try {
    const command = readTelegramLinkCommand(update);
    if (command) {
      userId = command.userId;
      stage = "link_account";
      const result = await redeemTelegramLink(
        hashTelegramLinkToken(command.token),
        command.userId,
        command.messageId,
        command.firstName,
      );
      if (result === "duplicate") return emptyResponse();
      if (result === "linked" || result === "already_linked") {
        await setTelegramDashboardMenu(command.userId).catch(() => {});
      }
      return reply(command.userId, replies[result]);
    }

    const workspaceCommand = readTelegramWorkspaceCommand(update);
    if (workspaceCommand) {
      userId = workspaceCommand.userId;
      stage = "workspace_command";
      return await handleWorkspaceCommand(workspaceCommand.userId, workspaceCommand.workspaceType);
    }

    const quickCommand = readTelegramQuickCommand(update);
    if (quickCommand) {
      userId = quickCommand.userId;
      stage = quickCommand.view === "templates" ? "template_list" : "report_command";
      return await handleQuickCommand(quickCommand);
    }

    const callback = readTelegramCallback(update);
    if (callback) {
      userId = callback.userId;
      callbackId = callback.queryId;
      stage = callback.action === "template" ? "template_use" : "callback";
      return await handleCallback(callback);
    }

    const message = readTelegramMessage(update);
    if (!message) return emptyResponse();
    userId = message.userId;
    stage = "parse_input";
    const tagged = readTelegramWorkspaceTags(message.text);
    const input = readTelegramTransactionType(tagged.text);
    if (!message.photo && tagged.text?.trimStart().startsWith("/") && !input.incomeCommand && !input.transferCommand) {
      return tagged.text.trim() === "/start"
        ? reply(message.userId, `Kirim teks transaksi atau foto struk/QRIS. ${connectTelegram}`)
        : emptyResponse();
    }
    if (tagged.conflicts) {
      return reply(message.userId, "Pilih satu tag ruang untuk transaksi ini, lalu kirim ulang.");
    }
    if (input.conflicts) return reply(message.userId, "Pilih satu penanda tipe, #masuk, #keluar, atau #transfer.");
    if (!input.text && !message.photo) {
      return reply(message.userId, input.forcedType === "transfer" ? transferHelp : "Tulis transaksi beserta nominal atau kirim foto struk.");
    }
    return await handleInput({
      ...message,
      workspaceType: message.replyToPromptId ? undefined : tagged.workspaceType,
    }, input.text, input.forcedType);
  } catch (error) {
    const label = stage === "parse_input" ? "[telegram] input processing failed" : "[telegram] webhook handler failed";
    logTelegramFailure(label, stage, error);
    if (callbackId) await answerTelegramCallback(callbackId).catch(() => {});
    return userId === undefined ? emptyResponse() : reply(userId, processingFailed);
  }
}
