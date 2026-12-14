import { DEPARTMENTS, OPERATIONS, PROCESSES } from "./types";

export interface NewRow {
  id: string;
  pending: true;
}

export type RowPatch = Record<string, string | null>;

// Suggest only unambiguous codes. Keep the original spelling of the reference
// in the draft and never infer the company from a neighbouring shipment.
export function newRowDefaults(patch: RowPatch, units: string[]): RowPatch {
  const ref = (patch["reference_raw"] ?? "").normalize("NFKC").replace(/\s+/g, "").toUpperCase();
  const process = /^([A-Z]{2})(?=[1-9/-])/.exec(ref)?.[1];
  const match = /^(?:RM|AF|FG|CR|FA)[1-9]-(\d{1,10})([A-Z][A-Z0-9])(\d{2})-([A-Z0-9]{3})(?:-([A-Z]{3}))?(?:\.[1-9]\d{0,8})?(?:\.(?:DMR|PFA|CS\d{1,32}))?$/.exec(ref);
  const result: RowPatch = {};
  if (process && Object.hasOwn(PROCESSES, process)) result["process_code"] = process;
  if (match && Number(match[1]) > 0 && Object.hasOwn(OPERATIONS, match[2])) {
    result["operation_code"] = match[2];
    result["reference_year"] = "20" + match[3];
    if (units.includes(match[4])) result["business_unit"] = match[4];
    if (match[5] && Object.hasOwn(DEPARTMENTS, match[5])) result["department_code"] = match[5];
  }
  const year = patch["master.year"] || patch["ship_date"]?.slice(0, 4);
  if (!result["reference_year"] && year) result["reference_year"] = /^\d{2}$/.test(year) ? "20" + year : year;
  return result;
}

export const requiredForCreation = [
  ["company_code", "Empresa"], ["business_unit", "BU"], ["operation_code", "Operación"],
  ["process_code", "Proceso"], ["reference_year", "Año de referencia"],
] as const;

export function missingFields(values: RowPatch) {
  return requiredForCreation.filter(([key]) => key === "reference_year"
    ? !/^20\d{2}$/.test(values[key] ?? "") : !values[key]);
}
