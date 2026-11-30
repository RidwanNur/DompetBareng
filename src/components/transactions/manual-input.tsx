"use client";

import { useEffect, useState, type FormEvent } from "react";
import { currentTransactionDate } from "@/lib/transaction-date";
import type { TransactionTemplate } from "@/lib/workspace-presets-types";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  type Transaction,
  type WalletOverview,
  type WalletType,
} from "@/types/database";
import styles from "./quick-input.module.css";

export type ManualTransactionInput = {
  item: string;
  amount: string;
  type: Transaction["type"];
  category: string;
  wallet_id: string;
  wallet_type: WalletType;
  occurred_at: string;
  note?: string;
};

type Wallets = { list: WalletOverview["wallets"] } | { error: string };

const unavailable = "Pilihan dompet belum bisa dimuat. Coba lagi.";

export function useEntryWallets(workspaceId: string) {
  const [wallets, setWallets] = useState<Wallets | null>(null);
  const [reload, setReload] = useState(0);
  const list = wallets && "list" in wallets ? wallets.list : [];

  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams({ workspace_id: workspaceId });

    async function loadWallets() {
      try {
        const response = await fetch(`/api/wallets?${query}`, { cache: "no-store", signal: request.signal });
        const result = await response.json();
        if (!response.ok || result?.overview?.workspace_id !== workspaceId) throw new Error(unavailable);
        const overview = result.overview as WalletOverview;
        if (!request.signal.aborted) setWallets({ list: overview.wallets.filter((wallet) => !wallet.archived) });
      } catch {
        if (!request.signal.aborted) setWallets({ error: unavailable });
      }
    }

    void loadWallets();
    return () => request.abort();
  }, [workspaceId, reload]);

  return {
    list,
    status: !wallets ? <p className={styles.progress} role="status">Memuat dompet…</p> : "error" in wallets ? (
      <div className={styles.failure}>
        <p className={styles.error} role="alert">{wallets.error}</p>
        <button type="button" className={styles.secondary} onClick={() => { setWallets(null); setReload((version) => version + 1); }}>Coba Lagi</button>
      </div>
    ) : null,
    loaded: wallets !== null && "list" in wallets,
  };
}

export function ManualInput({ workspaceId, type, template, pending, onSave }: {
  workspaceId: string;
  type: Transaction["type"];
  template?: TransactionTemplate;
  pending: boolean;
  onSave: (input: ManualTransactionInput) => void;
}) {
  const { list, status, loaded } = useEntryWallets(workspaceId);
  const categories = type === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
  const [chosenWallet, chooseWallet] = useState<string>();
  const [today] = useState(() => currentTransactionDate());
  const templateWallet = template && (
    list.find(({ id }) => id === template.wallet_id) ??
    list.find(({ type, name }) => type === "cash" && name === "Tunai") ??
    list.find(({ type }) => type === "cash") ?? list[0]
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const wallet = list.find(({ id }) => id === fields.get("wallet_id"));
    if (!wallet) return;
    onSave({
      item: String(fields.get("item") ?? "").trim(),
      amount: String(fields.get("amount") ?? ""),
      type,
      category: String(fields.get("category") ?? ""),
      wallet_id: wallet.id,
      wallet_type: wallet.type,
      occurred_at: String(fields.get("date") ?? ""),
      note: String(fields.get("note") ?? "").trim() || undefined,
    });
  }

  return (
    <form className={styles.form} onSubmit={submit} aria-busy={pending}>
      <label className={styles.field}>
        Nama transaksi
        <input name="item" defaultValue={template?.name} required maxLength={120} disabled={pending} />
      </label>
      <div className={styles.manualFields}>
        <label className={styles.field}>
          Nominal (Rp)
          <input name="amount" defaultValue={template?.amount} inputMode="numeric" pattern="[1-9][0-9]*" maxLength={19} required disabled={pending} />
        </label>
        <label className={styles.field}>
          Kategori
          <select name="category" defaultValue={template?.category ?? ""} required disabled={pending}>
            <option value="" disabled>Pilih kategori</option>
            {categories.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <label className={styles.field}>
          Dompet
          <select name="wallet_id" value={chosenWallet ?? templateWallet?.id ?? ""} onChange={(event) => chooseWallet(event.target.value)} required disabled={pending || !list.length}>
            <option value="" disabled>Pilih dompet</option>
            {list.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label className={styles.field}>
          Tanggal
          <input name="date" type="date" defaultValue={today} required disabled={pending} />
        </label>
      </div>
      <label className={styles.field}>
        Catatan (opsional)
        <input name="note" defaultValue={template?.description ?? ""} maxLength={400} disabled={pending} />
      </label>
      {status}
      {loaded && !list.length && <p className={styles.error} role="status">Belum ada dompet aktif di ruang ini.</p>}
      <button className={styles.submit} type="submit" disabled={pending || !list.length}>{template ? "Simpan" : "Simpan Transaksi"}</button>
    </form>
  );
}
