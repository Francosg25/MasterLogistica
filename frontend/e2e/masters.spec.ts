import { chooseOwner, ownerTabs, selectedOwner } from "./master-navigation";
import { expect, test, Page } from "@playwright/test";
import { demoCatalogs, demoShipments } from "../src/app/demo";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { auditReferences, referenceFormatIssues, ReferenceEntry } from "../src/app/reference-audit";
import { WorkbookSheet } from "../src/app/master-workbook";
import { masterValue } from "../src/app/master-layout";

const masterLayouts = JSON.parse(readFileSync(resolve(__dirname, "../public/master-layouts.json"), "utf8")).layouts;
import { Shipment, Supplier } from "../src/app/types";

const cell = (page: Page, row: number, field: string) =>
  page.locator(`td[data-row="${row}"][data-field="${field}"]`);

test("profile columns past Z paste and export with their real headers", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.weight", "100 kg\t40 HC\n200 kg\t20 DC");
  await expect(page.locator(".save-state")).toHaveText("4 celdas sin guardar");
  await expect(page.locator(".cell-address")).toHaveText("BA2");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(req => req.path === "/masters/shipments/batch-patch")?.body).toEqual({items: [
    { id: "shipment-0", patch: { expected_version: 1, master_data: { weight: "100 kg", container_type: "40 HC" } } },
    { id: "shipment-1", patch: { expected_version: 1, master_data: { weight: "200 kg", container_type: "20 DC" } } },
  ]});
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar hoja CSV" }).click();
  const download = await pending, stream = await download.createReadStream();
  let csv = "";
  for await (const chunk of stream!) csv += chunk.toString();
  const header = csv.replace(/^\uFEFF/, "").split("\r\n")[0];
  expect(header).toBe(masterLayouts.DENI.fields.map((field: any) => field.label).join(","));
  expect(csv).toContain(",100 kg,40 HC");
  expect(csv).toContain(",200 kg,20 DC");
  await cell(page, 0, "reference_raw").click();
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("dialog").locator(".profile-form")).toHaveAttribute("data-layout", "DENI");
});

test("customs appointments display and export Excel dates without losing notes", async ({ page }) => {
  await mock(page, {
    profiles: true, collapsed: true, count: 3,
    excelCells: [
      { "master.customs_appointment": "2025-07-24" },
      { "master.customs_appointment": "2025-07-24 12:00:00" },
      { "master.customs_appointment": "Pendiente" },
    ],
  });
  await expect(cell(page, 0, "master.customs_appointment")).toHaveText("24/07/2025");
  await expect(cell(page, 1, "master.customs_appointment")).toHaveText("24/07/2025 12:00:00");
  await expect(cell(page, 2, "master.customs_appointment")).toHaveText("Pendiente");
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar hoja CSV" }).click();
  const stream = await (await pending).createReadStream();
  let csv = "";
  for await (const chunk of stream!) csv += chunk.toString();
  expect(csv).toContain(",24/07/2025,");
  expect(csv).toContain(",24/07/2025 12:00:00,");
  expect(csv).toContain(",Pendiente,");
});

test("changing a profile flushes pending edits before opening the next master", async ({ page }) => {
  const requests = await mock(page, { role: "SUPER_ADMIN", mixed: true, profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.vessel", "Buque sin guardar");
  await chooseOwner(page, "owner-5");
  await expect(cell(page, 0, "master.part_number")).toHaveCount(1);
  await expect(cell(page, 0, "master.vessel")).toHaveCount(0);
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(r => r.method === "PATCH")?.body).toMatchObject({master_data: {vessel: "Buque sin guardar"}});
  await page.getByRole("button", { name: "Nuevo embarque", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".profile-form")).toHaveAttribute("data-layout", "ALEXA");
  await expect(dialog.getByLabel("NP", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Factura exportación", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: "test-results/alexa-profile-form.png", fullPage: true });
});

test("home navigation and expanded master preserve the sheet", async ({ page }) => {
  await mock(page);
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Inicio", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Masters", exact: true })).toBeVisible();
  await page.screenshot({ path: "test-results/home.png", fullPage: true });
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  const normal = await page.getByRole("region", { name: "Hoja del master" }).boundingBox();
  await page.getByRole("button", { name: "Ampliar master" }).click();
  await expect(page.getByRole("navigation", { name: "Secciones" })).toBeHidden();
  const expanded = await page.getByRole("region", { name: "Hoja del master" }).boundingBox();
  expect(expanded!.y).toBeLessThan(normal!.y);
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await page.screenshot({ path: "test-results/master-expanded.png", fullPage: true });
  await page.getByRole("button", { name: "Salir de vista ampliada" }).click();
  await expect(page.getByRole("navigation", { name: "Secciones" })).toBeVisible();
});
async function pasteCells(
  page: Page,
  row: number,
  field: string,
  text: string,
) {
  const target = cell(page, row, field);
  await target.click();
  await target.evaluate((element, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}

async function mock(
  page: Page,
  options: {
    role?: string;
    empty?: boolean;
    failure?: boolean;
    conflict?: boolean;
    conflictId?: string;
    networkFailure?: boolean;
    count?: number;
    mixed?: boolean;
    noMaster?: boolean;
    collapsed?: boolean;
    accessDenied?: boolean;
    suppliers?: Supplier[];
    profiles?: boolean;
    masterImport?: boolean;
    reviewOnly?: boolean;
    sourceWorkbook?: string;
    excelSheet?: WorkbookSheet;
    excelCells?: Shipment["excel_cells"][];
    referenceEntries?: ReferenceEntry[];
    allSourceWorkbooks?: boolean;
    realAutosave?: boolean;
    loseConfirmedResponse?: boolean;
  } = {},
) {
  if (!options.realAutosave) {
    // Legacy sheet interaction tests exercise the draft phase explicitly. Keep
    // the debounce from racing assertions; autosave scenarios below use real time.
    await page.addInitScript(() => {
      const schedule = window.setTimeout.bind(window);
      window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: any[]) =>
        schedule(handler, timeout === 800 ? 60_000 : timeout, ...args)) as typeof window.setTimeout;
    });
  }
  let rows = options.empty
    ? []
    : Array.from({ length: options.count ?? 8 }, (_, i) => ({
        ...demoShipments[i % 8],
        id: `shipment-${i}`,
        owner_id: "owner-1",
      }));
  rows = options.mixed
    ? Array.from({ length: 5 }, (_, owner) =>
        rows.map((row) => ({
          ...row,
          id: `${owner}-${row.id}`,
          owner_id: `owner-${owner + 1}`,
          reference_raw: row.reference_raw!.replace("RM1-", `RM${owner + 1}-`),
        })),
      ).flat()
    : rows.map((row, i) => ({
        ...row,
        operation_code: "SI",
        reference_raw: `RM1-${String(i + 1).padStart(4, "0")}SI26-M01-MAT`,
        excel_cells: options.excelCells?.[i],
      }));
  let identifiers: {
    id: string;
    kind: string;
    raw_value: string;
    normalized_value: string;
  }[] = [];
  let pendingSaved = false;
  let lostResponse = false;
  const pendingRow = {
    row: 7, sec: 103, reference: "SIN EMPRESA", status: "REVIEW",
    review_state: "NEEDS_ACTION",
    issues: ["Empresa: indica MXG o MXT"], warnings: [], changes: [],
  };
  const requests: {
    path: string;
    query: URLSearchParams;
    method: string;
    body: Record<string, unknown> | null;
  }[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.replace("/api/v1", "");
    const body = req.headers()["content-type"] === "application/octet-stream" ? null : req.postDataJSON();
    requests.push({ path, query: url.searchParams, method: req.method(), body });
    const json = (data: unknown, status = 200) =>
      route.fulfill({ status, json: data });
    if (path === "/masters/reference-entries") return json([
      ...rows.map(row => ({ id: row.id, owner_id: row.owner_id,
        master: row.owner_id === "owner-1" ? "Analista de prueba" : "Integrante",
        reference: masterValue(row, "reference_raw"), sec: masterValue(row, "master.sec") })),
      ...(options.referenceEntries ?? []),
    ]);
    if (path === "/workspace/overview") return json({month:"2026-10-01",active_references:8,live_provisions:0,settled_provisions:0,invoices_in_month:0,pending_invoices:0,totals:[],recent:[]});
    if (path === "/auth/me")
      return json({
        id: "owner-1",
        display_name: "Analista de prueba",
        email: "test@example.com",
        role: options.role ?? "OPERATOR",
        analyst_code: 1,
      });
    if (path === "/references/catalogs") return json({ ...demoCatalogs,
      ...(options.profiles ? { master_layouts: masterLayouts } : {}),
      ...(options.accessDenied ? { master_access: { can_edit: false, can_create: false, edit_scope: "NONE", read_only_reason: "La edición operativa no está habilitada para esta sesión." } } : {}),
    });
    if (path === "/masters/owners")
      return json(
        Array.from(
          {
            length:
              options.role === "MANAGER" || options.role === "SUPER_ADMIN"
                ? 5
                : 1,
          },
          (_, i) => ({
            id: `owner-${i + 1}`,
            display_name:
              i === 0 ? "Analista de prueba" : `Integrante ${i + 1}`,
            analyst_code: options.profiles ? [3, 1, 5, 4, 2][i] : i + 1,
            source_workbook: i === 0 || options.allSourceWorkbooks ? options.sourceWorkbook : undefined,
          }),
        ),
      );
    if (path === "/suppliers")
      return json({ items: options.suppliers ?? [], total: options.suppliers?.length ?? 0, limit: 100, offset: 0 });
    if (path.endsWith("/identifiers")) {
      if (req.method() === "POST") {
        const row = {
          ...body,
          id: "identifier-1",
          normalized_value: body.raw_value,
        };
        identifiers.push(row);
        return json(row, 201);
      }
      return json(identifiers);
    }
    if (req.method() === "POST" && path === "/shipments") {
      const row = {
        ...demoShipments[0],
        ...body,
        id: `created-${rows.length + 1}`,
        row_version: 1,
        owner_id: options.profiles ? body.owner_id : "owner-1",
        reference_raw: options.profiles && body.reference_raw ? body.reference_raw : `RM1-0009${body.operation_code}26-M01-MAT`,
      };
      rows = url.searchParams.has("append_to_sheet") ? [...rows, row] : [row, ...rows];
      return json(row, 201);
    }
    if (options.masterImport && path === "/shipments/imported-1/excel-source") {
      return json({
        filename: "Master anual.xlsx", sheet: "Master anual", row: 5,
        cells: [{ column: "A", header: "Nota", value: "Dato adicional de Excel", formula: false }],
      });
    }
    const patchRow = (row: typeof rows[number], patch: Record<string, any>) => ({
      ...row, ...patch, row_version: row.row_version + 1,
      master_data: { ...row.master_data, ...patch.master_data },
      cell_fills: { ...row.cell_fills, ...patch.cell_fills },
      cell_font_colors: { ...row.cell_font_colors, ...patch.cell_font_colors },
    });
    if (path === "/masters/shipments/batch-patch" && req.method() === "POST") {
      const items = body.items as { id: string; patch: Record<string, any> }[];
      if (options.networkFailure) return route.abort("failed");
      if (items.some(item => options.conflict || options.conflictId === item.id ||
          rows.find(row => row.id === item.id)?.row_version !== item.patch.expected_version))
        return json({ detail: "Record changed" }, 409);
      const updated = items.map(item => patchRow(rows.find(row => row.id === item.id)!, item.patch));
      rows = rows.map(row => updated.find(item => item.id === row.id) ?? row);
      return json(updated);
    }
    if (path.startsWith("/shipments/") && path !== "/shipments/summary") {
      const id = path.split("/").pop(),
        row = rows.find((row) => row.id === id);
      if (req.method() === "PATCH") {
        if (options.networkFailure) return route.abort("failed");
        if (options.conflict || options.conflictId === id || (body.expected_version !== undefined && row?.row_version !== body.expected_version))
          return json({ detail: "Record changed" }, 409);
        const updated = patchRow(row!, body);
        rows = rows.map((r) => (r.id === id ? updated : r));
        if (options.loseConfirmedResponse && !lostResponse) { lostResponse = true; return route.abort("failed"); }
        return json(updated);
      }
      return row ? json(row) : json({ detail: "Not found" }, 404);
    }
    if (options.masterImport && path === "/masters/import/workbook/source-preview") {
      const existing = options.reviewOnly ? undefined : rows.find(row => row.id === "shipment-0");
      return json({
        sheet: "Master anual", sheets: ["Master anual"],
        counts: { NEW: options.reviewOnly ? 0 : 1, UPDATE: existing ? 1 : 0, UNCHANGED: 0, REVIEW: 1 },
        review_token: "00000000-0000-4000-8000-000000000001",
      });
    }
    if (options.masterImport && path === "/masters/import/workbook/confirm") {
      pendingSaved = true;
      if (options.reviewOnly) return json({ imported: 0, updated: 0, unchanged: 0, pending: 1, sheet: "Master anual" }, 201);
      const updated = rows.some(row => row.id === "shipment-0") ? 1 : 0;
      rows = rows.map(row => row.id === "shipment-0" ? { ...row, destination: "Manzanillo, Colima", row_version: 2 } : row);
      rows = [{ ...demoShipments[0], id: "imported-1", owner_id: "owner-1", reference_raw: "RM3-0458SI26-M23-MAT", has_excel_source: true }, ...rows];
      return json({ imported: 1, updated, unchanged: 0, pending: 1, sheet: "Master anual" }, 201);
    }
    if (options.masterImport && path === "/masters/import/workbook/pending") {
      return json(pendingSaved && url.searchParams.get("owner_id") === "owner-1" ? [{
        filename: options.sourceWorkbook ?? "Master anual.xlsx", sheet: "Master anual",
        headers: { A: "Nota", D: "Referencia" },
        rows: [{ ...pendingRow, values: { A: "Nota original de Excel", D: pendingRow.reference }, formula_columns: [] }],
      }] : []);
    }
    if (options.excelSheet && path === "/masters/import/workbook/sheets/source-1") {
      return json(options.excelSheet);
    }
    if (path === "/masters/shipments" || path === "/masters/summary") {
      if (options.failure) return json({ detail: "Unavailable" }, 503);
      const filtered = rows.filter((row) =>
        [...url.searchParams].every(([key, value]) => {
          if (["offset", "limit", "sheet", "sort_by", "sort_direction"].includes(key)) return true;
          if (key === "q")
            return [row.reference_raw, row.sender, row.consignee].some((text) =>
              text?.toLowerCase().includes(value.toLowerCase()),
            );
          if (key === "ship_date_from")
            return !!row.ship_date && row.ship_date >= value;
          if (key === "ship_date_to")
            return !!row.ship_date && row.ship_date <= value;
          return row[key as keyof typeof row] === value;
        }),
      );
      if (path.endsWith("/summary")) {
        const by_status: Record<string, number> = {};
        filtered.forEach(
          (row) => (by_status[row.status] = (by_status[row.status] ?? 0) + 1),
        );
        return json({ total: filtered.length, by_status });
      }
      const sheet = url.searchParams.get("sheet") === "true";
      const offset = sheet ? 0 : Number(url.searchParams.get("offset") ?? 0);
      const limit = sheet ? filtered.length : Number(url.searchParams.get("limit") ?? 50);
      return json({
        items: filtered.slice(offset, offset + limit),
        total: filtered.length,
        offset,
        limit,
        pending_review: pendingSaved && url.searchParams.get("owner_id") === "owner-1" ? 1 : 0,
        excel_sheets: options.excelSheet && url.searchParams.get("owner_id") === "owner-1"
          ? [{ source_key: "source-1", filename: options.excelSheet.filename, sheet: options.excelSheet.sheet }]
          : [],
      });
    }
    return json({ detail: "Unexpected request" }, 404);
  });
  await page.goto("/");
  const menu = page.getByRole("button", {name:"Abrir navegación",exact:true});
  if((page.viewportSize()?.width ?? 1000) <= 760) await menu.click();
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  if (!options.noMaster) {
    await chooseOwner(page, "owner-1");
  }
  return requests;
}

test("the Excel worksheet preserves original sheet order, hidden rows and duplicate references", async ({ page }) => {
  const filename = "Master de pruebas.xlsx";
  await mock(page, {
    count: 5, profiles: true, collapsed: true,
    excelCells: [
      { "master.sec": "1", reference_raw: "REF-OCULTA" },
      { "master.sec": "2", reference_raw: "REF-ORIGINAL", operation_code: "SEA IMPO" },
      { "master.sec": "4", reference_raw: "REF-REPETIDA", ship_date: "#N/A" },
      { "master.sec": "5", reference_raw: "REF-REPETIDA" },
      { "master.sec": "8", reference_raw: null },
    ],
    excelSheet: {
      filename, sheet: "Master template", header_row: 1, headers: { B: "SEC", C: "Owner", D: "Reference", E: "Observaciones" },
      reference_column: "D", sec_column: "B", date_columns: [],
      rows: [
        { row: 2, hidden: true, issues: [], values: { B: "1", C: "Prueba", D: "REF-OCULTA" }, formula_columns: [] },
        { row: 3, hidden: false, issues: [], values: { B: "2", C: "Prueba", D: "REF-ORIGINAL" }, formula_columns: [] },
        { row: 5, hidden: false, issues: [], values: { B: "4", D: "REF-REPETIDA" }, formula_columns: [] },
        { row: 6, hidden: false, issues: [], values: { B: "5", D: "REF-REPETIDA" }, formula_columns: [] },
        { row: 9, hidden: false, issues: [], values: { B: "8", E: "Texto original", AA: "Nota sin encabezado" }, formula_columns: [] },
      ],
    },
  });
  const operations = page.getByRole("grid", { name: "Embarques del master" });
  await expect(operations).toBeVisible();
  await expect(operations.getByText("REF-REPETIDA", { exact: true })).toHaveCount(2);
  await expect(cell(page, 3, "master.sec")).toHaveText("5");
  await expect(cell(page, 1, "operation_code")).toHaveText("SEA IMPO");
  await expect(cell(page, 2, "ship_date")).toHaveText("#N/A");
  await expect(cell(page, 4, "reference_raw")).toHaveText("");
  await page.getByRole("button", { name: "Hoja de Excel", exact: true }).click();
  const excel = page.getByRole("grid", { name: "Hoja de Excel del master" });
  await expect(excel.getByRole("rowheader")).toHaveText(["3", "5", "6", "9"]);
  await expect(cell(page, 0, "B")).toHaveText("2");
  await expect(cell(page, 0, "D")).toHaveText("REF-ORIGINAL");
  await page.getByRole("button", { name: "Ir a columna", exact: true }).click();
  const originalRow = page.getByRole("region", { name: "Datos de la fila" });
  await expect(originalRow.getByRole("heading")).toHaveText("Fila 3");
  await expect(originalRow.locator(".reference")).toHaveText("REF-ORIGINAL");
  await originalRow.getByRole("button", { name: "Cerrar panel" }).click();
  await expect(cell(page, 3, "AA")).toHaveText("Nota sin encabezado");
  await expect(excel.getByText("REF-REPETIDA", { exact: true })).toHaveCount(2);
  await expect(excel.locator(".reference-warning-mark, .reference-format-warning, .reference-duplicate-warning")).toHaveCount(0);
  await expect(page.locator(".reference-review-toggle")).toHaveCount(0);
  await page.getByRole("button", { name: "Mostrar filas ocultas (1)", exact: true }).click();
  await expect(excel.getByRole("rowheader")).toHaveText(["2", "3", "5", "6", "9"]);
  await expect(cell(page, 0, "D")).toHaveText("REF-OCULTA");
  const sortSec = excel.getByRole("button", { name: "Ordenar por SEC", exact: true });
  await sortSec.click();
  await expect(sortSec.locator("..")).toHaveAttribute("aria-sort", "ascending");
  await expect(cell(page, 0, "B")).toHaveText("1");
  await sortSec.click();
  await expect(sortSec.locator("..")).toHaveAttribute("aria-sort", "descending");
  await expect(cell(page, 0, "B")).toHaveText("8");
  await sortSec.click();
  await expect(sortSec.locator("..")).not.toHaveAttribute("aria-sort");
  await expect(cell(page, 0, "B")).toHaveText("1");
  await page.getByRole("searchbox", { name: "Buscar referencia en el Excel" }).fill("REF-REPETIDA");
  await expect(excel.getByRole("rowheader")).toHaveText(["5", "6"]);
  await page.getByRole("button", { name: /Vista de operaciones/ }).click();
  await expect(page.getByRole("grid", { name: "Embarques del master" })).toBeVisible();
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
});

test("filters and reset retain the selected master", async ({ page }) => {
  await mock(page);
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await page.getByRole("searchbox", { name: "Buscar referencia en el master" }).fill("RM1-0001");
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await expect(page.locator('#master-filters select[aria-label="Estado"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(1);
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await page.getByRole("button", { name: "Limpiar filtros", exact: true }).click();
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", "owner-1");
});

test("reference search and column filters reach every row of the selected master", async ({ page }) => {
  const requests = await mock(page, { count: 1731, profiles: true, collapsed: true });
  const grid = page.getByRole("grid", { name: "Embarques del master" });
  const search = page.getByRole("searchbox", { name: "Buscar referencia en el master" });
  await search.fill(" 1700si26 ");
  await search.press("Enter");
  await expect(page.locator(".sheet-total")).toHaveText("1 operación");
  await expect(cell(page, 0, "reference_raw")).toContainText("RM1-1700SI26-M01-MAT");
  expect(requests.filter(req => req.path === "/masters/shipments").at(-1)?.query.get("q")).toBe("1700si26");
  await page.getByRole("button", { name: "Borrar búsqueda de referencia" }).click();
  await expect(grid).toHaveAttribute("aria-rowcount", "20001");

  await pasteCells(page, 0, "origin", "Editada antes de filtrar");
  await grid.getByRole("button", { name: "Filtrar Reference", exact: true }).click();
  const choices = grid.getByRole("dialog", { name: "Filtrar Reference" });
  const filterSearch = choices.getByRole("searchbox", { name: "Buscar valor" });
  const acceptsNativePaste = await filterSearch.evaluate(element => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "1700si26");
    return element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  expect(acceptsNativePaste).toBe(true);
  await filterSearch.fill("1700si26");
  await expect(choices.getByRole("checkbox", { name: "RM1-1700SI26-M01-MAT", exact: true })).toBeChecked();
  await choices.getByRole("button", { name: "Aceptar" }).click();
  await expect(page.locator(".sheet-total")).toHaveText("1 de 1731 operaciones");
  await expect(cell(page, 0, "reference_raw")).toContainText("RM1-1700SI26-M01-MAT");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(req => req.method === "PATCH")).toEqual([
    expect.objectContaining({ path: "/shipments/shipment-0", body: { origin: "Editada antes de filtrar", expected_version: 1 } }),
  ]);

  await grid.getByRole("button", { name: "Ordenar por Reference", exact: true }).click();
  await expect(page.locator(".master-order-label")).toContainText("ascendente");
  await expect(page.locator(".sheet-total")).toHaveText("1 de 1731 operaciones");
  const referenceSort = grid.getByRole("button", { name: "Ordenar por Reference", exact: true });
  await referenceSort.click();
  await expect(referenceSort.locator("..")).toHaveAttribute("aria-sort", "descending");
  await expect(page.locator(".sheet-total")).toHaveText("1 de 1731 operaciones");
  await referenceSort.click();
  await expect(referenceSort.locator("..")).not.toHaveAttribute("aria-sort");
  await expect(page.locator(".sheet-total")).toHaveText("1 de 1731 operaciones");
  expect(requests.filter(r => r.path === "/masters/shipments").at(-1)!.query.has("sort_by")).toBe(false);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByRole("button", { name: "Filtros de columna", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(grid.getByRole("button", { name: "Filtrar Reference", exact: true })).toHaveCount(0);
  await expect(page.locator(".sheet-total")).toHaveText("1731 operaciones");
  await expect(cell(page, 0, "origin")).toHaveText("Editada antes de filtrar");
});
test("each responsible master contains its operations without mixing owners", async ({ page }) => {
  const requests = await mock(page, { role: "MANAGER", mixed: true, noMaster: true });
  expect(requests.some(req => req.path === "/masters/shipments")).toBeFalsy();
  const selector = page.getByLabel("Responsable del master", { exact: true });
  await expect(selector.locator("option")).toHaveCount(6);
  await chooseOwner(page, "owner-1");
  await expect(page.getByRole("button", { name: "Abrir master", exact: true })).toHaveCount(0);
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await expect(page.locator("tbody")).toContainText("RM1-0001SI26");
  await expect(page.locator("tbody")).toContainText("RM1-0002AI26");
  await expect(page.locator("tbody")).not.toContainText("RM5-");
  await chooseOwner(page, "owner-5");
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await expect(page.locator("tbody")).toContainText("RM5-0002AI26");
  await expect(page.locator("tbody")).not.toContainText("RM1-");
  await chooseOwner(page, "");
  await expect(page.getByRole("heading", { name: "Selecciona un master para comenzar" })).toBeVisible();
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(0);
});
test("operator can select only their own master", async ({ page }) => {
  const requests = await mock(page, { mixed: true, noMaster: true });
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  expect(requests.filter(req => req.path === "/masters/shipments").every(req => req.query.get("owner_id") === "owner-1")).toBeTruthy();
  await expect(ownerTabs(page).locator("button[data-owner-id]")).toHaveCount(1);
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", "owner-1");
  await chooseOwner(page, "owner-1");
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await expect(page.locator("tbody")).not.toContainText("RM2-");
});
test("creates in the selected master with manual company and an allowed BU, then attaches a pedimento", async ({
  page,
}) => {
  const requests = await mock(page);
  await page.getByRole("button", { name: "Nuevo embarque" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Empresa", { exact: true }).selectOption("MXG");
  await dialog.getByLabel("Tipo de operación *", { exact: true }).selectOption("SI");
  await expect(dialog.getByLabel("Business unit *", { exact: true }).locator("option")).toHaveText(["Selecciona una BU", "M00", "M01", "M19", "M20", "M23", "M45", "M46", "M65"]);
  await dialog
    .getByLabel("Business unit *", { exact: true })
    .selectOption("M01");
  await dialog
    .getByRole("button", { name: "Crear embarque", exact: true })
    .click();
  await expect(
    dialog.getByRole("heading", { name: "RM1-0009SI26-M01-MAT" }),
  ).toBeVisible();
  const creation = requests.find(
    (r) => r.path === "/shipments" && r.method === "POST",
  )!;
  expect(creation.body?.["owner_id"]).toBe("owner-1");
  expect(creation.body?.["company_code"]).toBe("MXG");
  expect(creation.body?.["reference_raw"]).toBeNull();
  expect(creation.body?.["department_code"]).toBeNull();
  expect(creation.body?.["business_unit"]).toBe("M01");
  await dialog.getByLabel("Número de documento").fill("26 00 0000 0001234");
  await dialog.getByRole("button", { name: "Agregar", exact: true }).click();
  await expect(dialog.locator(".identifier-list")).toContainText(
    "26 00 0000 0001234",
  );
  await dialog.getByLabel("Comentarios").fill("Nueva información");
  await dialog.getByRole("button", { name: "Guardar cambios" }).click();
  await expect
    .poll(() => requests.filter((r) => r.method === "PATCH").length)
    .toBe(1);
  expect(
    requests.filter((r) => r.method === "POST" && r.path === "/shipments"),
  ).toHaveLength(1);
});
test("each shipment selects its own operation and specific fields", async ({ page }) => {
  await mock(page);
  await page.getByRole("button", { name: "Nuevo embarque" }).click();
  const dialog = page.getByRole("dialog");
  const operation = dialog.getByLabel("Tipo de operación *", { exact: true });
  await expect(operation).toHaveValue("");
  await operation.selectOption("SI");
  await expect(dialog.getByLabel("Naviera", { exact: true })).toBeVisible();
  await operation.selectOption("R1");
  await expect(dialog.getByLabel("Naviera", { exact: true })).toBeEnabled();
  await expect(dialog.getByRole("heading", { name: "Seguimiento de la operación" })).toBeVisible();
});
test("conflict preserves edits and requires explicit reload before saving", async ({
  page,
}) => {
  const requests = await mock(page, { conflict: true });
  await page.locator(".reference-link").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Comentarios").fill("Cambio en conflicto");
  await dialog.getByRole("button", { name: "Guardar cambios" }).click();
  await expect(dialog.getByRole("alert")).toContainText("conflicto");
  await expect(dialog.getByLabel("Comentarios")).toHaveValue(
    "Cambio en conflicto",
  );
  await expect(
    dialog.getByRole("button", { name: "Guardar cambios" }),
  ).toBeDisabled();
  const update = requests.find((r) => r.method === "PATCH")!;
  expect(update.body?.["expected_version"]).toBe(1);
  expect(update.body).not.toHaveProperty("process_code");
  page.once("dialog", (d) => d.accept());
  await dialog.getByRole("button", { name: "Recargar registro" }).click();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Guardar cambios" }),
  ).toBeEnabled();
});
for (const role of ["MANAGER", "FINANCE"]) {
  test(`${role} can inspect but cannot create or edit`, async ({ page }) => {
    await mock(page, { role });
    await expect(
      page.getByRole("button", { name: "Nuevo embarque" }),
    ).toHaveCount(0);
    await page.locator(".reference-link").first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Comentarios")).toBeDisabled();
    await expect(
      dialog.getByRole("button", { name: "Guardar cambios" }),
    ).toHaveCount(0);
  });
}
test("administrator can edit the consolidated master", async ({ page }) => {
  await mock(page, { role: "SUPER_ADMIN", mixed: true });
  await expect(page.getByRole("button", { name: "Nuevo embarque" })).toBeEnabled();
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await page.locator(".reference-link").last().click();
  await expect(page.getByRole("dialog").getByLabel("Comentarios")).toBeEnabled();
});
test("a large master scrolls, searches and edits as one continuous sheet", async ({ page }) => {
  const requests = await mock(page, { count: 1731, profiles: true, collapsed: true });
  const grid = page.getByRole("grid", { name: "Embarques del master" });
  await expect(grid).toHaveAttribute("aria-rowcount", "20001");
  await expect(page.locator(".table-footer")).toContainText("1731 operaciones");
  await expect(page.locator(".table-footer .pagination")).toHaveCount(0);
  expect(await grid.locator("tbody tr[aria-rowindex]").count()).toBeLessThan(60);
  const viewport = page.getByRole("region", { name: "Hoja del master" });
  await viewport.evaluate(el => { el.scrollTop = 48 * 40; });
  const before = cell(page, 49, "reference_raw"), after = cell(page, 50, "reference_raw");
  await expect(before).toBeInViewport();
  await before.click();
  await page.keyboard.press("ArrowDown");
  await expect(after).toBeFocused();
  await expect(page.locator(".cell-address")).toHaveText("D51");

  await page.keyboard.press("Control+f");
  const search = page.getByRole("searchbox", { name: "Buscar en toda la hoja" });
  await search.fill("RM1-1700SI26-M01-MAT");
  await expect(page.locator(".sheet-find").getByRole("status")).toHaveText("1 de 1");
  await search.press("Escape");
  await expect(cell(page, 1699, "reference_raw")).toBeFocused();
  await expect(cell(page, 1699, "reference_raw")).toBeInViewport();
  await pasteCells(page, 1699, "origin", "Origen de la fila 1700");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(req => req.method === "PATCH")).toMatchObject({ path: "/shipments/shipment-1699", body: { origin: "Origen de la fila 1700" } });

  await expect(cell(page, 1699, "origin")).toBeFocused();
  await page.keyboard.press("Control+End");
  await expect(grid.locator('td[data-row="1730"][tabindex="0"]')).toBeFocused();
  await page.keyboard.press("Control+Home");
  await expect(cell(page, 0, "master.sec")).toBeFocused();
  expect(requests.filter(req => req.path === "/masters/shipments")).toHaveLength(1);
});
test("database errors do not masquerade as empty success", async ({ page }) => {
  await mock(page, { failure: true });
  await expect(page.getByRole("alert")).toContainText(
    "servicio no está disponible",
  );
  await expect(page.getByText("No hay embarques para mostrar")).toHaveCount(0);
  await expect(page.getByRole("grid")).toHaveCount(0);
});
test("empty state and date range validation", async ({ page }) => {
  await mock(page, { empty: true });
  await expect(page.locator(".sheet-total")).toHaveText("0 operaciones");
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await page.getByLabel("Embarque desde").fill("2026-10-20");
  await page.getByLabel("Embarque hasta").fill("2026-10-01");
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("fecha inicial");
});
test("desktop and mobile render without script errors or page overflow", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await mock(page);
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(8);
  await expect(page.locator("tbody tr").first()).toContainText("01/10/2026");
  await page.screenshot({
    path: "test-results/masters-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const controls = await page
    .locator(".filter-main > label, .filter-main > button")
    .evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        return {
          left: box.left,
          right: box.right,
          top: box.top,
          bottom: box.bottom,
        };
      }),
    );
  for (let i = 0; i < controls.length; i++)
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i],
        b = controls[j];
      expect(
        a.right <= b.left ||
          b.right <= a.left ||
          a.bottom <= b.top ||
          b.bottom <= a.top,
      ).toBeTruthy();
    }
  await page.screenshot({
    path: "test-results/masters-mobile.png",
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBeTruthy();
  await page.locator(".reference-link").first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.screenshot({ path: "test-results/masters-detail.png" });
  expect(errors).toEqual([]);
});

test("compact master gives records most of the window without expanding the view", async ({ page }) => {
  await mock(page, { count: 60, collapsed: true });
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1366, height: 768 },
    { width: 1280, height: 600 },
  ]) {
    await page.setViewportSize(viewport);
    const first = await page.locator("tbody tr").first().boundingBox();
    const sheet = await page.locator(".sheet-scroll").boundingBox();
    const footer = await page.locator(".table-footer").boundingBox();
    expect(first!.y).toBeLessThan(240);
    expect(sheet!.height - 60).toBeGreaterThan(viewport.height / 2);
    expect(footer!.y + footer!.height).toBeLessThanOrEqual(viewport.height);
    await expect(ownerTabs(page)).toBeVisible();
    await expect(page.getByLabel("Responsable del master", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Secciones" })).toBeVisible();
    await expect(page.locator("#master-filters")).toBeHidden();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.screenshot({ path: "docs/masters-preview.png", fullPage: true });
});

test("typing in a selected cell edits text, dates and catalog values immediately", async ({ page }) => {
  const requests = await mock(page, { collapsed: true, suppliers: [
    { id: "supplier-1", code: "TR001", legal_name: "Transportes de prueba", is_active: true },
  ] });
  const firstRowTop = (await page.locator("tbody tr").first().boundingBox())!.y;
  await cell(page, 0, "sender").click();
  await page.keyboard.type("Proveedor escrito directamente");
  await expect(page.getByLabel("Editar Remitente / Proveedor", { exact: true })).toHaveValue("Proveedor escrito directamente");
  await page.keyboard.press("ArrowDown");
  await expect(cell(page, 1, "sender")).toBeFocused();
  await expect(cell(page, 0, "sender")).toHaveText("Proveedor escrito directamente");

  await page.keyboard.press("ArrowUp");
  await expect(cell(page, 0, "sender")).toBeFocused();
  await page.keyboard.press("F2");
  const senderEditor = page.getByLabel("Editar Remitente / Proveedor", { exact: true });
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("!");
  await expect(senderEditor).toBeFocused();
  await expect(senderEditor).toHaveValue("Proveedor escrito directament!e");
  await page.keyboard.press("Escape");
  await expect(cell(page, 0, "sender")).toHaveText("Proveedor escrito directamente");

  await cell(page, 0, "ship_date").click();
  await page.keyboard.type("25/10/2026");
  await page.keyboard.press("Tab");
  await expect(cell(page, 0, "ship_date")).toHaveText("25/10/2026");
  await expect(cell(page, 0, "eta")).toBeFocused();

  await cell(page, 0, "status").click();
  await page.keyboard.type("Entregado");
  await page.keyboard.press("Tab");
  await expect(cell(page, 0, "status")).toHaveText("Entregado");

  await cell(page, 0, "carrier_broker_id").click();
  await page.keyboard.type("TR001");
  await page.keyboard.press("Enter");
  await expect(cell(page, 0, "carrier_broker_id")).toHaveText("Transportes de prueba");
  await expect(page.locator(".save-state")).toContainText("4 celdas sin guardar");
  expect(requests.filter(r => r.method === "PATCH")).toHaveLength(0);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toContainText("Cambios guardados");
  expect((await page.locator("tbody tr").first().boundingBox())!.y).toBe(firstRowTop);
  expect(requests.find(r => r.method === "PATCH")?.body).toEqual({
    sender: "Proveedor escrito directamente", ship_date: "2026-10-25", status: "DELIVERED",
    carrier_broker_id: "supplier-1", carrier_broker_name: null, expected_version: 1,
  });
});

test("date validation and Escape preserve the previous cell value", async ({ page }) => {
  const requests = await mock(page, { collapsed: true });
  await cell(page, 0, "ship_date").click();
  await page.keyboard.type("31/02/2026");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("alert")).toContainText("Fecha de embarque");
  await expect(page.getByLabel("Editar Fecha de embarque", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(cell(page, 0, "ship_date")).toHaveText("01/10/2026");
  await cell(page, 0, "status").click();
  await page.keyboard.type("Estado inexistente");
  await page.keyboard.press("Escape");
  await expect(cell(page, 0, "status")).toHaveText("En tránsito");
  await cell(page, 0, "operation_code").click();
  await page.keyboard.type("XX");
  await page.keyboard.press("Escape");
  await expect(page.locator(".save-state")).toContainText("Cambios guardados");
  expect(requests.filter(r => r.method === "PATCH")).toHaveLength(0);
});

test("held Ctrl and Shift jump between blocks and extend from the starting row", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true });
  const vessel = (row: number) => cell(page, row, "master.vessel");
  await pasteCells(page, 0, "master.vessel", "Buque A\nBuque B\n\nBuque C\nBuque D");
  await expect(vessel(4)).toHaveText("Buque D");
  await vessel(0).click();
  const selected = page.locator('td[data-field="master.vessel"][aria-selected="true"]');

  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowDown");
  await expect(vessel(1)).toBeFocused();
  await expect(selected).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await expect(vessel(3)).toBeFocused();
  await expect(selected).toHaveCount(4);
  await expect(vessel(2)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await expect(vessel(1)).toBeFocused();
  await expect(selected).toHaveCount(2);
  await expect(vessel(0)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.up("Shift");

  await page.keyboard.press("ArrowDown");
  await expect(vessel(3)).toBeFocused();
  await expect(selected).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await expect(vessel(4)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(vessel(7)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(vessel(4)).toBeFocused();
  await page.keyboard.up("Control");
});

test("Ctrl and arrows use the typed value to jump across columns without Enter", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.container_number", "CONT-100\t\tBuque A");
  const port = cell(page, 0, "master.arrival_port");
  const container = cell(page, 0, "master.container_number");
  const vessel = cell(page, 0, "master.vessel");
  await expect(vessel).toHaveText("Buque A");
  await port.click();
  await page.keyboard.type("Veracruz");
  await page.keyboard.press("Control+Shift+ArrowRight");
  await expect(port).toHaveText("Veracruz");
  await expect(container).toBeFocused();
  await expect(page.locator(".sheet-selection-size")).toHaveText("1 × 2");

  await page.keyboard.press("Control+ArrowRight");
  await expect(vessel).toBeFocused();
  await expect(page.locator('td[aria-selected="true"]')).toHaveCount(1);
  await page.keyboard.press("Control+ArrowLeft");
  await expect(container).toBeFocused();
  await page.keyboard.press("Control+ArrowLeft");
  await expect(cell(page, 0, "status")).toBeFocused();
});

test("sheet stages keyboard edits and saves only changed fields with row versions", async ({
  page,
}) => {
  const requests = await mock(page);
  await cell(page, 0, "sender").dblclick();
  await page
    .getByLabel("Editar Remitente / Proveedor", { exact: true })
    .fill("Proveedor actualizado");
  await page
    .getByLabel("Editar Remitente / Proveedor", { exact: true })
    .press("Tab");
  await expect(cell(page, 0, "origin")).toBeFocused();
  await page.keyboard.press("F2");
  await page.getByLabel("Editar Origen", { exact: true }).fill("Monterrey, MX");
  await page.getByLabel("Editar Origen", { exact: true }).press("Enter");
  await expect(cell(page, 1, "origin")).toBeFocused();
  await expect(page.locator(".save-state")).toContainText(
    "2 celdas sin guardar",
  );
  expect(requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toContainText(
    "Cambios guardados",
  );
  expect(requests.find((r) => r.method === "PATCH")?.body).toEqual({
    sender: "Proveedor actualizado",
    origin: "Monterrey, MX",
    expected_version: 1,
  });
  await pasteCells(page, 0, "origin", "Saltillo, MX");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toContainText(
    "Cambios guardados",
  );
  expect(
    requests.filter((r) => r.method === "PATCH")[1].body?.["expected_version"],
  ).toBe(2);
});

test("paste from Excel stages a rectangular range and undo restores it", async ({
  page,
}) => {
  const requests = await mock(page);
  await pasteCells(
    page,
    0,
    "ship_date",
    "12/10/2026\t2026-10-20\r\n13/10/2026\t2026-10-21\r\n",
  );
  await expect(cell(page, 0, "ship_date")).toHaveText("12/10/2026");
  await expect(cell(page, 1, "eta")).toHaveText("21/10/2026");
  await expect(page.locator(".save-state")).toContainText(
    "4 celdas sin guardar",
  );
  await page.keyboard.press("Control+z");
  await expect(cell(page, 0, "ship_date")).toHaveText("01/10/2026");
  await expect(page.locator(".save-state")).toContainText(
    "Cambios guardados",
  );
  expect(requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
});

test("invalid dates, catalog values and oversized pastes do not partially stage changes", async ({
  page,
}) => {
  await mock(page);
  await pasteCells(page, 0, "ship_date", "12/10/2026\t31/02/2026");
  await expect(page.getByRole("alert")).toContainText("ETA");
  await expect(cell(page, 0, "ship_date")).toHaveText("01/10/2026");
  await pasteCells(page, 0, "status", "Entregado\tM99");
  await expect(page.getByRole("alert")).toContainText("BU");
  await expect(cell(page, 0, "status")).toContainText("En tránsito");
  await pasteCells(page, 7, "comments", "A\tB");
  await expect(page.getByRole("alert")).toContainText("excede");
  await expect(page.locator(".save-state")).toContainText(
    "Cambios guardados",
  );
});

test("quoted multiline Excel cells and range copy preserve values", async ({
  page,
}) => {
  await mock(page);
  await pasteCells(page, 0, "sender", '"Proveedor\nNorte"\t"Ciudad\tCentro"');
  await cell(page, 0, "sender").click();
  await page.keyboard.press("Shift+ArrowRight");
  const copied = await cell(page, 0, "origin").evaluate((element) => {
    const clipboardData = new DataTransfer();
    element.dispatchEvent(
      new ClipboardEvent("copy", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    );
    return clipboardData.getData("text/plain");
  });
  expect(copied).toBe('"Proveedor\nNorte"\t"Ciudad\tCentro"');
});

test("422 responses show the server validation detail", async ({ page }) => {
  await mock(page);
  await page.route("**/api/v1/shipments/**", route =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 422, json: { detail: "El campo de prueba no es válido." } })
      : route.fallback(),
  );
  await pasteCells(page, 0, "sender", "Proveedor corregido");
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("alert")).toContainText("El campo de prueba no es válido.");
});

test("a conflicting batch preserves every draft and does not overwrite the server", async ({page}) => {
  const requests = await mock(page, { conflictId: "shipment-1" });
  await pasteCells(page, 0, "sender", "Proveedor A\nProveedor B\nProveedor C");
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("alert")).toContainText("conflicto");
  await expect(page.locator(".save-state")).toContainText("pendiente de revisión");
  await expect(cell(page, 0, "sender")).toHaveClass(/dirty-cell/);
  await expect(cell(page, 1, "sender")).toHaveText("Proveedor B");
  await page.keyboard.press("Control+s");
  expect(requests.filter(r => r.path === "/masters/shipments/batch-patch")).toHaveLength(1);
  await expect(page.getByRole("button", {name:"Recargar fila"})).toHaveCount(3);
});

test("an offline draft survives scrolling and prevents a master switch", async ({ page }) => {
  await mock(page, { role: "SUPER_ADMIN", count: 55, mixed: true, realAutosave: true });
  await page.context().setOffline(true);
  await pasteCells(page, 0, "origin", "Cambio pendiente");
  await page.getByRole("region", { name: "Hoja del master" }).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(cell(page, 54, "origin")).toBeInViewport();
  await expect(page.locator(".save-state")).toContainText("Sin conexión");
  await page.keyboard.press("Control+Home");
  await expect(cell(page, 0, "origin")).toHaveText("Cambio pendiente");
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await page.getByRole("button", { name: "Actualizar", exact: true }).click();
  await expect(cell(page, 0, "origin")).toHaveText("Cambio pendiente");
  await chooseOwner(page, "owner-2");
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", "owner-1");
  await expect(cell(page, 0, "origin")).toHaveText("Cambio pendiente");
  await page.context().setOffline(false);
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
});

test("read-only roles cannot stage or submit spreadsheet changes", async ({
  page,
}) => {
  const requests = await mock(page, { role: "MANAGER" });
  await cell(page, 0, "origin").dblclick();
  await expect(page.locator(".cell-input")).toHaveCount(0);
  await page.keyboard.type("Escritura no permitida");
  await expect(page.locator(".cell-input")).toHaveCount(0);
  await pasteCells(page, 0, "origin", "Cambio no permitido");
  await page.keyboard.press("Delete");
  await expect(cell(page, 0, "origin")).toHaveText("Shanghái, CN");
  await expect(
    page.getByRole("button", { name: "Guardar cambios" }),
  ).toHaveCount(0);
  expect(requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
});

test("CSV exports every row of the sheet and neutralizes spreadsheet formulas", async ({
  page,
}) => {
  await mock(page, { count: 65 });
  await pasteCells(page, 0, "sender", '=HYPERLINK("https://example.com")');
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar hoja CSV" }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let csv = "";
  for await (const chunk of stream!) csv += chunk.toString();
  expect(download.suggestedFilename()).toBe("master-Analista de prueba.csv");
  expect(csv).toContain("'" + '=HYPERLINK(""https://example.com"")');
  expect(csv).toContain("Referencia,Estado,BU,Tipo de operación,Empresa,Fecha de embarque");
  expect(csv).toContain("RM1-0065SI26-M01-MAT");
  expect(csv.split("\r\n")).toHaveLength(66);
});

test("cell actions support touch editing, Escape and save without leaving the editor", async ({
  page,
}) => {
  const requests = await mock(page);
  await cell(page, 0, "status").click();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(cell(page, 0, "reference_raw")).toBeFocused();
  await cell(page, 0, "sender").click();
  await page.getByRole("button", { name: "Editar celda" }).click();
  await page
    .getByLabel("Editar Remitente / Proveedor", { exact: true })
    .fill("Descartar esta edición");
  await page.keyboard.press("Escape");
  await expect(cell(page, 0, "sender")).toHaveText("Componentes Delta");
  await page.getByRole("button", { name: "Editar celda" }).click();
  await page
    .getByLabel("Editar Remitente / Proveedor", { exact: true })
    .fill("Proveedor final");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toContainText(
    "Cambios guardados",
  );
  await expect
    .poll(() => requests.filter((r) => r.method === "PATCH").length)
    .toBe(1);
  await expect(cell(page, 0, "sender")).toHaveText("Proveedor final");
});

test("rapid arrow navigation scrolls within the grid and keeps the active cell visible", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await mock(page, { count: 60, collapsed: true });
  const sheet = page.locator(".sheet-scroll");
  const size = await sheet.boundingBox();
  expect(size!.height).toBeGreaterThan(340);
  await cell(page, 0, "status").click();
  for (let i = 0; i < 45; i++) await page.keyboard.down("ArrowDown");
  await page.keyboard.up("ArrowDown");
  await expect(cell(page, 45, "status")).toBeFocused();
  await page.keyboard.press("End");
  await expect(cell(page, 45, "comments")).toBeFocused();
  const visible = await cell(page, 45, "comments").evaluate(element => {
    const viewport = element.closest(".sheet-scroll")!;
    const box = viewport.getBoundingClientRect(), cell = element.getBoundingClientRect();
    return cell.left >= viewport.querySelector("tbody .row-number")!.getBoundingClientRect().right &&
      cell.right <= box.left + viewport.clientWidth + 1 && cell.top >= box.top + 60 &&
      cell.bottom <= box.top + viewport.clientHeight + 1;
  });
  expect(visible).toBeTruthy();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await expect(cell(page, 45, "status")).toBeFocused();
  const left = await cell(page, 45, "status").boundingBox();
  const gutter = await cell(page, 45, "status").locator("..").locator(".row-number").boundingBox();
  expect(left!.x).toBeGreaterThanOrEqual(gutter!.x + gutter!.width - 1);
  await page.keyboard.press("Control+Home");
  await expect(cell(page, 0, "reference_raw")).toBeFocused();
  await page.screenshot({ path: "test-results/master-large.png", fullPage: true });
});

test("expanded layout retains pending edits and keeps keyboard navigation usable", async ({ page }) => {
  await mock(page, { collapsed: true });
  await pasteCells(page, 0, "origin", "Edición conservada");
  await expect(cell(page, 0, "origin")).toBeFocused();
  await page.getByRole("button", { name: "Ampliar master", exact: true }).click();
  await expect(cell(page, 0, "origin")).toHaveText("Edición conservada");
  await cell(page, 0, "origin").click();
  await page.keyboard.press("PageDown");
  await expect(cell(page, 7, "origin")).toBeFocused();
  await page.keyboard.press("PageUp");
  await expect(cell(page, 0, "origin")).toBeFocused();
  await page.screenshot({ path: "test-results/master-expanded-edit.png", fullPage: true });
});

test("all five masters move one cell per arrow with visible matching headers", async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1280, height: 768 });
  await mock(page, { role: "SUPER_ADMIN", mixed: true, profiles: true, collapsed: true });
  const codes = ["DENI", "MAG", "NAT", "ANDREA", "ALEXA"];
  for (let master = 0; master < codes.length; master++) {
    await chooseOwner(page, `owner-${master + 1}`);
    const fields = masterLayouts[codes[master]].fields;
    await cell(page, 0, fields[0].key).click();
    const assertSelection = async (column: number) => {
      const target = cell(page, 0, fields[column].key);
      await expect(target).toBeFocused();
      await expect(page.locator(".cell-address")).toHaveText(fields[column].source_column + "1");
      await expect.poll(() => target.evaluate(element => {
        const viewport = element.closest(".sheet-scroll")!;
        const gutter = viewport.querySelector("tbody .row-number")!.getBoundingClientRect();
        const box = viewport.getBoundingClientRect();
        const cell = element.getBoundingClientRect();
        const header = viewport.querySelector(".column-letters .active-column")!.getBoundingClientRect();
        return cell.left >= gutter.right - 1 && cell.right <= box.left + viewport.clientWidth + 1 &&
          Math.abs(header.left - cell.left) < 1 && Math.abs(header.width - cell.width) < 1;
      })).toBeTruthy();
    };
    for (let column = 0; column < fields.length; column++) {
      await assertSelection(column);
      if (column + 1 < fields.length) await page.keyboard.press("ArrowRight");
    }
    for (let column = fields.length - 2; column >= 0; column--) {
      await page.keyboard.press("ArrowLeft");
      await assertSelection(column);
    }
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
});

test("reference column D scrolls together with the other data columns", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 768 });
  await mock(page, { profiles: true, collapsed: true });
  const reference = cell(page, 0, "reference_raw");
  await reference.click();
  await expect(page.locator(".cell-address")).toHaveText("D1");
  const before = await reference.boundingBox();
  const sheet = page.locator(".sheet-scroll");
  await sheet.evaluate(element => { element.scrollLeft = 1100; });
  await expect.poll(() => reference.evaluate(element => element.getBoundingClientRect().left)).toBeLessThan(0);
  const after = await reference.boundingBox();
  expect(before!.x - after!.x).toBeCloseTo(await sheet.evaluate(element => element.scrollLeft), 0);
  expect(await reference.evaluate(element => getComputedStyle(element).position)).toBe("relative");
  await page.keyboard.press("ArrowRight");
  await expect(cell(page, 0, "master.week")).toBeFocused();
  await expect(page.locator(".cell-address")).toHaveText("E1");
  await expect(page.locator(".column-letters .active-column")).toHaveText("E");
  await page.keyboard.press("ArrowLeft");
  await expect(reference).toBeFocused();
  await expect(page.locator(".cell-address")).toHaveText("D1");

  const handle = page.getByRole("button", { name: "Ajustar ancho de Reference", exact: true });
  await handle.scrollIntoViewIfNeeded();
  const edge = (await handle.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 68, edge.y + edge.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await reference.boundingBox())!.width).toBeGreaterThan(before!.width + 60);
  const sort = page.getByRole("button", { name: "Ordenar por Reference", exact: true });
  await sort.click();
  await expect(sort.locator("..")).toHaveAttribute("aria-sort", "ascending");
  expect((await reference.boundingBox())!.width).toBeGreaterThan(before!.width + 60);
});

test("master explains server permissions instead of enabling editing from the displayed role", async ({ page }) => {
  const requests = await mock(page, { accessDenied: true, collapsed: true });
  await expect(page.locator(".sheet-access-reason")).toContainText("no está habilitada");
  await cell(page, 0, "sender").dblclick();
  await expect(page.locator(".cell-input")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Guardar cambios" })).toHaveCount(0);
  expect(requests.filter(r => r.method === "PATCH")).toHaveLength(0);
});

test("wide cells do not oscillate at the navigation boundary on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await mock(page, { collapsed: true });
  await cell(page, 0, "status").click();
  await page.keyboard.press("End");
  await expect(cell(page, 0, "comments")).toBeFocused();
  const left = await page.locator(".sheet-scroll").evaluate(e => e.scrollLeft);
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await expect(cell(page, 0, "comments")).toBeFocused();
  await expect.poll(() => page.locator(".sheet-scroll").evaluate(e => e.scrollLeft)).toBe(left);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test("reference detail is accessible from the keyboard without trapping arrow navigation", async ({ page }) => {
  await mock(page, { collapsed: true });
  await cell(page, 0, "status").click();
  await page.keyboard.press("ArrowLeft");
  await expect(cell(page, 0, "reference_raw")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(cell(page, 0, "status")).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("F2");
  await expect(page.getByLabel("Editar Referencia", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").getByLabel("Comentarios", { exact: true })).toBeEnabled();
});

test("every master column allows editing and a pasted reference identity survives saving and refresh", async ({ page }) => {
  const requests = await mock(page, { collapsed: true });
  await expect(page.locator('tbody tr:first-child td[aria-readonly="true"]')).toHaveCount(0);
  await cell(page, 0, "reference_raw").click();
  await page.keyboard.type("REFERENCIA MANUAL 2026");
  await expect(page.getByLabel("Editar Referencia", { exact: true })).toHaveValue("REFERENCIA MANUAL 2026");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await pasteCells(page, 0, "reference_raw", "REFERENCIA MANUAL 2026\tProgramado\tM46\tR1\tMXT");
  await expect(page.locator(".save-state")).toContainText("5 celdas sin guardar");
  await cell(page, 0, "business_unit").dblclick();
  await expect(page.getByLabel("Editar BU", { exact: true }).locator("option")).toHaveText(["Sin asignar", "M00", "M01", "M19", "M20", "M23", "M45", "M46", "M65"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toContainText("Cambios guardados");
  expect(requests.find(r => r.method === "PATCH")?.body).toEqual({
    reference_raw: "REFERENCIA MANUAL 2026", status: "PLANNED", business_unit: "M46", operation_code: "R1", company_code: "MXT", expected_version: 1,
  });
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await page.getByRole("button", { name: "Actualizar", exact: true }).click();
  await expect(cell(page, 0, "reference_raw").locator(".cell-text")).toHaveText("REFERENCIA MANUAL 2026");
  await expect(cell(page, 0, "business_unit")).toHaveText("M46");
  await expect(cell(page, 0, "operation_code")).toHaveText("Rectificación de pedimento");
  await expect(cell(page, 0, "company_code")).toHaveText("MXT");
});

test("shipment detail edits reference and all identification fields instead of showing a locked strip", async ({ page }) => {
  const requests = await mock(page);
  await page.locator(".reference-link").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Referencia", { exact: true }).fill("REFERENCIA DEL DETALLE");
  await dialog.getByLabel("Empresa", { exact: true }).selectOption("MXG");
  await dialog.getByLabel("Business unit", { exact: true }).selectOption("M19");
  await dialog.getByLabel("Tipo de operación", { exact: true }).selectOption("AI");
  await dialog.getByLabel("Proceso *", { exact: true }).selectOption("AF");
  await dialog.getByLabel("Departamento", { exact: true }).selectOption("FIX");
  await dialog.getByLabel("Año de operación *", { exact: true }).fill("2027");
  await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "REFERENCIA DEL DETALLE" })).toBeVisible();
  expect(requests.find(r => r.method === "PATCH")?.body).toEqual({
    reference_raw: "REFERENCIA DEL DETALLE", company_code: "MXG", business_unit: "M19", operation_code: "AI",
    process_code: "AF", department_code: "FIX", reference_year: 2027, expected_version: 1,
  });
});

test("operation dropdown and manual status and suppliers save and refresh", async ({ page }) => {
  const requests = await mock(page, { collapsed: true });
  await cell(page, 0, "operation_code").dblclick();
  const operation = page.getByLabel("Editar Tipo de operación", { exact: true });
  await expect(operation).toHaveJSProperty("tagName", "SELECT");
  await operation.selectOption("LI");
  await operation.press("Enter");
  for (const [field, value] of [
    ["status", "On Water-Loaded"],
    ["carrier_broker_id", "Agente manual de prueba"],
    ["shipping_line_id", "Naviera manual de prueba"],
  ]) {
    await cell(page, 0, field).dblclick();
    await page.locator(".cell-input").fill(value);
    await page.locator(".cell-input").press("Enter");
  }
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(r => r.method === "PATCH")?.body).toEqual({
    operation_code: "LI", status: "On Water-Loaded",
    carrier_broker_id: null, carrier_broker_name: "Agente manual de prueba",
    shipping_line_id: null, shipping_line_name: "Naviera manual de prueba", expected_version: 1,
  });
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await page.getByRole("button", { name: "Actualizar", exact: true }).click();
  await expect(cell(page, 0, "operation_code")).toHaveText("Terrestre · Importación");
  await expect(cell(page, 0, "status")).toHaveText("On Water-Loaded");
  await expect(cell(page, 0, "carrier_broker_id")).toHaveText("Agente manual de prueba");
  await expect(cell(page, 0, "shipping_line_id")).toHaveText("Naviera manual de prueba");
  await cell(page, 0, "operation_code").click();
  await page.screenshot({ path: "test-results/masters-manual-preview.png", fullPage: true });
  await cell(page, 0, "status").dblclick();
  await page.getByLabel("Editar Estado", { exact: true }).fill("");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(r => r.method === "PATCH").at(-1)?.body?.["status"]).toBe("");
});

test("shipment detail uses operation choices and accepts manual state and supplier names", async ({ page }) => {
  const requests = await mock(page);
  await page.locator(".reference-link").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Tipo de operación", { exact: true }).selectOption("VI");
  await dialog.getByLabel("Estado", { exact: true }).fill("En despacho");
  await dialog.getByLabel("Carrier / Agente aduanal", { exact: true }).fill("Agente temporal de prueba");
  await dialog.getByLabel("Naviera", { exact: true }).fill("Naviera temporal de prueba");
  await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();
  await expect(dialog.locator(".error")).toHaveCount(0);
  expect(requests.find(r => r.method === "PATCH")?.body).toEqual({
    operation_code: "VI", status: "En despacho",
    carrier_broker_id: null, carrier_broker_name: "Agente temporal de prueba",
    shipping_line_id: null, shipping_line_name: "Naviera temporal de prueba", expected_version: 1,
  });
});

test("each master form uses the operation, currency, direction and company lists", async ({ page }) => {
  await mock(page, { role: "SUPER_ADMIN", mixed: true, profiles: true, collapsed: true });
  for (const [index, code] of ["DENI", "MAG", "NAT", "ANDREA", "ALEXA"].entries()) {
    await chooseOwner(page, `owner-${index + 1}`);
    await page.getByRole("button", { name: "Nuevo embarque", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator(".profile-form")).toHaveAttribute("data-layout", code);
    await expect(dialog.getByLabel("SEC", { exact: true })).toHaveJSProperty("readOnly", true);
    await expect(dialog.getByLabel("MXG MXT", { exact: true }).locator("option")).toHaveText(["Sin asignar", "MXG", "MXT"]);
    const currency = dialog.locator('[data-field="master.currency"] select');
    await expect(currency.locator("option")).toHaveText(["Sin asignar", "MXN", "USD"]);
    await expect(dialog.getByLabel("I/O", { exact: true }).locator("option")).toHaveText(["Sin asignar", "I", "O"]);
    await expect(dialog.getByLabel("TYPE", { exact: true }).locator("option")).toHaveCount(15);
    expect(await dialog.getByLabel("TYPE", { exact: true }).locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value).filter(Boolean))).toEqual(["AI", "AE", "SI", "SE", "LI", "LE", "PI", "PE", "VI", "VE", "A3", "F4", "F5", "R1"]);
    await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
  }
});

test("SEC can be cleared while choice cells support dropdown edits and validated pastes", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  const sec = cell(page, 0, "master.sec");
  await expect(sec).toHaveText("1");
  await expect(sec).toHaveAttribute("aria-readonly", "false");
  await sec.dblclick();
  await expect(page.locator(".cell-input")).toBeVisible();
  await page.keyboard.press("Escape");
  await sec.click();
  await page.keyboard.press("Delete");
  await pasteCells(page, 0, "master.sec", "9999");
  await expect(page.getByRole("alert")).toContainText("No se permite asignar un SEC manualmente");
  await pasteCells(page, 0, "master.owner", "Titular de prueba");
  await pasteCells(page, 0, "master.currency", "EUR");
  await expect(page.getByRole("alert")).toContainText("selecciona una opción");
  for (const [field, value] of [["master.currency", "USD"], ["master.io", "O"], ["company_code", "MXT"], ["operation_code", "AE"]]) {
    await cell(page, 0, field).dblclick();
    await expect(page.locator(".cell-input")).toHaveJSProperty("tagName", "SELECT");
    await page.locator(".cell-input").selectOption(value);
    await page.keyboard.press("Enter");
  }
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(request => request.method === "PATCH")?.body).toEqual({
    master_data: { sec: null, owner: "Titular de prueba", currency: "USD", io: "O", fx_z: "auto", usd_standard_cost: "0" }, company_code: "MXT", operation_code: "AE", expected_version: 1,
  });
  await expect(sec).toHaveText("");
  await page.locator(".reference-link").first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator('[data-field="master.currency"] select')).toHaveValue("USD");
  await expect(dialog.getByLabel("I/O", { exact: true })).toHaveValue("O");
});

test("batch updates save workbooks with only review rows and open them from the summary", async ({ page }) => {
  const filename = "MASTER REFERENCE 2025 draft Deni.xlsx";
  const requests = await mock(page, { profiles: true, empty: true, masterImport: true, reviewOnly: true, sourceWorkbook: filename });
  await expect(page.getByRole("button", { name: /^(Importar Excel|Actualizar desde Excel)$/ })).toHaveCount(0);
  await expect(page.getByLabel("Tamaño del master")).toHaveCount(0);
  await page.getByRole("button", { name: "Herramientas", exact: true }).click();
  await expect(page.getByRole("button", { name: /^(Importar Excel|Actualizar desde Excel)$/ })).toHaveCount(0);
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Inicio", exact: true }).click();
  await page.getByRole("button", { name: "Actualizar todos desde Excel", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Actualizar todos desde Excel" });
  await expect(dialog.getByRole("status")).toHaveText("1 de 1 masters actualizados");
  await expect(dialog).toContainText(filename);
  expect(requests.filter(req => req.path.startsWith("/masters/import/workbook/")).map(req => [req.path, req.body])).toEqual([
    ["/masters/import/workbook/source-preview", { owner_id: "owner-1" }],
    ["/masters/import/workbook/confirm", { review_token: "00000000-0000-4000-8000-000000000001" }],
  ]);
  expect(requests.find(req => req.path.endsWith("/source-preview"))?.query.get("include_rows")).toBe("false");
  await dialog.getByRole("button", { name: "Ver filas por revisar de Analista de prueba" }).click();
  const saved = page.getByRole("region", { name: "Filas guardadas por revisar" });
  await expect(saved).toContainText(filename);
  await expect(saved).toContainText("Fila 7 · SEC 103");
  await expect(saved).toContainText("Empresa: indica MXG o MXT");
  await saved.getByRole("button", { name: "Datos de la fila" }).click();
  await expect(saved.getByText("Nota original de Excel", { exact: true })).toBeVisible();
  const query = page.getByRole("searchbox", { name: "Buscar referencia, fila, SEC o motivo en pendientes" });
  await query.fill("sin coincidencia");
  await expect(page.getByText("No hay filas que coincidan con la búsqueda.")).toBeVisible();
  await query.fill("103");
  await expect(saved).toContainText("SIN EMPRESA");
  await query.fill("MXT");
  await expect(saved).toContainText("SIN EMPRESA");
  await page.getByRole("button", { name: /Vista de operaciones/ }).click();
  await expect(page.locator(".sheet-total")).toHaveText("0 operaciones");
});

test("cell fill is saved for a selected range and follows undo and redo", async ({ page }) => {
  const requests = await mock(page, { profiles: true, count: 2 });
  const first = cell(page, 0, "reference_raw");
  const second = cell(page, 1, "reference_raw");
  const yellow = "rgb(255, 242, 179)";
  const paint = page.getByRole("button", { name: "Color de relleno", exact: true });
  const palette = page.getByRole("group", { name: "Color de relleno" });
  await first.click();
  await page.keyboard.press("Shift+ArrowDown");
  await paint.click();
  await palette.getByRole("button", { name: "Amarillo" }).click();
  await expect(first).toHaveCSS("background-color", yellow);
  await expect(second).toHaveCSS("background-color", yellow);
  await expect(page.locator(".save-state")).toHaveText("2 celdas sin guardar");
  await page.getByRole("button", { name: "Deshacer", exact: true }).click();
  await expect(first).not.toHaveCSS("background-color", yellow);
  await expect(second).not.toHaveCSS("background-color", yellow);
  await page.getByRole("button", { name: "Rehacer", exact: true }).click();
  await expect(first).toHaveCSS("background-color", yellow);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(req => req.path === "/masters/shipments/batch-patch")?.body).toEqual({items: [
    { id: "shipment-0", patch: { expected_version: 1, cell_fills: { reference_raw: "#fff2b3" } } },
    { id: "shipment-1", patch: { expected_version: 1, cell_fills: { reference_raw: "#fff2b3" } } },
  ]});
  await first.click();
  await paint.click();
  await palette.getByRole("button", { name: "Sin relleno" }).click();
  await expect(first).not.toHaveCSS("background-color", yellow);
  await expect(second).toHaveCSS("background-color", yellow);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(req => req.method === "PATCH").at(-1)?.body).toEqual({
    expected_version: 2, cell_fills: { reference_raw: null },
  });
});

test("an empty master receives its linked Excel through the batch update", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const requests = await mock(page, { profiles: true, empty: true, masterImport: true, collapsed: true, sourceWorkbook: "Master anual.xlsx" });
  await expect(page.locator(".sheet-total")).toHaveText("0 operaciones");
  const navigation = page.getByRole("navigation", { name: "Secciones" });
  await navigation.getByRole("button", { name: "Inicio", exact: true }).click();
  await page.getByRole("button", { name: "Actualizar todos desde Excel", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Actualizar todos desde Excel" });
  await expect(dialog.getByRole("status")).toHaveText("1 de 1 masters actualizados");
  await expect(dialog.getByText("Master anual.xlsx", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cerrar", exact: true }).click();
  await navigation.getByRole("button", { name: "Referencias", exact: true }).click();
  await expect(cell(page, 0, "reference_raw")).toContainText("RM3-0458SI26-M23-MAT");
  await expect(page.getByRole("button", { name: "Por revisar 1", exact: true })).toBeVisible();
  expect(requests.find(req => req.path === "/masters/import/workbook/confirm")?.body).toEqual({
    review_token: "00000000-0000-4000-8000-000000000001",
  });
  await page.locator(".reference-link").first().click();
  const detail = page.getByRole("dialog", { name: "RM3-0458SI26-M23-MAT" });
  await expect(detail.getByText("Datos del Excel", { exact: true })).toBeVisible();
  expect(requests.some(request => request.path.endsWith("/excel-source"))).toBe(false);
  await detail.getByText("Datos del Excel", { exact: true }).click();
  await expect(detail.getByText("Master anual.xlsx · Master anual · Fila 5")).toBeVisible();
  const source = detail.getByRole("table", { name: "Datos del Excel" });
  await expect(source.getByRole("row", { name: "A Nota Dato adicional de Excel" })).toBeVisible();
});

test("Excel shortcuts fill, undo, redo, find and select a row or column", async ({ page }) => {
  const requests = await mock(page, { count: 3, collapsed: true, profiles: true });
  const top = cell(page, 0, "origin");
  const second = cell(page, 1, "origin");
  const previous = await second.innerText();
  expect(previous).not.toBe(await top.innerText());
  await top.click();
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Control+d");
  await expect(second).toHaveText(await top.innerText());
  await expect(page.locator(".save-state")).toHaveText("1 celda sin guardar");
  await page.keyboard.press("Control+z");
  await expect(second).toHaveText(previous);
  await page.keyboard.press("Control+y");
  await expect(second).toHaveText(await top.innerText());

  await page.keyboard.press("Control+f");
  const search = page.getByRole("searchbox", { name: "Buscar en toda la hoja" });
  await expect(search).toBeFocused();
  await search.fill("shanghai");
  await expect(page.locator(".sheet-find").getByRole("status")).toHaveText("1 de 2");
  await search.press("Enter");
  await expect(page.locator(".sheet-find").getByRole("status")).toHaveText("2 de 2");
  await search.press("Escape");
  await expect(second).toBeFocused();
  await page.keyboard.press("Control+Space");
  await expect(page.locator('td[data-field="origin"][aria-selected="true"]')).toHaveCount(3);
  await second.click();
  await page.keyboard.press("Shift+Space");
  await expect(page.locator('td[data-row="1"][aria-selected="true"]')).toHaveCount(51);
  await page.keyboard.press("Control+a");
  await expect(page.locator('td[aria-selected="true"]')).toHaveCount(153);
  await top.click();
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Control+r");
  await expect(cell(page, 0, "destination")).toHaveText(await top.innerText());
  expect(requests.filter(r => r.method === "PATCH")).toHaveLength(0);
});

test("dragging a range selects cells and summarizes numeric draft values", async ({ page }) => {
  const requests = await mock(page, { count: 6, collapsed: true, profiles: true });
  const start = cell(page, 0, "origin");
  const end = cell(page, 1, "destination");
  await pasteCells(page, 0, "origin", "10.5\t2.5\n5\tN/D");
  await start.click();
  await expect(end).toBeInViewport();
  const from = (await start.boundingBox())!, to = (await end.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(end).toBeFocused();
  await expect(page.locator('td[aria-selected="true"]')).toHaveCount(4);
  await expect(page.locator(".sheet-selection-size")).toHaveText("2 × 2");
  await expect(page.locator(".sheet-selection-stats")).toHaveText(/Recuento 4.*Suma 18.*Promedio 6/);
  await start.click();
  await expect(page.locator(".sheet-selection-stats")).toHaveCount(0);
  expect(requests.filter(r => r.method === "PATCH")).toHaveLength(0);
});

test("dragging at the edge keeps selecting as the master scrolls horizontally", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true });
  const start = cell(page, 0, "reference_raw");
  await start.click();
  const view = page.getByRole("region", { name: "Hoja del master", exact: true });
  const left = await view.evaluate(el => el.scrollLeft);
  const rect = (await view.boundingBox())!, from = (await start.boundingBox())!;
  const width = await view.evaluate(el => el.clientWidth);
  const y = from.y + from.height / 2;
  await page.mouse.move(from.x + from.width / 3, y);
  await page.mouse.down();
  await page.mouse.move(rect.x + width - 5, y, { steps: 10 });
  await expect.poll(() => view.evaluate(el => el.scrollLeft)).toBeGreaterThan(left + 260);
  await page.mouse.up();
  await expect(start).toHaveAttribute("aria-selected", "true");
  expect(await page.locator('td[data-row="0"][aria-selected="true"]').count()).toBeGreaterThan(5);
});

test("Go to cell uses the source letter and jumps to a distant row", async ({ page }) => {
  const requests = await mock(page, { count: 65, collapsed: true, profiles: true });
  await cell(page, 0, "reference_raw").click();
  await page.keyboard.press("Control+g");
  const address = page.getByLabel("Dirección de celda", { exact: true });
  await expect(address).toBeFocused();
  await address.fill("AF20001");
  await address.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Ingresa una celda del master");
  await expect(address).toBeFocused();
  await address.fill("$AF$55");
  await address.press("Enter");
  await expect(cell(page, 54, "master.vessel")).toBeFocused();
  await expect(page.locator(".cell-address")).toHaveText("AF55");
  expect(requests.filter(r => r.path === "/masters/shipments")).toHaveLength(1);

  await page.getByRole("button", { name: "Ir a celda. Celda actual: AF55", exact: true }).click();
  await expect(address).toBeFocused();
  await address.press("Escape");
  await expect(cell(page, 54, "master.vessel")).toBeFocused();
});

test("sorting from a master header flushes pending edits and preserves the filter", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "origin", "Pendiente");
  const sort = page.getByRole("button", { name: "Ordenar por Origin", exact: true });
  await sort.click();
  await expect(sort.locator("..")).toHaveAttribute("aria-sort", "ascending");
  expect(requests.find(r => r.method === "PATCH")?.body).toMatchObject({origin:"Pendiente"});
  const query = requests.filter(r => r.path === "/masters/shipments").at(-1)!.query;
  expect(Object.fromEntries(query)).toMatchObject({ owner_id: "owner-1", sheet: "true", sort_by: "origin", sort_direction: "asc" });
});

test("sorting requests the entire filtered master", async ({ page }) => {
  await mock(page, { count: 65, profiles: true });
  await page.getByRole("button", { name: "Filtros generales", exact: true }).click();
  await page.getByLabel("Ordenar columna del master").selectOption("master.sec");
  await page.getByLabel("Dirección del orden").selectOption("desc");
  const order = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname.endsWith("/masters/shipments") && url.searchParams.get("sort_by") === "master.sec";
  });
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  const url = new URL((await order).url());
  expect(url.searchParams.get("sort_direction")).toBe("desc");
  expect(url.searchParams.get("owner_id")).toBe("owner-1");
  expect(url.searchParams.get("sheet")).toBe("true");
  await expect(page.locator(".master-order-label")).toContainText("descendente");
});

test("Enter moves down without editing and navigation can continue below the last shipment", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true, count: 1 });
  await cell(page, 0, "reference_raw").click();
  await page.keyboard.press("Enter");
  await expect(cell(page, 1, "reference_raw")).toBeFocused();
  await expect(page.locator(".cell-input")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Datos de la fila nueva" })).toHaveCount(0);
  await page.keyboard.press("Shift+Enter");
  await expect(cell(page, 0, "reference_raw")).toBeFocused();
  await cell(page, 0, "master.sec").click();
  await page.keyboard.press("Space");
  await expect(cell(page, 1, "reference_raw")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await expect(cell(page, 2, "master.sec")).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowDown");
  await expect(cell(page, 7, "master.sec")).toBeFocused();
  await expect(page.locator(".sheet-total")).toHaveText("1 operación");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await page.keyboard.press("Control+End");
  await expect(page.locator('td[data-row="0"].active-cell')).toBeFocused();
  expect(requests.filter(r => r.path === "/shipments")).toHaveLength(0);
});

test("Excel paste extends the grid, validates the batch and saves in sheet order", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true, count: 1 });
  const refs = Array.from({length: 5}, (_, i) => `RM3-000${i+1}SI26-M01-MAT`);
  await pasteCells(page, 1, "reference_raw", refs.join("\r\n"));
  await expect(cell(page, 5, "reference_raw")).toHaveText(refs[4]);
  await page.keyboard.press("Control+z");
  await expect(page.locator(".save-state")).toContainText("Cambios guardados");
  await page.keyboard.press("Control+y");
  expect(requests.filter(r => r.path === "/shipments")).toHaveLength(0);
  await cell(page, 1, "company_code").click();
  await expect(cell(page, 1, "business_unit")).toHaveText("M01");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowDown");
  await page.locator(".active-cell").evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "MXG");
    el.dispatchEvent(new ClipboardEvent("paste", {clipboardData, bubbles: true, cancelable: true}));
  });
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await expect(page.locator(".sheet-total")).toHaveText("6 operaciones");
  const bodies = requests.filter(r => r.path === "/shipments").map(r => r.body);
  expect(bodies).toEqual(refs.map(reference_raw => ({
    reference_raw, owner_id: "owner-1", process_code: "RM", operation_code: "SI",
    company_code: "MXG", business_unit: "M01", reference_year: 2026, department_code: "MAT",
    master_data: { owner: "Analista de prueba" },
  })));
  await expect(cell(page, 5, "reference_raw")).toContainText(refs[4]);
  await page.keyboard.press("Control+s");
  expect(requests.filter(r => r.path === "/shipments")).toHaveLength(5);
});

test("content bar edits, validates, cancels and submits the active cell", async ({ page }) => {
  const requests = await mock(page, { collapsed: true });
  await cell(page, 0, "origin").click();
  const bar = page.getByLabel("Contenido de celda");
  const previous = await cell(page, 0, "origin").innerText();
  await expect(bar).toHaveValue(previous);
  await bar.fill("Temporal");
  await bar.press("Escape");
  await expect(bar).toHaveValue(previous);
  await bar.fill("Puerto de Veracruz");
  await bar.press("Enter");
  await expect(cell(page, 1, "origin")).toBeFocused();
  await expect(cell(page, 0, "origin")).toHaveText("Puerto de Veracruz");
  await cell(page, 0, "ship_date").click();
  await bar.fill("32/02/2026");
  await bar.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Fecha de embarque");
  await bar.fill("02/12/2026");
  await bar.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.find(r => r.method === "PATCH")?.body).toEqual({ expected_version: 1, origin: "Puerto de Veracruz", ship_date: "2026-12-02" });
});

test("fill handle continues two integers and copies text as a single undoable edit", async ({page}) => {
  await mock(page, {profiles: true, count: 5, collapsed: true});
  const dragTo = async (row: number, key: string) => {
    const handle = (await page.locator(".sheet-fill-handle").boundingBox())!;
    const target = (await cell(page, row, key).boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {steps: 6});
    await page.mouse.up();
  };
  await pasteCells(page, 0, "master.week", "10\n12");
  await dragTo(4, "master.week");
  await expect(cell(page, 4, "master.week")).toHaveText("18");
  await expect(page.locator(".sheet-selection-stats")).toHaveText(/Mín. 10.*Máx. 18/);
  await page.keyboard.press("Control+z");
  await expect(cell(page, 4, "master.week")).not.toHaveText("18");
  await pasteCells(page, 0, "master.owner", "Ejemplo");
  await dragTo(2, "master.owner");
  await expect(cell(page, 2, "master.owner")).toHaveText("Ejemplo");
  await cell(page, 0, "reference_raw").click();
  await expect(page.locator(".sheet-fill-handle")).toHaveCount(0);
});

test("uncertain inline creation cannot be retried blindly", async ({page}) => {
  await mock(page, { profiles: true, collapsed: true, empty: true });
  let posts = 0;
  await page.route("**/api/v1/shipments?append_to_sheet=true", route => { posts++; return route.abort(); });
  await pasteCells(page, 0, "reference_raw", "RM3-0050SI26-M01");
  await pasteCells(page, 0, "company_code", "MXG");
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("alert")).toContainText("Guardado sin confirmar");
  await page.keyboard.press("Control+s");
  await expect(cell(page, 0, "reference_raw")).toHaveText("RM3-0050SI26-M01");
  expect(posts).toBe(1);
});

test("pasting into available rows retains prefilled SEC and omits unused templates from CSV", async ({page}) => {
  await mock(page, { profiles: true, collapsed: true, empty: true });
  await pasteCells(page, 0, "master.owner", Array.from({length: 35}, (_, i) => `Ana\tREF-${i}`).join("\n"));
  await expect(cell(page, 34, "reference_raw")).toHaveText("REF-34");
  await expect(cell(page, 34, "master.sec")).toHaveText("35");
  await expect(page.locator(".sheet-total")).toHaveText("0 operaciones");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", {name:"Exportar hoja CSV"}).click()]);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv.split("\r\n")).toHaveLength(36);
  expect(csv).not.toMatch(/Al guardar|Elegir/);
});

test("master capture supports 20,000 pasted rows and fills their owner and SEC", async ({ page }) => {
  test.setTimeout(120000);
  await mock(page, { profiles: true, collapsed: true, empty: true });
  const references = Array.from({ length: 20000 }, (_, i) => `REF-${i}`);
  await pasteCells(page, 0, "reference_raw", references.join("\n"));
  await expect(cell(page, 19999, "reference_raw")).toHaveText("REF-19999");
  await expect(cell(page, 19999, "master.owner")).toHaveText("Analista de prueba");
  await expect(cell(page, 19999, "master.sec")).toHaveText("20000");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("alert")).toContainText("20,000 filas");
});

test("inline partial saves retain rejected rows and only retry unsaved shipments", async ({page}) => {
  const requests = await mock(page, {profiles: true, empty: true, collapsed: true});
  await pasteCells(page, 0, "reference_raw", "RM3-0002SI26-M19\nRM3-0003SI26-M19");
  await pasteCells(page, 0, "company_code", "MXT\nMXG");
  let failed = false;
  await page.route("**/api/v1/shipments?append_to_sheet=true", route => {
    if (!failed && route.request().postDataJSON().reference_raw === "RM3-0003SI26-M19") {
      failed = true;
      return route.fulfill({status: 422, json: {detail: "La referencia ya pertenece a otro embarque"}});
    }
    return route.fallback();
  });
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("alert")).toContainText("Fila 2 · La referencia ya pertenece");
  await expect(page.locator(".sheet-total")).toHaveText("1 operación");
  await pasteCells(page, 1, "reference_raw", "RM3-0004SI26-M19");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".sheet-total")).toHaveText("2 operaciones");
  expect(requests.filter(r => r.path === "/shipments").map(r => r.body?.["reference_raw"])).toEqual(["RM3-0002SI26-M19","RM3-0004SI26-M19"]);
});

test("column fit, today shortcut and draft clearing work without saving", async ({page}) => {
  const requests = await mock(page, {profiles: true, collapsed: true});
  const width = (await cell(page, 0, "master.owner").boundingBox())!.width;
  await page.getByRole("button", {name: "Ajustar ancho de Owner", exact: true}).dblclick();
  await expect.poll(async () => (await cell(page, 0, "master.owner").boundingBox())!.width).not.toBe(width);
  await cell(page, 0, "reference_raw").click();
  await page.keyboard.press("Control+=");
  await expect(cell(page, 8, "reference_raw")).toBeFocused();
  await cell(page, 8, "ship_date").click();
  await page.keyboard.press("Control+;");
  await expect(cell(page, 8, "ship_date")).toHaveText(/\d\d\/\d\d\/20\d\d/);
  await page.keyboard.press("Shift+Space");
  page.once("dialog", dialog => dialog.accept());
  await page.keyboard.press("Delete");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(r => r.path === "/shipments")).toHaveLength(0);
});

test("reference audit follows the official nomenclature and distinguishes movements", () => {
  const base = "RM3-0001SI26-M23-MAT";
  for (const value of [base, base + ".1", base + ".DMR", base + ".PFA", base + ".ARRASTRE", base + ".CS1280", "CR8-0002F426-M00-CTM", "RM1-0040LI26-M19-M46-MAT.1", "RM1-0041LI26-M19 / M45 /M23-MAT.1", "RM5-0123-PI26-M46-MAI", "RM5-0123PI26-M46-MAI", "RM5-0123-PI26-M46-MAI.1", "CR8-0002-F426-M00-CTM"]) {
    expect(referenceFormatIssues(value)).toEqual([]);
  }
  for (const value of ["PAQUETERIA", "RM3-1SI26-M23-MAT", "RM3-0001XX26-M23-MAT", "RM3-0001SI26-M99-MAT", "RM3-0001SI26-M23", base + ".INVALIDO", "DR9-0001SI26-M23-MAT", "RM1-0040LI26-M19/M99-MAT.1", "RM5-0123--PI26-M46-MAI", "RM5-0123-XX26-M46-MAI", "RM5-0123-PI26-M99-MAI", "RM5-0123-PI26-M46-XXX", "RM5-0000-PI26-M46-MAI"]) {
    expect(referenceFormatIssues(value).length).toBeGreaterThan(0);
  }
  const entries = [base, base.toLowerCase(), base.replace("0001", "1"), base + ".1", base + ".DMR", ""]
    .map((reference, i) => ({ id: String(i), owner_id: "owner-1", master: "DENI", reference, row: i + 2 }));
  const audit = auditReferences(entries);
  expect([...audit.keys()]).toEqual(["0", "1", "2"]);
  expect(audit.get("0")?.duplicate).toBe(true);
  expect(audit.get("1")?.format).not.toEqual([]);
  const shared = ["RM1-0040LI26-M19-M46-MAT.1", "RM1-0040LI26-M46 / M19-MAT.1", "RM1-0040LI26-M19-MAT.1"];
  const sharedAudit = auditReferences(shared.map((reference, i) => ({ id: String(i), owner_id: "owner-1", master: "DENI", reference })));
  expect([...sharedAudit.keys()]).toEqual(["0", "1"]);
  expect(sharedAudit.get("0")?.format).toEqual([]);
  expect(sharedAudit.get("1")?.duplicate).toBe(true);
  // Both spellings describe the same operation; movement suffixes stay distinct.
  const alternate = ["RM5-0123-PI26-M46-MAI", "RM5-0123PI26-M46-MAI", "RM5-0123-PI26-M46-MAI.1"];
  const alternateAudit = auditReferences(alternate.map((reference, i) => ({ id: String(i), owner_id: "owner-1", master: "NAT", reference })));
  expect([...alternateAudit.keys()]).toEqual(["0", "1"]);
  for (const id of ["0", "1"]) {
    expect(alternateAudit.get(id)?.duplicate).toBe(true);
    expect(alternateAudit.get(id)?.format).toEqual([]);
  }
});

test("reference warnings are exclusive to Inicio and the sheets remain uncluttered", async ({ page }) => {
  const ref = "RM3-0001SI26-M23-MAT";
  await mock(page, {
    role: "MANAGER", profiles: true, collapsed: true, count: 5,
    excelCells: [
      { reference_raw: ref }, { reference_raw: ref + ".1" },
      { reference_raw: "PAQUETERIA" }, { reference_raw: ref + ".DMR" },
      { reference_raw: "FG4-0002LE26-M01-MAT" },
    ],
    referenceEntries: [{ id: "other", owner_id: "owner-2", master: "MAG", reference: ref, sec: "45", row: 46 }],
  });
  await expect(cell(page, 0, "reference_raw")).toHaveText(ref);
  await expect(cell(page, 2, "reference_raw")).toHaveText("PAQUETERIA");
  await expect(page.locator("tbody tr[aria-rowindex]")).toHaveCount(5);
  await expect(page.locator(".reference-warning-mark, .reference-review-toggle, .reference-format-warning, .reference-duplicate-warning, .sheet-reference-notice")).toHaveCount(0);
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Inicio", exact: true }).click();
  const counter = page.getByRole("button", { name: "Ver avisos de Analista de prueba: 2", exact: true });
  await expect(counter).toHaveClass(/has-duplicates/);
  await counter.click();
  const dialog = page.getByRole("dialog", { name: "Avisos de Analista de prueba" });
  await expect(dialog.getByRole("table").locator("tbody tr")).toHaveCount(2);
  await expect(dialog).toContainText("PAQUETERIA");
  await expect(dialog).toContainText("MAG · SEC 45, fila Excel 46");
  await dialog.getByRole("button", { name: "Abrir master", exact: true }).click();
  await expect(cell(page, 2, "reference_raw")).toHaveText("PAQUETERIA");
  await expect(page.locator(".reference-warning-mark, .reference-review-toggle, .sheet-reference-notice")).toHaveCount(0);
});

test("home counters reflect saved edits without adding warnings to the sheet", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true, count: 2 });
  const home = page.getByRole("navigation", {name: "Secciones"}).getByRole("button", {name: "Inicio", exact: true});
  await pasteCells(page, 1, "reference_raw", "REFERENCIA MANUAL");
  await expect(page.locator(".reference-warning-mark, .reference-review-toggle, .sheet-reference-notice")).toHaveCount(0);
  await page.getByRole("button", { name: "Deshacer", exact: true }).click();
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await home.click();
  await expect(page.getByRole("button", { name: "Ver avisos de Analista de prueba: 0", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Abrir master de Analista de prueba", exact: true }).click();
  await pasteCells(page, 1, "reference_raw", "REFERENCIA MANUAL");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await home.click();
  await page.getByRole("button", { name: "Ver avisos de Analista de prueba: 1", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Avisos de Analista de prueba" })).toContainText("REFERENCIA MANUAL");
});

test("batch update can stop during preview without confirming or processing the next master", async ({ page }) => {
  const requests = await mock(page, { role: "SUPER_ADMIN", profiles: true, empty: true, masterImport: true, collapsed: true, sourceWorkbook: "Master.xlsx", allSourceWorkbooks: true });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/masters/import/workbook/source-preview?*", async route => {
    await gate;
    await route.fallback().catch(() => {});
  });
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Inicio", exact: true }).click();
  const preview = page.waitForRequest(req => req.url().includes("/source-preview"));
  await page.getByRole("button", { name: "Actualizar todos desde Excel", exact: true }).click();
  await preview;
  const dialog = page.getByRole("dialog", { name: "Actualizar todos desde Excel" });
  await dialog.getByRole("button", { name: "Cancelar actualización" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Actualización cancelada · 0 de 5 masters actualizados");
  await expect(dialog.getByText("No actualizado (cancelado)")).toHaveCount(5);
  release();
  await dialog.getByRole("button", { name: "Cerrar" }).click();
  expect(requests.filter(req => req.path.endsWith("/confirm"))).toHaveLength(0);
});

test("batch cancellation waits for the current confirmation and preserves completed work", async ({ page }) => {
  const requests = await mock(page, { role: "SUPER_ADMIN", profiles: true, empty: true, masterImport: true, collapsed: true, sourceWorkbook: "Master.xlsx", allSourceWorkbooks: true });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/masters/import/workbook/confirm", async route => {
    await gate;
    await route.fallback();
  });
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Inicio", exact: true }).click();
  const confirmation = page.waitForRequest(req => req.url().endsWith("/workbook/confirm"));
  await page.getByRole("button", { name: "Actualizar todos desde Excel", exact: true }).click();
  await confirmation;
  const dialog = page.getByRole("dialog", { name: "Actualizar todos desde Excel" });
  await expect(dialog.getByText("Guardando cambios…")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancelar actualización" }).click();
  await expect(dialog.getByRole("status")).toContainText("Cancelando");
  await expect(dialog.getByText("No actualizado (cancelado)")).toHaveCount(4);
  release();
  await expect(dialog.getByRole("status")).toHaveText("Actualización cancelada · 1 de 5 masters actualizados");
  expect(requests.filter(req => req.path.endsWith("/source-preview"))).toHaveLength(1);
  expect(requests.filter(req => req.path.endsWith("/confirm"))).toHaveLength(1);
});

test("TYPE and Owner preserve imported cells, accept Excel and Spanish names and export the visible labels", async ({page}) => {
  const requests = await mock(page, {profiles: true, collapsed: true, count: 2,
    excelCells: [{"master.owner": "Analista original", operation_code: "SEA IMPO"}, {}]});
  await expect(cell(page, 0, "master.owner")).toHaveText("Analista original");
  await expect(cell(page, 1, "master.owner")).toHaveText("Analista de prueba");
  for (const index of [0, 1]) await expect(cell(page, index, "operation_code")).toHaveText("SEA IMPO");
  await cell(page, 0, "operation_code").dblclick();
  await expect(page.locator(".cell-input")).toHaveValue("SI");
  await page.keyboard.press("Enter");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await pasteCells(page, 2, "reference_raw", "RM-A-160-SI26-M46-L\nFG1-0018LE26-M01-MAT.1.PFA");
  await expect(cell(page, 2, "business_unit")).toHaveText("M46");
  await expect(cell(page, 2, "operation_code")).toHaveText("SEA IMPO");
  await expect(cell(page, 3, "operation_code")).toHaveText("LAND EXPO");
  await pasteCells(page, 2, "company_code", "MXG\tM19\tAIR IMPO\nMXT\tM01\tMarítimo · Exportación");
  await expect(cell(page, 2, "business_unit")).toHaveText("M19");
  await expect(cell(page, 2, "operation_code")).toHaveText("AIR IMPO");
  await expect(cell(page, 3, "operation_code")).toHaveText("SEA EXPO");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", {name:"Exportar hoja CSV"}).click()]);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv).toContain(",MXG,M19,AIR IMPO,");
  expect(csv).toContain(",MXT,M01,SEA EXPO,");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(req => req.method === "POST" && req.path === "/shipments").map(req => req.body)).toMatchObject([
    {reference_raw: "RM-A-160-SI26-M46-L", business_unit: "M19", operation_code: "AI", reference_year: 2026},
    {reference_raw: "FG1-0018LE26-M01-MAT.1.PFA", business_unit: "M01", operation_code: "SE", department_code: "MAT"},
  ]);
});

test("choose a master directly and reach BA by letter or a field by name without losing the row", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await mock(page, { role: "SUPER_ADMIN", mixed: true, profiles: true, noMaster: true, count: 70 });
  const choose = page.getByRole("group", { name: "Masters disponibles" });
  await expect(choose.getByRole("button")).toHaveCount(5);
  await choose.getByRole("button", { name: "Abrir master de Analista de prueba" }).click();
  await cell(page, 1, "reference_raw").click();
  await page.keyboard.press("Alt+g");
  const panel = page.getByRole("region", { name: "Datos de la fila" });
  const search = panel.getByRole("searchbox");
  await expect(search).toBeFocused();
  await expect(panel).toContainText("51 de 51 columnas");
  await expect(panel).toContainText("RM1-0002");
  await search.fill("ba");
  await search.press("Enter");
  await expect(cell(page, 1, "master.container_type")).toBeFocused();
  await expect(page.locator(".cell-address")).toHaveText("BA2");
  await panel.getByRole("button", { name: "Fila siguiente" }).click();
  await expect(panel).toContainText("RM1-0003");
  await search.fill("peso");
  await search.press("Enter");
  await expect(cell(page, 2, "master.weight")).toBeFocused();
  await expect(cell(page, 2, "master.weight")).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".cell-address")).toHaveText("AZ3");
});

test("review a filtered change and restore one value without losing other edits", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.weight", "100 kg\t40 HC");
  await cell(page, 1, "reference_raw").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Acciones de celda" });
  await menu.getByRole("menuitem", { name: /Filtrar por RM1-0002/ }).click();
  await expect(page.locator(".sheet-total")).toHaveText("1 de 8 operaciones");
  await page.getByRole("button", { name: "Revisar cambios sin guardar" }).click();
  const changes = page.getByRole("region", { name: "Cambios sin guardar" });
  await expect(changes).toContainText("2 de 2 cambios");
  await changes.getByRole("button", { name: /PESO.*100 kg/ }).click();
  await expect(cell(page, 0, "master.weight")).toBeFocused();
  await expect(page.locator(".sheet-total")).toHaveText("8 operaciones");
  await changes.getByRole("button", { name: "Revertir PESO AZ1" }).click();
  await expect(page.locator(".save-state")).toHaveText("1 celda sin guardar");
  await page.getByRole("button", { name: "Deshacer", exact: true }).click();
  await expect(changes).toContainText("100 kg");
  await page.getByRole("button", { name: "Rehacer", exact: true }).click();
  await expect(changes).not.toContainText("100 kg");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(req => req.method === "PATCH").map(req => req.body)).toEqual([
    { expected_version: 1, master_data: { container_type: "40 HC" } },
  ]);
});

test("compact rows preserve the visible section on a long sheet and reopen in compact mode", async ({ page }) => {
  await mock(page, { profiles: true, count: 1731, collapsed: true });
  const compact = page.getByRole("button", { name: "Filas compactas" });
  const viewport = page.locator(".sheet-scroll");
  await viewport.evaluate(el => { el.scrollTop = 1000 * 40; });
  await expect(cell(page, 1003, "reference_raw")).toBeInViewport();
  await compact.click();
  await expect(compact).toHaveAttribute("aria-pressed", "true");
  await expect(cell(page, 1003, "reference_raw")).toBeInViewport();
  const height = await cell(page, 1003, "reference_raw").evaluate(cell => cell.getBoundingClientRect().height);
  expect(height).toBe(30);
  await cell(page, 1003, "reference_raw").click();
  await page.keyboard.press("Control+End");
  await expect(cell(page, 1730, "master.container_type")).toBeInViewport();
  await page.getByRole("navigation").getByRole("button", { name: "Inicio", exact: true }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Referencias", exact: true }).click();
  await expect(compact).toHaveAttribute("aria-pressed", "true");
});

test("selecting a multiple of the copied block repeats it and undo restores the whole selection", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true });
  await cell(page, 0, "master.weight").click();
  await page.keyboard.press("Shift+ArrowRight");
  for (let row = 1; row < 4; row++) await page.keyboard.press("Shift+ArrowDown");
  await cell(page, 3, "master.container_type").evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "20 kg\t20 DC\n30 kg\t40 HC");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(page.locator(".save-state")).toHaveText("8 celdas sin guardar");
  await expect(cell(page, 2, "master.weight")).toHaveText("20 kg");
  await expect(cell(page, 3, "master.container_type")).toHaveText("40 HC");
  await page.keyboard.press("Control+z");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await page.keyboard.press("Control+y");
  await expect(page.locator(".save-state")).toHaveText("8 celdas sin guardar");
});

test("context menu and individual filter removal respect read-only access", async ({ page }) => {
  const requests = await mock(page, { profiles: true, accessDenied: true, collapsed: true });
  const reference = cell(page, 0, "reference_raw");
  await reference.click();
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "Acciones de celda" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /Editar|Copiar/ })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: /Filtrar por/ }).click();
  await expect(page.locator(".sheet-total")).toHaveText("1 de 8 operaciones");
  await page.getByRole("button", { name: "Quitar filtro de Reference", exact: true }).click();
  await expect(page.locator(".sheet-total")).toHaveText("8 operaciones");
  await reference.click();
  await page.keyboard.press("Alt+g");
  await page.getByRole("searchbox", { name: "Buscar una columna" }).fill("empresa");
  await page.keyboard.press("Enter");
  await expect(cell(page, 0, "company_code")).toBeFocused();
  await expect(page.locator(".cell-choice")).toHaveCount(0);
  expect(requests.filter(req => req.method === "PATCH")).toEqual([]);
});

test("twenty thousand prefilled rows are virtual, editable and save only captured data", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  const grid = page.getByRole("grid", { name: "Embarques del master" });
  await expect(grid).toHaveAttribute("aria-rowcount", "20001");
  await expect(cell(page, 8, "master.sec")).toHaveText("9");
  await expect(cell(page, 8, "master.owner")).toHaveText("Analista de prueba");
  await cell(page, 8, "master.sec").click();
  await page.keyboard.press("Control+g");
  const address = page.getByLabel("Dirección de celda", { exact: true });
  await address.fill("B20000");
  await address.press("Enter");
  await expect(cell(page, 19999, "master.sec")).toHaveText("20000");
  await expect(cell(page, 19999, "master.owner")).toHaveText("Analista de prueba");
  expect(await grid.locator("tbody tr[aria-rowindex]").count()).toBeLessThan(60);
  await page.keyboard.press("Delete");
  await expect(cell(page, 19999, "master.sec")).toHaveText("");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await cell(page, 19999, "master.owner").click();
  await page.keyboard.press("Delete");
  await pasteCells(page, 19999, "reference_raw", "FG1-0067LE26-M19-MAT");
  await cell(page, 19999, "business_unit").click();
  await page.keyboard.press("Delete");
  await cell(page, 19999, "operation_code").click();
  await page.keyboard.press("Delete");
  await expect(page.getByRole("button", { name: /Ir al dato faltante/ })).toHaveCount(0);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  const posts = requests.filter(req => req.path === "/shipments" && req.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0].body).toMatchObject({
    reference_raw: "FG1-0067LE26-M19-MAT",
    business_unit: null, operation_code: null,
    master_data: { sec: null, owner: null },
  });
  await expect(page.locator(".sheet-total")).toHaveText("9 operaciones");
});

test("quick guide saves pending changes before navigating away", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.weight", "70 kg");
  await page.getByRole("button", { name: "Guía rápida" }).click();
  const guide = page.getByRole("region", { name: "Guía rápida" });
  await expect(guide).toContainText("Ctrl+S");
  await guide.getByRole("button", { name: /Ver mis masters/ }).click();
  await expect(page.getByRole("heading", { name: "Masters", exact: true })).toBeVisible();
  expect(requests.find(r => r.method === "PATCH")?.body).toMatchObject({master_data:{weight:"70 kg"}});
});

test("copy above, color review and save from the panel keep just the intended cells", async ({ page }) => {
  const requests = await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.weight", "120 kg");
  await cell(page, 1, "master.weight").click();
  await page.keyboard.press("Control+'");
  await expect(cell(page, 1, "master.weight")).toHaveText("120 kg");
  await page.getByRole("button", { name: "Color de relleno", exact: true }).click();
  await page.getByRole("button", { name: "Amarillo", exact: true }).click();
  await page.getByRole("button", { name: "Revisar cambios sin guardar" }).click();
  const panel = page.getByRole("region", { name: "Cambios sin guardar" });
  await expect(panel).toContainText("2 de 2 cambios");
  await expect(panel).toContainText("Relleno");
  await panel.getByRole("button", { name: "Revertir PESO AZ2" }).click();
  await expect(cell(page, 1, "master.weight")).toHaveText("");
  await expect(cell(page, 1, "master.weight")).not.toHaveCSS("background-color", "rgb(255, 242, 179)");
  await panel.getByRole("searchbox").press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(req => req.method === "PATCH").map(req => req.body)).toEqual([
    { expected_version: 1, master_data: { weight: "120 kg" } },
  ]);
});

test("find highlights every visible match and refreshes after editing", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true });
  await pasteCells(page, 0, "master.weight", "Carga aérea\nCarga terrestre\nCarga aérea");
  await page.keyboard.press("Control+f");
  const search = page.getByRole("searchbox", { name: "Buscar en toda la hoja" });
  await search.fill("aerea");
  await expect(page.locator("td.search-match")).toHaveCount(2);
  await search.press("Escape");
  await expect(page.locator("td.search-match")).toHaveCount(0);
  await page.keyboard.press("Delete");
  await page.keyboard.press("Control+f");
  await expect(page.locator("td.search-match")).toHaveCount(1);
  await expect(page.locator(".cell-address")).toHaveText("AZ3");
});

test("a quick column selection after clearing all checks filters the intended rows", async ({ page }) => {
  await mock(page, { profiles: true, collapsed: true });
  await page.getByRole("button", { name: "Filtrar BU", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Filtrar BU" });
  const first = menu.getByRole("checkbox", { name: "M01", exact: true });
  await expect(first).toBeChecked();
  // A second click can arrive before the browser's next paint.
  const selected = await menu.evaluate(root => {
    const inputs = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    inputs[0].click();
    inputs.find(input => input.parentElement?.textContent?.trim() === "M01")!.click();
    return inputs.slice(1).filter(input => input.checked).map(input => input.parentElement?.textContent?.trim());
  });
  expect(selected).toEqual(["M01"]);
  await menu.getByRole("button", { name: "Aceptar" }).click();
  await expect(page.locator(".sheet-total")).toHaveText("4 de 8 operaciones");
  await expect(cell(page, 0, "business_unit")).toHaveText("M01");
});

test("rejected cell moves show an animated warning that expires without shifting the grid", async ({page}) => {
  await mock(page, {profiles:true, collapsed:true});
  const view = page.locator(".sheet-scroll");
  const before = await view.boundingBox();
  const warn = async () => {
    await cell(page, 0, "master.week").click();
    await page.keyboard.press("Control+x");
    await cell(page, 0, "reference_raw").click();
    await page.keyboard.press("Control+v");
  };
  const warning = page.locator(".sheet-action-warning");
  await warn();
  await expect(warning.getByRole("alert")).toHaveText("El destino cruza columnas de identificación protegidas.");
  await expect(warning).toBeVisible();
  const after = await view.boundingBox();
  expect(after!.y).toBe(before!.y);
  expect(after!.height).toBe(before!.height);
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  // Listen for the real exit animation rather than race its short duration.
  const exit = warning.evaluate(el => new Promise<string>(resolve => {
    el.addEventListener("animationstart", (event: AnimationEvent) => {
      if (event.animationName === "toast-out") resolve(event.animationName);
    });
  }));
  expect(await exit).toBe("toast-out");
  await expect(warning).toHaveCount(0);

  // Hover/focus grants extra reading time; manual dismissal also leaves smoothly.
  await warn();
  await expect(warning).toBeVisible();
  await warning.hover();
  await page.waitForTimeout(7200);
  await expect(warning).toBeVisible();
  await warning.getByRole("button",{name:"Cerrar aviso de la hoja"}).click();
  await expect(warning).toHaveCount(0);
  await expect(cell(page, 0, "reference_raw")).toBeFocused();
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
});

test("reduced motion still dismisses action warnings while keeping validation errors visible", async ({page}) => {
  await page.emulateMedia({reducedMotion:"reduce"});
  await mock(page, {profiles:true, collapsed:true});
  await cell(page, 0, "reference_raw").click();
  await page.keyboard.press("Control+x");
  const warning = page.locator(".sheet-action-warning");
  await expect(warning.getByRole("alert")).toContainText("Corta una fila completa");
  expect(await warning.evaluate(el => getComputedStyle(el).animationName)).toBe("none");
  await warning.getByRole("button",{name:"Cerrar aviso de la hoja"}).click();
  await expect(warning).toHaveCount(0);
  await pasteCells(page, 0, "master.sec", "99999");
  const error = page.locator(".error.sheet-message:not(.sheet-action-warning)");
  await expect(error).toContainText("No se permite asignar un SEC manualmente");
  await page.waitForTimeout(7200);
  await expect(error).toBeVisible();
});

test("autosave batches cells, preserves undo after confirmation and redoes with fresh versions", async ({page}) => {
  const requests = await mock(page, {profiles:true, collapsed:true, realAutosave:true});
  await expect(page.getByRole("button", {name:"Guardar cambios", exact:true})).toHaveCount(0);
  await pasteCells(page, 0, "origin", "AUTO UNO\nAUTO DOS");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  const batches = () => requests.filter(r => r.path === "/masters/shipments/batch-patch");
  expect(batches()).toHaveLength(1);
  expect(batches()[0].body).toMatchObject({items:[
    {id:"shipment-0",patch:{origin:"AUTO UNO",expected_version:1}},
    {id:"shipment-1",patch:{origin:"AUTO DOS",expected_version:1}},
  ]});
  await page.keyboard.press("Control+z");
  await expect(cell(page,0,"origin")).not.toHaveText("AUTO UNO");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(batches()).toHaveLength(2);
  expect(batches()[1].body).toMatchObject({items:[
    {id:"shipment-0",patch:{expected_version:2}},
    {id:"shipment-1",patch:{expected_version:2}},
  ]});
  await page.keyboard.press("Control+y");
  await expect(cell(page,0,"origin")).toHaveText("AUTO UNO");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(batches()).toHaveLength(3);
  expect(batches()[2].body).toMatchObject({items:[
    {id:"shipment-0",patch:{expected_version:3}},
    {id:"shipment-1",patch:{expected_version:3}},
  ]});
});

test("autosave waits until the active editor is committed", async ({page}) => {
  const requests = await mock(page,{realAutosave:true,collapsed:true});
  await cell(page,0,"origin").dblclick();
  await page.locator(".cell-input").fill("Captura activa");
  await page.waitForTimeout(1100);
  expect(requests.filter(r=>r.method==="PATCH")).toHaveLength(0);
  await page.locator(".cell-input").press("Enter");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(r=>r.method==="PATCH")).toHaveLength(1);
});

test("autosave recovers a network failure on existing rows with the original version",async({page})=>{
  const requests=await mock(page,{realAutosave:true,collapsed:true});
  await page.route("**/api/v1/shipments/shipment-0", route=>{
    if(route.request().method()==="PATCH")return route.abort("failed");
    return route.fallback();
  },{times:1});
  await pasteCells(page,0,"origin","Reintento seguro");
  await expect(page.getByRole("alert")).toContainText("se reintentará");
  await expect(cell(page,0,"origin")).toHaveText("Reintento seguro");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados",{timeout:10000});
  expect(requests.filter(r=>r.method==="PATCH")).toHaveLength(1);
  expect(requests.find(r=>r.method==="PATCH")?.body).toMatchObject({expected_version:1,origin:"Reintento seguro"});
});

test("autosave recovers an unsent draft after reloading the same tab",async({page})=>{
  const requests=await mock(page,{realAutosave:true,collapsed:true});
  await page.context().setOffline(true);
  await pasteCells(page,0,"origin","Recuperación de borrador");
  await expect(page.locator(".save-state")).toContainText("Sin conexión");
  await expect.poll(()=>page.evaluate(()=>Object.keys(sessionStorage).some(k=>k.startsWith("masterlogistica.sheet-draft.v1:") && sessionStorage.getItem(k)?.includes("Recuperación de borrador")))).toBe(true);
  // Bring the browser back online only for loading the page. The old tab has
  // not had time to fire its debounce before navigation.
  await page.context().setOffline(false);
  page.on("dialog",dialog=>dialog.accept());
  await page.reload();
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await expect(cell(page,0,"origin")).toHaveText("Recuperación de borrador");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(r=>r.method==="PATCH")).toHaveLength(1);
});

test("autosave never retries an uncertain creation",async({page})=>{
  await mock(page,{realAutosave:true,profiles:true,collapsed:true,empty:true});
  let posts=0;
  await page.route("**/api/v1/shipments?append_to_sheet=true",route=>{posts++;return route.abort("failed");});
  await pasteCells(page,0,"reference_raw","RM3-0099SI26-M01-MAT");
  await expect(page.getByRole("alert")).toContainText("Guardado sin confirmar");
  await page.waitForTimeout(3500);
  await page.keyboard.press("Control+s");
  expect(posts).toBe(1);
  await expect(cell(page,0,"reference_raw")).toHaveText("RM3-0099SI26-M01-MAT");
});

test("autosave asks for confirmation before mass clearing",async({page})=>{
  const requests=await mock(page,{realAutosave:true,profiles:true,collapsed:true});
  await cell(page,0,"origin").click();
  await page.keyboard.press("Control+a");
  page.once("dialog",dialog=>dialog.dismiss());
  await page.keyboard.press("Delete");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(r=>r.method==="PATCH" || r.path==="/masters/shipments/batch-patch")).toHaveLength(0);
});


test("autosave refuses to overwrite a version when the previous confirmation was lost", async ({page})=>{
  const requests=await mock(page,{realAutosave:true,collapsed:true,loseConfirmedResponse:true});
  await pasteCells(page,0,"origin","Guardado sin respuesta");
  await expect(page.getByRole("alert")).toContainText("se reintentará");
  await expect(page.getByRole("alert")).toContainText("conflicto",{timeout:10000});
  const writes=requests.filter(r=>r.method==="PATCH");
  expect(writes).toHaveLength(2);
  expect(writes.map(r=>r.body?.expected_version)).toEqual([1,1]);
  await expect(page.locator(".save-state")).toContainText("pendiente de revisión");
  await expect(cell(page,0,"origin")).toHaveText("Guardado sin respuesta");
  page.once("dialog",dialog=>dialog.accept());
  await page.getByRole("button",{name:"Recargar fila"}).click();
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await expect(cell(page,0,"origin")).toHaveText("Guardado sin respuesta");
});

test("autosave creates a complete capture and leaves incomplete rows pending", async ({page})=>{
  const requests=await mock(page,{realAutosave:true,profiles:true,collapsed:true,empty:true});
  await pasteCells(page,0,"ship_date","2026-12-21");
  await expect(page.locator(".save-state")).toHaveText("Filas por completar");
  await page.waitForTimeout(1100);
  expect(requests.filter(r=>r.path==="/shipments" && r.method==="POST")).toHaveLength(0);
  await pasteCells(page,0,"reference_raw","RM3-0988SI26-M01-MAT");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  expect(requests.filter(r=>r.path==="/shipments" && r.method==="POST")).toHaveLength(1);
  expect(requests.find(r=>r.path==="/shipments"&&r.method==="POST")?.body)
    .toMatchObject({reference_raw:"RM3-0988SI26-M01-MAT",ship_date:"2026-12-21"});
  await expect(page.locator(".sheet-total")).toHaveText("1 operación");
  await expect(cell(page,1,"master.sec")).toHaveText("2");
});

test("enterprise autosave lets an analyst type and paste into other existing rows during a delayed update", async ({ page }) => {
  const requests = await mock(page, { realAutosave: true, profiles: true, collapsed: true });
  let release!: () => void;
  const pending = new Promise<void>(resolve => release = resolve);
  await page.route("**/api/v1/shipments/shipment-0", async route => {
    if (route.request().method() === "PATCH") await pending;
    await route.fallback();
  });
  try {
    await pasteCells(page, 0, "origin", "GUARDAR PRIMERO");
    await expect(page.locator(".autosave-state.saving")).toBeVisible();
    await expect(cell(page, 0, "origin")).toHaveAttribute("aria-readonly", "true");
    await expect(cell(page, 1, "origin")).toHaveAttribute("aria-readonly", "false");
    await cell(page, 1, "origin").click();
    await page.keyboard.type("GUARDAR SEGUNDO");
    await page.keyboard.press("Enter");
    await expect(cell(page, 1, "origin")).toHaveText("GUARDAR SEGUNDO");
    await pasteCells(page, 2, "origin", "GUARDAR TERCERO");
    await expect(cell(page, 2, "origin")).toHaveText("GUARDAR TERCERO");
  } finally { release(); }
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados", { timeout: 10000 });
  expect(requests.find(req => req.path === "/shipments/shipment-0" && req.method === "PATCH")?.body).toMatchObject({origin:"GUARDAR PRIMERO",expected_version:1});
  expect(requests.find(req => req.path === "/masters/shipments/batch-patch")?.body).toMatchObject({items:[
    {id:"shipment-1",patch:{origin:"GUARDAR SEGUNDO",expected_version:1}},
    {id:"shipment-2",patch:{origin:"GUARDAR TERCERO",expected_version:1}},
  ]});
});

test("enterprise master tabs remember the last operation and column independently", async ({ page }) => {
  await mock(page, {role:"SUPER_ADMIN",mixed:true,profiles:true,collapsed:true,count:70});
  await page.locator(".cell-address").click();
  await page.getByLabel("Dirección de celda").fill("AZ38");
  await page.getByLabel("Dirección de celda").press("Enter");
  await expect(page.locator(".cell-address")).toHaveText("AZ38");
  const tabs = page.getByRole("navigation", {name:"Cambiar de master"});
  await tabs.getByRole("button",{name:"Integrante 2",exact:true}).click();
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", "owner-2");
  await expect(page.locator(".cell-address")).toHaveText("B1");
  await tabs.getByRole("button",{name:"Analista de prueba",exact:true}).click();
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", "owner-1");
  await expect(page.locator(".cell-address")).toHaveText("AZ38");
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Inicio",exact:true}).click();
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await expect(page.locator(".cell-address")).toHaveText("AZ38");
});

test("enterprise named views restore saved search independently of the original view", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,count:8});
  const ref = await cell(page,0,"reference_raw").locator(".cell-text").innerText();
  const search = page.getByRole("searchbox",{name:"Buscar referencia en el master"});
  await search.fill(ref);
  await page.getByRole("button",{name:"Buscar",exact:true}).click();
  await expect(page.locator(".sheet-total")).toHaveText("1 operación");
  await page.getByRole("button",{name:"Mis vistas",exact:true}).click();
  await page.getByLabel("Guardar filtros, orden y anchos actuales").fill("Mi cierre");
  await page.getByRole("button",{name:"Guardar vista",exact:true}).click();
  await expect(page.getByRole("button",{name:"Mi cierre",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Vista original",exact:true}).click();
  await expect(page.locator(".sheet-total")).toHaveText("8 operaciones");
  await page.getByRole("button",{name:"Mis vistas",exact:true}).click();
  await page.getByRole("button",{name:"Mi cierre",exact:true}).click();
  await expect(search).toHaveValue(ref);
  await expect(page.locator(".sheet-total")).toHaveText("1 operación");
});

test("enterprise nomenclature recognizes ARRASTRE without accepting arbitrary suffixes", () => {
  expect(referenceFormatIssues("RM2-0011SI26-M46-MAT.ARRASTRE")).toEqual([]);
  expect(referenceFormatIssues("RM2-0011SI26-M46-MAT.OTRO")).not.toEqual([]);
});

test("enterprise Ctrl H replaces literal text and never changes a reference", async ({page}) => {
  await mock(page,{profiles:true,collapsed:true});
  const ref = await cell(page,0,"reference_raw").locator(".cell-text").innerText();
  await pasteCells(page,0,"origin",ref+" (literal)");
  await page.keyboard.press("Control+h");
  await page.getByLabel("Buscar en toda la hoja").fill(ref);
  await page.getByLabel("Reemplazar con").fill("NUEVO");
  const button=page.getByRole("button",{name:"Reemplazar 1 coincidencias",exact:true});
  await expect(button).toBeEnabled();
  page.once("dialog",d=>d.accept());
  await button.click();
  await expect(cell(page,0,"origin")).toHaveText("NUEVO (literal)");
  await expect(cell(page,0,"reference_raw").locator(".cell-text")).toHaveText(ref);
  await page.getByRole("button",{name:"Cerrar búsqueda de celdas"}).click();
  await page.keyboard.press("Control+z");
  await expect(cell(page,0,"origin")).toHaveText(ref+" (literal)");
});

test("TSM column preferences keep the original letters, freeze both headers and respect each owner", async ({page}) => {
  await mock(page, {role: "SUPER_ADMIN", mixed: true, profiles: true, collapsed: true, count: 60});
  const viewport = page.locator(".sheet-scroll");
  const reference = cell(page, 0, "reference_raw");
  await expect(reference).not.toHaveClass(/fixed-column/);
  await reference.click();
  await page.locator(".column-letters th").filter({hasText: /^D$/}).click({button:"right"});
  await page.getByRole("button",{name:"Fijar columna", exact:true}).click();
  await expect(reference).toHaveClass(/fixed-column/);
  await expect(page.locator(".cell-address")).toHaveText("D1");
  const initial = await reference.boundingBox();
  await viewport.evaluate(el => { el.scrollLeft = 1735; });
  await expect.poll(async () => (await reference.boundingBox())!.x).toBeCloseTo(initial!.x, 0);
  const heads = page.locator("thead th.fixed-column");
  await expect(heads).toHaveCount(2);
  for (const head of await heads.all()) expect((await head.boundingBox())!.x).toBeCloseTo(initial!.x, 0);
  await page.keyboard.press("ArrowRight");
  await expect(cell(page,0,"master.sec")).toBeFocused();
  await expect.poll(async () => (await cell(page,0,"master.sec").boundingBox())!.x).toBeGreaterThanOrEqual(initial!.x+initial!.width-1);
  const chooser = page.getByRole("button",{name:"Organizar columnas", exact:true});
  await chooser.click();
  await page.getByRole("checkbox",{name:"Mostrar Owner", exact:true}).uncheck();
  await page.getByRole("button",{name:"Listo",exact:true}).click();
  await expect(cell(page,0,"master.owner")).toHaveCount(0);
  await cell(page,0,"master.sec").click();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".cell-address")).toHaveText("E1");
  const tabs = page.getByRole("navigation",{name:"Cambiar de master"});
  await tabs.getByRole("button",{name:"Integrante 2",exact:true}).click();
  await expect(cell(page,0,"master.owner")).toBeVisible();
  await expect(reference).not.toHaveClass(/fixed-column/);
  await tabs.getByRole("button",{name:"Analista de prueba",exact:true}).click();
  await expect(reference).toHaveClass(/fixed-column/);
  await expect(cell(page,0,"master.owner")).toHaveCount(0);
  await chooser.click();
  await page.getByRole("button",{name:"Restaurar columnas"}).click();
  await expect(cell(page,0,"master.owner")).toBeVisible();
  await expect(reference).not.toHaveClass(/fixed-column/);
});

test("TSM hidden fields survive save, restore and a visible-only paste", async ({page}) => {
  const requests = await mock(page, {profiles: true, collapsed:true});
  await page.getByRole("button",{name:"Organizar columnas"}).click();
  const panel = page.locator("#column-chooser");
  const origin = masterLayouts.DENI.fields.find((c:any) => c.key === "origin");
  await panel.getByRole("checkbox",{name:"Mostrar "+origin.label,exact:true}).uncheck();
  await panel.getByRole("button",{name:"Listo"}).click();
  await page.getByRole("button",{name:"Mis vistas",exact:true}).click();
  await page.getByLabel("Guardar filtros, orden y anchos actuales").fill("Sin origen");
  await page.getByRole("button",{name:"Guardar vista",exact:true}).click();
  await page.getByRole("button",{name:"Vista original",exact:true}).click();
  await expect(cell(page,0,"origin")).toBeVisible();
  await page.getByRole("button",{name:"Mis vistas",exact:true}).click();
  await page.getByRole("button",{name:"Sin origen",exact:true}).click();
  await expect(cell(page,0,"origin")).toHaveCount(0);
  await pasteCells(page,0,"sender","Uno\tDos");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  const change = requests.find(req => req.method === "PATCH")!;
  expect(change.body).toMatchObject({sender:"Uno"});
  expect(change.body).not.toHaveProperty("origin");
});

test("TSM cell history is scoped to a field and returns focus after reading changes", async ({page}) => {
  await mock(page, {profiles:true, collapsed:true});
  await page.route("**/api/v1/shipments/*/cell-history?**", route => {
    expect(new URL(route.request().url()).searchParams.get("field")).toBe("origin");
    return route.fulfill({json:{has_more:false,items:[{id:"a", actor:"Operaciones", occurred_at:"2026-10-20T11:20:30Z",
      created:false, before:"Laredo", after:"Monterrey", before_fill:null, after_fill:"#00b0f0"}]}});
  });
  const origin = cell(page,0,"origin");
  await origin.click({button:"right"});
  await page.getByRole("menuitem",{name:"Historial de celda"}).click();
  const dialog = page.getByRole("dialog",{name:"Historial de celda"});
  await expect(dialog).toContainText("Operaciones");
  await expect(dialog).toContainText("Laredo");
  await expect(dialog).toContainText("Monterrey");
  await expect(dialog).toContainText("#00b0f0");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(origin).toBeFocused();
});

test("master formulas extend by row, undo with their inputs and support other rows", async ({page}) => {
  await mock(page, {profiles:true, collapsed:true, count:3});
  const cost = "master.usd_standard_cost";
  await pasteCells(page,0,"master.amount","200\n300");
  await pasteCells(page,0,cost,"=O1/2");
  await expect(cell(page,0,cost)).toHaveText("100");
  await cell(page,0,cost).click();
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Control+d");
  await expect(cell(page,1,cost)).toHaveText("150");
  await cell(page,1,cost).click();
  await expect(page.getByLabel("Contenido de celda")).toHaveValue("=O2/2");
  await pasteCells(page,1,"master.amount","500");
  await expect(cell(page,1,cost)).toHaveText("250");
  await page.keyboard.press("Control+z");
  await expect(cell(page,1,cost)).toHaveText("150");
  await expect(cell(page,1,"master.amount")).toHaveText("300");
  await pasteCells(page,1,cost,"=O1/3");
  await expect(cell(page,1,cost)).toHaveText("66.6666666666667");
  await pasteCells(page,1,cost,"=Z2+1");
  await expect(page.getByRole("alert")).toContainText("circulares");
});

test("regular cells recalculate ranges, chains and conditional results with no partial updates", async ({page}) => {
  await mock(page, {profiles:true, collapsed:true, count:4});
  await pasteCells(page,0,"master.amount","10\n20\n30");
  await pasteCells(page,0,"master.extra_charges",'=SUMA(O1:O3)\n=PROMEDIO(O1:O3)\n=SI(Q1>55;"Sí";"No")');
  const extra = (r:number)=>cell(page,r,"master.extra_charges");
  await expect(extra(0)).toHaveText("60");
  await expect(extra(1)).toHaveText("20");
  await expect(extra(2)).toHaveText("Sí");
  await pasteCells(page,2,"master.amount","15");
  await expect(extra(0)).toHaveText("45");
  await expect(extra(1)).toHaveText("15");
  await expect(extra(2)).toHaveText("No");
  await pasteCells(page,0,"master.amount","=Q1");
  await expect(page.getByRole("alert")).toContainText("circulares");
  await expect(cell(page,0,"master.amount")).toHaveText("10");
  await expect(extra(0)).toHaveText("45");
  await pasteCells(page,0,"master.amount","30\n=1/0");
  await expect(page.getByRole("alert")).toContainText("cero");
  await expect(cell(page,0,"master.amount")).toHaveText("10");
});

test("formula bar picks cells with the mouse and copy adjusts references", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,count:4});
  await pasteCells(page,0,"master.amount","10\n20");
  const extra=(r:number)=>cell(page,r,"master.extra_charges");
  await extra(0).click();
  const bar=page.getByLabel("Contenido de celda");
  await bar.fill("=");
  await cell(page,0,"master.amount").click();
  await expect(bar).toHaveValue("=O1");
  await page.keyboard.type("*2");
  await page.keyboard.press("Enter");
  await expect(extra(0)).toHaveText("20");
  await extra(0).click();
  await extra(0).evaluate(element=>{
    const clipboardData = new DataTransfer();
    element.dispatchEvent(new ClipboardEvent("copy",{clipboardData,bubbles:true,cancelable:true}));
    const target = document.querySelector<HTMLElement>('td[data-row="1"][data-field="master.extra_charges"]')!;
    target.click();
    target.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  });
  await expect(extra(1)).toHaveText("40");
  await expect(bar).toHaveValue("=O2*2");
});

test("ordinary formulas work on all five masters", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,mixed:true,role:"SUPER_ADMIN"});
  for(let n=1;n<=5;n++){
    await chooseOwner(page, "owner-"+n);
    const target=cell(page,0,"origin");
    await target.click();
    await page.keyboard.type("=23+32");
    await page.keyboard.press("Enter");
    await expect(target).toHaveText("55");
    await target.click();
    await expect(page.getByLabel("Contenido de celda")).toHaveValue("=23+32");
    await page.keyboard.press("Control+z");
  }
});

test("ordinary formulas saved as literal text convert with F2 and Enter", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,excelCells:[{origin:"=23+32"}]});
  const target=cell(page,0,"origin");
  await expect(target).toHaveText("=23+32");
  await target.click();
  await page.keyboard.press("F2");
  await page.keyboard.press("Enter");
  await expect(target).toHaveText("55");
});

test("ordinary formulas cannot read other rows while sorted", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,count:4});
  const sort = page.getByRole("button",{name:"Ordenar por Reference",exact:true});
  await sort.click();
  await expect(sort.locator("..")).toHaveAttribute("aria-sort","ascending");
  await pasteCells(page,0,"master.extra_charges","=O1+O2");
  await expect(page.getByRole("alert")).toContainText("Quita el orden");
});

test("formula autocomplete supports Spanish and English in the cell editor and formula bar", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,count:4});
  const origin = cell(page,0,"origin"), bar = page.getByLabel("Contenido de celda");
  const menu = page.getByRole("listbox",{name:"Funciones disponibles"});
  await origin.click();
  await page.keyboard.type("=");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option").first()).toContainText("SUMA");
  await page.keyboard.type("PROM");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(page.getByLabel("Editar Origin",{exact:true})).toHaveValue("=PROMEDIO(");
  await page.keyboard.type("10;20;30)");
  await page.keyboard.press("Enter");
  await expect(origin).toHaveText("20");

  await origin.click();
  await bar.fill("=SUM");
  await expect(menu.getByRole("option",{name:/^SUMA /})).toBeVisible();
  await menu.getByRole("option",{name:/^SUMA /}).click();
  await expect(bar).toHaveValue("=SUMA(");
  await page.keyboard.type("23;32)");
  await page.keyboard.press("Enter");
  await expect(origin).toHaveText("55");

  await origin.click();
  await bar.fill("=AVER");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await expect(bar).toHaveValue("=AVERAGE(");
  await page.keyboard.type("6,8)");
  await page.keyboard.press("Enter");
  await expect(origin).toHaveText("7");
  await origin.click();
  await bar.fill("=SI");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("option").nth(1)).toHaveAttribute("aria-selected","true");
  await page.keyboard.press("Tab");
  await expect(bar).toHaveValue("=SI.ERROR(");
  await page.keyboard.type("1/0;0)");
  await page.keyboard.press("Enter");
  await expect(origin).toHaveText("0");
});

test("formula suggestions stay out of literal text and protected cells and Escape only closes the menu first", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,count:4});
  const origin = cell(page,0,"origin"), menu = page.getByRole("listbox",{name:"Funciones disponibles"});
  await origin.click();
  await page.keyboard.type("=SU");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.getByLabel("Editar Origin",{exact:true})).toHaveValue("=SU");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Editar Origin",{exact:true})).toHaveCount(0);
  await origin.click();
  await page.keyboard.type('="SUMA"');
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(origin).toHaveText("SUMA");
  await cell(page,0,"reference_raw").click();
  await page.keyboard.type("=");
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("compact toolbar leaves the ready master selector only in the footer", async ({page})=>{
  await mock(page,{profiles:true,collapsed:true,mixed:true,role:"SUPER_ADMIN"});
  for (const viewport of [{width:1920,height:1080},{width:1366,height:768},{width:1280,height:600}]) {
    await page.setViewportSize(viewport);
    await expect(page.locator(".master-selector")).toHaveCount(0);
    await expect(ownerTabs(page).locator("button[data-owner-id]")).toHaveCount(5);
    const toolbar = (await page.locator(".integrated-sheet-actions").boundingBox())!;
    const first = (await page.locator("tbody tr").first().boundingBox())!;
    const footer = (await page.locator(".table-footer").boundingBox())!;
    expect(toolbar.height).toBeLessThanOrEqual(42);
    expect(first.y).toBeLessThan(200);
    console.log("Master",viewport.width+"x"+viewport.height,"toolbar",toolbar.height,"first row",first.y);
    expect(footer.y+footer.height).toBeLessThanOrEqual(viewport.height+1);
  }
  await page.setViewportSize({width:1366,height:768});
  await page.screenshot({path:"test-results/compact-master.png"});
  await cell(page,1,"origin").click();
  await page.keyboard.type("=SU");
  await expect(page.getByRole("listbox",{name:"Funciones disponibles"})).toBeVisible();
  await page.screenshot({path:"test-results/compact-formulas.png"});
});

test("font color and fill work independently on ranges and remember the last color", async ({ page }) => {
  await mock(page, { profiles: true, count: 3 });
  const first = cell(page, 0, "origin"), second = cell(page, 1, "origin");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const red = "rgb(192, 0, 0)";
  await first.click();
  await page.keyboard.press("Shift+ArrowDown");
  await button("Aplicar color de relleno").click();
  await button("Color de letra").click();
  await button("Granate").click();
  await expect(first.locator(".cell-text")).toHaveCSS("color", red);
  await expect(second).toHaveCSS("color", red);
  await expect(page.locator(".save-state")).toHaveText("2 celdas sin guardar");
  await button("Deshacer").click();
  await expect(first).not.toHaveCSS("color", red);
  await expect(first).toHaveCSS("background-color", "rgb(255, 242, 179)");
  await button("Rehacer").click();
  await expect(second).toHaveCSS("color", red);
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await first.click();
  await button("Color de letra").click();
  await button("Automático").click();
  await expect(first).not.toHaveCSS("color", red);
  await expect(second).toHaveCSS("color", red);
  await button("Color de letra").click();
  await page.getByLabel("Personalizar color de letra").fill("#204080");
  await expect(first).toHaveCSS("color", "rgb(32, 64, 128)");
  await second.click();
  await button("Aplicar color de letra").click();
  await expect(second).toHaveCSS("color", "rgb(32, 64, 128)");
  await button("Color de relleno").click();
  await button("Sin relleno").click();
  await expect(second).toHaveCSS("color", "rgb(32, 64, 128)");
});
