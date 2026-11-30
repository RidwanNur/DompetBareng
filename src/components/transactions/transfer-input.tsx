"use client";

import { useState, type FormEvent } from "react";
import { currentTransactionDate } from "@/lib/transaction-date";
import { useEntryWallets } from "./manual-input";
import styles from "./quick-input.module.css";

export type TransferInputData = {
  from_wallet_id: string;
  to_wallet_id: string;
  amount: string;
  occurred_at: string;
  note: string;
};

export function TransferInput({ workspaceId, pending, onSave }: {
  workspaceId: string;
  pending: boolean;
  onSave: (input: TransferInputData) => void;
}) {
  const { list, status, loaded } = useEntryWallets(workspaceId);
  const [openedAt] = useState(() => new Date());
  const today = currentTransactionDate(openedAt);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const walletsUnavailable = pending || list.length < 2;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!from || !to || from === to) return;
    const fields = new FormData(event.currentTarget);
    const date = String(fields.get("date") ?? "");
    onSave({
      from_wallet_id: from,
      to_wallet_id: to,
      amount: String(fields.get("amount") ?? ""),
      occurred_at: date === today ? openedAt.toISOString() : `${date}T00:00:00+07:00`,
      note: String(fields.get("note") ?? "").trim(),
    });
  }

  return (
    <form className={styles.form} onSubmit={submit} aria-busy={pending}>
      <div className={styles.manualFields}>
        <label className={styles.field}>
          Dompet Asal
          <select name="from_wallet_id" value={from} onChange={(event) => setFrom(event.target.value)} required disabled={walletsUnavailable}>
            <option value="" disabled>Pilih dompet asal</option>
            {list.map(({ id, name }) => <option key={id} value={id} disabled={id === to}>{name}</option>)}
          </select>
        </label>
        <label className={styles.field}>
          Dompet Tujuan
          <select name="to_wallet_id" value={to} onChange={(event) => setTo(event.target.value)} required disabled={walletsUnavailable}>
            <option value="" disabled>Pilih dompet tujuan</option>
            {list.map(({ id, name }) => <option key={id} value={id} disabled={id === from}>{name}</option>)}
          </select>
        </label>
        <label className={styles.field}>
          Nominal (Rp)
          <input name="amount" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={19} required disabled={pending} />
        </label>
        <label className={styles.field}>
          Tanggal
          <input name="date" type="date" defaultValue={today} required disabled={pending} />
        </label>
      </div>
      <label className={styles.field}>
        Catatan (opsional)
        <input name="note" maxLength={120} disabled={pending} />
      </label>
      {status}
      {loaded && list.length < 2 && <p className={styles.error} role="status">Transfer memerlukan dua dompet aktif di ruang ini.</p>}
      <button className={styles.submit} type="submit" disabled={walletsUnavailable}>Catat Sekarang</button>
    </form>
  );
}
