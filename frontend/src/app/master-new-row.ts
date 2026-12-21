import { DEPARTMENTS, OPERATIONS, PROCESSES } from "./types";

export interface NewRow {
  id: string;
  pending: true;
}

export type RowPatch = Record<string, string | null>;

// Infer reference components where possible; auto-generated references still need TYPE and BU.
export function newRowDefaults(patch: RowPatch, units: string[]): RowPatch {
  const ref = (patch["reference_raw"] ?? "").normalize("NFKC").replace(/\s+/g, "").toUpperCase();
  const process = /^([A-Z]{2})(?=[1-9/-])/.exec(ref)?.[1];
  // Read only a single, complete reference. Never reformat the captured text
  // or infer a unit from a list of references or a shared BU.
  const match = /^(?:RM|AF|FG|CR|FA)[1-9]-(\d{1,10})-?([A-Z][A-Z0-9])(\d{2})-([A-Z0-9]{3})(?:-([A-Z]{3}))?(?:\.[1-9]\d{0,8})?(?:\.(?:DMR|PFA|ARRASTRE|CS?\d{1,32})(?:\.[1-9]\d{0,8})?)?$/.exec(ref)
    ?? /^(?:RM|AF|FG|CR|FA)-[A-Z]-(\d{1,10})-?([A-Z][A-Z0-9])(\d{2})[-.]([A-Z0-9]{3})(?:-([A-Z]{1,3}))?(?:\.[1-9]\d{0,8})?$/.exec(ref);
  const result: RowPatch = { process_code: "RM" };
  if (process && Object.hasOwn(PROCESSES, process)) result["process_code"] = process;
  if (match && Number(match[1]) > 0 && Object.hasOwn(OPERATIONS, match[2])) {
    result["operation_code"] = match[2];
    result["reference_year"] = "20" + match[3];
    if (units.includes(match[4])) result["business_unit"] = match[4];
    if (match[5] && Object.hasOwn(DEPARTMENTS, match[5])) result["department_code"] = match[5];
  }
  if (!result["reference_year"]) {
    const year = patch["master.year"]?.replace(/\.0+$/, "")
      || patch["ship_date"]?.slice(0, 4)
      || String(new Date().getFullYear());
    result["reference_year"] = /^\d{2}$/.test(year) ? "20" + year : year;
  }
  return result;
}

export function operationDirection(code: string): string {
  if (["AI", "SI", "LI", "PI", "VI"].includes(code)) return "I";
  if (["AE", "SE", "LE", "PE", "VE"].includes(code)) return "O";
  return "";
}

export function missingFields(values: RowPatch) {
  const required = values["reference_raw"]?.trim()
    ? [["reference_year", "Año"]] as const
    : [["business_unit", "BU"], ["operation_code", "Operación"], ["reference_year", "Año"]] as const;
  return required.filter(([key]) => key === "reference_year"
    ? !/^20\d{2}$/.test(values[key] ?? "") : !values[key]);
}
