"use client";

import { useId, useRef, useState } from "react";
import styles from "./history.module.css";

export function TransferDelete({ id, workspaceId, disabled, onCommitted }: {
  id: string;
  workspaceId: string;
  disabled?: boolean;
  onCommitted: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function remove() {
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/transactions/${id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: workspaceId, type: "transfer" }),
      });
      const result = await response.json();
      if (!response.ok || result?.ok !== true) throw new Error("Transfer belum bisa dihapus. Coba lagi.");
      dialog.current?.close();
      onCommitted("Transfer berhasil dihapus.");
    } catch {
      setError("Transfer belum bisa dihapus. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button className={styles.neutralButton} type="button" aria-haspopup="dialog" disabled={disabled} onClick={() => {
        setError("");
        dialog.current?.showModal();
      }}>Hapus</button>
      <dialog ref={dialog} className={`${styles.dialog} ${styles.transferConfirm}`} aria-labelledby={title} onCancel={(event) => { if (pending) event.preventDefault(); }}>
        <div className={styles.dialogHeading}><h2 id={title}>Hapus Transfer</h2></div>
        <p>Saldo kedua dompet akan disesuaikan setelah transfer dihapus.</p>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.dialogActions}>
          <button className={styles.neutralButton} type="button" disabled={pending} onClick={() => dialog.current?.close()}>Batal</button>
          <button className={styles.deleteButton} type="button" disabled={pending} onClick={() => void remove()}>Hapus Transfer</button>
        </div>
      </dialog>
    </>
  );
}
