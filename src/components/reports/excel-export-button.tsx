"use client";

import { FileSpreadsheet, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import styles from "./report.module.css";

const excelType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const failure = "Laporan Excel belum bisa diunduh. Coba lagi.";
const preparingLabel = "Menyiapkan Excel...";

function downloadFilename(disposition: string | null, month: string) {
  const match = /(?:^|;)\s*filename\s*=\s*(?:"([^"\r\n]+)"|([^;\r\n]+))/i.exec(disposition ?? "");
  const filename = (match?.[1] ?? match?.[2])?.trim();
  return filename && /^[^/\\\u0000-\u001f]+\.xlsx$/i.test(filename)
    ? filename : `SakuBareng_Laporan_${month}.xlsx`;
}

export function ExcelExportButton({ workspaceId, month, disabled }: {
  workspaceId?: string;
  month: string;
  disabled: boolean;
}) {
  const activeRequest = useRef<AbortController | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => () => activeRequest.current?.abort(), []);

  async function download() {
    if (!workspaceId || disabled || activeRequest.current) return;
    const request = new AbortController();
    activeRequest.current = request;
    setPreparing(true);
    setError("");

    try {
      const params = new URLSearchParams({ workspaceId, month });
      const response = await fetch(`/api/reports/export?${params}`, { cache: "no-store", signal: request.signal });
      if (!response.ok) {
        const result: { error?: unknown } | null = await response.json().catch(() => null);
        const message = typeof result?.error === "string" ? result.error.trim() : "";
        if (!request.signal.aborted) setError(message || failure);
        return;
      }
      if (response.headers.get("Content-Type")?.split(";", 1)[0].trim() !== excelType) throw new Error(failure);
      const workbook = await response.blob();
      if (request.signal.aborted) return;
      if (workbook.size === 0) throw new Error(failure);

      const url = URL.createObjectURL(workbook);
      const link = document.createElement("a");
      link.href = url;
      link.download = downloadFilename(response.headers.get("Content-Disposition"), month);
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      if (!request.signal.aborted) setError(failure);
    } finally {
      activeRequest.current = null;
      if (!request.signal.aborted) setPreparing(false);
    }
  }

  return (
    <>
      <button id="export-excel-btn" type="button" className={styles.excelButton}
        disabled={!workspaceId || disabled || preparing} aria-busy={preparing} onClick={() => void download()}>
        <FileSpreadsheet size={19} strokeWidth={1.8} aria-hidden="true" />
        <span>{preparing ? preparingLabel : "Export Excel"}</span>
      </button>
      <span className="sr-only" aria-live="polite">{preparing && preparingLabel}</span>
      {error && (
        <div className={styles.excelToast}>
          <p role="alert">{error}</p>
          <button type="button" aria-label="Tutup pemberitahuan" onClick={() => setError("")}><X size={20} aria-hidden="true" /></button>
        </div>
      )}
    </>
  );
}
