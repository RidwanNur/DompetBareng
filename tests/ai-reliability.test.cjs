const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { after, beforeEach, test } = require("node:test");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const workspace = "90000000-0000-0000-0000-000000000001";
const account = "90000000-0000-0000-0000-000000000002";
const claimToken = "90000000-0000-0000-0000-000000000003";
const userId = 100001;
const origin = "https://fixture.example.test";
const secret = "fixture-webhook-secret";
const apiKey = "fixture-gemini-key";
const month = "2026-11";
const analysis = { narrative: "Arus kas bulan ini surplus.", suggestions: ["Rencanakan belanja mingguan.", "Periksa persediaan sebelum membeli."] };
const draft = [{ item: "Kopi", amount: "15000", type: "expense", category: "Makan & Minum", wallet_type: "cash" }];

const sampleReport = {
  workspace_id: workspace, month, transaction_count: 2, total_income: "100000", total_expense: "25000",
  net_cash_flow: "75000", expense_ratio_percent: "25", health_status: "Sehat",
  largest_expense: { category: "Makan & Minum", total: "25000" },
  category_totals: [{ type: "expense", category: "Makan & Minum", total: "25000" }], wallet_balances: [],
  analysis: null, analysis_stale: false, analysis_source: null, analysis_fingerprint: "a".repeat(64),
  analysis_updated_at: null, analysis_retry_at: null,
};

let provider;
let rpc;
let budgetWarnings;
let providerCalls;
let rpcCalls;
const previousLoad = Module._load;
const previousTs = require.extensions[".ts"];
const previousFetch = global.fetch;
const config = {
  GEMINI_MODEL_ANALYSIS: "fixture-analysis",
  GEMINI_MODEL_FALLBACKS: "fixture-backup",
  GEMINI_MODEL_FAST: "fixture-fast",
  GEMINI_API_KEY: apiKey,
  TELEGRAM_WEBHOOK_SECRET: secret,
};
const originalEnv = Object.fromEntries([...Object.keys(config), "TELEGRAM_DAILY_AI_LIMIT"].map((key) => [key, process.env[key]]));

function databaseRpc(role) {
  return async (name, args) => {
    rpcCalls.push({ role, name, args });
    const data = name === "get_telegram_budget_warnings" ? await budgetWarnings(args) : await rpc(role, name, args);
    return { data, error: null };
  };
}

Module._load = function resolveFixture(name, ...args) {
  if (name === "server-only") return {};
  if (name === "@/lib/supabase/admin") return { createAdminClient: () => ({ rpc: databaseRpc("service") }) };
  if (name === "@/lib/supabase/server") return { createClient: async () => ({ rpc: databaseRpc("member") }) };
  if (name === "@/lib/auth") return { getAppOrigin: async () => origin, getCurrentUser: async () => ({ id: account }), isSupabaseConfigured: () => true };
  const filename = name.startsWith("@/") ? path.join(root, "src", name.slice(2) + ".ts") : name;
  return previousLoad.call(this, filename, ...args);
};

require.extensions[".ts"] = (module, filename) => {
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions }).outputText, filename);
};

const { generateMonthlyAnalysis } = require("../src/lib/gemini.ts");
const { POST: monthly } = require("../src/app/api/reports/monthly/route.ts");
const { POST: webhook } = require("../src/app/api/webhook/telegram/route.ts");
const { getDailyAiLimit } = require("../src/lib/ai-quota.ts");
const { readTelegramTransactionType } = require("../src/lib/telegram.ts");
const { currentTransactionDate, readExplicitTransactionDates, stripTransactionDates } = require("../src/lib/transaction-date.ts");

beforeEach(() => {
  Object.assign(process.env, config);
  delete process.env.TELEGRAM_DAILY_AI_LIMIT;
  providerCalls = [];
  rpcCalls = [];
  rpc = (_role, name) => { throw new Error(`Unexpected RPC ${name}`); };
  budgetWarnings = () => [];
  provider = (model) => { throw new Error(`Unexpected Gemini request ${model}`); };
  global.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.hostname, "generativelanguage.googleapis.com");
    const model = /\/models\/([^/:]+):generateContent$/.exec(url.pathname)?.[1];
    assert.ok(model);
    providerCalls.push(model);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const result = provider(model, body);
    if (result instanceof Response) return result;
    if (typeof result === "number") {
      return Response.json({ error: { code: result, message: `Upstream ${apiKey}` } }, { status: result });
    }
    return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(result) }] } }] });
  };
});

after(() => {
  Module._load = previousLoad;
  if (previousTs) require.extensions[".ts"] = previousTs;
  else delete require.extensions[".ts"];
  global.fetch = previousFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function monthlyRequest(manual = false) {
  return new Request(`${origin}/api/reports/monthly`, {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ workspace_id: workspace, month, manual }),
  });
}

function telegramRequest(id, text, token = secret) {
  return telegramUpdate({ update_id: id, message: {
    message_id: id, date: 1_795_727_600, from: { id: userId, is_bot: false }, chat: { id: userId, type: "private" }, text,
  } }, token);
}

function telegramUpdate(update, token = secret) {
  return new Request(`${origin}/api/webhook/telegram`, {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": token }, body: JSON.stringify(update),
  });
}

test("Gemini analysis continues from HTTP 503 and 429 in configured order", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "info", () => {});
  provider = (model) => model === "fixture-analysis" ? 503 : model === "fixture-backup" ? 429 : analysis;

  assert.deepEqual(await generateMonthlyAnalysis(sampleReport), { analysis, modelUsed: "fixture-fast" });
  assert.deepEqual(providerCalls, ["fixture-analysis", "fixture-backup", "fixture-fast"]);
  assert.deepEqual(warnings.mock.calls.map((call) => call.arguments[1].reason), [503, 429]);
  assert.equal(info.mock.calls[0].arguments[1].model, "fixture-fast");
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), new RegExp(apiKey));
});

test("a valid analysis cache answers without contacting Gemini", async () => {
  const cached = { ...sampleReport, analysis, analysis_source: "ai", analysis_updated_at: "2026-11-26T12:30:00Z" };
  rpc = (_role, name) => {
    assert.equal(name, "begin_monthly_analysis");
    return { status: "cached", report: cached };
  };

  const response = await monthly(monthlyRequest());
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).report, cached);
  assert.equal(providerCalls.length, 0);
});

test("all models unavailable persists deterministic analysis for the current report", async (t) => {
  t.mock.method(console, "warn", () => {});
  const noIncome = { ...sampleReport, total_income: "0", net_cash_flow: "-25000", expense_ratio_percent: null, health_status: "Defisit" };
  let saved = null;
  provider = () => 503;
  rpc = (role, name, args) => {
    if (name === "begin_monthly_analysis") return { status: "ready", claim_token: claimToken, report: noIncome };
    if (name === "complete_monthly_analysis") {
      assert.equal(role, "service");
      assert.equal(args.p_source, "fallback");
      assert.equal(args.p_model_used, null);
      assert.equal(args.p_claim_token, claimToken);
      saved = args.p_analysis;
      return true;
    }
    assert.equal(name, "get_monthly_report");
    return { ...noIncome, analysis: saved, analysis_source: "fallback", analysis_updated_at: "2026-11-26T12:30:00Z",
      analysis_retry_at: "2026-11-26T12:35:00Z" };
  };

  const response = await monthly(monthlyRequest());
  assert.equal(response.status, 200);
  const { report } = await response.json();
  assert.equal(report.analysis_source, "fallback");
  assert.match(report.analysis.narrative, /defisit.*Pemasukan belum tercatat.*Makan & Minum/);
  assert.equal(report.analysis.suggestions.length, 2);
  assert.equal(providerCalls.length, 3);
});

test("manual health refresh at its limit returns the cache with HTTP 200", async () => {
  rpc = (_role, name) => {
    assert.equal(name, "begin_monthly_analysis");
    return { status: "rate_limited", report: { ...sampleReport, analysis, analysis_source: "ai" } };
  };
  const response = await monthly(monthlyRequest(true));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).limited, true);
  assert.equal(providerCalls.length, 0);
});

test("Telegram commands bypass extraction and Gemini 503 releases the claim with HTTP 200", async (t) => {
  t.mock.method(console, "warn", () => {});
  let claimed = false;
  provider = () => 503;
  rpc = (_role, name, args) => {
    if (name === "get_telegram_quick_report") {
      const report = { status: "ok", workspace_type: "personal", total_income: "0", total_expense: "0" };
      return args.p_view === "balance" ? { ...report, total_balance: "0", wallets: [] }
        : { ...report, month: args.p_month, net_cash_flow: "0", savings_ratio_percent: null, top_expenses: [], income_categories: [] };
    }
    if (name === "begin_telegram_input_in_workspace") {
      assert.equal(args.p_daily_limit, 60);
      assert.equal(args.p_update_id, 3);
      if (claimed) return { status: "duplicate" };
      claimed = true;
      return { status: "ready", claim_token: claimToken };
    }
    assert.equal(name, "release_telegram_input");
    assert.equal(args.p_claim_token, claimToken);
    return null;
  };

  assert.equal((await webhook(telegramRequest(1, "/saldo"))).status, 200);
  assert.equal((await webhook(telegramRequest(2, "/laporan"))).status, 200);
  assert.deepEqual(rpcCalls.map((call) => call.name), ["get_telegram_quick_report", "get_telegram_quick_report"]);
  assert.equal(providerCalls.length, 0);
  const response = await webhook(telegramRequest(3, "Kopi 15rb"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, "Layanan AI sedang sibuk sementara. Silakan kirim ulang pesan ini beberapa saat lagi atau catat lewat PWA.");
  assert.equal((await webhook(telegramRequest(3, "Kopi 15rb"))).status, 200);
  assert.deepEqual(providerCalls, ["fixture-fast", "fixture-backup"]);
  assert.equal(rpcCalls.filter((call) => call.name === "release_telegram_input").length, 1);
});

test("Telegram uses a configured cap of 60 and acknowledges internal errors", async (t) => {
  t.mock.method(console, "warn", () => {});
  process.env.TELEGRAM_DAILY_AI_LIMIT = "60";
  let consumed = 59;
  provider = () => draft;
  t.mock.method(console, "info", () => {});
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") {
      assert.equal(args.p_daily_limit, 60);
      if (args.p_update_id === 11) throw new Error("Fixture database is unavailable");
      return consumed < args.p_daily_limit ? { status: "ready", claim_token: claimToken } : { status: "rate_limited" };
    }
    assert.equal(name, "finish_telegram_input");
    consumed++;
    return { status: "saved", transactions: [{ id: claimToken, item: "Kopi", amount: "15000", category: "Makan & Minum",
      type: "expense", occurred_at: args.p_occurred_at,
      workspace_id: workspace, workspace_name: "Pribadi", workspace_type: "personal", wallet_id: account, wallet_name: "Tunai", can_move: false }] };
  };

  const accepted = await webhook(telegramRequest(9, "Kopi 15rb"));
  assert.equal(accepted.status, 200);
  assert.match((await accepted.json()).text, /-Rp15\.000.*\nPengeluaran · Tanggal:/);
  assert.equal(consumed, 60);
  const limited = await webhook(telegramRequest(10, "Kopi 15rb"));
  assert.equal(limited.status, 200);
  assert.equal((await limited.json()).text, "Kuota input AI harian Telegram tercapai (60/60). Catat manual lewat PWA atau coba lagi besok.");
  assert.equal((await webhook(telegramRequest(11, "Kopi 15rb"))).status, 200);
  const malformed = new Request(`${origin}/api/webhook/telegram`, {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret }, body: "{",
  });
  assert.equal((await webhook(malformed)).status, 200);
  assert.equal((await webhook(telegramRequest(12, "Kopi 15rb", "wrong-secret"))).status, 401);
  assert.equal(providerCalls.length, 1);
});

test("the daily extraction default is 60 and the deployment override remains configurable", () => {
  assert.equal(getDailyAiLimit(), 60);
  process.env.TELEGRAM_DAILY_AI_LIMIT = "80";
  assert.equal(getDailyAiLimit(), 80);
});

test("Telegram detects income and expense markers before extraction", () => {
  assert.equal(readTelegramTransactionType("/saldo").incomeCommand, false);
  for (const example of ["/MASUK 350rb bonus", "/Pemasukan 350rb bonus", "+350rb bonus", "350rb bonus #IN", "350rb bonus #masuk"]) {
    const input = readTelegramTransactionType(example);
    assert.equal(input.forcedType, "income");
    assert.equal(input.text, "350rb bonus");
  }
  const expense = readTelegramTransactionType("bayar invoice #PENGELUARAN");
  assert.equal(expense.forcedType, "expense");
  assert.equal(expense.text, "bayar invoice");
  assert.equal(readTelegramTransactionType("+350rb bonus #out").conflicts, true);
});

test("Indonesian backdates resolve on the WIB calendar without leaving dates in descriptions", () => {
  const today = currentTransactionDate(new Date("2026-11-26T17:30:00Z"));
  assert.equal(today, "2026-11-27");
  for (const example of ["15/11/2026", "15-11-2026", "2026-11-15", "15 Nov 2026", "15 November 2026", "tgl 15/11/2026", "15 Nov", "15/11"]) {
    assert.deepEqual(readExplicitTransactionDates(`bonus ${example}`, today), ["2026-11-15"]);
    assert.equal(stripTransactionDates(`Bonus - ${example}`), "Bonus");
  }
  assert.deepEqual(readExplicitTransactionDates("kemarin dan 2 hari lalu", today), ["2026-11-26", "2026-11-25"]);
  assert.deepEqual(readExplicitTransactionDates("31/02/2026", today), [today]);
  assert.deepEqual(readExplicitTransactionDates("beras 1/2 kg", today), []);
});

test("Telegram stores an explicit income and backdate even if the provider guesses expense", async (t) => {
  t.mock.method(console, "info", () => {});
  provider = () => [{ ...draft[0], item: "+Bonus 15/11/2026 #Masuk", amount: "350000", transaction_date: "2026-11-16" }];
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "finish_telegram_input");
    assert.deepEqual(args.p_transactions, [{ item: "Bonus", amount: "350000", type: "income", category: "Lainnya",
      wallet_type: "cash", occurred_at: "2026-11-15" }]);
    return { status: "saved", transactions: [{ ...args.p_transactions[0], id: claimToken, occurred_at: "2026-11-14T17:00:00Z",
      workspace_id: workspace, workspace_name: "Pribadi", workspace_type: "personal", wallet_id: account, wallet_name: "Tunai", can_move: true }] };
  };

  const response = await webhook(telegramRequest(13, "+350rb bonus 15/11/2026"));
  assert.equal(response.status, 200);
  const message = await response.json();
  assert.match(message.text, /Bonus - \+Rp350\.000.*\nPemasukan · Tanggal: 15 Nov 2026/);
  assert.deepEqual(message.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)), [
    ["Edit", "Hapus"], ["Pindah ke Rumah Tangga", "Ubah ke Pengeluaran"],
  ]);
});

test("Telegram uses a compact Gemini schema for both ordinary expense examples", async (t) => {
  t.mock.method(console, "info", () => {});
  const examples = new Map([
    ["Beli americano 24ribu", { item: "Americano", amount: "24000" }],
    ["Belin makan bandara 25 ribu tanggal 27 november 2026", {
      item: "Makan bandara", amount: "25000", occurred_at: "2026-11-27",
    }],
  ]);
  provider = (_model, body) => {
    const schema = body.generationConfig.responseJsonSchema;
    if (schema.maxItems === 20 && schema.items.properties.category.enum) return 400;
    assert.equal(schema.items.properties.transaction_date.type, "string");
    assert.equal(schema.items.properties.category.enum, undefined);
    const { pesan } = JSON.parse(body.contents[0].parts[0].text);
    const example = examples.get(pesan);
    assert.ok(example);
    return [{ ...draft[0], item: example.item, amount: example.amount }];
  };
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "finish_telegram_input");
    const entry = args.p_transactions[0];
    const expected = examples.get(args.p_raw_input);
    assert.deepEqual(entry, { ...draft[0], ...expected });
    return { status: "saved", transactions: [{ ...entry, id: claimToken, occurred_at: expected.occurred_at
      ? `${expected.occurred_at}T00:00:00+07:00` : args.p_occurred_at,
      workspace_id: workspace, workspace_name: "Pribadi", workspace_type: "personal", wallet_id: account, wallet_name: "Tunai", can_move: true }] };
  };
  let id = 20;
  for (const [text, expected] of examples) {
    const response = await webhook(telegramRequest(id++, text));
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.match(message.text, new RegExp(`^Tercatat! ${expected.item} - -Rp`));
    assert.deepEqual(message.reply_markup.inline_keyboard.map((row) => row.length), [2, 2]);
    if (expected.occurred_at) assert.match(message.text, /Tanggal: 27 Nov 2026/);
  }
  assert.equal(providerCalls.length, 2);
});

test("Telegram keeps a naturally worded salary in income and the Bank wallet", async (t) => {
  t.mock.method(console, "info", () => {});
  const salary = { item: "Gaji", amount: "5000000", type: "income", category: "Gaji", wallet_type: "bank" };
  provider = (_model, body) => {
    assert.equal(JSON.parse(body.contents[0].parts[0].text).pesan, "gaji 5jt bank");
    return [salary];
  };
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "finish_telegram_input");
    assert.deepEqual(args.p_transactions, [salary]);
    return { status: "saved", transactions: [{ ...salary, id: claimToken, occurred_at: args.p_occurred_at,
      workspace_id: workspace, workspace_name: "Pribadi", workspace_type: "personal", wallet_id: account, wallet_name: "Bank", can_move: false }] };
  };
  const response = await webhook(telegramRequest(42, "gaji 5jt bank"));
  assert.equal(response.status, 200);
  assert.match((await response.json()).text, /Gaji - \+Rp5\.000\.000 \(Gaji\) \[Pribadi\] · Bank\nPemasukan/);
});

test("Telegram logs the failure stage and provider code without leaking credentials", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  provider = () => Response.json({ error: { code: 400, status: "INVALID_ARGUMENT",
    message: `The specified schema produces a constraint that has too many states for serving. ${apiKey}` } }, { status: 400 });
  rpc = (_role, name) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "release_telegram_input");
    return null;
  };
  assert.equal((await webhook(telegramRequest(22, "Beli americano 24ribu"))).status, 200);
  assert.deepEqual(warnings.mock.calls[0].arguments, ["[telegram] input processing failed", {
    stage: "gemini_extract", errorName: "GeminiRequestError",
    errorMessage: "Gemini menolak skema JSON karena melebihi batas kompleksitas.", errorCode: "GEMINI_HTTP_400",
  }]);
  assert.deepEqual(providerCalls, ["fixture-fast"]);

  rpc = () => { throw Object.assign(new Error(`Backend ${apiKey} ${secret} https://example.test/?key=${apiKey}`), { code: "TRANSPORT_FAILED" }); };
  assert.equal((await webhook(telegramRequest(23, "Beli americano 24ribu"))).status, 200);
  const [_, detail] = warnings.mock.calls[1].arguments;
  assert.equal(detail.stage, "claim_input");
  assert.equal(detail.errorCode, "TRANSPORT_FAILED");
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), new RegExp(`${apiKey}|${secret}|https://example.test`));
});

test("Telegram acknowledges group and mismatched private updates without calling a service", async () => {
  const actor = { id: userId, is_bot: false };
  const groups = [
    { message: { message_id: 100, date: 1_795_727_600, from: actor, chat: { id: userId, type: "supergroup" }, text: "/laporan" } },
    { message: { message_id: 101, date: 1_795_727_600, from: actor, chat: { id: userId + 1, type: "private" }, text: "Kopi 15rb" } },
    { callback_query: { id: "other-private-chat", data: `template:${claimToken}`, from: actor,
      message: { message_id: 102, chat: { id: userId + 1, type: "private" } } } },
  ];
  for (const event of groups) {
    const response = await webhook(telegramUpdate(event));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  }
  assert.deepEqual(rpcCalls, []);
  assert.deepEqual(providerCalls, []);
});

test("Telegram acknowledges Gemini validation and timeout/rate-limit errors and releases only the active claim", async (t) => {
  t.mock.method(console, "info", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "release_telegram_input");
    assert.equal(args.p_claim_token, claimToken);
    return null;
  };
  provider = () => [{ ...draft[0], amount: 15_000 }];
  const invalid = await webhook(telegramRequest(103, "Kopi 15rb"));
  assert.equal(invalid.status, 200);
  assert.match((await invalid.json()).text, /^Permintaan belum dapat diproses/);
  assert.equal(warnings.mock.calls.at(-1).arguments[1].errorCode, "GEMINI_TRANSACTION_OUTPUT_INVALID");

  provider = (model) => {
    if (model === "fixture-fast") throw new DOMException("fixture timeout", "TimeoutError");
    return 429;
  };
  const unavailable = await webhook(telegramRequest(104, "Kopi 15rb"));
  assert.equal(unavailable.status, 200);
  assert.match((await unavailable.json()).text, /^Layanan AI sedang sibuk/);
  assert.deepEqual(providerCalls, ["fixture-fast", "fixture-fast", "fixture-backup"]);
  assert.deepEqual(rpcCalls.filter(({ name }) => name === "release_telegram_input")
    .map(({ args }) => args.p_telegram_message_id), [103, 104]);
  assert.equal(warnings.mock.calls.at(-1).arguments[1].errorCode, "GEMINI_HTTP_429");
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), /fixture timeout|fixture-gemini-key/);
});

test("Telegram saves internal transfers with both wallets and asks for incomplete or identical wallets", async (t) => {
  t.mock.method(console, "info", () => {});
  const destination = "90000000-0000-0000-0000-000000000004";
  const transfer = { item: "Tarik tunai", amount: "500000", type: "transfer", from_wallet: "bank", to_wallet: "cash" };
  const external = { ...draft[0], item: "Transfer ke mama", amount: "500000", wallet_type: "bank" };
  const examples = new Map([
    ["tarik tunai 500rb dari bank", [transfer]],
    ["topup ewallet 300rb dari bank", [{ ...transfer, item: "Topup ewallet", amount: "300000", to_wallet: "ewallet" }]],
    ["150rb ewallet ke bank", [{ ...transfer, item: "Transfer", amount: "150000", from_wallet: "ewallet", to_wallet: "bank" }]],
    ["transfer ke mama 500rb bank", [external]],
    ["tarik tunai 500rb", [external]],
    ["topup ewallet 500rb", [{ ...transfer, to_wallet: "ewallet" }]],
    ["pindah 200rb bank ke bank", [{ ...transfer, from_wallet: "bank", to_wallet: "bank" }]],
    ["pindah 200rb bank ke", [{ ...transfer, to_wallet: undefined }]],
    ["tarik tunai 700rb dari bank", [{ ...transfer, amount: "700000", from_wallet: "cash", to_wallet: "bank" }]],
    ["pindah 250rb bank ke tunai", [{ ...transfer, amount: "250000", from_wallet: "cash", to_wallet: "bank" }]],
  ]);
  const invalidExamples = [
    "tarik tunai 500rb", "topup ewallet 500rb", "pindah 200rb bank ke bank", "pindah 200rb bank ke",
    "tarik tunai 700rb dari bank", "pindah 250rb bank ke tunai",
  ];
  provider = (_model, body) => {
    const { pesan } = JSON.parse(body.contents[0].parts[0].text);
    const schema = body.generationConfig.responseJsonSchema;
    assert.equal(schema.maxItems, undefined);
    assert.equal(schema.items.properties.category.enum, undefined);
    assert.equal(schema.items.properties.from_wallet.type, "string");
    assert.equal(schema.items.properties.to_wallet.type, "string");
    assert.ok(schema.items.properties.type.enum.includes("transfer"));
    return examples.get(pesan);
  };
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "finish_telegram_input");
    const [entry] = args.p_transactions;
    if (invalidExamples.includes(args.p_raw_input)) {
      assert.equal(entry, undefined);
      return { status: "empty", transactions: [] };
    }
    const expected = args.p_raw_input.startsWith("/transfer ") ? examples.get("150rb ewallet ke bank")[0]
      : args.p_raw_input.endsWith("#transfer") ? transfer : examples.get(args.p_raw_input)[0];
    assert.deepEqual(entry, expected);
    const walletName = entry.from_wallet === "ewallet" ? "E-Wallet" : "Bank";
    const receipt = { ...entry, id: claimToken, occurred_at: args.p_occurred_at, workspace_id: workspace,
      workspace_name: "Pribadi", workspace_type: "personal", wallet_id: account, wallet_name: walletName, can_move: false };
    return { status: "saved", transactions: [entry.type === "transfer" ? { ...receipt, category: "Transfer",
      from_wallet_id: account, from_wallet_name: walletName, to_wallet_id: destination,
      to_wallet_name: { cash: "Tunai", bank: "Bank", ewallet: "E-Wallet" }[entry.to_wallet] } : receipt] };
  };

  for (const [id, text, expected] of [
    [30, "tarik tunai 500rb dari bank", /Tercatat! \[Transfer\] - Rp500\.000 \[Pribadi\]\nBank → Tunai\nTanggal:/],
    [31, "/transfer 150rb ewallet ke bank", /E-Wallet → Bank/],
    [32, "tarik tunai 500rb dari bank #transfer", /Bank → Tunai/],
    [43, "topup ewallet 300rb dari bank", /Rp300\.000.*\nBank → E-Wallet/],
  ]) {
    const result = await webhook(telegramRequest(id, text));
    assert.equal(result.status, 200);
    const receipt = await result.json();
    assert.match(receipt.text, expected);
    assert.deepEqual(receipt.reply_markup.inline_keyboard, [[{ text: "Hapus", callback_data: `delete:${claimToken}` }]]);
  }
  const ordinary = await webhook(telegramRequest(33, "transfer ke mama 500rb bank"));
  assert.match((await ordinary.json()).text, /Transfer ke mama - -Rp500\.000/);
  for (const [index, text] of invalidExamples.entries()) {
    const response = await webhook(telegramRequest(110 + index, text));
    assert.equal(response.status, 200);
    assert.match((await response.json()).text, /dua dompet yang berbeda.*tarik tunai 500rb dari bank/);
  }
  assert.equal(providerCalls.length, 5 + invalidExamples.length);
  assert(!rpcCalls.some(({ name }) => name === "release_telegram_input"));
});

test("Telegram Hapus callback calls the transfer-capable deletion RPC with HTTP 200", async (t) => {
  const priorToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123456:dont-send-test";
  t.after(() => {
    if (priorToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = priorToken;
  });
  const callback = t.mock.method(global, "fetch", async (url, params) => {
    assert.equal(new URL(url).host, "api.telegram.org");
    assert.match(new URL(url).pathname, /\/answerCallbackQuery$/);
    assert.equal(JSON.parse(params.body).text, "Transaksi dihapus.");
    return Response.json({ ok: true, result: true });
  });
  rpc = (_role, name, args) => {
    assert.equal(name, "delete_telegram_transaction");
    assert.deepEqual(args, { p_telegram_user_id: userId, p_transaction_id: claimToken });
    return true;
  };
  const response = await webhook(new Request(`${origin}/api/webhook/telegram`, {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify({ callback_query: { id: "transfer-delete", data: `delete:${claimToken}`,
      from: { id: userId, is_bot: false }, message: { message_id: 7, chat: { id: userId, type: "private" } } } }),
  }));
  assert.equal(response.status, 200);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(providerCalls.length, 0);
});

test("Telegram quick reports show income, expenses and transfers without calling Gemini", async () => {
  const occurred_at = "2026-11-27T03:11:00Z";
  const transactions = [
    { item: "Gaji", amount: "5000000", type: "income", occurred_at, wallet_name: "Bank", creator_name: "Kamu" },
    { item: "Americano", amount: "24000", type: "expense", occurred_at, wallet_name: "Tunai", creator_name: "Pasangan" },
    { item: "Tarik tunai", amount: "500000", type: "transfer", occurred_at, from_wallet_name: "Bank", to_wallet_name: "Tunai", creator_name: "Kamu" },
  ];
  rpc = (_role, name, args) => {
    assert.equal(name, "get_telegram_quick_report");
    assert.equal(args.p_workspace_type, "household");
    const common = { status: "ok", workspace_type: "household", transactions, total_income: "5000000", total_expense: "24000" };
    if (args.p_view === "history") return common;
    if (args.p_view === "today") return { ...common, date: "2026-11-27", transaction_count: 3 };
    assert.equal(args.p_view, "monthly");
    return { ...common, month: args.p_month, net_cash_flow: "4976000", savings_ratio_percent: "99.52",
      top_expenses: [{ category: "Makan & Minum", total: "24000", percent: "100" }],
      income_categories: [{ category: "Gaji", total: "5000000", percent: "100" }], members: [] };
  };
  const read = async (id, text) => {
    const response = await webhook(telegramRequest(id, text));
    assert.equal(response.status, 200);
    return (await response.json()).text;
  };
  const history = await read(37, "/riwayat #rt");
  assert.match(history, /27 Nov 2026 · Gaji · \+Rp5\.000\.000 · Bank · Kamu/);
  assert.match(history, /Americano · -Rp24\.000 · Tunai · Pasangan/);
  assert.match(history, /⇄ Rp500\.000 · Bank → Tunai/);
  const today = await read(38, "/hariini #rt");
  assert.match(today, /Total Pemasukan hari ini Rp5\.000\.000\nTotal Pengeluaran hari ini Rp24\.000/);
  assert.match(today, /⇄ Rp500\.000 · Bank → Tunai/);
  const report = await read(39, "/laporan 2026-11 #rt");
  assert.match(report, /Top 3 kategori pengeluaran\n1\. Makan & Minum · Rp24\.000 \(100%\)/);
  assert.match(report, /Ringkasan Kategori Pemasukan\n1\. Gaji · Rp5\.000\.000 \(100%\)/);
  const help = await read(40, "/bantuan");
  assert.match(help, /transfer 3\.5jt bank ridwan ke bank hanin/);
  assert.match(help, /topup ewallet 300rb dari bank/);
  assert.equal(providerCalls.length, 0);
  assert.equal(rpcCalls.length, 3);
});

function telegramCallbackRequest(id, data) {
  return telegramUpdate({ callback_query: {
    id, data, from: { id: userId, is_bot: false },
    message: { message_id: 70, chat: { id: userId, type: "private" } },
  } });
}

function mockTelegramBot(t, run) {
  const priorToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123456:dont-send-test";
  t.after(() => {
    if (priorToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = priorToken;
  });
  const fetchGemini = global.fetch;
  return t.mock.method(global, "fetch", async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "api.telegram.org") return fetchGemini(input, options);
    return run(url.pathname.split("/").at(-1), options?.body ? JSON.parse(options.body) : undefined);
  });
}

function budgetReceipt(entry, occurred_at = "2026-11-26T17:00:00Z") {
  return { ...entry, id: claimToken, occurred_at, workspace_id: workspace, workspace_name: "Pribadi",
    workspace_type: "personal", wallet_id: account, wallet_name: "Tunai", can_move: true };
}

function exceededBudget(level) {
  return { category: "Makan & Minum", month: "2026-11", spent: level === "exceeded" ? "100000" : "80000",
    monthly_limit: "100000", percent: level === "exceeded" ? "100" : "80", level };
}

test("Telegram photo recording prefers the caption, then OCR, then the message day in WIB", async (t) => {
  t.mock.method(console, "info", () => {});
  const sentAt = new Date("2026-11-26T17:30:00Z");
  const scenarios = [
    { caption: "Tanggal 15/11/2026", ocrDate: "2026-11-16", savedDay: "2026-11-15", label: "15 Nov 2026" },
    { ocrDate: "2026-11-16", savedDay: "2026-11-16", label: "16 Nov 2026" },
    { ocrDate: "2026-11-31", savedDay: undefined, label: "27 Nov 2026" },
  ];

  mockTelegramBot(t, (method) => {
    if (method === "getFile") return Response.json({ ok: true, result: { file_path: "photos/fixture.png" } });
    assert.equal(method, "fixture.png");
    return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "content-type": "image/png" } });
  });

  for (const [index, scenario] of scenarios.entries()) {
    provider = (_model, body) => {
      assert.equal(body.contents[0].parts[1].inlineData.mimeType, "image/png");
      return [{ ...draft[0], transaction_date: scenario.ocrDate }];
    };
    rpc = (_role, name, args) => {
      if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
      assert.equal(name, "finish_telegram_input");
      const [entry] = args.p_transactions;
      assert.equal(entry.occurred_at, scenario.savedDay);
      assert.equal(args.p_occurred_at, sentAt.toISOString());
      const recordedAt = entry.occurred_at ? `${entry.occurred_at}T00:00:00+07:00` : args.p_occurred_at;
      return { status: "saved", transactions: [budgetReceipt(entry, recordedAt)] };
    };

    const id = 120 + index;
    const response = await webhook(telegramUpdate({ update_id: id, message: {
      message_id: id, date: sentAt.getTime() / 1_000,
      from: { id: userId, is_bot: false }, chat: { id: userId, type: "private" },
      caption: scenario.caption, photo: [{ file_id: "fixture-image", width: 100, height: 100 }],
    } }));
    assert.equal(response.status, 200);
    assert.ok((await response.json()).text.includes(`Tanggal: ${scenario.label}`));
  }
});

test("Telegram budget warnings cover text and receipt expenses at 80% and 100% with WIB dates", async (t) => {
  t.mock.method(console, "info", () => {});
  let expectedLevel = "warning";
  provider = (_model, body) => {
    if (expectedLevel === "exceeded") assert.equal(body.contents[0].parts[1].inlineData.mimeType, "image/png");
    return draft;
  };
  mockTelegramBot(t, (method) => {
    if (method === "getFile") return Response.json({ ok: true, result: { file_path: "photos/fixture.png" } });
    assert.equal(method, "fixture.png");
    return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "content-type": "image/png" } });
  });
  rpc = (_role, name, args) => {
    if (name === "begin_telegram_input_in_workspace") return { status: "ready", claim_token: claimToken };
    assert.equal(name, "finish_telegram_input");
    assert.equal(args.p_transactions[0].occurred_at, "2026-11-15");
    return { status: "saved", transactions: [budgetReceipt(args.p_transactions[0], "2026-11-14T17:00:00Z")] };
  };
  budgetWarnings = (args) => {
    assert.deepEqual(args, { p_telegram_user_id: userId, p_transaction_ids: [claimToken] });
    return [exceededBudget(expectedLevel)];
  };
  const first = await webhook(telegramRequest(81, "Kopi 15rb 15/11/2026"));
  assert.equal(first.status, 200);
  assert.match((await first.json()).text,
    /Tanggal: 15 Nov 2026[\s\S]*⚠️ Anggaran Makan & Minum sudah terpakai 80% \(Rp80\.000 \/ Rp100\.000\)\./);

  expectedLevel = "exceeded";
  const second = await webhook(telegramUpdate({ update_id: 82, message: {
    message_id: 82, date: 1_795_727_600, from: { id: userId, is_bot: false }, chat: { id: userId, type: "private" },
    caption: "15/11/2026", photo: [{ file_id: "fixture-image", width: 100, height: 100 }],
  } }));
  assert.equal(second.status, 200);
  assert.match((await second.json()).text, /🚨 Anggaran Makan & Minum melebihi batas \(100% · Rp100\.000 \/ Rp100\.000\)\./);
});

test("Telegram adds a warning to the updated flip receipt without invoking Gemini", async (t) => {
  const bot = mockTelegramBot(t, (_, params) => Response.json({ ok: true, result: params.message_id ? { message_id: 70 } : true }));
  const transaction = budgetReceipt(draft[0]);
  rpc = (_role, name, args) => {
    if (name === "flip_telegram_transaction") {
      assert.equal(args.p_target_type, "expense");
      return { status: "flipped", transaction };
    }
    assert.equal(name, "get_telegram_transaction_receipts");
    return [transaction];
  };
  budgetWarnings = () => [exceededBudget("exceeded")];
  const response = await webhook(telegramCallbackRequest("flip-budget", `flip:expense:${claimToken}`));
  assert.equal(response.status, 200);
  const edit = bot.mock.calls.find(({ arguments: [url] }) => url.endsWith("/editMessageText"));
  assert.match(JSON.parse(edit.arguments[1].body).text, /🚨 Anggaran Makan & Minum melebihi batas/);
  assert.equal(providerCalls.length, 0);
});

test("Telegram lists and uses active templates once with a receipt and zero extraction quota", async (t) => {
  mockTelegramBot(t, () => Response.json({ ok: true, result: true }));
  const usedOperationIds = new Set();
  const templateId = "90000000-0000-0000-0000-000000000025";
  const template = { id: templateId, name: "Listrik PLN", type: "expense", amount: "350000" };
  rpc = (_role, name, args) => {
    if (name === "list_telegram_templates") {
      assert.deepEqual(args, { p_telegram_user_id: userId, p_workspace_type: null });
      return { status: "ok", workspace_id: workspace, workspace_type: "personal", templates: [template] };
    }
    assert.equal(name, "use_telegram_template");
    assert.equal(args.p_telegram_user_id, userId);
    assert.equal(args.p_template_id, templateId);
    if (usedOperationIds.has(args.p_operation_id)) return { status: "duplicate" };
    usedOperationIds.add(args.p_operation_id);
    return { status: "saved", transaction: budgetReceipt({ ...draft[0], item: template.name, amount: template.amount }) };
  };
  budgetWarnings = () => [exceededBudget("warning")];

  const menu = await (await webhook(telegramRequest(83, "/menu"))).json();
  assert.ok(menu.reply_markup.inline_keyboard.flat().some((button) => button.text === "⚡ Template"));
  const direct = await (await webhook(telegramRequest(84, "/template"))).json();
  assert.equal(direct.reply_markup.inline_keyboard[0][0].text, "⚡ Listrik PLN · -Rp350rb");
  const open = await (await webhook(telegramCallbackRequest("template-list", "quick:templates"))).json();
  const selected = open.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(selected, `template:${templateId}`);
  const response = await webhook(telegramCallbackRequest("apply-template", selected));
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.match(receipt.text, /Listrik PLN - -Rp350\.000.*\[Pribadi\][\s\S]*Tanggal: 27 Nov 2026[\s\S]*⚠️ Anggaran/);
  assert.deepEqual(receipt.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)), [
    ["Edit", "Hapus"], ["Pindah ke Rumah Tangga", "Ubah ke Pemasukan"],
  ]);
  assert.equal((await webhook(telegramCallbackRequest("apply-template", selected))).status, 200);
  assert.equal(usedOperationIds.size, 1);
  assert.equal(providerCalls.length, 0);
  assert.ok(rpcCalls.every(({ name }) => ["list_telegram_templates", "use_telegram_template", "get_telegram_budget_warnings"].includes(name)));
});

test("Telegram monthly report includes budget status using the selected month and no Gemini", async () => {
  rpc = (_role, name, args) => {
    assert.equal(name, "get_telegram_quick_report");
    assert.equal(args.p_month, "2026-10");
    return { status: "ok", workspace_type: "personal", month: args.p_month, total_income: "0", total_expense: "80000",
      net_cash_flow: "-80000", savings_ratio_percent: null, top_expenses: [], income_categories: [],
      budgets: [exceededBudget("warning")] };
  };
  const response = await webhook(telegramRequest(85, "/laporan 2026-10"));
  assert.equal(response.status, 200);
  assert.match((await response.json()).text, /Status Anggaran\nMakan & Minum · 80% terpakai/);
  assert.equal(providerCalls.length, 0);
});

test("Telegram resolves household and spouse transfer wallets against trusted scope", async (t) => {
  t.mock.method(console, "info", () => {});
  const walletId = (last) => "90000000-0000-0000-0000-0000000000" + last;
  const bankRidwan = { id: walletId("41"), name: "Bank Ridwan", type: "bank" };
  const bankHanin = { id: walletId("42"), name: "Bank Hanin", type: "bank" };
  const ewalletRidwan = { id: walletId("43"), name: "E-Wallet Ridwan", type: "ewallet" };
  const ewalletHanin = { id: walletId("44"), name: "E-Wallet Hanin", type: "ewallet" };
  const cash = { id: walletId("45"), name: "Tunai", type: "cash" };
  const alternateBank = { id: walletId("46"), name: "Bank Ridho", type: "bank" };
  const all = [bankRidwan, bankHanin, ewalletRidwan, ewalletHanin, cash];
  const personal = [bankRidwan, ewalletRidwan, cash];
  const fixtures = [
    { text: "transfer 3.5jt dari bank ridwan ke bank hanin", amount: "3500000", source: bankRidwan, destination: bankHanin },
    { text: "topup ewallet 500rb dari bank", amount: "500000", source: bankRidwan, destination: ewalletRidwan },
    { text: "transfer ke hanin 3.5jt dari bank ridwan", amount: "3500000", source: bankRidwan, destination: bankHanin, partner: true },
    { text: "kirim ke istri 3.5jt", amount: "3500000", source: bankRidwan, destination: bankHanin, partner: true },
    { text: "transfer ke istri 1jt dari bank", amount: "1000000", source: bankRidwan, destination: bankHanin, partner: true, cross: true },
    { text: "transfer ke hanin 1jt dari bank", amount: "1000000", source: bankRidwan, destination: bankHanin, partner: true, cross: true },
    { text: "transfer 1jt dari bank ke istri", amount: "1000000", source: bankRidwan, destination: bankHanin, partner: true, cross: true },
    { text: "transfer 1jt dari bank ke ewallet hanin", amount: "1000000", source: bankRidwan, destination: ewalletHanin,
      partner: true, cross: true, destinationName: "ewallet hanin" },
    { text: "transfer 150rb dari ewallet hanin ke bank", amount: "150000", source: ewalletHanin, destination: bankRidwan },
    { text: "tarik tunai 50rb dari bank ridwan", amount: "50000", source: bankRidwan, destination: cash },
    { text: "tarik tunai 60rb dari bank rid", amount: "60000", source: bankRidwan, destination: cash },
    { text: "tarik tunai 70rb dari bank rid", amount: "70000", source: bankRidwan, destination: cash, ambiguous: [bankRidwan, alternateBank] },
    { text: "transfer ke mama 500rb dari bank", amount: "500000", source: bankRidwan, expense: true },
    { text: "Beli americano 24ribu", amount: "24000", source: cash, expense: true },
  ];
  let current;
  provider = (_model, body) => {
    const context = JSON.parse(body.contents[0].parts[0].text);
    assert.equal(context.pesan, current.text);
    assert.deepEqual(context.pencatat, ["Ridwan", "Profil"]);
    assert.deepEqual(context.pasangan, ["Hanin"]);
    const available = current.cross ? personal : [...new Set([...all, ...(current.ambiguous ?? [])])];
    assert.deepEqual(context.dompet_aktif, available.map(({ name, type }) => [name, type]));
    for (const wallet of all) assert(!body.contents[0].parts[0].text.includes(wallet.id));
    if (current.expense) return [{ ...draft[0], item: "Pengeluaran", amount: current.amount, wallet_type: current.source.type }];
    if (current.partner) {
      // The verified spouse branch should work even if Gemini supplies no wallet types.
      return [{ item: "Pindah", amount: current.amount, type: "transfer" }];
    }
    return [{ item: "Pindah", amount: current.amount, type: "transfer",
      from_wallet: current.source.type, to_wallet: current.destination.type }];
  };
  const scopes = [];
  rpc = (_role, name, args) => {
    const workspace_type = current.cross ? "personal" : "household";
    if (name === "begin_telegram_input_in_workspace") {
      assert.equal(args.p_first_name, "Ridwan");
      assert.equal(args.p_workspace_type, current.cross ? "personal" : null);
      return { status: "ready", claim_token: claimToken, wallet_context: {
        workspace_type, wallets: current.cross ? personal : [...new Set([...all, ...(current.ambiguous ?? [])])],
        sender_names: ["Profil"], partner_names: ["Hanin"], has_partner: true,
      } };
    }
    assert.equal(name, "finish_telegram_input");
    if (current.ambiguous) {
      assert.deepEqual(args.p_transactions, []);
      return { status: "empty", transactions: [] };
    }
    const [entry] = args.p_transactions;
    assert.equal(entry.amount, current.amount);
    const receipt = { ...budgetReceipt(entry, args.p_occurred_at), workspace_type,
      workspace_name: current.cross ? "Pribadi" : "Rumah Tangga", wallet_id: current.source.id, wallet_name: current.source.name };
    if (current.expense) {
      assert.equal(entry.type, "expense");
      assert.equal(entry.wallet_id, current.source.id);
      return { status: "saved", transactions: [receipt] };
    }
    assert.equal(entry.type, "transfer");
    assert.equal(entry.from_wallet_id, current.source.id);
    assert.equal(entry.from_wallet, current.source.type);
    assert.equal(entry.to_wallet, current.destination.type);
    assert.equal(entry.to_wallet_name, current.destinationName);
    if (current.cross) {
      assert.equal(entry.target_spouse, true);
      assert.equal(entry.to_wallet_id, undefined);
    } else {
      assert.equal(entry.target_spouse, undefined);
      assert.equal(entry.to_wallet_id, current.destination.id);
    }
    scopes.push(workspace_type);
    return { status: "saved", transactions: [{ ...receipt, category: "Transfer", can_move: false,
      from_wallet_id: current.source.id, from_wallet_name: current.source.name, to_wallet_name: current.destination.name,
      ...(current.cross ? { cross_direction: "out" } : { to_wallet_id: current.destination.id }) }] };
  };

  for (const [index, fixture] of fixtures.entries()) {
    current = fixture;
    const response = await webhook(telegramUpdate({ update_id: 120 + index, message: { message_id: 120 + index,
      date: 1_795_727_600, from: { id: userId, is_bot: false, first_name: "Ridwan Putra" },
      chat: { id: userId, type: "private" }, text: fixture.text + (fixture.cross ? " #pribadi" : "") } }));
    assert.equal(response.status, 200);
    const payload = await response.json();
    if (fixture.ambiguous) {
      assert.match(payload.text, /Dompet belum dapat dipilih/);
      assert.match(payload.text, /Bank Ridwan/);
      assert.match(payload.text, /Bank Ridho/);
    } else if (fixture.expense) {
      assert.match(payload.text, /Pengeluaran/);
    } else {
      assert.ok(payload.text.includes(fixture.source.name + " → " + fixture.destination.name), fixture.text);
      if (fixture.cross) {
        assert.match(payload.text, /\[Transfer Lintas Ruang\].*\[Pribadi\]/);
        assert.match(payload.text, /Ruang: Pribadi kamu → Pribadi pasangan/);
        assert.equal(payload.reply_markup, undefined);
      } else {
        assert.match(payload.text, /\[Transfer\]/);
      }
    }
  }
  assert.equal(providerCalls.length, fixtures.length);
  assert.deepEqual(new Set(scopes), new Set(["personal", "household"]));
});
