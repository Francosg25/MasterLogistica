// Non-destructive quality checks against the JE nomenclature document v01 (08/10/2026).
// These checks deliberately do not change financial matching keys or historic references.
export interface ReferenceEntry {
  id: string;
  owner_id: string;
  master: string;
  reference: string;
  date_issues?: string[];
  sec?: string | null;
  filename?: string | null;
  sheet?: string | null;
  row?: number | null;
}

export interface ReferenceIssue {
  format: string[];
  dates: string[];
  duplicate: boolean;
  duplicateMessage: string | null;
  message: string;
}

const processes = new Set(["RM", "AF", "FG", "CR", "FA"]);
const operations = new Set(["AE", "AI", "SE", "SI", "LI", "LE", "PI", "PE", "VI", "VE", "A3", "F4", "F5", "R1"]);
const units = new Set(["M00", "M01", "M19", "M20", "M23", "M45", "M46", "M65"]);
const departments = new Set(["PRJ", "MAT", "QUA", "MAI", "HUM", "FIX", "RAW", "CTM", "SCR"]);
// Historical masters also separate the consecutive number and operation with a single hyphen.
const shape = /^([A-Z]{2})([0-9])-([0-9]+)-?([A-Z0-9]{2})([0-9]{2})-([A-Z0-9]+(?:[-/,]M[0-9]{2})*)(?:-([A-Z]{3}))?(.*)$/;
const suffix = /^(?:\.[1-9][0-9]*)?(?:\.(?:DMR|PFA|ARRASTRE|CS[0-9]+))?$/;
const clean = (value: string) => value.normalize("NFKC").replace(/\s/gu, "").toUpperCase();

export function referenceFormatIssues(value: string): string[] {
  if (!value.trim()) return [];
  const normalized = clean(value);
  const issues: string[] = [];
  const permittedSpacing = value.replace(/(M[0-9]{2})\s*([-/,])\s*(?=M[0-9]{2})/g, "$1$2");
  if (normalized !== permittedSpacing) issues.push("Usa mayúsculas y elimina espacios o caracteres no estándar.");
  const parts = shape.exec(normalized);
  if (!parts) return [...issues, "No sigue la estructura RM3-0001SI26-M23-MAT."];
  const [, process, analyst, sequence, operation, , unit, department, ending] = parts;
  if (!processes.has(process)) issues.push("Proceso no reconocido: " + process + ".");
  if (!/^[1-8]$/.test(analyst)) issues.push("Número de analista no asignado en el catálogo vigente.");
  if (sequence.length !== 4 || !/[1-9]/.test(sequence)) issues.push("El consecutivo debe tener cuatro dígitos y ser mayor a cero.");
  if (!operations.has(operation)) issues.push("Modalidad no reconocida: " + operation + ".");
  const members = unit.split(/[-/,]/);
  for (const member of members) {
    if (!units.has(member)) issues.push("BU no incluida en la nomenclatura vigente: " + member + ".");
  }
  if (new Set(members).size !== members.length) issues.push("La BU está repetida dentro de la referencia.");
  if (!department || !departments.has(department)) issues.push(department ? "Departamento no reconocido: " + department + "." : "Falta el departamento usuario.");
  if (!suffix.test(ending)) issues.push("Distintivo no reconocido. Se admite .1, .2…, .DMR, .PFA, .ARRASTRE o .CS seguido de números.");
  return issues;
}

export function referenceDuplicateKey(value: string): string {
  const normalized = clean(value);
  const parts = shape.exec(normalized);
  // Leading zeros and the optional hyphen after the sequence are presentation,
  // not a new operation. This key is only for audit alerts, not financial matching.
  // Preserve BU, department and all movement/distinction suffixes.
  if (!parts || !suffix.test(parts[8])) return normalized;
  const [, process, analyst, sequence, operation, year, unit, department, ending] = parts;
  return process + analyst + "-" + sequence.replace(/^0+(?=\d)/, "") + operation + year + "-" + [...new Set(unit.split(/[-/,]/))].sort().join("/") + (department ? "-" + department : "") + ending;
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
      const dates = entry.date_issues ?? [];
      if (!duplicate && !format.length && !dates.length) continue;
      const duplicateMessage = duplicate ? "Referencia repetida (" + group.length + " registros): " + places + "." : null;
      const message = [
        duplicateMessage,
        ...dates,
        format.length ? "Formato por revisar: " + format.join(" ") : "",
      ].filter(Boolean).join(" ");
      result.set(entry.id, { format, dates, duplicate, duplicateMessage, message });
    }
  }
  return result;
}

export interface ReferenceAlert {
  entry: ReferenceEntry;
  issue: ReferenceIssue;
}

export interface MasterReferenceAlerts {
  rows: ReferenceAlert[];
  duplicates: number;
  formats: number;
  dates: number;
}

// Use the full accessible index once, so duplicates in different masters
// are still detected even though the window lists just one master.
export function groupReferenceAlerts(entries: ReferenceEntry[]): Map<string, MasterReferenceAlerts> {
  const audit = auditReferences(entries);
  const groups = new Map<string, MasterReferenceAlerts>();
  for (const entry of entries) {
    const issue = audit.get(entry.id);
    if (!issue) continue;
    let group = groups.get(entry.owner_id);
    if (!group) {
      group = { rows: [], duplicates: 0, formats: 0, dates: 0 };
      groups.set(entry.owner_id, group);
    }
    group.rows.push({ entry, issue });
    if (issue.duplicate) group.duplicates++;
    if (issue.format.length) group.formats++;
    if (issue.dates.length) group.dates++;
  }
  for (const group of groups.values()) {
    group.rows.sort((a, b) => Number(b.issue.duplicate) - Number(a.issue.duplicate)
      || b.issue.dates.length - a.issue.dates.length
      || a.entry.reference.localeCompare(b.entry.reference, "es-MX", { numeric: true })
      || (a.entry.row ?? 0) - (b.entry.row ?? 0)
      || a.entry.id.localeCompare(b.entry.id));
  }
  return groups;
}
