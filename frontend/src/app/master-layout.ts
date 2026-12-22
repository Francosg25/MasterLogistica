import { Catalogs, MasterData, MasterField, MasterLayout, MASTER_TYPES, OPERATIONS, Owner, Shipment, ShipmentValues } from "./types";

export const CELL_FILL_PREFIX = "cell_fills.";
export const CELL_FONT_PREFIX = "cell_font_colors.";

export function defaultOwner(layout: MasterLayout | null, name: string): string {
  // A custom account can use the same column layout as a named master.
  return layout?.owner_name && layout.code === name.trim().toUpperCase() ? layout.owner_name : name;
}

export function operationLabel(code: string, excel: boolean): string {
  return excel && Object.hasOwn(MASTER_TYPES, code) ? MASTER_TYPES[code] : `${code} · ${OPERATIONS[code] || code}`;
}

export function masterOptions(field: MasterField, businessUnits: string[] = [], excel = false): { value: string; label: string }[] {
  if (field.kind === "unit") return businessUnits.map(value => ({ value, label: value }));
  if (field.kind === "operation") return Object.keys(OPERATIONS).map(value => ({ value, label: operationLabel(value, excel) }));
  return field.options ?? [];
}

export function ownerLayout(catalog: Catalogs | null, owner: Owner | undefined): MasterLayout | null {
  const codes: Record<number, string> = { 1: "MAG", 2: "ALEXA", 3: "DENI", 4: "ANDREA", 5: "NAT", 6: "COMPLIANCE", 7: "COMPLIANCE", 8: "COMPLIANCE" };
  const code = owner?.layout_code || codes[owner?.analyst_code ?? 0];
  return catalog?.master_layouts?.[code] ?? null;
}

export function masterValue(row: Shipment, key: string, owner = ""): string {
  if (row.excel_cells && Object.hasOwn(row.excel_cells, key)) return row.excel_cells[key] ?? "";
  if (!key.startsWith("master.")) return String(row[key as keyof Shipment] ?? "");
  const name = key.slice(7), data = row.master_data ?? {};
  if (Object.hasOwn(data, name)) return data[name] ?? "";
  const date = row.ship_date && /^\d{4}-\d{2}-\d{2}$/.test(row.ship_date) ? row.ship_date : "";
  const defaults: Record<string, string> = {
    sec: String(row.reference_sequence ?? ""), owner,
    day: date ? String(Number(date.slice(8, 10))) : "",
    month: date ? String(Number(date.slice(5, 7))) : "",
    year: date.slice(0, 4), io: ["I", "O"].includes(row.direction ?? "") ? row.direction! : "",
    damaged_material: row.damaged_material === true ? "Sí" : row.damaged_material === false ? "No" : "",
    ocean_bl: data["transport_document"] ?? "",
    pfa_number: row.pfa_approval_code ?? "",
  };
  if (name === "week" && date) {
    const current = new Date(date + "T00:00:00Z"), first = new Date(Date.UTC(current.getUTCFullYear(), 0, 1));
    // Excel WEEKNUM's Sunday-based convention. A manually captured value wins.
    return String(Math.floor(((current.getTime() - first.getTime()) / 86400000 + first.getUTCDay()) / 7) + 1);
  }
  return defaults[name] ?? "";
}

export function shipmentValues(draft: Record<string, string | null>): ShipmentValues {
  const values: ShipmentValues = {}, master: MasterData = {}, fills: MasterData = {}, fonts: MasterData = {};
  for (const [key, value] of Object.entries(draft)) {
    if (key.startsWith("master.")) master[key.slice(7)] = value;
    else if (key.startsWith(CELL_FILL_PREFIX)) fills[key.slice(CELL_FILL_PREFIX.length)] = value;
    else if (key.startsWith(CELL_FONT_PREFIX)) fonts[key.slice(CELL_FONT_PREFIX.length)] = value;
    else values[key] = value;
  }
  if (Object.keys(master).length) values["master_data"] = master;
  if (Object.keys(fills).length) values["cell_fills"] = fills;
  if (Object.keys(fonts).length) values["cell_font_colors"] = fonts;
  return values;
}
