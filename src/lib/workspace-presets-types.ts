import type { ExpenseCategory, IncomeCategory, Rupiah } from "@/types/database";

export type CategoryBudget = {
  id: string;
  category: ExpenseCategory;
  monthly_limit: Rupiah;
};

export type TransactionTemplate = {
  id: string;
  name: string;
  type: "expense" | "income";
  amount: Rupiah;
  category: ExpenseCategory | IncomeCategory;
  wallet_id: string | null;
  description: string | null;
};

export type WorkspacePresets = {
  workspace_id: string;
  budgets: CategoryBudget[];
  templates: TransactionTemplate[];
};

export type WorkspacePresetAction =
  | { action: "save_budget"; category: CategoryBudget["category"]; monthly_limit: string }
  | { action: "delete_budget"; category: CategoryBudget["category"] }
  | ({ action: "save_template"; template_id: string | null } & Omit<TransactionTemplate, "id" | "amount"> & { amount: string })
  | { action: "delete_template"; template_id: string };

export const templateNameLimit = 120;
export const templateDescriptionLimit = 400;
