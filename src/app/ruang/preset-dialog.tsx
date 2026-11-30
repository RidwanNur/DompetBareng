"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useEntryWallets } from "@/components/transactions/manual-input";
import {
  templateDescriptionLimit,
  templateNameLimit,
  type CategoryBudget,
  type TransactionTemplate,
  type WorkspacePresetAction,
} from "@/lib/workspace-presets-types";
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES } from "@/types/database";
import styles from "./workspace-presets.module.css";

export type PresetEditor =
  | { kind: "budget"; budget?: CategoryBudget }
  | { kind: "template"; template?: TransactionTemplate }
  | { kind: "delete-budget"; budget: CategoryBudget }
  | { kind: "delete-template"; template: TransactionTemplate };

type FormProps = { pending: boolean; onSave: (action: WorkspacePresetAction) => void };

function BudgetForm({ budget, available, pending, onSave }: FormProps & {
  budget?: CategoryBudget;
  available: readonly CategoryBudget["category"][];
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const category = budget?.category ?? available.find((entry) => entry === fields.get("category"));
    if (category) onSave({ action: "save_budget", category, monthly_limit: String(fields.get("monthly_limit") ?? "") });
  }

  return (
    <form className={styles.form} onSubmit={submit} aria-busy={pending}>
      <label className={styles.field}>
        Kategori Pengeluaran
        <select name="category" defaultValue={budget?.category ?? ""} required disabled={pending || Boolean(budget)}>
          <option value="" disabled>Pilih kategori</option>
          {(budget ? [budget.category] : available).map((category) => <option key={category} value={category}>{category}</option>)}
        </select>
      </label>
      <label className={styles.field}>
        Batas Bulanan (Rp)
        <input name="monthly_limit" defaultValue={budget?.monthly_limit} inputMode="numeric" pattern="[1-9][0-9]*" maxLength={19} required disabled={pending} />
      </label>
      <button type="submit" className={styles.primaryButton} disabled={pending}>Simpan Anggaran</button>
    </form>
  );
}

function TemplateForm({ workspaceId, template, pending, onSave }: FormProps & {
  workspaceId: string;
  template?: TransactionTemplate;
}) {
  const { list, status, loaded } = useEntryWallets(workspaceId);
  const [type, setType] = useState<TransactionTemplate["type"]>(template?.type ?? "expense");
  const [wallet, setWallet] = useState(template?.wallet_id ?? "");
  const walletValue = list.some(({ id }) => id === wallet) ? wallet : "";
  const categories = type === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!loaded) return;
    const fields = new FormData(event.currentTarget);
    const category = categories.find((entry) => entry === fields.get("category"));
    if (!category) return;
    onSave({
      action: "save_template", template_id: template?.id ?? null,
      name: String(fields.get("name") ?? "").trim(), type, category,
      amount: String(fields.get("amount") ?? ""), wallet_id: walletValue || null,
      description: String(fields.get("description") ?? "").trim() || null,
    });
  }

  return (
    <form className={styles.form} onSubmit={submit} aria-busy={pending}>
      <label className={styles.field}>
        Nama Template
        <input name="name" defaultValue={template?.name} maxLength={templateNameLimit} required disabled={pending} />
      </label>
      <div className={styles.formGrid}>
        <label className={styles.field}>
          Tipe
          <select name="type" value={type} onChange={(event) => setType(event.target.value === "income" ? "income" : "expense")} disabled={pending}>
            <option value="expense">Pengeluaran</option>
            <option value="income">Pemasukan</option>
          </select>
        </label>
        <label className={styles.field}>
          Nominal (Rp)
          <input name="amount" defaultValue={template?.amount} inputMode="numeric" pattern="[1-9][0-9]*" maxLength={19} required disabled={pending} />
        </label>
        <label className={styles.field}>
          Kategori
          <select name="category" key={type} defaultValue={template?.type === type ? template.category : ""} required disabled={pending}>
            <option value="" disabled>Pilih kategori</option>
            {categories.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <label className={styles.field}>
          Dompet
          <select name="wallet_id" value={walletValue} onChange={(event) => setWallet(event.target.value)} disabled={pending || !loaded}>
            <option value="">Dompet default ruang</option>
            {list.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      </div>
      <label className={styles.field}>
        Catatan (opsional)
        <textarea name="description" defaultValue={template?.description ?? ""} rows={2} maxLength={templateDescriptionLimit} disabled={pending} />
      </label>
      {status}
      <button type="submit" className={styles.primaryButton} disabled={pending || !loaded}>Simpan Template</button>
    </form>
  );
}

function titleFor(editor: PresetEditor) {
  switch (editor.kind) {
    case "budget": return editor.budget ? "Ubah Anggaran" : "Tambah Anggaran";
    case "template": return editor.template ? "Ubah Template" : "Tambah Template";
    case "delete-budget": return "Hapus Anggaran";
    case "delete-template": return "Hapus Template";
  }
}

export function PresetDialog({ editor, workspaceId, available, onClose, onCommit }: {
  editor: PresetEditor;
  workspaceId: string;
  available: readonly CategoryBudget["category"][];
  onClose: () => void;
  onCommit: (action: WorkspacePresetAction) => Promise<string | undefined>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);
  const title = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  async function save(action: WorkspacePresetAction) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const message = await onCommit(action);
      if (message) setError(message);
      else dialog.current?.close();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <dialog ref={dialog} id="workspace-preset-dialog" className={styles.dialog} aria-labelledby={title} onClose={onClose}
      onCancel={(event) => { if (inFlight.current) event.preventDefault(); }}>
      <div className={styles.dialogHeading}>
        <h2 id={title}>{titleFor(editor)}</h2>
        <button className={styles.close} type="button" aria-label="Tutup" disabled={pending} onClick={() => dialog.current?.close()}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      {editor.kind === "budget" && <BudgetForm budget={editor.budget} available={available} pending={pending} onSave={save} />}
      {editor.kind === "template" && <TemplateForm template={editor.template} workspaceId={workspaceId} pending={pending} onSave={save} />}
      {(editor.kind === "delete-budget" || editor.kind === "delete-template") && (
        <>
          <p>Hapus {editor.kind === "delete-budget" ? `batas anggaran ${editor.budget.category}` : `template ${editor.template.name}`}?</p>
          <div className={styles.actions}>
            <button className={styles.secondaryButton} type="button" disabled={pending} onClick={() => dialog.current?.close()}>Batal</button>
            <button className={styles.deleteButton} type="button" disabled={pending} onClick={() => void save(editor.kind === "delete-budget"
              ? { action: "delete_budget", category: editor.budget.category }
              : { action: "delete_template", template_id: editor.template.id })}>
              {titleFor(editor)}
            </button>
          </div>
        </>
      )}
      {error && <p className={styles.error} role="alert">{error}</p>}
    </dialog>
  );
}
