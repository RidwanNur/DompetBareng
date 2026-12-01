import type { WalletType, WorkspaceType } from "@/types/database";

export type TelegramNamedWallet = { id: string; name: string; type: WalletType };
export type TelegramWalletContext = {
  workspace_type: WorkspaceType;
  wallets: TelegramNamedWallet[];
  sender_names: string[];
  partner_names: string[];
  has_partner: boolean;
};

const walletTerms: Record<WalletType, readonly string[]> = {
  cash: ["tunai", "cash"],
  bank: ["bank", "rekening", "atm"],
  ewallet: ["ewallet", "dompet digital", "qris", "gopay", "ovo", "shopeepay", "linkaja"],
};
const partnerRoles = ["istri", "suami", "pasangan"];

function words(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\be wallet\b/g, "ewallet").trim();
}

function containsPhrase(text: string, phrase: string) {
  const key = words(phrase);
  return key !== "" && (" " + words(text) + " ").includes(" " + key + " ");
}

function startsPhrase(text: string, phrase: string) {
  const key = words(phrase);
  const message = words(text);
  return key !== "" && (key === message || message.startsWith(key + " "));
}

function namedWallets(text: string, wallets: readonly TelegramNamedWallet[]) {
  const matches = wallets.filter(({ name, type }) =>
    !walletTerms[type].includes(words(name)) && containsPhrase(text, name));
  return matches.filter(({ name }) => !matches.some((other) =>
    words(other.name).length > words(name).length && containsPhrase(other.name, name)));
}

function partialWallets(text: string, wallets: TelegramNamedWallet[]) {
  const tokens = words(text).split(" ");
  return wallets.filter(({ name }) => {
    const [first, ...rest] = words(name).split(" ");
    return rest.length > 0 && tokens.some((token, index) => {
      if (token !== first) return false;
      return rest.some((part, offset) => {
        const fragment = tokens[index + offset + 1];
        return fragment?.length >= 3 && part.startsWith(fragment) &&
          rest.slice(0, offset).every((prefix, step) => tokens[index + step + 1] === prefix);
      });
    });
  });
}

export function telegramSenderNames(profile: readonly string[], firstName?: string) {
  const telegramName = firstName?.trim().split(/\s+/)[0]?.slice(0, 64);
  return [...new Set([...(telegramName ? [telegramName] : []), ...profile])];
}

function ownerWallets(wallets: TelegramNamedWallet[], aliases: string[]) {
  for (const name of aliases) {
    const matches = wallets.filter((wallet) => containsPhrase(wallet.name, name));
    if (matches.length) return matches;
  }
  return [];
}

export class TelegramWalletChoiceError extends Error {
  constructor(readonly wallets: TelegramNamedWallet[]) {
    super("Dompet transaksi belum dapat dipilih.");
  }
}

function transferRecipientText(text: string) {
  if (!/^\s*(?:tolong\s+)?(?:transfer|kirim|ke)\b/i.test(text)) return "";
  return (/\bke\s+(.+)/is.exec(text)?.[1] ?? "").split(/\bdari\s+/i, 1)[0].trim();
}

function dropWalletTerm(text: string) {
  const name = words(text);
  const known = Object.values(walletTerms).flat().find((term) => startsPhrase(name, term));
  return known ? name.slice(known.length).trim() : name;
}

export function telegramTransferRecipient(text: string | undefined, context: TelegramWalletContext) {
  if (!text) return undefined;
  const recipient = transferRecipientText(text);
  if (!recipient) return undefined;
  const qualified = dropWalletTerm(recipient);
  const activeNamed = namedWallets(recipient, context.wallets);
  if (activeNamed.length) return undefined;
  const partner = [...context.partner_names, ...partnerRoles].some((name) => startsPhrase(qualified, name));
  if (partner) return context.has_partner ? "partner" : "unlinked_partner";
  if (qualified === words(recipient) && !partialWallets(recipient, context.wallets).length) return "outside";
}

function transferClauses(text: string | undefined, partner: boolean) {
  const message = text ?? "";
  const fromClause = /\bdari\s+(.+?)(?=\s+ke\s+|\s*→\s*|$)/is.exec(message);
  const source = fromClause?.[1];
  const direction = /^(.*?)(?:\s+ke\s+|\s*→\s*)(.+)$/is.exec(message);
  if (partner) return { from: source ?? direction?.[1] ?? "", to: transferRecipientText(message) };
  return { from: source ?? direction?.[1] ?? message, to: direction?.[2] ?? (fromClause ? message.slice(0, fromClause.index) : message) };
}

function walletQualifier(text: string, type: WalletType) {
  const normalized = words(text);
  for (const term of walletTerms[type]) {
    const qualifier = (" " + normalized + " ").split(" " + term + " ")[1]?.split(" ")[0];
    if (qualifier && /^\p{L}/u.test(qualifier) &&
      !["saya", "sendiri", "aku", "pribadi", "hari", "kemarin", "tadi", "pagi", "ke", "dari", "via"].includes(qualifier)) {
      return qualifier;
    }
  }
}

function walletFor(
  context: TelegramWalletContext, type: WalletType, text: string, hint?: string,
  options?: { partner?: boolean; preserve?: boolean; isolated?: boolean },
) {
  const typed = context.wallets.filter((wallet) => wallet.type === type);
  const exact = namedWallets(text, typed);
  const hinted = hint && exact.filter((wallet) => words(wallet.name) === words(hint));
  const partial = options?.isolated && !exact.length ? partialWallets(text, typed) : [];
  const explicit = hinted && hinted.length ? hinted : exact.length ? exact : partial;
  if (explicit.length === 1) return explicit[0];
  if (explicit.length) throw new TelegramWalletChoiceError(explicit);
  if (options?.preserve) return undefined;

  const qualifier = options?.isolated && walletQualifier(text, type);
  const qualifiedPartner = qualifier && (partnerRoles.includes(qualifier) || context.partner_names.some((name) => words(name) === qualifier));
  const partner = options?.partner || qualifiedPartner;
  if (qualifier && !partner && !context.sender_names.some((name) => words(name) === qualifier)) {
    throw new TelegramWalletChoiceError(typed.length ? typed : context.wallets);
  }
  const owned = ownerWallets(typed, partner ? context.partner_names : context.sender_names);
  if (owned.length === 1) return owned[0];
  if (!partner && !qualifier && typed.length === 1) return typed[0];
  throw new TelegramWalletChoiceError(owned.length ? owned : typed.length ? typed : context.wallets);
}

export function resolveTelegramCashFlowWallet(
  context: TelegramWalletContext, type: WalletType, text: string | undefined, hint: string | undefined, preserve: boolean, single: boolean,
) {
  const mentioned = namedWallets(text ?? "", context.wallets);
  const matchingHint = hint && mentioned.find((wallet) => words(wallet.name) === words(hint));
  if (!single && matchingHint) return matchingHint;
  if (single && mentioned.length === 1) return mentioned[0];
  if (single && mentioned.length > 1) throw new TelegramWalletChoiceError(mentioned);
  return walletFor(context, type, single ? text ?? "" : "", hint, { preserve, isolated: single });
}

function knownKind(text: string, context: TelegramWalletContext) {
  const explicit = namedWallets(text, context.wallets);
  const namedKinds = [...new Set((explicit.length ? explicit : partialWallets(text, context.wallets)).map(({ type }) => type))];
  if (namedKinds.length === 1) return namedKinds[0];
  const mentioned = (Object.keys(walletTerms) as WalletType[])
    .filter((type) => walletTerms[type].some((term) => containsPhrase(text, term)));
  return mentioned.length === 1 ? mentioned[0] : undefined;
}

export function resolveTelegramTransferWallets(
  context: TelegramWalletContext,
  text: string | undefined,
  partner: boolean,
  prediction: { from_wallet: WalletType; to_wallet: WalletType; from_wallet_name?: string; to_wallet_name?: string },
  single: boolean,
) {
  const clauses = single ? transferClauses(text, partner) : { from: text ?? "", to: text ?? "" };
  const sourceKind = knownKind(clauses.from, context);
  const destinationKind = knownKind(clauses.to, context);
  if (!partner && single && ((sourceKind && sourceKind !== prediction.from_wallet) ||
    (destinationKind && destinationKind !== prediction.to_wallet))) {
    throw new TelegramWalletChoiceError(context.wallets);
  }

  const fromType = partner ? sourceKind ?? "bank" : prediction.from_wallet;
  const from = walletFor(context, fromType, clauses.from, prediction.from_wallet_name, { isolated: single });
  if (!from) throw new TelegramWalletChoiceError(context.wallets);
  const toType = partner ? destinationKind ?? "bank" : prediction.to_wallet;
  if (partner && context.workspace_type === "personal") {
    const qualifier = dropWalletTerm(clauses.to);
    const partnerName = context.partner_names.find((name) => startsPhrase(qualifier, name));
    const explicit = clauses.to.replace(/\s+(?:rp\s*)?\d[\s\S]*/i, "").trim();
    const destinationName = partnerName && qualifier !== words(clauses.to) ? explicit : undefined;
    return { from_wallet_id: from.id, from_wallet: from.type, to_wallet: toType, target_spouse: true as const,
      ...(destinationName && { to_wallet_name: destinationName }) };
  }
  const to = walletFor(context, toType, clauses.to, prediction.to_wallet_name, { partner, isolated: single });
  if (!to || from.id === to.id) {
    throw new TelegramWalletChoiceError(context.wallets.filter(({ type }) => type === from.type || type === toType));
  }
  return { from_wallet_id: from.id, from_wallet: from.type, to_wallet_id: to.id, to_wallet: to.type };
}
