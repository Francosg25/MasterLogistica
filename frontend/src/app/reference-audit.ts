// Non-destructive quality checks against the JE nomenclature document v01 (08/10/2026).
// These checks deliberately do not change financial matching keys or historic references.
export interface ReferenceEntry {
  id: string;
  owner_id: string;
  master: string;
  reference: string;
  sec?: string | null;
  filename?: string | null;
  sheet?: string | null;
  row?: number | null;
}

export interface ReferenceIssue {
  format: string[];
  duplicate: boolean;
  message: string;
}

const processes = new Set(["RM", "AF", "FG", "CR", "FA"]);
const operations = new Set(["AE", "AI", "SE", "SI", "LI", "LE", "PI", "PE", "VI", "VE", "A3", "F4", "F5", "R1"]);
const units = new Set(["M00", "M01", "M19", "M20", "M23", "M45", "M46", "M65"]);
const departments = new Set(["PRJ", "MAT", "QUA", "MAI", "HUM", "FIX", "RAW", "CTM", "SCR"]);
const shape = /^([A-Z]{2})([0-9])-([0-9]+)([A-Z0-9]{2})([0-9]{2})-([A-Z0-9]+)(?:-([A-Z]{3}))?(.*)$/;
const suffix = /^(?:\.[1-9][0-9]*)?(?:\.(?:DMR|PFA|CS[0-9]+))?$/;
const clean = (value: string) => value.normalize("NFKC").replace(/\s/gu, "").toUpperCase();

export function referenceFormatIssues(value: string): string[] {
  if (!value.trim()) return [];
  const normalized = clean(value);
  const issues: string[] = [];
  if (normalized !== value) issues.push("Usa mayúsculas y elimina espacios o caracteres no estándar.");
  const parts = shape.exec(normalized);
  if (!parts) return [...issues, "No sigue la estructura RM3-0001SI26-M23-MAT."];
  const [, process, analyst, sequence, operation, , unit, department, ending] = parts;
  if (!processes.has(process)) issues.push("Proceso no reconocido: " + process + ".");
  if (!/^[1-8]$/.test(analyst)) issues.push("Número de analista no asignado en el catálogo vigente.");
  if (sequence.length !== 4 || !/[1-9]/.test(sequence)) issues.push("El consecutivo debe tener cuatro dígitos y ser mayor a cero.");
  if (!operations.has(operation)) issues.push("Modalidad no reconocida: " + operation + ".");
  if (!units.has(unit)) issues.push("BU no incluida en la nomenclatura vigente: " + unit + ".");
  if (!department || !departments.has(department)) issues.push(department ? "Departamento no reconocido: " + department + "." : "Falta el departamento usuario.");
  if (!suffix.test(ending)) issues.push("Distintivo no reconocido. Se admite .1, .2…, .DMR, .PFA o .CS seguido de números.");
  return issues;
}

export function referenceDuplicateKey(value: string): string {
  const normalized = clean(value);
  const parts = shape.exec(normalized);
  // Leading zeros in the sequence are presentation, not a new operation.
  // Preserve BU, department and all movement/distinction suffixes.
  if (!parts || !suffix.test(parts[8])) return normalized;
  const [, process, analyst, sequence, operation, year, unit, department, ending] = parts;
  return process + analyst + "-" + sequence.replace(/^0+(?=\d)/, "") + operation + year + "-" + unit + (department ? "-" + department : "") + ending;
}

function location(entry: ReferenceEntry): string {
  const detail = [
    entry.sec ? "SEC " + entry.sec : "",
    entry.row != null ? "fila Excel " + entry.row : "",
  ].filter(Boolean).join(", ");
  return entry.master + (detail ? " · " + detail : "");
}

export function auditReferences(entries: Iterable<ReferenceEntry>): Map<string, ReferenceIssue> {
  const groups = new Map<string, ReferenceEntry[]>();
  const result = new Map<string, ReferenceIssue>();
  for (const entry of entries) {
    const key = referenceDuplicateKey(entry.reference);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  for (const group of groups.values()) {
    const duplicate = group.length > 1;
    const places = duplicate ? group.slice(0, 4).map(location).join("; ") + (group.length > 4 ? "; …" : "") : "";
    for (const entry of group) {
      const format = referenceFormatIssues(entry.reference);
      if (!duplicate && !format.length) continue;
      const message = [
        duplicate ? "Referencia repetida (" + group.length + " registros): " + places + "." : "",
        format.length ? "Formato por revisar: " + format.join(" ") : "",
      ].filter(Boolean).join(" ");
      result.set(entry.id, { format, duplicate, message });
    }
  }
  return result;
}
