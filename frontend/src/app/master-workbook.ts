import { ApiError, ApiService } from "./api.service";

export type WorkbookRowStatus = "NEW" | "UPDATE" | "UNCHANGED" | "REVIEW";

export interface WorkbookSelection {
  owner_id: string;
  sheet?: string;
  default_company?: string;
}

export interface WorkbookPreview {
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
    issues: string[];
    warnings: string[];
    changes: { field: string; before: string | null; after: string | null }[];
  }[];
}

export interface WorkbookResult {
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
    return { imported: 0, updated: 0, pending: review.counts.REVIEW, unchanged: review.counts.UNCHANGED, sheet: review.sheet };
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
