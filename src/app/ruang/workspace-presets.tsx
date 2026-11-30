"use client";

import { useEffect, useState } from "react";
import { formatRupiah } from "@/lib/format";
import type { WorkspacePresetAction, WorkspacePresets as PresetData } from "@/lib/workspace-presets-types";
import { EXPENSE_CATEGORIES } from "@/types/database";
import { PresetDialog, type PresetEditor } from "./preset-dialog";
import styles from "./workspace-presets.module.css";

type PresetResponse = { presets: PresetData; outcome?: "saved" | "deleted" } | { error: string };
type Notice = { section: "budget" | "template"; message: string };

const loadError = "Anggaran dan template belum bisa dimuat.";
const saveError = "Perubahan belum bisa disimpan. Coba lagi.";
const notices: Record<WorkspacePresetAction["action"], string> = {
  save_budget: "Batas anggaran disimpan.",
  delete_budget: "Batas anggaran dihapus.",
  save_template: "Template disimpan.",
  delete_template: "Template dihapus.",
};

export function WorkspacePresets({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const [data, setData] = useState<PresetData | null>(null);
  const [error, setError] = useState("");
  const [loadVersion, setLoadVersion] = useState(0);
  const [editor, setEditor] = useState<PresetEditor | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const available = EXPENSE_CATEGORIES.filter((category) => !data?.budgets.some((budget) => budget.category === category));

  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams({ workspace_id: workspaceId });

    async function loadPresets() {
      try {
        const response = await fetch(`/api/workspace-presets?${query}`, { cache: "no-store", signal: request.signal });
        const result: PresetResponse = await response.json();
        if (!response.ok || !("presets" in result) || result.presets.workspace_id !== workspaceId) throw new Error(loadError);
        if (!request.signal.aborted) setData(result.presets);
      } catch {
        if (!request.signal.aborted) setError(loadError);
      }
    }

    void loadPresets();
    return () => request.abort();
  }, [workspaceId, loadVersion]);

  function openEditor(next: PresetEditor) {
    setNotice(null);
    setEditor(next);
  }

  function retryLoad() {
    setError("");
    setLoadVersion((version) => version + 1);
  }

  async function commit(action: WorkspacePresetAction) {
    try {
      const response = await fetch("/api/workspace-presets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...action, workspace_id: workspaceId }),
      });
      const result: PresetResponse = await response.json();
      if (!response.ok || !("presets" in result) || result.presets.workspace_id !== workspaceId) {
        return "error" in result ? result.error : saveError;
      }
      setData(result.presets);
      setNotice({ section: action.action.endsWith("budget") ? "budget" : "template", message: notices[action.action] });
    } catch {
      return saveError;
    }
  }

  const loadStatus = error ? (
    <div className={styles.actions}>
      <p className={styles.error} role="alert">{error}</p>
      <button type="button" className={styles.secondaryButton} onClick={retryLoad}>Coba Lagi</button>
    </div>
  ) : null;

  return (
    <>
      <section id="batas-anggaran" className={styles.panel} aria-labelledby="batas-anggaran-title" data-reveal data-lift>
        <div className={styles.heading}>
          <div>
            <h2 id="batas-anggaran-title">Batas Anggaran Bulanan</h2>
            <p className={styles.meta}>{workspaceName}</p>
          </div>
          <button className={styles.primaryButton} type="button" disabled={!data || !available.length} onClick={() => openEditor({ kind: "budget" })}>
            Tambah Anggaran
          </button>
        </div>
        {loadStatus || (!data && <p role="status" className={styles.meta}>Memuat anggaran…</p>)}
        {notice?.section === "budget" && <p role="status" className={styles.notice}>{notice.message}</p>}
        {data?.budgets.length === 0 && <p className={styles.meta}>Belum ada batas anggaran.</p>}
        {data && data.budgets.length > 0 && (
          <ul className={styles.list}>
            {data.budgets.map((budget) => (
              <li key={budget.id} className={styles.row} data-budget-id={budget.id}>
                <dl>
                  <dt id={`budget-${budget.id}`}>{budget.category}</dt>
                  <dd className={styles.meta}>{formatRupiah(budget.monthly_limit)} per bulan</dd>
                </dl>
                <div className={styles.actions}>
                  <button type="button" className={styles.secondaryButton} aria-describedby={`budget-${budget.id}`} onClick={() => openEditor({ kind: "budget", budget })}>Ubah Anggaran</button>
                  <button type="button" className={styles.secondaryButton} aria-describedby={`budget-${budget.id}`} onClick={() => openEditor({ kind: "delete-budget", budget })}>Hapus Anggaran</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section id="template-cepat" className={styles.panel} aria-labelledby="template-cepat-title" data-reveal data-lift>
        <div className={styles.heading}>
          <div>
            <h2 id="template-cepat-title">Template Cepat</h2>
            <p className={styles.meta}>{workspaceName}</p>
          </div>
          <button className={styles.primaryButton} type="button" disabled={!data} onClick={() => openEditor({ kind: "template" })}>
            Tambah Template
          </button>
        </div>
        {loadStatus || (!data && <p className={styles.meta}>Memuat template…</p>)}
        {notice?.section === "template" && <p role="status" className={styles.notice}>{notice.message}</p>}
        {data?.templates.length === 0 && <p className={styles.meta}>Belum ada template cepat.</p>}
        {data && data.templates.length > 0 && (
          <ul className={styles.list}>
            {data.templates.map((template) => (
              <li key={template.id} className={styles.row} data-template-id={template.id}>
                <dl>
                  <dt id={`template-${template.id}`}>{template.name}</dt>
                  <dd className={styles.meta}>{template.type === "income" ? "Pemasukan" : "Pengeluaran"} · {formatRupiah(template.amount)} · {template.category}</dd>
                  {template.description && <dd className={styles.meta}>{template.description}</dd>}
                </dl>
                <div className={styles.actions}>
                  <button type="button" className={styles.secondaryButton} aria-describedby={`template-${template.id}`} onClick={() => openEditor({ kind: "template", template })}>Ubah Template</button>
                  <button type="button" className={styles.secondaryButton} aria-describedby={`template-${template.id}`} onClick={() => openEditor({ kind: "delete-template", template })}>Hapus Template</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {editor && <PresetDialog editor={editor} workspaceId={workspaceId} available={available} onClose={() => setEditor(null)} onCommit={commit} />}
    </>
  );
}
