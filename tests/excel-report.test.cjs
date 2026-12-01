const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { after, beforeEach, test } = require("node:test");
const { Workbook } = require("exceljs");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const originalLoad = Module._load;
const originalTs = require.extensions[".ts"];
const uuid = (index) => `90000000-0000-0000-0000-${String(index).padStart(12, "0")}`;
const workspaceId = uuid(1);
const month = "2026-11";
const filename = "SakuBareng_Laporan_RumahTangga_2026-11.xlsx";
const printedAt = new Date("2026-11-30T18:45:00.000Z");
const workbookMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const worksheetNames = ["Ringkasan", "Rincian Transaksi"];
const description = '=HYPERLINK("https://example.invalid","Catatan")';

function fixture(workspaceType = "household") {
  const shared = workspaceType === "household";
  const entry = (id, date, type, category, item, wallet, amount, name) => ({
    id: uuid(id), date, type, category, item, wallet_name: wallet, amount,
    ...(shared && { creator_name: name }),
  });
  return {
    workspace_id: workspaceId,
    workspace_name: shared ? "Rumah Tangga" : "Pribadi",
    workspace_type: workspaceType,
    month,
    total_income: "1000000",
    total_expense: "360000",
    net_cash_flow: "640000",
    total_transfer: "200000",
    previous_month: { month: "2026-10", total_income: "800000", total_expense: "250000", net_cash_flow: "550000", total_transfer: "0" },
    budgets: [
      { category: "Makan & Minum", monthly_limit: "200000" },
      { category: "Tagihan & Utilitas", monthly_limit: "100000" },
      { category: "Transportasi", monthly_limit: "400000" },
    ],
    wallet_balances: [
      { wallet_id: uuid(2), wallet_name: "Bank", balance: "650000", archived: false },
      { wallet_id: uuid(3), wallet_name: "Tunai", balance: "-10000", archived: false },
    ],
    analysis_narrative: "Pengeluaran masih di bawah pemasukan.\nTinjau tagihan rutin.",
    ...(shared && { members: [{ name: "Ayu" }, { name: "Raka?" }] }),
    transactions: [
      entry(4, "2026-11-01", "income", "Gaji", "Gaji bulanan", "Bank", "1000000", "Ayu"),
      entry(5, "2026-11-02", "expense", "Makan & Minum", description, "Tunai", "160000", "Raka?"),
      entry(6, "2026-11-02", "transfer", "Transfer", "Mutasi internal", "Bank → Tunai", "200000", "Ayu"),
      entry(7, "2026-11-12", "expense", "Tagihan & Utilitas", "Tagihan listrik", "Bank", "200000", "Ayu"),
    ],
  };
}

let signedIn;
let rpcData;
let calls;

Module._load = function loadFixture(name, ...args) {
  if (name === "server-only") return {};
  if (name === "@/lib/supabase/server") return {
    createClient: async () => ({
      auth: { getUser: async () => ({ data: { user: signedIn ? { id: uuid(9) } : null }, error: null }) },
      rpc: async (fn, params) => {
        calls.push({ fn, params });
        return { data: rpcData, error: null };
      },
    }),
  };
  const filename = name.startsWith("@/") ? path.join(root, "src", name.slice(2) + ".ts") : name;
  return originalLoad.call(this, filename, ...args);
};

require.extensions[".ts"] = (module, filename) => {
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions }).outputText, filename);
};

const { buildMonthlyExcelBuffer, ExcelPrecisionError } = require("../src/lib/excel-report.ts");
const { GET } = require("../src/app/api/reports/export/route.ts");

beforeEach(() => {
  signedIn = true;
  rpcData = fixture();
  calls = [];
});

after(() => {
  Module._load = originalLoad;
  if (originalTs) require.extensions[".ts"] = originalTs;
  else delete require.extensions[".ts"];
});

async function readWorkbook(buffer) {
  assert.ok(Buffer.isBuffer(buffer));
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer);
  assert.deepEqual(workbook.worksheets.map(({ name }) => name), worksheetNames);
  return workbook;
}

function matchingRows(sheet, label, column = 1) {
  const matches = [];
  sheet.eachRow((row) => {
    if (row.getCell(column).text === label) matches.push(row);
  });
  return matches;
}

function formula(cell, pattern, expected) {
  assert.match(cell.formula, pattern, cell.address);
  assert.equal(cell.result, expected, cell.address);
}

function exportRequest(workspace = workspaceId, period = month) {
  return new Request(`https://fixture.example.test/api/reports/export?${new URLSearchParams({ workspaceId: workspace, month: period })}`);
}

for (const workspaceType of ["household", "personal"]) {
  test(`ExcelJS round-trip for ${workspaceType}, preserving actual formulas and table controls`, async () => {
    const { buffer, filename: resultName } = await buildMonthlyExcelBuffer(fixture(workspaceType), printedAt);
    const shared = workspaceType === "household";
    assert.equal(resultName, shared ? filename : "SakuBareng_Laporan_Pribadi_2026-11.xlsx");
    const [summary, detail] = (await readWorkbook(buffer)).worksheets;
    const amountColumn = shared ? "H" : "G";
    assert.equal(summary.getCell("A1").text, "LAPORAN KEUANGAN BULANAN — SAKUBARENG");
    assert.equal(detail.views[0].state, "frozen");
    assert.equal(detail.views[0].ySplit, 4);
    assert.equal(detail.autoFilter, `A4:${amountColumn}8`);
    assert.deepEqual(detail.getRow(4).values.slice(1), [
      "No", "Tanggal", "Tipe", "Kategori", "Deskripsi", "Dompet", ...(shared ? ["Pencatat"] : []), "Nominal",
    ]);
    assert.equal(detail.getCell("B5").value.toISOString().slice(0, 10), "2026-11-01");
    assert.equal(detail.getCell("B5").numFmt, "yyyy-mm-dd");
    assert.equal(detail.getCell("F7").text, "Bank → Tunai");
    assert.equal(detail.getCell("E6").value, description);
    assert.equal(detail.getCell("E6").formula, undefined);
    assert.equal(detail.getCell("E6").alignment.wrapText, true);
    assert.equal(detail.getCell(`${amountColumn}6`).numFmt, '"Rp"#,##0;-"Rp"#,##0;"Rp"0');
    assert.equal(detail.getCell(`${amountColumn}7`).font.color.argb, "FF1D4ED8");
    formula(matchingRows(detail, "TOTAL")[0].getCell(amountColumn), /^SUBTOTAL\(9,/, 1560000);

    formula(matchingRows(summary, "Total Pemasukan")[0].getCell(2), /^SUMIF(?:S)?\(/, 1000000);
    const expense = matchingRows(summary, "Total Pengeluaran")[0];
    formula(expense.getCell(2), /^SUMIF(?:S)?\(/, 360000);
    assert.equal(expense.getCell(3).value, 250000);
    assert.match(expense.getCell(4).formula, /^IF\(/);
    assert.equal(matchingRows(summary, "Arus Kas Bersih")[0].getCell(2).result, 640000);
    formula(matchingRows(summary, "Total Transfer Internal")[0].getCell(2), /^SUMIF(?:S)?\(/, 200000);
    for (const [category, realized, status] of [
      ["Makan & Minum", 160000, "Mendekati Batas"], ["Tagihan & Utilitas", 200000, "Melebihi Batas"],
      ["Transportasi", 0, "Aman"], ["Belanja Harian", 0, "Tanpa Batas"],
    ]) {
      const categoryRow = matchingRows(summary, category)[0];
      formula(categoryRow.getCell(2), /^SUMIFS\(/, realized);
      formula(categoryRow.getCell(6), /^IF\(/, status);
    }
    formula(matchingRows(summary, "Gaji")[0].getCell(2), /^SUMIFS\(/, 1000000);
    assert.equal(matchingRows(summary, "Ayu").length, shared ? 1 : 0);
    if (shared) {
      formula(matchingRows(summary, "Ayu")[0].getCell(2), /^SUMIFS\(/, 1000000);
      formula(matchingRows(summary, "Raka?")[0].getCell(3), /^SUMIFS\(/, 160000);
      assert.match(matchingRows(summary, "Raka?")[0].getCell(3).formula, /SUBSTITUTE\(/);
    }
    assert.equal(matchingRows(summary, "Bank")[0].getCell(2).value, 650000);
    const ai = matchingRows(summary, fixture().analysis_narrative)[0];
    assert.equal(ai.getCell(1).alignment.wrapText, true);
  });
}

test("an empty month opens and contains no invalid cash flow or subtotal formulas", async () => {
  const data = {
    ...fixture("personal"), previous_month: null, transactions: [], analysis_narrative: null,
    total_income: "0", total_expense: "0", net_cash_flow: "0", total_transfer: "0",
  };
  const { buffer } = await buildMonthlyExcelBuffer(data, printedAt);
  const [summary, detail] = (await readWorkbook(buffer)).worksheets;
  const income = matchingRows(summary, "Total Pemasukan")[0];
  formula(income.getCell(2), /^SUMIF(?:S)?\(/, 0);
  assert.equal(income.getCell(3).value, null);
  formula(matchingRows(detail, "TOTAL")[0].getCell("G"), /^SUBTOTAL\(9,/, 0);
  assert.equal(detail.views[0].ySplit, 4);
  assert.ok(detail.autoFilter);
  summary.eachRow((row) => row.eachCell((cell) => assert.notEqual(cell.type, 10, `Excel error in ${cell.address}`)));
});

test("a private-room transfer from a partner stays separate from income and expenses in the export", async () => {
  const data = {
    ...fixture("personal"), previous_month: null, analysis_narrative: null,
    total_income: "0", total_expense: "0", net_cash_flow: "0", total_transfer: "1000000",
    transactions: [{
      id: uuid(10), date: "2026-11-02", type: "transfer", category: "Transfer",
      item: "Transfer dari Pasangan", wallet_name: "Pribadi pasangan → Bank lokal", amount: "1000000",
    }],
  };
  const { buffer } = await buildMonthlyExcelBuffer(data, printedAt);
  const [summary, detail] = (await readWorkbook(buffer)).worksheets;
  assert.equal(detail.getCell("C5").value, "Transfer");
  assert.equal(detail.getCell("F5").value, data.transactions[0].wallet_name);
  assert.equal(matchingRows(summary, "Total Pemasukan")[0].getCell(2).result, 0);
  assert.equal(matchingRows(summary, "Total Pengeluaran")[0].getCell(2).result, 0);
  assert.equal(matchingRows(summary, "Total Transfer Internal")[0].getCell(2).result, 1_000_000);
});

test("the authenticated export endpoint streams a private XLSX and checks membership through the user client", async () => {
  const response = await GET(exportRequest());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), workbookMime);
  assert.equal(response.headers.get("content-disposition"), `attachment; filename="${filename}"`);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(calls, [{ fn: "get_monthly_export_data", params: { p_workspace_id: workspaceId, p_month: month } }]);
  await readWorkbook(Buffer.from(await response.arrayBuffer()));
});

test("invalid month, missing authentication and outsider requests cannot export data", async () => {
  assert.equal((await GET(exportRequest(workspaceId, "2026-13"))).status, 400);
  assert.equal((await GET(exportRequest("wrong", month))).status, 400);
  signedIn = false;
  assert.equal((await GET(exportRequest())).status, 401);
  assert.deepEqual(calls, []);
  signedIn = true;
  rpcData = null;
  assert.equal((await GET(exportRequest())).status, 403);
});

test("values outside Excel integer precision fail explicitly instead of writing rounded financial cells", async () => {
  rpcData.transactions[0].amount = "9223372036854775807";
  rpcData.total_income = rpcData.transactions[0].amount;
  await assert.rejects(buildMonthlyExcelBuffer(rpcData, printedAt), ExcelPrecisionError);
  assert.equal((await GET(exportRequest())).status, 422);
});
