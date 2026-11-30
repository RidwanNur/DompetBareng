"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { subscribeToWorkspaceRefresh, transactionRefreshChannel } from "@/lib/transaction-refresh";
import { ExcelExportButton } from "./excel-export-button";
import styles from "./report.module.css";

export function ReportControls({ month, workspaceId }: { month: string; workspaceId?: string }) {
  const router = useRouter();
  const [selectedMonth, setSelectedMonth] = useState(month);
  const [pending, navigate] = useTransition();

  useEffect(() => {
    function refreshReport() {
      if (document.visibilityState === "visible") router.refresh();
    }

    const unsubscribe = subscribeToWorkspaceRefresh(workspaceId, refreshReport);
    window.addEventListener("focus", refreshReport);
    document.addEventListener("visibilitychange", refreshReport);
    let channel: BroadcastChannel | undefined;
    try {
      if (typeof BroadcastChannel === "function") {
        channel = new BroadcastChannel(transactionRefreshChannel);
        channel.addEventListener("message", refreshReport);
      }
    } catch {
      // Laporan tetap menyegarkan data saat jendela kembali aktif.
    }
    return () => {
      window.removeEventListener("focus", refreshReport);
      document.removeEventListener("visibilitychange", refreshReport);
      unsubscribe();
      channel?.close();
    };
  }, [router, workspaceId]);

  return (
    <div className={styles.headerControls}>
      <label className={styles.period}>
        Bulan
        <input name="month" type="month" value={selectedMonth} aria-busy={pending} onChange={(event) => {
          const selected = event.target.value;
          setSelectedMonth(selected);
          if (/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/.test(selected)) {
            navigate(() => router.replace("/laporan?month=" + selected, { scroll: false }));
          }
        }} />
      </label>
      <ExcelExportButton workspaceId={workspaceId} month={month} disabled={pending || selectedMonth !== month} />
    </div>
  );
}
