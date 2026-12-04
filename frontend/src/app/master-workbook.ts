import { ApiError, ApiService } from "./api.service";

export type WorkbookRowStatus = "NEW" | "UPDATE" | "UNCHANGED" | "REVIEW";
export type WorkbookReviewState = "SAVED" | "NEEDS_ACTION";

interface WorkbookReviewCounts {
  excel_rows?: number;
  ignored_template?: number;
  saved_with_issues?: number;
  needs_action?: number;
}

export interface WorkbookSheetChoice {
  source_key: string;
  filename: string;
  sheet: string;
}

export interface WorkbookSheetRow {
  row: number;
  hidden: boolean;
  review_state?: WorkbookReviewState | null;
  issues: string[];
  values: Record<string, string>;
  formula_columns: string[];
  display_dates?: Record<string, string>;
}

export interface WorkbookSheet {
  filename: string;
  sheet: string;
  header_row: number;
  headers: Record<string, string>;
  reference_column: string;
  sec_column: string | null;
  date_columns: string[];
  rows: WorkbookSheetRow[];
}

export interface WorkbookSelection {
  owner_id: string;
  sheet?: string;
  default_company?: string;
}

export interface WorkbookPreview extends WorkbookReviewCounts {
  sheets: string[];
  sheet: string | null;
  header_row?: number;
  columns?: { column: string; source: string; target: string }[];
  ignored_columns?: string[];
  counts?: Record<WorkbookRowStatus, number>;
  review_token: string | null;
  rows: {
    row: number;
    reference: string;
    sec: number | null;
    status: WorkbookRowStatus;
    review_state?: WorkbookReviewState | null;
    issues: string[];
    warnings: string[];
    changes: { field: string; before: string | null; after: string | null }[];
  }[];
}

export interface WorkbookResult extends WorkbookReviewCounts {
  imported: number;
  updated: number;
  pending: number;
  unchanged: number;
  sheet: string;
}

export function previewSourceWorkbook(
  api: ApiService, options: WorkbookSelection, signal: AbortSignal, { includeRows = true } = {},
) {
  const endpoint = "/masters/import/workbook/source-preview";
  return api.request<WorkbookPreview>(includeRows ? endpoint : `${endpoint}?include_rows=false`, "POST", options, signal);
}

export async function applyWorkbookReview(api: ApiService, review: WorkbookPreview): Promise<WorkbookResult> {
  if (!review.sheet || !review.counts) throw new Error("Falta seleccionar la hoja de Excel.");
  if (!review.review_token) {
    return {
      imported: 0, updated: 0, pending: review.counts.REVIEW, unchanged: review.counts.UNCHANGED,
      sheet: review.sheet, ignored_template: review.ignored_template,
      saved_with_issues: review.saved_with_issues, needs_action: review.needs_action,
      excel_rows: review.excel_rows,
    };
  }
  try {
    return await api.request<WorkbookResult>("/masters/import/workbook/confirm", "POST", { review_token: review.review_token });
  } catch (error) {
    if (error instanceof ApiError && error.status === 0) {
      throw new Error("No se pudo confirmar el guardado. Vuelve a revisar el Excel para compararlo con el master actual.");
    }
    throw error;
  }
}
