"use client";

import { Zap } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { TransactionTemplate, WorkspacePresets } from "@/lib/workspace-presets-types";
import styles from "./quick-input.module.css";

const templateSettings = "/ruang#template-cepat";

export function QuickTemplates({ workspaceId, pending, onPick }: {
  workspaceId: string;
  pending: boolean;
  onPick: (template: TransactionTemplate) => void;
}) {
  const [result, setResult] = useState<TransactionTemplate[] | "failed" | null>(null);

  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams({ workspace_id: workspaceId });

    async function load() {
      try {
        const response = await fetch(`/api/workspace-presets?${params}`, { cache: "no-store", signal: request.signal });
        const payload = await response.json() as { presets?: WorkspacePresets };
        if (!response.ok || payload.presets?.workspace_id !== workspaceId || !Array.isArray(payload.presets.templates)) {
          throw new Error("Template belum bisa dimuat.");
        }
        if (!request.signal.aborted) setResult(payload.presets.templates);
      } catch {
        if (!request.signal.aborted) setResult("failed");
      }
    }

    void load();
    return () => request.abort();
  }, [workspaceId]);

  if (result === null) return <p className={styles.templateHint} role="status">Memuat template…</p>;
  if (result === "failed") return <p className={styles.templateHint}>Template belum bisa dimuat. <Link href={templateSettings}>Kelola</Link></p>;
  if (!result.length) return <p className={styles.templateHint}>Belum ada template. <Link href={templateSettings}>Buat Template</Link></p>;

  return (
    <div className={styles.templateBar}>
      <div className={styles.templateChips} role="group" aria-label="Template Cepat">
        {result.map((template) => (
          <button key={template.id} className={styles.templateChip} type="button" disabled={pending} onClick={() => onPick(template)}>
            <Zap size={16} aria-hidden="true" />
            <span>{template.name}</span>
          </button>
        ))}
      </div>
      <Link className={styles.templateManage} href={templateSettings}>Kelola</Link>
    </div>
  );
}
