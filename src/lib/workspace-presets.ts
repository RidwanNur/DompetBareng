import "server-only";

import { revalidatePath } from "next/cache";
import { getAppOrigin, getCurrentUser, isSupabaseConfigured } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { getWorkspaceState, isUuid } from "@/lib/workspaces";
import {
  templateDescriptionLimit,
  templateNameLimit,
  type CategoryBudget,
  type TransactionTemplate,
  type WorkspacePresetAction,
  type WorkspacePresets,
} from "@/lib/workspace-presets-types";
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, type Rupiah } from "@/types/database";

class PresetError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type PresetClient = Awaited<ReturnType<typeof createClient>>;
type PresetResponse = { presets: WorkspacePresets; outcome?: "saved" | "deleted" } | { error: string };

const unavailable = "Anggaran dan template belum bisa diproses. Coba lagi.";
const denied = "Anda tidak tergabung dalam ruang ini.";
const invalidInput = "Periksa kembali data anggaran atau template.";
const largestAmount = "9223372036854775807";

export function presetResponse(body: PresetResponse, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export function presetFailure(error: unknown) {
  return error instanceof PresetError
    ? presetResponse({ error: error.message }, error.status)
    : presetResponse({ error: unavailable }, 503);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWorkspaceId(value: unknown) {
  if (!isUuid(value)) throw new PresetError(400, "Ruang pengaturan tidak valid.");
  return value.toLowerCase();
}

function isAmount(value: unknown): value is Rupiah {
  return typeof value === "string" && value === value.trim() && /^[1-9][0-9]*$/.test(value) &&
    (value.length < largestAmount.length || (value.length === largestAmount.length && value <= largestAmount));
}

function readExpenseCategory(value: unknown) {
  return EXPENSE_CATEGORIES.find((category) => category === value);
}

function readTemplateFields(value: Record<string, unknown>): Omit<TransactionTemplate, "id"> | null {
  const { type, amount, wallet_id } = value;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const note = value.description ?? null;
  if (
    (type !== "income" && type !== "expense") || !isAmount(amount) ||
    !name || name.includes("\0") || name.length > templateNameLimit || (wallet_id !== null && !isUuid(wallet_id)) ||
    (note !== null && (typeof note !== "string" || note.includes("\0") || note.trim().length > templateDescriptionLimit))
  ) return null;

  const categories = type === "income" ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
  const category = categories.find((entry) => entry === value.category);
  if (!category) return null;
  return { name, type, amount, category, wallet_id: wallet_id?.toLowerCase() ?? null, description: note?.trim() || null };
}

function readBudget(value: unknown): CategoryBudget {
  if (!isRecord(value)) throw new PresetError(503, unavailable);
  const { id, monthly_limit } = value;
  const category = readExpenseCategory(value.category);
  if (!isUuid(id) || !isAmount(monthly_limit) || !category) throw new PresetError(503, unavailable);
  return { id, category, monthly_limit };
}

function readTemplate(value: unknown): TransactionTemplate {
  if (!isRecord(value) || !isUuid(value.id)) throw new PresetError(503, unavailable);
  const fields = readTemplateFields(value);
  if (!fields) throw new PresetError(503, unavailable);
  return { id: value.id, ...fields };
}

async function queryPresets(client: PresetClient, workspaceId: string): Promise<WorkspacePresets> {
  const { data, error } = await client.rpc("get_workspace_presets", { p_workspace_id: workspaceId });
  if (error) throw new PresetError(503, unavailable);
  if (data === null) throw new PresetError(403, denied);
  if (!isRecord(data) || data.workspace_id !== workspaceId || !Array.isArray(data.budgets) || !Array.isArray(data.templates)) {
    throw new PresetError(503, unavailable);
  }
  return { workspace_id: workspaceId, budgets: data.budgets.map(readBudget), templates: data.templates.map(readTemplate) };
}

export async function getWorkspacePresets(workspaceId: string) {
  const id = readWorkspaceId(workspaceId);
  return queryPresets(await createClient(), id);
}

async function verifySession() {
  if (!isSupabaseConfigured()) throw new PresetError(503, unavailable);
  if (!(await getCurrentUser())) throw new PresetError(401, "Masuk untuk mengakses anggaran dan template.");
}

export async function getPresetsFromRequest(request: Request) {
  await verifySession();
  const workspace = new URL(request.url).searchParams.getAll("workspace_id");
  if (workspace.length > 1) throw new PresetError(400, invalidInput);
  return getWorkspacePresets(workspace[0] ?? (await getWorkspaceState()).active_workspace_id);
}

function hasOnly(value: Record<string, unknown>, fields: string[]) {
  return Object.keys(value).every((key) => key === "action" || key === "workspace_id" || fields.includes(key));
}

function readAction(data: Record<string, unknown>): WorkspacePresetAction {
  const { action, monthly_limit, template_id } = data;
  const category = readExpenseCategory(data.category);
  switch (action) {
    case "save_budget":
      if (category && isAmount(monthly_limit) && hasOnly(data, ["category", "monthly_limit"])) {
        return { action, category, monthly_limit };
      }
      break;
    case "delete_budget":
      if (category && hasOnly(data, ["category"])) return { action, category };
      break;
    case "save_template": {
      const template = readTemplateFields(data);
      if (template && (template_id === null || isUuid(template_id)) && hasOnly(data, [
        "template_id", "name", "type", "amount", "category", "wallet_id", "description",
      ])) {
        return { action, ...template, template_id: template_id?.toLowerCase() ?? null };
      }
      break;
    }
    case "delete_template":
      if (isUuid(template_id) && hasOnly(data, ["template_id"])) return { action, template_id: template_id.toLowerCase() };
      break;
  }
  throw new PresetError(400, invalidInput);
}

async function mutate(client: PresetClient, workspace: string, action: WorkspacePresetAction) {
  const base = { p_workspace_id: workspace };
  switch (action.action) {
    case "save_budget":
      return client.rpc("save_category_budget", { ...base, p_category: action.category, p_monthly_limit: action.monthly_limit });
    case "delete_budget":
      return client.rpc("delete_category_budget", { ...base, p_category: action.category });
    case "save_template":
      return client.rpc("save_transaction_template", {
        ...base, p_template_id: action.template_id, p_name: action.name, p_type: action.type,
        p_amount: action.amount, p_category: action.category, p_wallet_id: action.wallet_id, p_description: action.description,
      });
    case "delete_template":
      return client.rpc("delete_transaction_template", { ...base, p_template_id: action.template_id });
  }
}

export async function mutatePresetsFromRequest(request: Request) {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (site === "cross-site" || site === "same-site" ||
    (origin !== null && origin !== new URL(request.url).origin && origin !== (await getAppOrigin()))) {
    throw new PresetError(403, "Permintaan dari luar DompetBareng ditolak.");
  }

  await verifySession();
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new PresetError(415, "Kirim permintaan dalam format JSON.");
  }
  const data: unknown = await request.json().catch(() => null);
  if (!isRecord(data)) throw new PresetError(400, invalidInput);
  const workspace = readWorkspaceId(data.workspace_id);
  const action = readAction(data);
  const client = await createClient();
  const { data: result, error } = await mutate(client, workspace, action);
  if (error) throw new PresetError(503, unavailable);
  if (result === "forbidden") throw new PresetError(403, denied);
  if (result === "not_found") throw new PresetError(404, "Anggaran atau template tidak ditemukan di ruang ini.");
  if (result === "invalid_input") throw new PresetError(400, invalidInput);
  if (result === "invalid_wallet") throw new PresetError(400, "Pilih dompet aktif di ruang ini.");
  if (result !== "saved" && result !== "deleted") throw new PresetError(503, unavailable);

  revalidatePath("/");
  revalidatePath("/ruang");
  revalidatePath("/laporan");
  return { presets: await queryPresets(client, workspace), outcome: result } as const;
}
