import { MasterField } from "./types";

export type FormatArea = "header" | "body";
export interface ColumnColors { fill?: string; text?: string; }
export type ColumnFormat = Partial<Record<FormatArea, ColumnColors>>;
export type ColumnFormats = Record<string, ColumnFormat>;
export const isColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

function luminance(hex: string): number {
  const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
}
export function contrastText(fill: string, preferred = "#ffffff"): string {
  const bg = luminance(fill), fg = luminance(preferred);
  if ((Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05) >= 4.5) return preferred;
  // Prefer the corporate navy where it is readable, otherwise use black or white.
  const navy = "#0b3041";
  const n = luminance(navy);
  if ((Math.max(bg, n) + .05) / (Math.min(bg, n) + .05) >= 4.5) return navy;
  return bg > .179 ? "#000000" : "#ffffff";
}
export function resolveHeader(column: MasterField, format?: ColumnFormat): ColumnColors {
  const fill = format?.header?.fill ?? column.header_fill;
  const text = format?.header?.text ?? (fill ? contrastText(fill, column.header_text ?? "#ffffff") : column.header_text);
  return { fill, text };
}

const storageKey = (scope: string) => "masterlogistica.column-format.v1:" + scope;

export function loadColumnFormats(scope: string): ColumnFormats {
  const result: ColumnFormats = Object.create(null);
  if (!scope) return result;
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey(scope)) ?? "{}");
    for (const [key, format] of Object.entries(stored ?? {})) {
      if (!format || typeof format !== "object") continue;
      const valid: ColumnFormat = {};
      for (const area of ["header", "body"] as const) {
        const colors = (format as ColumnFormat)[area];
        if (!colors) continue;
        const clean: ColumnColors = {};
        if (isColor(colors.fill)) clean.fill = colors.fill;
        if (isColor(colors.text)) clean.text = colors.text;
        if (clean.fill || clean.text) valid[area] = clean;
      }
      if (valid.header || valid.body) result[key] = valid;
    }
  } catch { /* A blocked storage API must not prevent the grid from opening. */ }
  return result;
}

export function saveColumnFormats(scope: string, formats: ColumnFormats): boolean {
  try {
    if (!scope) return false;
    if (Object.keys(formats).length) localStorage.setItem(storageKey(scope), JSON.stringify(formats));
    else localStorage.removeItem(storageKey(scope));
    return true;
  } catch { return false; }
}
