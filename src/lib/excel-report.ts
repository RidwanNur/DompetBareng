import "server-only";

import { Workbook, type CellValue, type FillPattern, type Worksheet } from "exceljs";
import type { MonthlyExcelData } from "@/lib/excel-report-data";
import { formatDateTime, formatMonth } from "@/lib/format";
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, type Rupiah } from "@/types/database";

const palette = {
  emerald: "FF065F46",
  slate: "FF0F172A",
  white: "FFFFFFFF",
  stripe: "FFF8FAFC",
  border: "FFE2E8F0",
  muted: "FF475569",
  income: "FF047857",
  expense: "FFB91C1C",
  transfer: "FF1D4ED8",
  note: "FFECFDF5",
};
const budgetColors = {
  "Melebihi Batas": { background: "FFFEE2E2", text: "FF991B1B" },
  "Mendekati Batas": { background: "FFFEF3C7", text: "FF92400E" },
  Aman: { background: "FFDCFCE7", text: "FF166534" },
  "Tanpa Batas": { background: "FFF1F5F9", text: "FF475569" },
} as const;
const typeLabels = { income: "Pemasukan", expense: "Pengeluaran", transfer: "Transfer" };
const moneyFormat = '"Rp"#,##0;-"Rp"#,##0;"Rp"0';
const percentFormat = "0.00%;-0.00%;0.00%";
const moneyWithoutZero = '"Rp"#,##0;-"Rp"#,##0;"-"';
const maxExcelInteger = 999_999_999_999_999n;
const detailSheetName = "Rincian Transaksi";
const detailHeaderRow = 4;
const detailFirstRow = detailHeaderRow + 1;

type Transaction = MonthlyExcelData["transactions"][number];
type FlowType = "income" | "expense";
type Totals = Record<keyof typeof typeLabels, bigint>;
type DetailRanges = { amount: string; type: string; category: string; recorder: string };

export class ExcelPrecisionError extends Error {
  constructor() {
    super("Nominal atau jumlah transaksi melebihi presisi angka Excel.");
    this.name = "ExcelPrecisionError";
  }
}

function excelAmount(value: Rupiah | bigint) {
  const amount = BigInt(value);
  if (amount > maxExcelInteger || amount < -maxExcelInteger) throw new ExcelPrecisionError();
  return Number(amount);
}

function sheetText(value: string) {
  // ExcelJS writes strings as text cells. Strip only characters that cannot be serialized to XML.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDFFF]/gu, "")
    .slice(0, 32_767).replace(/[\uD800-\uDBFF]$/, "");
}

function fill(argb: string): FillPattern {
  return { type: "pattern", pattern: "solid", fgColor: { argb } };
}

function mergedText(sheet: Worksheet, row: number, width: number, text: string) {
  sheet.mergeCells(row, 1, row, width);
  const cell = sheet.getCell(row, 1);
  cell.value = sheetText(text);
  return cell;
}

function band(sheet: Worksheet, row: number, columns: number, text: string, background: string, large = false) {
  const cell = mergedText(sheet, row, columns, text);
  cell.fill = fill(background);
  cell.font = { size: large ? 19 : 13, bold: true, color: { argb: palette.white } };
  cell.alignment = { vertical: "middle", indent: 1 };
  sheet.getRow(row).height = large ? 36 : 26;
}

function subtitle(sheet: Worksheet, row: number, columns: number, text: string) {
  const cell = mergedText(sheet, row, columns, text);
  cell.font = { size: 11, color: { argb: palette.muted } };
  cell.alignment = { vertical: "middle", indent: 1 };
  sheet.getRow(row).height = 22;
}

function tableHeader(sheet: Worksheet, rowNumber: number, labels: string[]) {
  const row = sheet.getRow(rowNumber);
  row.values = labels;
  row.height = 28;
  row.eachCell((cell) => {
    cell.fill = fill(palette.emerald);
    cell.font = { bold: true, color: { argb: palette.white } };
    cell.alignment = { vertical: "middle", wrapText: true };
  });
}

function section(sheet: Worksheet, row: number, title: string, labels: string[]) {
  band(sheet, row, 6, title, palette.slate);
  tableHeader(sheet, row + 1, labels);
  return row + 2;
}

function tableRow(sheet: Worksheet, rowNumber: number, columns: number, striped: boolean, values?: CellValue[]) {
  const row = sheet.getRow(rowNumber);
  if (values) row.values = values;
  row.height = 20;
  for (let column = 1; column <= columns; column++) {
    const cell = row.getCell(column);
    cell.fill = fill(striped ? palette.stripe : palette.white);
    cell.border = { bottom: { style: "thin", color: { argb: palette.border } } };
    cell.alignment = { vertical: "middle" };
  }
  return row;
}

function detailTotals(transactions: readonly Transaction[]) {
  const totals: Totals = { income: 0n, expense: 0n, transfer: 0n };
  const categories = { income: new Map<string, bigint>(), expense: new Map<string, bigint>() };
  const recorders = new Map<string, Record<FlowType, bigint>>();

  for (const entry of transactions) {
    const amount = BigInt(entry.amount);
    totals[entry.type] += amount;
    if (entry.type === "transfer") continue;
    const byCategory = categories[entry.type];
    byCategory.set(entry.category, (byCategory.get(entry.category) ?? 0n) + amount);
    if (entry.creator_name) {
      const byRecorder = recorders.get(entry.creator_name) ?? { income: 0n, expense: 0n };
      byRecorder[entry.type] += amount;
      recorders.set(entry.creator_name, byRecorder);
    }
  }
  return { totals, categories, recorders };
}

function detailColumns(shared: boolean) {
  return [
    { width: 7, maxWidth: 12 },
    { width: 15, maxWidth: 16 },
    { width: 16, maxWidth: 18 },
    { width: 19, maxWidth: 33 },
    { width: 28, maxWidth: 66 },
    { width: 17, maxWidth: 37 },
    ...(shared ? [{ width: 15, maxWidth: 30 }] : []),
    { width: 22, maxWidth: 26 },
  ];
}

function buildDetails(sheet: Worksheet, data: MonthlyExcelData, entries: readonly Transaction[], total: number) {
  const shared = data.workspace_type === "household";
  const labels = ["No", "Tanggal", "Tipe", "Kategori", "Deskripsi", "Dompet", ...(shared ? ["Pencatat"] : []), "Nominal"];
  const columns = detailColumns(shared);
  const amountColumn = shared ? "H" : "G";
  const lastRow = Math.max(detailFirstRow, detailFirstRow + entries.length - 1);
  band(sheet, 1, labels.length, "RINCIAN TRANSAKSI", palette.emerald, true);
  subtitle(sheet, 2, labels.length, `${data.workspace_name} · ${formatMonth(data.month)} · WIB`);
  tableHeader(sheet, detailHeaderRow, labels);
  sheet.autoFilter = `A${detailHeaderRow}:${amountColumn}${lastRow}`;

  entries.forEach((entry, index) => {
    const description = sheetText(entry.item);
    const date = entry.date < "1900-03-01" ? sheetText(entry.date) : new Date(entry.date + "T00:00:00Z");
    const texts = [
      typeLabels[entry.type], sheetText(entry.category), description, sheetText(entry.wallet_name),
      ...(shared ? [sheetText(entry.creator_name ?? "")] : []),
    ];
    const row = tableRow(sheet, detailFirstRow + index, labels.length, index % 2 === 1,
      [index + 1, date, ...texts, excelAmount(entry.amount)]);
    row.getCell(2).numFmt = "yyyy-mm-dd";
    row.getCell(5).alignment = { vertical: "middle", wrapText: true };
    const amount = row.getCell(labels.length);
    amount.numFmt = moneyFormat;
    amount.font = { color: { argb: palette[entry.type] }, bold: true };
    texts.forEach((text, column) => {
      const longestLine = Math.max(...text.split(/\r?\n/).map((line) => line.length));
      const sizing = columns[column + 2];
      sizing.width = Math.min(sizing.maxWidth, Math.max(sizing.width, longestLine + 3));
    });
  });
  columns.forEach(({ width }, index) => { sheet.getColumn(index + 1).width = width; });
  entries.forEach((entry, index) => {
    const capacity = columns[4].width - 4;
    const lines = entry.item.split(/\r?\n/).reduce((count, line) => count + Math.max(1, Math.ceil(line.length / capacity)), 0);
    sheet.getRow(detailFirstRow + index).height = Math.min(409, Math.max(20, 16 * lines + 4));
  });

  const totalRow = sheet.getRow(lastRow + 1);
  totalRow.height = 24;
  totalRow.getCell(1).value = "TOTAL";
  const totalCell = totalRow.getCell(labels.length);
  totalCell.value = { formula: `SUBTOTAL(9,${amountColumn}${detailFirstRow}:${amountColumn}${lastRow})`, result: total };
  totalCell.numFmt = moneyFormat;
  for (let column = 1; column <= labels.length; column++) {
    const cell = totalRow.getCell(column);
    cell.fill = fill(palette.slate);
    cell.font = { bold: true, color: { argb: palette.white } };
    cell.alignment = { vertical: "middle" };
  }

  const range = (column: string) => `'${detailSheetName}'!$${column}$${detailFirstRow}:$${column}$${lastRow}`;
  return { amount: range(amountColumn), type: range("C"), category: range("D"), recorder: range("G") };
}

function sumByType(ranges: DetailRanges, type: keyof typeof typeLabels, criteria = "") {
  return `SUMIFS(${ranges.amount},${ranges.type},"${typeLabels[type]}"${criteria})`;
}

function portion(amount: number, total: number) {
  return total ? amount / total : 0;
}

function cashFlow(sheet: Worksheet, data: MonthlyExcelData, ranges: DetailRanges, totals: Totals) {
  const previous = data.previous_month;
  const first = section(sheet, 5, "Ringkasan Arus Kas Utama", ["Metrik", "Bulan Ini", ...(previous ? ["Bulan Lalu", "Perubahan (%)"] : [])]);
  const income = excelAmount(totals.income);
  const expense = excelAmount(totals.expense);
  const net = income - expense;
  const transfer = excelAmount(totals.transfer);
  const rows = [
    { label: "Total Pemasukan", formula: sumByType(ranges, "income"), value: income, last: previous?.total_income, numberFormat: moneyFormat },
    { label: "Total Pengeluaran", formula: sumByType(ranges, "expense"), value: expense, last: previous?.total_expense, numberFormat: moneyFormat },
    { label: "Arus Kas Bersih", formula: "B7-B8", value: net, last: previous?.net_cash_flow, numberFormat: moneyFormat },
    { label: "Rasio Tabungan (%)", formula: 'IF(B7=0,"-",B9/B7)', value: income ? net / income : "-", numberFormat: percentFormat },
    { label: "Total Transfer Internal", formula: sumByType(ranges, "transfer"), value: transfer, last: previous?.total_transfer, numberFormat: moneyFormat },
  ];

  rows.forEach(({ label, formula, value, last, numberFormat }, index) => {
    const rowNumber = first + index;
    const row = tableRow(sheet, rowNumber, previous ? 4 : 2, index % 2 === 1);
    row.getCell(1).value = label;
    row.getCell(2).value = { formula, result: value };
    row.getCell(2).numFmt = numberFormat;
    if (!previous) return;

    const earlier = last !== undefined ? excelAmount(last)
      : BigInt(previous.total_income) !== 0n ? excelAmount(previous.net_cash_flow) / excelAmount(previous.total_income) : "-";
    row.getCell(3).value = last === undefined ? { formula: 'IF(C7=0,"-",C9/C7)', result: earlier } : earlier;
    row.getCell(3).numFmt = numberFormat;
    row.getCell(4).value = {
      formula: `IF(OR(NOT(ISNUMBER(B${rowNumber})),NOT(ISNUMBER(C${rowNumber})),C${rowNumber}=0),"-",(B${rowNumber}-C${rowNumber})/ABS(C${rowNumber}))`,
      result: typeof value === "number" && typeof earlier === "number" && earlier ? (value - earlier) / Math.abs(earlier) : "-",
    };
    row.getCell(4).numFmt = percentFormat;
  });
  return first + rows.length + 1;
}

function expenseSummary(
  sheet: Worksheet, rowNumber: number, data: MonthlyExcelData, ranges: DetailRanges, sums: ReturnType<typeof detailTotals>,
) {
  const first = section(sheet, rowNumber, "Rekap Pengeluaran per Kategori & Status Anggaran",
    ["Kategori", "Realisasi", "Porsi (%)", "Batas Anggaran", "Sisa / Selisih", "Status"]);
  const budgets = new Map(data.budgets.map((budget) => [budget.category, budget.monthly_limit]));
  const expense = excelAmount(sums.totals.expense);
  EXPENSE_CATEGORIES.forEach((category, index) => {
    const number = first + index;
    const spent = sums.categories.expense.get(category) ?? 0n;
    const limit = BigInt(budgets.get(category) ?? "0");
    const paid = excelAmount(spent);
    const status = !limit ? "Tanpa Batas" : spent >= limit ? "Melebihi Batas" : spent * 4n >= limit * 3n ? "Mendekati Batas" : "Aman";
    const row = tableRow(sheet, number, 6, index % 2 === 1, [
      category,
      { formula: sumByType(ranges, "expense", `,${ranges.category},$A${number}`), result: paid },
      { formula: `IF($B$8=0,0,B${number}/$B$8)`, result: portion(paid, expense) },
      excelAmount(limit),
      { formula: `IF(D${number}<=0,"-",D${number}-B${number})`, result: limit ? excelAmount(limit - spent) : "-" },
      {
        formula: `IF(D${number}<=0,"Tanpa Batas",IF(B${number}>=D${number},"Melebihi Batas",IF(B${number}>=D${number}*75%,"Mendekati Batas","Aman")))`,
        result: status,
      },
    ]);
    row.getCell(2).numFmt = moneyFormat;
    row.getCell(3).numFmt = percentFormat;
    row.getCell(4).numFmt = moneyWithoutZero;
    row.getCell(5).numFmt = moneyFormat;
    row.getCell(6).fill = fill(budgetColors[status].background);
    row.getCell(6).font = { bold: true, color: { argb: budgetColors[status].text } };
  });
  sheet.addConditionalFormatting({
    ref: `F${first}:F${first + EXPENSE_CATEGORIES.length - 1}`,
    rules: Object.entries(budgetColors).map(([status, colors], index) => ({
      type: "expression", priority: index + 1, formulae: [`F${first}="${status}"`],
      style: { fill: fill(colors.background), font: { bold: true, color: { argb: colors.text } } },
    })),
  });
  return first + EXPENSE_CATEGORIES.length + 1;
}

function incomeSummary(sheet: Worksheet, rowNumber: number, ranges: DetailRanges, sums: ReturnType<typeof detailTotals>) {
  const first = section(sheet, rowNumber, "Rekap Pemasukan per Kategori", ["Kategori Pemasukan", "Total", "Porsi (%)"]);
  const income = excelAmount(sums.totals.income);
  INCOME_CATEGORIES.forEach((category, index) => {
    const number = first + index;
    const total = excelAmount(sums.categories.income.get(category) ?? 0n);
    const row = tableRow(sheet, number, 3, index % 2 === 1, [
      category,
      { formula: sumByType(ranges, "income", `,${ranges.category},$A${number}`), result: total },
      { formula: `IF($B$7=0,0,B${number}/$B$7)`, result: portion(total, income) },
    ]);
    row.getCell(2).numFmt = moneyFormat;
    row.getCell(3).numFmt = percentFormat;
  });
  return first + INCOME_CATEGORIES.length + 1;
}

function memberSummary(
  sheet: Worksheet, rowNumber: number, data: MonthlyExcelData, ranges: DetailRanges, summaries: Map<string, Record<FlowType, bigint>>,
) {
  const first = section(sheet, rowNumber, "Rekap Kontribusi Anggota",
    ["Nama Anggota", "Total Pemasukan Dicatat", "Total Pengeluaran Dicatat", "Selisih Kontribusi"]);
  const names = new Set([...(data.members ?? []).map(({ name }) => name),
    ...data.transactions.flatMap(({ creator_name }) => creator_name ? [creator_name] : [])]);
  let number = first;
  for (const name of names) {
    const totals = summaries.get(name);
    const income = excelAmount(totals?.income ?? 0n);
    const expense = excelAmount(totals?.expense ?? 0n);
    // SUMIFS treats wildcard characters in names as patterns unless escaped.
    const exactName = `"="&SUBSTITUTE(SUBSTITUTE(SUBSTITUTE($A${number},"~","~~"),"*","~*"),"?","~?")`;
    const memberFormula = (type: FlowType) => sumByType(ranges, type, `,${ranges.recorder},${exactName}`);
    const row = tableRow(sheet, number, 4, (number - first) % 2 === 1, [
      sheetText(name),
      { formula: memberFormula("income"), result: income },
      { formula: memberFormula("expense"), result: expense },
      { formula: `B${number}-C${number}`, result: income - expense },
    ]);
    for (let column = 2; column <= 4; column++) row.getCell(column).numFmt = moneyFormat;
    number++;
  }
  return number + 1;
}

function walletSnapshot(sheet: Worksheet, rowNumber: number, data: MonthlyExcelData) {
  const first = section(sheet, rowNumber, "Snapshot Saldo Dompet Saat Ini", ["Dompet", "Saldo Saat Ini", "Status"]);
  data.wallet_balances.forEach(({ wallet_name, balance, archived }, index) => {
    const row = tableRow(sheet, first + index, 3, index % 2 === 1,
      [sheetText(wallet_name), excelAmount(balance), archived ? "Arsip" : "Aktif"]);
    row.getCell(2).numFmt = moneyFormat;
  });
  return first + data.wallet_balances.length + 1;
}

function reportFilename(data: MonthlyExcelData) {
  const name = data.workspace_name.normalize("NFKD").replace(/[^a-z0-9]/gi, "").slice(0, 64);
  const room = name || (data.workspace_type === "household" ? "RumahTangga" : "Pribadi");
  return `SakuBareng_Laporan_${room}_${data.month}.xlsx`;
}

export async function buildMonthlyExcelBuffer(data: MonthlyExcelData, printedAt = new Date()): Promise<{ buffer: Buffer; filename: string }> {
  const shared = data.workspace_type === "household";
  // Keep the database's created_at ordering among rows on the same WIB date.
  const entries = [...data.transactions].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const sums = detailTotals(entries);
  const total = excelAmount(sums.totals.income + sums.totals.expense + sums.totals.transfer);
  if (excelAmount(data.total_income) !== excelAmount(sums.totals.income) ||
    excelAmount(data.total_expense) !== excelAmount(sums.totals.expense) ||
    excelAmount(data.total_transfer) !== excelAmount(sums.totals.transfer) ||
    excelAmount(data.net_cash_flow) !== excelAmount(sums.totals.income - sums.totals.expense)) {
    throw new Error("Rincian transaksi tidak cocok dengan total laporan.");
  }
  const workbook = new Workbook();
  workbook.creator = "SakuBareng";
  workbook.created = printedAt;
  workbook.calcProperties.fullCalcOnLoad = true;
  const summary = workbook.addWorksheet("Ringkasan", {
    views: [{ showGridLines: false }], properties: { tabColor: { argb: palette.emerald } },
  });
  const details = workbook.addWorksheet(detailSheetName, {
    views: [{ state: "frozen", xSplit: 0, ySplit: detailHeaderRow, showGridLines: false }],
    properties: { tabColor: { argb: palette.slate } },
  });
  [38, 27, 31, 26, 24, 26].forEach((width, index) => { summary.getColumn(index + 1).width = width; });
  const ranges = buildDetails(details, data, entries, total);
  band(summary, 1, 6, "LAPORAN KEUANGAN BULANAN — SAKUBARENG", palette.emerald, true);
  subtitle(summary, 2, 6, `Ruang ${data.workspace_name} · Periode ${formatMonth(data.month)}`);
  subtitle(summary, 3, 6, `Waktu Cetak ${formatDateTime(printedAt.toISOString())} WIB`);
  let row = cashFlow(summary, data, ranges, sums.totals);
  row = expenseSummary(summary, row, data, ranges, sums);
  row = incomeSummary(summary, row, ranges, sums);
  if (shared) row = memberSummary(summary, row, data, ranges, sums.recorders);
  row = walletSnapshot(summary, row, data);
  if (data.analysis_narrative?.trim()) {
    band(summary, row, 6, "Sorotan AI", palette.slate);
    const note = mergedText(summary, row + 1, 6, data.analysis_narrative);
    note.fill = fill(palette.note);
    note.alignment = { vertical: "middle", wrapText: true, indent: 1 };
    const lines = data.analysis_narrative.split(/\r?\n/).reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 118)), 0);
    summary.getRow(row + 1).height = Math.min(409, Math.max(48, lines * 17 + 12));
  }
  return { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), filename: reportFilename(data) };
}
