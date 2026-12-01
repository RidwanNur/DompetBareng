"use client";

import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { TransactionEditor } from "@/components/transactions/transaction-editor";
import { TransferDelete } from "@/components/transactions/transfer-delete";
import editStyles from "@/components/transactions/history.module.css";
import { formatDate } from "@/lib/format";
import { signalTransactionRefresh } from "@/lib/transaction-refresh";
import type { CashFlowDashboardTransaction, DashboardTransaction } from "@/types/database";
import { DashboardAmount } from "./amount";
import styles from "./dashboard.module.css";

export function RecentTransactions({ workspaceId, transactions }: { workspaceId: string; transactions: DashboardTransaction[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState<CashFlowDashboardTransaction | null>(null);
  const [notice, setNotice] = useState("");

  function committed(message: string) {
    setEditing(null);
    setNotice(message);
    router.refresh();
    signalTransactionRefresh();
  }

  return (
    <section className={styles.recent} aria-labelledby="recent-title" data-reveal data-lift>
      <h2 id="recent-title">Transaksi Terakhir</h2>
      {notice && <p className={editStyles.notice} role="status">{notice}</p>}
      <ul id="transaction-list" className={styles.transactionList}>
        {transactions.length ? transactions.map((transaction) => {
          const incoming = transaction.type === "income";
          const transfer = transaction.type === "transfer";
          const crossRoom = transfer && Boolean(transaction.cross_direction);
          const category = crossRoom ? "Transfer Lintas Ruang" : transaction.category;
          const EntryIcon = transfer ? ArrowLeftRight : incoming ? ArrowDownLeft : ArrowUpRight;
          const directionStyle = transfer ? styles.transferIcon : incoming ? styles.incomeIcon : styles.expenseIcon;
          const amountColor = transfer ? styles.transferAmount : incoming ? styles.incomeAmount : styles.expenseAmount;
          const nominal = BigInt(transaction.amount);

          return (
            <li key={transaction.id} data-transaction-id={transaction.id} className={styles.transaction}>
              <span className={directionStyle} aria-hidden="true"><EntryIcon size={19} strokeWidth={1.7} /></span>
              <div className={styles.transactionCopy}>
                <p className={styles.transactionName}>{transaction.item}</p>
                <p className={styles.transactionMeta}>
                  {transfer ? `${transaction.from_wallet_name} → ${transaction.to_wallet_name}${transaction.item === category ? "" : ` · ${category}`}` : `${category} · ${transaction.wallet_name}`}
                </p>
                <p className={styles.transactionMeta}>
                  <time dateTime={transaction.occurred_at}>{formatDate(transaction.occurred_at)}</time>
                  {!crossRoom && <> · <span className={styles.recorder}>{transaction.recorded_by === "self" ? "Anda" : "Pasangan"}</span></>}
                </p>
              </div>
              <div className={styles.transactionActions}>
                <DashboardAmount className={`${styles.transactionAmount} ${amountColor}`} value={transaction.type === "expense" ? -nominal : nominal} showPlus={incoming} />
                {transaction.recorded_by === "self" && (transfer
                  ? !crossRoom && <TransferDelete id={transaction.id} workspaceId={workspaceId} onCommitted={committed} />
                  : <button className={editStyles.neutralButton} type="button" onClick={() => setEditing(transaction)}>Edit</button>)}
              </div>
            </li>
          );
        }) : <li className={styles.empty}>Belum ada transaksi di ruang ini.</li>}
      </ul>
      {editing && (
        <TransactionEditor
          key={editing.id}
          transaction={editing}
          workspaceId={workspaceId}
          onDismiss={() => setEditing(null)}
          onCommitted={committed}
        />
      )}
    </section>
  );
}
