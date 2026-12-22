import { MasterField } from "./types";

export interface ColumnView { hidden: string[]; pinned: string[] }
export const originalColumns: ColumnView = { hidden: [], pinned: [] };

export function normalizeColumns(fields: MasterField[], view?: ColumnView | null): ColumnView {
  const keys = fields.map(field => field.key);
  const hidden = keys.filter(key => Array.isArray(view?.hidden) && view.hidden.includes(key));
  if (hidden.length === keys.length) return originalColumns;
  const pinned = keys.filter(key => !hidden.includes(key) && Array.isArray(view?.pinned) && view.pinned.includes(key));
  return { hidden, pinned };
}

const storageKey = (scope: string) => "masterlogistica.column-view.v1:" + scope;

export function loadColumns(scope: string, fields: MasterField[]): ColumnView {
  try { return normalizeColumns(fields, JSON.parse(localStorage.getItem(storageKey(scope)) ?? "null")); }
  catch { return originalColumns; }
}

export function storeColumns(scope: string, view: ColumnView): boolean {
  try {
    if (view.hidden.length || view.pinned.length) localStorage.setItem(storageKey(scope), JSON.stringify(view));
    else localStorage.removeItem(storageKey(scope));
    return true;
  } catch { return false; }
}
