import { chooseOwner } from "./master-navigation";
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { MasterLayout } from "../src/app/types";

const layouts: Record<string, MasterLayout> = JSON.parse(readFileSync(resolve(__dirname, "../public/master-layouts.json"), "utf8")).layouts;

test("local configuration creates and edits real records without corporate login", async ({ page, browser }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const authorization: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/api/") && request.headers()["authorization"]) authorization.push(request.headers()["authorization"]);
  });
  await page.goto("/");
  await expect(page.locator(".local-banner")).toContainText("Guardado local");
  await expect(page.locator(".account-name")).toContainText("Usuario de pruebas");
  await expect(page.locator(".user-avatar")).toHaveText("UP");
  await expect(page.getByRole("heading", { name: "Acceso al sistema" })).toHaveCount(0);
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(page, "f0000000-0000-0000-0000-000000000002");
  await page.getByRole("button", { name: "Nuevo embarque" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("MXG MXT", { exact: true }).selectOption("MXG");
  await dialog.getByLabel("TYPE", { exact: true }).selectOption("SI");
  await dialog.getByLabel("BU", { exact: true }).selectOption("M01");
  await dialog.getByRole("button", { name: "Crear embarque", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "RM3-0001SI26-M01" })).toBeVisible();
  await expect(dialog.getByLabel("SEC", { exact: true })).toHaveValue("1");
  await expect(dialog.getByLabel("SEC", { exact: true })).toHaveJSProperty("readOnly", true);
  await dialog.getByLabel("Comentarios", { exact: true }).fill("Nota persistente de la API local");
  await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();
  await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
  expect((await page.locator("tbody tr").first().boundingBox())!.y).toBeLessThan(240);
  const origin = page.locator('td[data-row="0"][data-field="origin"]');
  await origin.click();
  await page.keyboard.type("Origen guardado en SQLite");
  await expect(page.getByLabel("Editar Origin", { exact: true })).toHaveValue("Origen guardado en SQLite");
  await page.getByLabel("Editar Origin", { exact: true }).press("Enter");
  await page.locator('td[data-row="0"][data-field="eta"]').click();
  await page.keyboard.type("27/10/2026");
  await page.keyboard.press("Enter");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await origin.click({button:"right"});
  await page.getByRole("menuitem", {name:"Historial de celda"}).click();
  const history = page.getByRole("dialog", {name:"Historial de celda"});
  await expect(history).toContainText("Origen guardado en SQLite");
  await expect(history).not.toContainText("Nota persistente de la API local");
  await history.getByRole("button", {name:"Cerrar", exact:true}).click();
  // A fresh browser context has no localStorage/sessionStorage from the editing context.
  const context = await browser.newContext();
  const reopened = await context.newPage();
  await reopened.goto("http://127.0.0.1:4200/");
  await expect(reopened.locator(".local-banner")).toBeVisible();
  await reopened.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(reopened, "f0000000-0000-0000-0000-000000000002");
  await expect(reopened.locator('td[data-row="0"][data-field="origin"]')).toHaveText("Origen guardado en SQLite");
  await expect(reopened.locator('td[data-row="0"][data-field="eta"]')).toHaveText("27/10/2026");
  await reopened.locator(".reference-link").first().click();
  await expect(reopened.getByRole("dialog").getByLabel("Comentarios", { exact: true })).toHaveValue("Nota persistente de la API local");
  await context.close();
  expect(errors).toEqual([]);
  expect(authorization).toEqual([]);
});

test("local startup recovers from service failures and enters directly without a login", async ({ page }) => {
  await page.route("**/api/v1/auth/config", route => route.abort("failed"), { times: 1 });
  await page.route("**/api/v1/auth/me", route => route.abort("failed"), { times: 1 });
  await page.goto("/");
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(page.getByRole("heading", { name: "No se pudo abrir la aplicación" })).toBeVisible();
    await expect(page.getByRole("alert")).toContainText(/conecta[r]?|conexión/);
    await expect(page.getByRole("heading", { name: "Acceso al sistema" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Continuar con Microsoft" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Ver demostración" })).toBeHidden();
    await page.getByRole("button", { name: "Reintentar", exact: true }).click();
  }
  await expect(page.getByRole("heading", { name: "Masters", exact: true })).toBeVisible();
  await expect(page.locator(".local-banner")).toContainText("Guardado local");
  await expect(page.locator(".demo-banner")).toHaveCount(0);
});

test("local responsible masters keep mixed operations separate and save exact provision dates", async ({ page }) => {
  await page.goto("/");
  const navigation = page.getByRole("navigation", { name: "Secciones" });
  await navigation.getByRole("button", { name: "Referencias", exact: true }).click();
  const owner = page.getByLabel("Responsable del master", { exact: true });
  await expect(owner.locator("option")).toHaveText(["Selecciona un responsable", "MAG", "ALEXA", "DENI", "ANDREA", "NAT"]);
  await chooseOwner(page, { label: "MAG" });
  let reference = "";
  for (const operation of ["AI", "SI"]) {
    await page.getByRole("button", { name: "Nuevo embarque" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("MXG MXT", { exact: true }).selectOption("MXT");
    await dialog.getByLabel("TYPE", { exact: true }).selectOption(operation);
    await dialog.getByLabel("BU", { exact: true }).selectOption("M46");
      await dialog.getByRole("button", { name: "Crear embarque", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: /RM1-/ })).toBeVisible();
    reference = await dialog.locator("#editor-title").innerText();
    await dialog.getByRole("button", { name: "Cerrar detalle" }).click();
  }
  await expect(page.locator("tbody tr[aria-rowindex]:not(.new-sheet-row)")).toHaveCount(2);
  await expect(page.locator("tbody")).toContainText("AIR IMPO");
  await expect(page.locator("tbody")).toContainText("SEA IMPO");
  await page.screenshot({ path: "test-results/local/masters-by-owner.png", fullPage: true });
  await navigation.getByRole("button", { name: "Provisiones", exact: true }).click();
  await page.getByLabel("Mes").fill("2026-10");
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await page.getByRole("button", { name: "Nueva provisión", exact: true }).click();
  const referenceInput = page.getByRole("combobox", { name: "Referencia del master" });
  await referenceInput.fill(reference);
  const option = page.getByRole("option", { name: new RegExp(reference) });
  await expect(option).toContainText("MAG · M46 · MXT");
  await option.click();
  await page.getByLabel("Proveedor", { exact: true }).selectOption("f0000000-0000-0000-0000-000000000003");
  await page.getByLabel("Concepto", { exact: true }).selectOption("STORAGE");
  await page.getByLabel("Fecha de provisión").fill("2026-10-23");
  await page.getByLabel("Importe neto", { exact: true }).fill("500");
  await page.screenshot({ path: "test-results/local/provision-date.png", fullPage: true });
  await page.getByRole("button", { name: "Guardar provisión", exact: true }).click();
  await expect(page.locator(".finance-table tbody")).toContainText("23/10/2026");
  await expect(page.locator(".finance-table tbody")).toContainText("STORAGE");
  await expect(page.locator(".finance-status")).toHaveText("Viva");
  await expect(page.getByRole("button", { name: "Aprobar", exact: true })).toHaveCount(0);
});

test("saving an invoice applies an automatically approved provision without extra steps", async ({ page }) => {
  await page.goto("/");
  const balances = await (await page.request.get("/api/v1/finance/balances?month=2026-10-01")).json();
  const provision = balances.items.find((row: any) => row.charge_code === "STORAGE");
  expect(provision.current_status).toBe("OPEN");
  const shipment = await (await page.request.get(`/api/v1/shipments/${provision.shipment_id}`)).json();
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Facturas", exact: true }).click();
  await page.getByRole("button", { name: "Agregar factura", exact: true }).click();
  await page.getByLabel("Folio de factura", { exact: true }).fill("FACTURA-AUTO-LOCAL");
  await page.getByLabel("Proveedor de factura", { exact: true }).selectOption(provision.supplier_id);
  await page.getByRole("combobox", { name: "Empresa de factura", exact: true }).selectOption(shipment.company_code);
  await page.getByLabel("Fecha de factura", { exact: true }).fill("2026-10-23");
  await page.getByLabel("Periodo de registro", { exact: true }).fill("2026-10");
  await page.getByLabel("Referencia 1", { exact: true }).fill(provision.reference);
  await page.getByLabel("Concepto 1", { exact: true }).selectOption("STORAGE");
  await page.getByLabel("Neto 1", { exact: true }).fill("500");
  await page.getByRole("button", { name: "Guardar factura", exact: true }).click();
  await expect(page.locator(".finance-status")).toHaveText("Aplicada");
  const invoices = await (await page.request.get("/api/v1/finance/invoices?month=2026-10-01")).json();
  const invoice = invoices.items.find((row: any) => row.invoice_number === "FACTURA-AUTO-LOCAL");
  expect(Number(invoice.applied_amount)).toBe(500);
  expect(Number(invoice.pending_amount)).toBe(0);
  await page.screenshot({ path: "test-results/local/invoices-simple.png", fullPage: true });
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Provisiones", exact: true }).click();
  await expect(page.locator(".finance-status")).toHaveText("Liquidada");
});

test("all identification cells and the detail form persist real corrections on the same shipment", async ({ page, browser }) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  const owner = "f0000000-0000-0000-0000-000000000002";
  await chooseOwner(page, owner);
  const before = (await (await page.request.get(`/api/v1/masters/shipments?owner_id=${owner}`)).json()).items[0];
  for (const [field, value] of [["reference_raw", "REFERENCIA MANUAL DE PRUEBA"], ["business_unit", "M19"], ["operation_code", "R1"], ["company_code", "MXT"]]) {
    await page.locator(`td[data-row="0"][data-field="${field}"]`).click();
    if (["business_unit", "operation_code", "company_code"].includes(field)) {
      await page.keyboard.press("F2");
      await page.locator(".cell-input").selectOption(value);
    } else await page.keyboard.type(value);
    await page.keyboard.press("Enter");
  }
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  const response = await page.request.get(`/api/v1/shipments/${before.id}`);
  const after = await response.json();
  expect(after).toMatchObject({ id: before.id, reference_raw: "REFERENCIA MANUAL DE PRUEBA", business_unit: "M19", operation_code: "R1", company_code: "MXT", service_category: "COMPLIANCE" });
  await page.locator(".reference-link").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Reference", { exact: true }).fill("REFERENCIA CORREGIDA EN DETALLE");
  await dialog.getByText("Datos adicionales del registro", { exact: true }).click();
  await dialog.getByLabel("Proceso", { exact: true }).selectOption("AF");
  await dialog.getByLabel("Departamento", { exact: true }).selectOption("FIX");
  await dialog.getByLabel("Año de referencia", { exact: true }).fill("2027");
  await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "REFERENCIA CORREGIDA EN DETALLE" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
  const context = await browser.newContext();
  const reopened = await context.newPage();
  await reopened.goto("http://127.0.0.1:4200/");
  await reopened.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(reopened, owner);
  await expect(reopened.locator('td[data-field="reference_raw"] .cell-text').first()).toHaveText("REFERENCIA CORREGIDA EN DETALLE");
  await expect(reopened.locator('td[data-field="business_unit"]').first()).toHaveText("M19");
  await expect(reopened.locator('td[data-field="company_code"]').first()).toHaveText("MXT");
  const persisted = await (await reopened.request.get(`/api/v1/shipments/${before.id}`)).json();
  expect(persisted).toMatchObject({ id: before.id, process_code: "AF", department_code: "FIX", reference_year: 2027, origin: before.origin, eta: before.eta });
  await reopened.screenshot({ path: "test-results/local/masters-all-editable.png", fullPage: true });
  await context.close();
});

test("manual master capture survives a new browser and preserves catalog links when chosen again", async ({ page, browser }) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  const owner = "f0000000-0000-0000-0000-000000000002";
  await chooseOwner(page, owner);
  const rows = (await (await page.request.get(`/api/v1/masters/shipments?owner_id=${owner}`)).json()).items;
  const before = rows[0];
  const values: Record<string, string> = { operation_code: "LI", status: "Outgated for Transload", carrier_broker_id: "Transportista libre de prueba", shipping_line_id: "Naviera libre de prueba" };
  for (const [field, value] of Object.entries(values)) {
    await page.locator(`td[data-row="0"][data-field="${field}"]`).dblclick();
    if (field === "operation_code") await page.locator(".cell-input").selectOption(value);
    else await page.locator(".cell-input").fill(value);
    await page.keyboard.press("Enter");
  }
  await page.locator('td[data-row="0"][data-field="ship_date"]').dblclick();
  await page.getByLabel("Editar SHIP DATE", { exact: true }).fill("1-8-2025");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  const path = `/api/v1/shipments/${before.id}`;
  const after = await (await page.request.get(path)).json();
  expect(after).toMatchObject({ id: before.id, reference_raw: before.reference_raw, ship_date: "2025-08-01", operation_code: values["operation_code"], status: values["status"], transport_mode: "LAND", direction: "I", carrier_broker_id: null, carrier_broker_name: values["carrier_broker_id"], shipping_line_id: null, shipping_line_name: values["shipping_line_id"] });
  const context = await browser.newContext();
  const reopened = await context.newPage();
  await reopened.goto("http://127.0.0.1:4200/");
  await reopened.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(reopened, owner);
  for (const [field, value] of Object.entries(values)) await expect(reopened.locator(`td[data-row="0"][data-field="${field}"]`)).toHaveText(field === "operation_code" ? "LAND IMPO" : value);
  await reopened.locator('td[data-row="0"][data-field="carrier_broker_id"]').dblclick();
  await reopened.getByLabel("Editar Carrier / Broker", { exact: true }).fill("Proveedor local de ejemplo");
  await reopened.keyboard.press("Enter");
  await reopened.keyboard.press("Control+s");
  await expect(reopened.locator(".save-state")).toHaveText("Cambios guardados");
  const linked = await (await reopened.request.get(path)).json();
  expect(linked.carrier_broker_id).toBe("f0000000-0000-0000-0000-000000000003");
  expect(linked.carrier_broker_name).toBeNull();
  expect(linked.shipping_line_name).toBe(values["shipping_line_id"]);
  await context.close();
});

test("each real master uses its Excel columns and its own create and edit form", async ({ page, browser }) => {
  test.setTimeout(120000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const unexpectedDialogs: string[] = [];
  page.on("dialog", async dialog => { unexpectedDialogs.push(dialog.message()); await dialog.dismiss(); });
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  const owners = await (await page.request.get("/api/v1/masters/owners")).json();
  const examples: Record<string, { field: string; value: string }> = {
    DENI: { field: "master.container_type", value: "40 HC" },
    MAG: { field: "master.claim_report", value: "CLAIM-SYNTHETIC" },
    NAT: { field: "master.export_invoice", value: "EXPORT-SYNTHETIC" },
    ANDREA: { field: "master.vessel", value: "Buque de prueba" },
    ALEXA: { field: "master.part_number", value: "NP-SYNTHETIC" },
  };
  for (const code of ["DENI", "MAG", "NAT", "ANDREA", "ALEXA"]) {
    const owner = owners.find((row: any) => row.layout_code === code);
    const layout = layouts[code], example = examples[code];
    const field = layout.fields.find(item => item.key === example.field)!;
    await chooseOwner(page, owner.id);
    await page.getByRole("button", { name: "Nuevo embarque", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator(".profile-form")).toHaveAttribute("data-layout", code);
    await expect(dialog.locator(".profile-form label[data-field]")).toHaveCount(layout.fields.length);
    // Fields belonging to other owners must not leak into this owner's menu.
    await expect(dialog.locator('[data-field="master.part_number"]')).toHaveCount(code === "ALEXA" ? 1 : 0);
    await expect(dialog.locator('[data-field="master.export_invoice"]')).toHaveCount(code === "NAT" ? 1 : 0);
    await dialog.getByLabel("Reference", { exact: true }).fill(`TEST-LAYOUT-${code}`);
    await dialog.getByLabel("Owner", { exact: true }).fill(`Nombre manual ${code}`);
    await dialog.getByLabel("MXG MXT", { exact: true }).selectOption("MXG");
    await dialog.getByLabel("TYPE", { exact: true }).selectOption("LI");
    await dialog.locator('[data-field="master.currency"] select').selectOption("USD");
    await dialog.getByLabel("I/O", { exact: true }).selectOption("I");
    await dialog.getByLabel("BU", { exact: true }).selectOption("M19");
    await dialog.getByLabel("SHIP DATE", { exact: true }).fill("2026-10-26");
    await dialog.getByLabel(field.label, { exact: true }).fill(example.value);
    if (code === "DENI" || code === "ANDREA") await dialog.getByLabel("Act. Arrival Port date", { exact: true }).fill("2026-10-25");
    await dialog.getByRole("button", { name: "Crear embarque", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: `TEST-LAYOUT-${code}` })).toBeVisible();
    await expect(dialog.getByLabel("Day", { exact: true })).toHaveValue("26");
    await expect(dialog.getByLabel("Owner", { exact: true })).toHaveValue(`Nombre manual ${code}`);
    await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
    const headers = page.locator(".spreadsheet thead tr").last();
    await expect(headers.locator(".row-number")).toHaveText("#");
    await expect(headers.locator(".sort-label")).toHaveText(layout.fields.map(item => item.label));
    await expect(page.locator(".column-letters th")).toHaveText(["", ...layout.fields.map(item => item.source_column!)]);
    const target = page.locator(`td[data-row="0"][data-field="${example.field}"]`);
    await expect(target).toHaveText(example.value);
    await target.dblclick();
    await page.locator(".cell-input").fill(example.value + " editado");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+s");
    await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
    // Navigate past Z, back to the original first business column and keep the reference usable.
    await target.click();
    await page.keyboard.press("End");
    await expect(page.locator(".cell-address")).toHaveText(layout.fields.at(-1)!.source_column + "1");
    await page.keyboard.press("Home");
    await expect(page.locator(".cell-address")).toHaveText("B1");
    await expect.poll(() => page.locator(".sheet-scroll").evaluate(element => element.scrollLeft)).toBe(0);
    const rows = (await (await page.request.get(`/api/v1/masters/shipments?owner_id=${owner.id}`)).json()).items;
    const created = rows.find((row: any) => row.reference_raw === `TEST-LAYOUT-${code}`);
    expect(created.owner_id).toBe(owner.id);
    expect(created.master_data[example.field.slice(7)]).toBe(example.value + " editado");
    expect(created.master_data.owner).toBe(`Nombre manual ${code}`);
    expect(created.master_data.currency).toBe("USD");
    expect(created.master_data.io).toBe("I");
    expect(Number(created.master_data.sec)).toBeGreaterThan(0);
    await page.locator(".reference-link").first().click();
    await expect(dialog.getByLabel("SEC", { exact: true })).toHaveValue(created.master_data.sec);
    await expect(dialog.getByLabel(field.label, { exact: true })).toHaveValue(example.value + " editado");
    await dialog.getByLabel(field.label, { exact: true }).fill(example.value + " detalle");
    await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Guardar cambios", exact: true })).toBeEnabled();
    const detailSaved = await (await page.request.get(`/api/v1/shipments/${created.id}`)).json();
    expect(detailSaved).toMatchObject({ id: created.id, owner_id: owner.id, row_version: created.row_version + 1, master_data: { ...created.master_data, [example.field.slice(7)]: example.value + " detalle" } });
    await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
    if (code === "ALEXA") await page.screenshot({ path: "test-results/local/alexa-custom-master.png", fullPage: true });
  }
  const context = await browser.newContext();
  const reopened = await context.newPage();
  await reopened.goto("http://127.0.0.1:4200/");
  await reopened.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(reopened, { label: "ALEXA" });
  await expect(reopened.locator('td[data-row="0"][data-field="master.part_number"]')).toHaveText("NP-SYNTHETIC detalle");
  await context.close();
  expect(errors).toEqual([]);
  expect(unexpectedDialogs).toEqual([]);
});

test("a department is optional for new references and can be completed without renaming the record", async ({ page, browser }) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(page, { label: "DENI" });
  await page.getByRole("button", { name: "Nuevo embarque", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("MXG MXT", { exact: true }).selectOption("MXG");
  await dialog.getByLabel("TYPE", { exact: true }).selectOption("LI");
  await dialog.getByLabel("BU", { exact: true }).selectOption("M01");
  await dialog.getByText("Opciones de referencia automática", { exact: true }).click();
  await expect(dialog.getByLabel("Departamento", { exact: true })).toHaveValue("");
  await dialog.getByLabel("Año de referencia", { exact: true }).fill("2026");
  const createdResponse = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/v1/shipments"));
  await dialog.getByRole("button", { name: "Crear embarque", exact: true }).click();
  const created = await (await createdResponse).json();
  expect(created.department_code).toBeNull();
  expect(created.reference_raw).toMatch(/^RM3-\d{4}LI26-M01$/);
  await expect(dialog.getByRole("heading", { name: created.reference_raw, exact: true })).toBeVisible();
  await dialog.getByLabel("Departamento", { exact: true }).selectOption("MAT");
  const savedResponse = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/shipments/${created.id}`));
  await dialog.getByRole("button", { name: "Guardar cambios", exact: true }).click();
  const saved = await (await savedResponse).json();
  expect(saved).toMatchObject({ id: created.id, reference_raw: created.reference_raw, reference_normalized: created.reference_normalized, department_code: "MAT", row_version: created.row_version + 1 });
  await expect(dialog.getByRole("button", { name: "Guardar cambios", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
  await chooseOwner(page, { label: "MAG" });
  await page.getByRole("button", { name: "Nuevo embarque", exact: true }).click();
  await dialog.getByLabel("MXG MXT", { exact: true }).selectOption("MXG");
  await dialog.getByLabel("TYPE", { exact: true }).selectOption("LI");
  await dialog.getByLabel("BU", { exact: true }).selectOption("M01");
  await dialog.getByText("Opciones de referencia automática", { exact: true }).click();
  await dialog.getByLabel("Departamento", { exact: true }).selectOption("MAT");
  await dialog.getByLabel("Año de referencia", { exact: true }).fill("2026");
  const completeResponse = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/v1/shipments"));
  await dialog.getByRole("button", { name: "Crear embarque", exact: true }).click();
  const complete = await (await completeResponse).json();
  expect(complete.reference_raw).toMatch(/^RM1-\d{4}LI26-M01-MAT$/);
  expect(complete.department_code).toBe("MAT");
  await expect(dialog.getByRole("heading", { name: complete.reference_raw, exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cerrar detalle", exact: true }).click();
  const context = await browser.newContext();
  const reopened = await context.newPage();
  await reopened.goto("http://127.0.0.1:4200/");
  await reopened.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Referencias", exact: true }).click();
  await chooseOwner(reopened, { label: "DENI" });
  await reopened.locator(".reference-link").first().click();
  await expect(reopened.getByRole("dialog").getByLabel("Departamento", { exact: true })).toHaveValue("MAT");
  await expect(reopened.getByRole("dialog").getByLabel("Reference", { exact: true })).toHaveValue(created.reference_raw);
  await context.close();
});

test("peso invoices apply to dollar provisions with a recorded rate and reversals restore the balance", async ({ page }) => {
  await page.goto("/");
  const shipmentResponse = await page.request.post("/api/v1/shipments", { data: {
    company_code: "MXG", process_code: "RM", operation_code: "LI", reference_year: 2026,
    business_unit: "M23", reference_raw: "TEST-CROSS-CURRENCY-2026",
  } });
  expect(shipmentResponse.status()).toBe(201);
  const shipment = await shipmentResponse.json();
  const supplier = "f0000000-0000-0000-0000-000000000003";
  const provision = await page.request.post("/api/v1/finance/provisions", { data: {
    shipment_id: shipment.id, supplier_id: supplier, charge_code: "FREIGHT", provision_date: "2026-10-27",
    amount: "680", extra_charges: "0", currency: "USD",
  } });
  expect(provision.status()).toBe(201);
  const invoice = await page.request.post("/api/v1/finance/invoices", { data: {
    company_code: "MXG", supplier_id: supplier, invoice_number: "TEST-FX-5600", issue_date: "2026-10-27",
    accounting_period: "2026-10-01", currency: "MXN", lines: [{ reference: shipment.reference_raw, charge_code: "FREIGHT", net_amount: "5600" }],
  } });
  expect(invoice.status()).toBe(201);
  expect((await invoice.json()).fx_required).toBe(true);
  await page.reload();
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Facturas", exact: true }).click();
  await page.getByLabel("Mes inicial", { exact: true }).fill("2026-10");
  await page.getByLabel("Mes final", { exact: true }).fill("2026-11");
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  const invoiceRow = page.locator(".finance-table tbody tr").filter({ hasText: "TEST-FX-5600" }).first();
  await expect(invoiceRow).toContainText("Falta tipo de cambio");
  await invoiceRow.getByRole("button", { name: "Detalle", exact: true }).click();
  const detail = page.locator(".invoice-detail");
  await detail.getByLabel("Tipo de cambio (MXN por USD)", { exact: true }).fill("20");
  await detail.getByLabel("Fecha del tipo de cambio", { exact: true }).fill("2026-10-27");
  await detail.getByRole("button", { name: "Aplicar a provisiones", exact: true }).click();
  await expect(invoiceRow).toContainText("Aplicada");
  await expect(detail).toContainText("5,600.00 MXN descontaron 280.00 USD");
  await detail.locator(".reference-link").first().click();
  await page.getByRole("dialog").getByRole("button", {name:"Provisiones y facturas",exact:true}).click();
  await expect(page.getByRole("dialog")).toContainText("400.00 USD");
  await expect(page.getByRole("dialog")).toContainText("Descontado: 280.00 USD");
  await page.getByRole("button", { name: "Cerrar movimientos", exact: true }).click();
  await page.getByRole("button", { name: "Agregar factura", exact: true }).click();
  await page.getByLabel("Folio de factura", { exact: true }).fill("TEST-FX-8000");
  await page.getByLabel("Proveedor de factura", { exact: true }).selectOption(supplier);
  await page.getByLabel("Empresa de factura", { exact: true }).selectOption("MXG");
  await page.getByLabel("Moneda de factura", { exact: true }).selectOption("MXN");
  await page.getByLabel("Fecha de factura", { exact: true }).fill("2026-10-27");
  await page.getByLabel("Periodo de registro", { exact: true }).fill("2026-10");
  await page.getByLabel("Tipo de cambio (MXN por USD)", { exact: true }).fill("20");
  await page.getByLabel("Fecha del tipo de cambio", { exact: true }).fill("2026-10-27");
  await page.getByLabel("Referencia 1", { exact: true }).fill(shipment.reference_raw);
  await page.getByLabel("Neto 1", { exact: true }).fill("8000");
  await page.getByRole("button", { name: "Guardar factura", exact: true }).click();
  await expect(page.getByLabel("Mes final", { exact: true })).toHaveValue("2026-11");
  const last = page.locator(".finance-table tbody tr").filter({ hasText: "TEST-FX-8000" }).first();
  await expect(last).toContainText("Aplicada");
  const balances = async () => (await (await page.request.get("/api/v1/finance/balances?month=2026-10-01")).json()).items.find((b: any) => b.shipment_id === shipment.id);
  expect(Number((await balances()).closing_amount)).toBe(0);
  await last.getByRole("button", { name: "Detalle", exact: true }).click();
  await detail.getByRole("button", { name: "Cancelar factura", exact: true }).click();
  await page.getByLabel("Mes de reversión", { exact: true }).fill("2026-10");
  await page.getByLabel("Motivo de cancelación", { exact: true }).fill("Reversión sintética de prueba");
  await page.getByRole("button", { name: "Confirmar cancelación", exact: true }).click();
  await expect(last).toContainText("Cancelada");
  expect(Number((await balances()).closing_amount)).toBe(400);
  await page.screenshot({ path: "test-results/local/cross-currency-reconciliation.png", fullPage: true });
});

test("metrics opens invoices with editable filters, preserves line totals and restores the breakdown", async ({ page }) => {
  const ref = "TEST-METRICS-REFERENCE-M01";
  const otherRef = "TEST-METRICS-REFERENCE-M23";
  for (const [reference, unit, operation] of [[ref, "M01", "LI"], [otherRef, "M23", "AI"]]) {
    const response = await page.request.post("/api/v1/shipments", { data: {
      company_code: "MXG", process_code: "RM", operation_code: operation, reference_year: 2025,
      business_unit: unit, reference_raw: reference,
    } });
    expect(response.status()).toBe(201);
  }
  const register = async (number: string, month: string, lines: [string, string][], currency = "USD") => {
    const response = await page.request.post("/api/v1/finance/invoices", { data: {
      supplier_id: "f0000000-0000-0000-0000-000000000003", company_code: "MXG", currency,
      invoice_number: number, issue_date: month + "-14", accounting_period: month + "-01",
      lines: lines.map(([reference, net_amount]) => ({ reference, charge_code: "FREIGHT", net_amount })),
    } });
    expect(response.status()).toBe(201);
  };
  await register("METRICS-SPLIT", "2025-04", [[ref, "125"], [otherRef, "900"]]);
  await register("METRICS-HIGH", "2025-05", [[ref, "600"]]);
  await register("METRICS-PESOS", "2025-05", [[ref, "20000"]], "MXN");

  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Métricas", exact: true }).click();
  await expect(page.locator(".analytics-context")).toBeVisible();
  for (const [field, month] of [["Mes inicial", "Abril"], ["Mes final", "Mayo"]]) {
    await page.getByRole("button", { name: new RegExp(`^${field} `) }).click();
    const picker = page.getByRole("dialog", { name: field, exact: true });
    await picker.getByLabel("Año").fill("2025");
    await picker.getByRole("combobox", { name: "Mes" }).selectOption({ label: month });
    await picker.getByRole("button", { name: "Aceptar" }).click();
  }
  await page.getByRole("combobox", { name: "Empresa", exact: true }).selectOption("MXG");
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  const breakdown = page.getByRole("region", { name: "Tabla de desglose" });
  const firstCategory = breakdown.locator("tbody tr").first();
  await expect(firstCategory).toContainText("M23");
  await breakdown.getByRole("button", { name: "Ordenar por Facturado (USD)", exact: true }).click();
  await expect(firstCategory).toContainText("M01");
  await firstCategory.getByRole("button", { name: "Ver facturas de M01", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Facturas", exact: true })).toBeVisible();
  const filters = page.getByRole("form", { name: "Filtros de facturas" });
  const active = filters.getByRole("group", { name: "Filtros activos" });
  await expect(filters.getByLabel("Mes inicial", { exact: true })).toHaveValue("2025-04");
  await expect(filters.getByLabel("Mes final", { exact: true })).toHaveValue("2025-05");
  await expect(filters.getByRole("combobox", { name: "Moneda", exact: true })).toHaveValue("USD");
  await expect(active).toContainText("BU M01");
  await expect(active).toContainText("Empresa MXG");

  const invoices = page.locator(".finance-table tbody tr");
  await expect(invoices).toHaveCount(2);
  await expect(invoices.first()).toContainText("METRICS-HIGH");
  await expect(invoices.last()).toContainText("125.00");
  await expect(invoices.last().getByRole("button", { name: otherRef, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Ordenar por Importe de la selección", exact: true }).click();
  await expect(invoices.first()).toContainText("METRICS-SPLIT");
  await invoices.first().getByRole("button", { name: "Detalle", exact: true }).click();
  await expect(page.locator(".invoice-detail")).toContainText("1,025.00 USD");
  await expect(page.locator(".invoice-detail")).toContainText(otherRef);
  await page.getByRole("button", { name: "Ordenar por Importe de la selección", exact: true }).click();
  await expect(invoices.first()).toContainText("METRICS-HIGH");

  const search = filters.getByRole("searchbox", { name: "Buscar facturas" });
  await search.fill("HIGH");
  await filters.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(invoices).toHaveCount(1);
  await expect(invoices.first()).toContainText("METRICS-HIGH");
  await search.fill("");
  await filters.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(invoices).toHaveCount(2);

  const headerFilter = page.getByRole("button", { name: "Filtrar Referencia", exact: true });
  await expect(headerFilter).toHaveAttribute("aria-description", "Filtro activo");
  await headerFilter.click();
  const menu = page.getByRole("dialog", { name: "Filtrar Referencia", exact: true });
  await expect(menu.getByRole("combobox", { name: "Filtrar por" })).toHaveValue("business_unit");
  await expect(menu.getByRole("checkbox", { name: "M01", exact: true })).toBeChecked();
  await menu.getByRole("checkbox", { name: "M01", exact: true }).uncheck();
  await menu.getByRole("checkbox", { name: "M23", exact: true }).check();
  await menu.getByRole("button", { name: "Aceptar", exact: true }).click();
  await expect(active).toContainText("BU M23");
  await expect(invoices).toHaveCount(1);
  await expect(invoices.first()).toContainText("900.00");

  await page.getByRole("button", { name: "Volver a métricas", exact: true }).click();
  await expect(page.getByRole("button", { name: "Mes inicial Abril 2025" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mes final Mayo 2025" })).toBeVisible();
  await expect(firstCategory).toContainText("M01");
  await page.getByRole("button", { name: "Por operación", exact: true }).click();
  await breakdown.getByRole("button", { name: /Ver facturas de .*Terrestre/ }).click();
  await expect(active).toContainText(/Tipo de operación.*LI/);
  await expect(invoices).toHaveCount(2);
  await page.getByRole("button", { name: "Volver a métricas", exact: true }).click();

  await page.getByRole("button", { name: "Por referencia", exact: true }).click();
  const referenceSearch = page.getByRole("searchbox", { name: "Referencia", exact: true });
  await referenceSearch.fill("reference-m23");
  await referenceSearch.press("Enter");
  await expect(firstCategory).toContainText(otherRef);
  await firstCategory.getByRole("button", { name: `Ver facturas de ${otherRef}`, exact: true }).click();
  await expect(invoices).toHaveCount(1);
  await expect(invoices.first()).toContainText("900.00");
  await expect(active).toContainText(`Referencia ${otherRef}`);
  await filters.getByRole("button", { name: "Más filtros" }).click();
  await expect(filters.getByRole("searchbox", { name: "Referencia del master" })).toHaveValue("reference-m23");
  await page.getByRole("button", { name: "Ver listado de facturas", exact: true }).click();
  await expect(filters.getByLabel("Mes inicial", { exact: true })).toHaveValue("2025-04");
  await expect(filters.getByLabel("Mes final", { exact: true })).toHaveValue("2025-05");
  await expect(page.getByRole("button", { name: "Volver a métricas", exact: true })).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Buscar facturas", exact: true }).fill("METRICS");
  await page.getByRole("combobox", { name: "Moneda", exact: true }).selectOption("USD");
  await page.getByRole("combobox", { name: "Estado", exact: true }).selectOption("UNDER_REVIEW");
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(invoices.getByText("METRICS-SPLIT", { exact: true })).toBeVisible();
  await expect(invoices.getByText("METRICS-HIGH", { exact: true })).toBeVisible();
  await expect(invoices).toHaveCount(2);
  await expect(invoices.getByText("Periodo contable 2025-04")).toBeVisible();
  await expect(invoices.getByText("Periodo contable 2025-05")).toBeVisible();
});

test("Excel upload finds a registered column G reference even when October is selected for a September invoice", async ({ page }) => {
  const reference = "TEST-EXCEL-REFERENCE-DETECTION";
  const created = await page.request.post("/api/v1/shipments", { data: {
    company_code: "MXG", process_code: "RM", operation_code: "AI", reference_year: 2026,
    business_unit: "M23", reference_raw: reference,
  } });
  expect(created.status()).toBe(201);
  const shipment = await created.json();
  const content = execFileSync(process.env["LOCAL_TEST_PYTHON"] || "python", ["-c", "import sys; from tests.test_import_detection import reference_in_column_g; sys.stdout.buffer.write(reference_in_column_g(sys.argv[1], 'FREIGHT-WRONG-HELPER', company='MXG'))", reference], { cwd: resolve(__dirname, "../../backend") });
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Facturas", exact: true }).click();
  await page.getByRole("button", { name: "Cargar Excel", exact: true }).click();
  await page.getByLabel("Archivo consolidado (.xlsx)", { exact: true }).setInputFiles({ name: "invoice-detection.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: content });
  await expect(page.getByRole("button", { name: "Coincidencias 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".import-table tbody")).toContainText(reference);
  await expect(page.locator(".import-match")).toHaveText("Master de DENI · MXG");
  await expect(page.locator(".import-panel")).toContainText("septiembre de 2026");

  await page.getByLabel("Buscar referencia, factura o fila en el Excel", { exact: true }).fill(" test-excel- reference-detection ");
  await expect(page.locator(".import-table tbody tr")).toHaveCount(1);
  await expect(page.getByLabel("Mes del consolidado")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Consolidar 1 factura", exact: true })).toBeEnabled();
  await page.screenshot({ path: "test-results/local/import-found-reference.png", fullPage: true });
  await page.getByRole("button", { name: "Consolidar 1 factura", exact: true }).click();
  await expect(page.locator(".import-panel .success")).toContainText("1 factura consolidada");
  const invoices = await (await page.request.get("/api/v1/finance/invoices?q=COLUMN-G-TEST&month=2026-09-01")).json();
  expect(invoices.items).toHaveLength(1);
  expect(invoices.items[0].accounting_period).toBe("2026-09-01");
  expect(invoices.items[0].lines[0].shipment_id).toBe(shipment.id);
  await page.getByRole("button", { name: "Volver a facturas", exact: true }).click();
  await expect(page.getByLabel("Mes inicial", { exact: true })).toHaveValue("2026-09");
  await expect(page.getByLabel("Mes final", { exact: true })).toHaveValue("2026-09");
  await expect(page.locator(".finance-table")).toContainText("COLUMN-G-TEST");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Provisiones", exact: true }).click();
  await page.getByRole("button", { name: "Nueva provisión", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Proveedor", exact: true }).locator("option").filter({ hasText: "Example Test Carrier" })).toHaveCount(1);
});

test("reference family creates a numbered movement and captures its provision and invoice without retyping the reference", async ({ page }) => {
  const rootRef="RM1-0099VI26-M23-MAT";
  const rootResponse=await page.request.post("/api/v1/shipments",{data:{owner_id:"f0000000-0000-0000-0000-000000000012",reference_raw:rootRef,company_code:"MXG",process_code:"RM",operation_code:"VI",reference_year:2026,business_unit:"M23",department_code:"MAT"}});
  expect(rootResponse.status()).toBe(201);
  const root=await rootResponse.json();
  await page.goto("/");
  await expect(page.getByRole("heading",{name:"Masters",exact:true})).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByLabel("Buscar referencia en todos los masters").fill(rootRef);
  await expect(page.getByRole("dialog",{name:"Buscar referencia",exact:true}).getByRole("option")).toHaveCount(1);
  await page.getByLabel("Buscar referencia en todos los masters").press("Enter");
  let dialog=page.getByRole("dialog",{name:rootRef,exact:true});
  await dialog.getByRole("button",{name:"Añadir movimiento",exact:true}).click();
  await dialog.getByLabel("Responsable del movimiento",{exact:true}).selectOption("f0000000-0000-0000-0000-000000000002");
  await dialog.getByLabel("Transportista o agente",{exact:true}).fill("Transportista de prueba");
  await dialog.getByLabel("Descripción del movimiento",{exact:true}).fill("Movimiento de transporte de prueba ligado a MAG");
  await dialog.getByRole("button",{name:"Crear movimiento",exact:true}).click();
  await expect(dialog.locator(".reference-family")).toContainText(rootRef+".1");
  const member=dialog.locator(".family-member").filter({hasText:rootRef+".1"});
  await member.click();
  dialog=page.getByRole("dialog",{name:rootRef+".1",exact:true});
  await dialog.getByRole("button",{name:"Provisiones y facturas",exact:true}).click();
  await dialog.getByRole("button",{name:"Nueva provisión",exact:true}).click();
  await expect(page.getByLabel("Referencia del master",{exact:true})).toHaveValue(rootRef+".1");
  await page.getByLabel("Proveedor",{exact:true}).selectOption("f0000000-0000-0000-0000-000000000003");
  await page.getByLabel("Fecha de provisión",{exact:true}).fill("2026-10-30");
  await page.getByLabel("Importe neto",{exact:true}).fill("300");
  await page.getByRole("button",{name:"Guardar provisión",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Provisiones por referencia",exact:true})).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByLabel("Buscar referencia en todos los masters").fill(rootRef+".1");
  await expect(page.getByRole("dialog",{name:"Buscar referencia",exact:true}).getByRole("option")).toHaveCount(1);
  await page.getByLabel("Buscar referencia en todos los masters").press("Enter");
  dialog=page.getByRole("dialog",{name:rootRef+".1",exact:true});
  await dialog.getByRole("button",{name:"Provisiones y facturas",exact:true}).click();
  await expect(dialog).toContainText("300.00 USD");
  await page.screenshot({path:"test-results/local/reference-family-finance.png",fullPage:true});
  await dialog.getByRole("button",{name:"Agregar factura",exact:true}).click();
  await expect(page.getByLabel("Referencia 1",{exact:true})).toHaveValue(rootRef+".1");
  await page.getByLabel("Folio de factura",{exact:true}).fill("FAMILY-INVOICE-TEST");
  await page.getByLabel("Proveedor de factura",{exact:true}).selectOption("f0000000-0000-0000-0000-000000000003");
  await expect(page.getByLabel("Empresa de factura",{exact:true})).toHaveValue("MXG");
  await page.getByLabel("Fecha de factura", { exact: true }).fill("2026-10-30");
  await page.getByLabel("Periodo de registro", { exact: true }).fill("2026-10");
  await page.getByLabel("Neto 1",{exact:true}).fill("300");
  await page.getByRole("button",{name:"Guardar factura",exact:true}).click();
  const response=await page.request.get("/api/v1/finance/balances?month=2026-10-01");
  const balance=(await response.json()).items.find((b:any)=>b.reference===rootRef+".1");
  expect(balance.status).toBe("CLOSED");
  expect(Number(balance.closing_amount)).toBe(0);
  const family=await (await page.request.get(`/api/v1/shipments/${root.id}/family`)).json();
  expect(family.members).toHaveLength(2);
});

test("inline rows persist with real SEC, inferred fields and generated references in all five masters", async ({page}) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", {name: "Referencias", exact: true}).click();
  for (const [i, name] of ["MAG", "ALEXA", "DENI", "ANDREA", "NAT"].entries()) {
    await chooseOwner(page, {label: name});
    await page.getByRole("button", {name: /Nueva fila/}).click();
    const ref = `FG${i + 1}-0067LE26-M19-MAT`;
    await expect(page.locator('td.active-cell[data-field="reference_raw"]')).toBeFocused();
    await page.keyboard.type(ref);
    await page.keyboard.press("Enter");
    const draft = page.locator(".new-sheet-row.row-pending");
    const analyst = ["Magnolia", "Alexa", "Denisse", "Andrea", "Natalia"][i];
    await expect(draft.locator('[data-field="master.owner"]')).toHaveText(analyst);
    await expect(draft.locator('[data-field="master.sec"]')).toHaveText(/^\d+$/);
    await expect(draft.locator('[data-field="master.io"]')).toHaveText("O");
    await expect(draft.locator('[data-field="business_unit"]')).toHaveText("M19");
    await expect(draft.locator('[data-field="operation_code"]')).toHaveText("LAND EXPO");
    await draft.locator('[data-field="reference_raw"]').click();
    await page.getByRole("button", {name: /Ir a Empresa/}).click();
    await expect(draft.locator('[data-field="company_code"]')).toBeFocused();
    await page.keyboard.press("F2");
    await page.locator(".cell-input").selectOption("MXT");
    await page.keyboard.press("Enter");
    if (name === "DENI") await page.screenshot({path:"test-results/local/inline-deni.png"});
    await page.keyboard.press("Control+s");
    await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
    const row = page.locator("tbody tr").filter({hasText:ref});
    await expect(row.locator('[data-field="master.sec"]')).toHaveText(/^\d+$/);
    await expect(row.locator('[data-field="master.owner"]')).toHaveText(analyst);
    await expect(row.locator('[data-field="operation_code"]')).toHaveText("LAND EXPO");
    await expect(row.locator('[data-field="company_code"]')).toHaveText("MXT");
  }
  await page.getByRole("button", {name: /Nueva fila/}).click();
  const selectedCell = page.locator('td.active-cell[data-field="reference_raw"]');
  await expect(selectedCell).toBeFocused();
  const index = await selectedCell.getAttribute("data-row");
  for (const [field, value] of [["company_code", "MXG"], ["business_unit", "M01"], ["operation_code", "SI"]]) {
    await page.locator(`td[data-row="${index}"][data-field="${field}"]`).dblclick();
    await page.locator(".cell-input").selectOption(value);
    await page.keyboard.press("Enter");
  }
  await page.locator(`td[data-row="${index}"][data-field="ship_date"]`).dblclick();
  await page.locator(".cell-input").fill("15/11/2025");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await page.reload();
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", {name: "Referencias", exact: true}).click();
  await chooseOwner(page, {label: "NAT"});
  await expect(page.locator("tbody")).toContainText("FG5-0067LE26-M19-MAT");
  await expect(page.locator('tbody tr:not(.new-sheet-row) td[data-field="reference_raw"]').last()).toHaveText(/RM5-\d+SI25-M01/);
});

test("the new shipment form suggests the same values as the sheet and respects overrides", async ({page}) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", {name: "Referencias", exact: true}).click();
  await chooseOwner(page, {label: "MAG"});
  await page.getByRole("button", { name: "Nuevo embarque" }).click();
  const dialog = page.getByRole("dialog");
  const field = (label: string) => dialog.getByLabel(label, {exact:true});
  await expect(field("Owner")).toHaveValue("Magnolia");
  await field("Reference").fill("RM1-0042LI26-M19-MAT.2");
  await expect(field("BU")).toHaveValue("M19");
  await expect(field("TYPE").locator("option:checked")).toHaveText("LAND IMPO");
  await expect(field("I/O")).toHaveValue("I");
  await expect(field("MXG MXT")).toHaveValue("");
  await field("BU").selectOption("M20");
  await field("TYPE").selectOption({label:"AIR EXPO"});
  await expect(field("I/O")).toHaveValue("O");
  await field("Reference").fill("RM-A-160-SI26-M46-L");
  await expect(field("BU")).toHaveValue("M20");
  await expect(field("TYPE")).toHaveValue("AE");
  await field("MXG MXT").selectOption("MXT");
  const created = page.waitForResponse(r => r.url().endsWith("/shipments") && r.request().method() === "POST");
  await page.getByRole("button", {name:"Crear embarque", exact:true}).click();
  expect(await (await created).json()).toMatchObject({
    reference_raw:"RM-A-160-SI26-M46-L", master_data:{owner:"Magnolia"},
    company_code:"MXT", business_unit:"M20", operation_code:"AE", direction:"O",
  });
});

test("each real master preloads 20,000 rows and optional fields persist empty", async ({page}) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", {name: "Referencias", exact: true}).click();
  for (const [name, owner] of [["MAG", "Magnolia"], ["ALEXA", "Alexa"], ["DENI", "Denisse"], ["ANDREA", "Andrea"], ["NAT", "Natalia"]]) {
    await chooseOwner(page, {label: name});
    const grid = page.getByRole("grid", {name: "Embarques del master"});
    await expect(grid).toHaveAttribute("aria-rowcount", "20001");
    await grid.locator('td[data-field="master.sec"]').first().click();
    await page.keyboard.press("Control+g");
    await page.getByLabel("Dirección de celda", {exact:true}).fill("B20000");
    await page.getByLabel("Dirección de celda", {exact:true}).press("Enter");
    await expect(grid.locator('td[data-row="19999"][data-field="master.sec"]')).toHaveText(/^\d+$/);
    await expect(grid.locator('td[data-row="19999"][data-field="master.owner"]')).toHaveText(owner);
    expect(await grid.locator("tbody tr[aria-rowindex]").count()).toBeLessThan(60);
  }
  await page.getByRole("button", {name:/Nueva fila/}).click();
  await page.keyboard.type("PREFILL-OPTIONAL-REAL");
  await page.keyboard.press("Enter");
  const row = page.locator(".new-sheet-row.row-pending");
  for (const key of ["master.sec", "master.owner", "company_code", "business_unit", "operation_code"]) {
    await row.locator(`td[data-field="${key}"]`).click();
    await page.keyboard.press("Delete");
  }
  const post = page.waitForResponse(r => r.url().includes("/shipments?append_to_sheet=true") && r.request().method() === "POST");
  await page.keyboard.press("Control+s");
  const response = await post;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  expect(saved).toMatchObject({reference_raw: "PREFILL-OPTIONAL-REAL", company_code:"", business_unit:null, operation_code:null, master_data:{sec:null,owner:null}});
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await page.reload();
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", {name: "Referencias", exact: true}).click();
  await chooseOwner(page, {label:"NAT"});
  const stored = await page.request.get("/api/v1/shipments/" + saved.id);
  expect(await stored.json()).toMatchObject({id: saved.id, master_data:{sec:null,owner:null}, company_code:"", operation_code:null, business_unit:null});
  const actual = page.locator("tbody tr").filter({hasText:"PREFILL-OPTIONAL-REAL"});
  await expect(actual.locator('[data-field="master.sec"]')).toHaveText("");
  await expect(actual.locator('[data-field="master.owner"]')).toHaveText("");
});

test("row menu inserts, fills, restores, moves and deletes without recreating records", async ({page})=>{
  await page.goto("/");
  const owners=await (await page.request.get("/api/v1/masters/owners")).json();
  const owner=owners.find((o:any)=>o.display_name==="MAG");
  const base={owner_id:owner.id,process_code:"RM",reference_year:2026,company_code:"MXG",operation_code:"SI",business_unit:"M01"};
  const created=[];
  for(const [i,origin] of ["UNO","DOS","TRES"].entries()){
    const res=await page.request.post("/api/v1/shipments",{data:{...base,reference_raw:"ROW-ACTIONS-"+i,origin}});
    expect(res.status()).toBe(201);
    created.push(await res.json());
  }
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, owner.id);
  const grid=page.getByRole("grid",{name:"Embarques del master"});
  const ref=(row:number)=>grid.locator(`td[data-row="${row}"][data-field="reference_raw"]`);
  const number=(row:number)=>grid.locator(`th[data-row-target="${row}"]`);
  const menu=page.getByRole("menu",{name:"Acciones de fila"});
  const initial=await ref(0).locator(".cell-text").textContent();
  await number(0).click({button:"right"});
  await menu.getByRole("menuitem",{name:/Insertar fila arriba/}).click();
  await expect(ref(1)).toContainText(initial!);
  await expect(ref(0)).not.toContainText(initial!);
  await ref(0).click();await page.keyboard.type("ROW-ACTIONS-GAP");await page.keyboard.press("Enter");
  const post=page.waitForResponse(r=>r.url().includes("sheet_position=1")&&r.request().method()==="POST");
  await page.keyboard.press("Control+s");
  expect((await post).status()).toBe(201);
  await expect(ref(0)).toContainText("ROW-ACTIONS-GAP");
  await grid.locator('td[data-row="0"][data-field="master.sec"]').click();await page.keyboard.press("Delete");
  await grid.locator('td[data-row="0"][data-field="master.owner"]').click();await page.keyboard.press("Delete");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await number(0).click({button:"right"});
  await menu.getByRole("menuitem",{name:"Recuperar SEC y Owner"}).click();
  await expect(grid.locator('td[data-row="0"][data-field="master.sec"]')).toHaveText(/^\d+$/);
  await number(0).click({button:"right"});
  await menu.getByRole("menuitem",{name:/Cortar fila/}).click();
  await number(3).click({button:"right"});
  await menu.getByRole("menuitem",{name:/Pegar fila/}).click();
  await expect(ref(2)).toContainText("ROW-ACTIONS-GAP");
  // Drag the selected row from its move grip to above the first row.
  await number(2).click();
  const grip=grid.locator('td[data-row="2"] .sheet-move-handle');
  await expect(grip).toBeVisible();
  const a=await grip.boundingBox(), b=await number(0).boundingBox();
  await page.mouse.move(a!.x+a!.width/2,a!.y+a!.height/2);await page.mouse.down();
  await page.mouse.move(b!.x+b!.width/2,b!.y+b!.height/2,{steps:10});await page.mouse.up();
  await expect(ref(0)).toContainText("ROW-ACTIONS-GAP");
  page.once("dialog",d=>d.accept());
  await number(0).click({button:"right"});
  await menu.getByRole("menuitem",{name:"Eliminar fila"}).click();
  await expect(ref(0)).toContainText(initial!);
  await page.reload();
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, owner.id);
  await expect(ref(0)).toContainText(initial!);
});

test("dragging cell contents inserts and saves a complete range together", async ({page})=>{
  await page.goto("/");
  const owners=await (await page.request.get("/api/v1/masters/owners")).json();
  const owner=owners.find((o:any)=>o.display_name==="NAT");
  const base={owner_id:owner.id,process_code:"RM",reference_year:2026,company_code:"MXG",operation_code:"SI",business_unit:"M01"};
  for(const [i,origin] of ["ORIGEN-1","ORIGEN-2","ORIGEN-3"].entries())
    expect((await page.request.post("/api/v1/shipments",{data:{...base,reference_raw:"CELL-MOVE-"+i,origin}})).status()).toBe(201);
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, owner.id);
  const origin=(r:number)=>page.locator(`td[data-row="${r}"][data-field="origin"]`);
  const first=await origin(0).innerText(),second=await origin(1).innerText();
  await origin(0).click();
  const grip=origin(0).locator(".sheet-move-handle");
  await expect(grip).toBeVisible();
  const a=await grip.boundingBox(),b=await origin(2).boundingBox();
  await page.mouse.move(a!.x+a!.width/2,a!.y+a!.height/2);await page.mouse.down();
  await page.mouse.move(b!.x+b!.width/2,b!.y+b!.height/2,{steps:10});await page.mouse.up();
  await expect(origin(0)).toHaveText(second);
  await expect(origin(1)).toHaveText(first);
  const save=page.waitForResponse(r=>r.url().includes("/masters/shipments/batch-patch")&&r.request().method()==="POST");
  await page.keyboard.press("Control+s");
  expect((await save).status()).toBe(200);
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
});

test("Alt drag transfers a complete compatible row and opens the destination master",async({page})=>{
  await page.goto("/");
  const owners=await (await page.request.get("/api/v1/masters/owners")).json();
  const from=owners.find((o:any)=>o.display_name==="MAG"), to=owners.find((o:any)=>o.display_name==="ALEXA");
  const response=await page.request.post("/api/v1/shipments",{data:{owner_id:from.id,process_code:"RM",reference_year:2026,reference_raw:"ALT-ROW-TRANSFER"}});
  expect(response.status()).toBe(201);
  const original=await response.json();
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, from.id);
  const reference=page.locator('td[data-field="reference_raw"]').filter({hasText:"ALT-ROW-TRANSFER"});
  await expect(reference).toBeVisible();
  const row=await reference.getAttribute("data-row");
  await page.locator(`th[data-row-target="${row}"]`).click();
  const grip=page.locator(`td[data-row="${row}"] .sheet-move-handle`);
  const a=await grip.boundingBox();
  await page.mouse.move(a!.x+a!.width/2,a!.y+a!.height/2);await page.mouse.down();
  await page.keyboard.down("Alt");
  await page.mouse.move(a!.x+30,a!.y+30,{steps:4});
  const destination=page.locator(`[data-transfer-owner="${to.id}"]`);
  await expect(destination).toBeVisible();
  const d=await destination.boundingBox();
  page.once("dialog",modal=>modal.accept());
  const moved=page.waitForResponse(r=>r.url().includes("/row-actions")&&r.request().method()==="POST");
  await page.mouse.move(d!.x+d!.width/2,d!.y+d!.height/2,{steps:10});
  await page.mouse.up();await page.keyboard.up("Alt");
  expect((await moved).status()).toBe(200);
  await expect(selector).toHaveValue(to.id);
  await expect(page.locator('td[data-field="reference_raw"]').filter({hasText:"ALT-ROW-TRANSFER"})).toBeVisible();
  const stored=await (await page.request.get("/api/v1/shipments/"+original.id)).json();
  expect(stored).toMatchObject({id:original.id,owner_id:to.id,reference_raw:original.reference_raw});
});

test("original master colors and personal column formatting persist independently without editing data", async ({page}) => {
  await page.goto("/");
  await page.getByRole("navigation", {name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  const grid = page.getByRole("grid",{name:"Embarques del master"});
  const header = (label: string) => grid.locator("thead th.sort-header").filter({has: page.getByRole("button",{name:"Ordenar por "+label,exact:true})});
  const sec = grid.locator('td[data-field="master.sec"]').first();
  const panel = page.getByRole("group",{name:"Formato de columna",exact:true});
  for (const name of ["MAG","ALEXA","DENI","ANDREA","NAT"]) {
    await chooseOwner(page, {label:name});
    await expect(header("SEC")).toHaveCSS("background-color","rgb(11, 48, 65)");
    await expect(header("SEC")).toHaveCSS("color","rgb(255, 255, 255)");
    await expect(header(layouts[name].fields.find(f => f.source_column === "AB")!.label)).toHaveCSS("background-color","rgb(0, 176, 240)");
  }
  await chooseOwner(page, {label:"ANDREA"});
  const days = layouts.ANDREA.fields.find(f => f.source_column === "AL")!;
  const eta = layouts.ANDREA.fields.find(f => f.source_column === "AN")!;
  await expect(header(days.label)).toHaveCSS("background-color","rgb(216, 110, 204)");
  await expect(header(eta.label)).toHaveCSS("background-color","rgb(255, 255, 0)");
  await header("SEC").click({button:"right"});
  await expect(panel).toBeVisible();
  await panel.getByRole("button",{name:"Fondo: Rosa",exact:true}).click();
  await panel.getByLabel("Color de letra de columna").fill("#123456");
  await expect(header("SEC")).toHaveCSS("background-color","rgb(216, 110, 204)");
  await expect(header("SEC")).toHaveCSS("color","rgb(18, 52, 86)");
  await panel.getByRole("button",{name:"Celdas de columna"}).click();
  await panel.getByRole("button",{name:"Fondo: Verde claro",exact:true}).click();
  await panel.getByLabel("Color de letra de columna").fill("#246824");
  await expect(sec).toHaveCSS("background-color","rgb(211, 237, 194)");
  await expect(sec).toHaveCSS("color","rgb(36, 104, 36)");
  await panel.getByRole("button",{name:"Cerrar formato de columna"}).click();
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  await sec.click();
  await page.keyboard.press("Control+g");
  await page.getByLabel("Dirección de celda",{exact:true}).fill("B20000");
  await page.getByLabel("Dirección de celda",{exact:true}).press("Enter");
  await expect(grid.locator('td[data-row="19999"][data-field="master.sec"]')).toHaveCSS("background-color","rgb(211, 237, 194)");
  await chooseOwner(page, {label:"MAG"});
  await expect(header("SEC")).toHaveCSS("background-color","rgb(11, 48, 65)");
  await page.reload();
  await page.getByRole("navigation", {name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, {label:"ANDREA"});
  await expect(header("SEC")).toHaveCSS("background-color","rgb(216, 110, 204)");
  await expect(header("SEC")).toHaveCSS("color","rgb(18, 52, 86)");
  await expect(sec).toHaveCSS("background-color","rgb(211, 237, 194)");
  await header("SEC").click({button:"right"});
  await panel.getByRole("button",{name:"Restaurar encabezado"}).click();
  await expect(header("SEC")).toHaveCSS("background-color","rgb(11, 48, 65)");
  await panel.getByRole("button",{name:"Celdas de columna"}).click();
  await panel.getByRole("button",{name:"Restaurar celdas"}).click();
  await expect(sec).not.toHaveCSS("background-color","rgb(211, 237, 194)");
  await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
});

test("three header clicks restore the persisted master sheet order without changing records", async ({page}) => {
  await page.goto("/");
  const owners = await (await page.request.get("/api/v1/masters/owners")).json();
  const owner = owners.find((o: any) => o.display_name === "MAG");
  const references = ["SORT-CYCLE-B","SORT-CYCLE-A","SORT-CYCLE-C"];
  for (const reference_raw of references) {
    const response = await page.request.post("/api/v1/shipments", {data:{
      owner_id:owner.id, process_code:"RM", reference_year:2026, company_code:"MXG",
      operation_code:"SI", business_unit:"M01", reference_raw,
    }});
    expect(response.status()).toBe(201);
  }
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, owner.id);
  const grid = page.getByRole("grid",{name:"Embarques del master"});
  const sort = grid.getByRole("button",{name:"Ordenar por Reference",exact:true});
  const cells = grid.locator('tbody tr:not(.new-sheet-row) td[data-field="reference_raw"] .cell-text').filter({hasText:"SORT-CYCLE-"});
  await expect(cells).toHaveCount(3);
  const initial = await cells.allTextContents();
  const mutations: string[] = [];
  page.on("request", r => {
    if (r.url().includes("/api/v1/") && ["POST","PATCH","PUT","DELETE"].includes(r.method())) mutations.push(r.url());
  });
  for (const direction of ["asc","desc",""] as const) {
    const requested = page.waitForRequest(r => {
      const url = new URL(r.url());
      return url.pathname.endsWith("/masters/shipments") &&
        (direction ? url.searchParams.get("sort_by") === "reference_raw" && url.searchParams.get("sort_direction") === direction : !url.searchParams.has("sort_by"));
    });
    await sort.click();
    await requested;
    await expect(cells).toHaveText(direction === "asc" ? [...references].sort() : direction === "desc" ? [...references].sort().reverse() : initial);
    if (direction) await expect(sort.locator("..")).toHaveAttribute("aria-sort", direction === "asc" ? "ascending" : "descending");
    else await expect(sort.locator("..")).not.toHaveAttribute("aria-sort");
    await expect(page.locator(".save-state")).toHaveText("Cambios guardados");
  }
  expect(mutations).toEqual([]);
  await sort.click();
  await expect(sort.locator("..")).toHaveAttribute("aria-sort","ascending");
});

test("enterprise Inicio queues match real SQLite balances and pending invoices",async({page})=>{
  const today = new Date();
  const month = today.getFullYear() + "-" + String(today.getMonth()+1).padStart(2,"0");
  const date = month + "-01";
  const supplier = "f0000000-0000-0000-0000-000000000003";
  const owner = "f0000000-0000-0000-0000-000000000002";
  for (const [i, provision, amount] of [[0,100,100],[1,0,80],[2,200,80]] as const) {
    const reference = "TEST-ENTERPRISE-" + i;
    const response = await page.request.post("/api/v1/shipments",{data:{owner_id:owner,company_code:"MXG",process_code:"RM",operation_code:"SI",reference_year:today.getFullYear(),business_unit:"M23",reference_raw:reference}});
    expect(response.status()).toBe(201);
    const shipment = await response.json();
    if(provision) {
      const p=await page.request.post("/api/v1/finance/provisions",{data:{shipment_id:shipment.id,supplier_id:supplier,charge_code:"FREIGHT",provision_date:date,currency:"USD",amount:provision,extra_charges:0}});
      expect(p.status()).toBe(201);
    }
    const invoice=await page.request.post("/api/v1/finance/invoices",{data:{supplier_id:supplier,company_code:"MXG",currency:"USD",invoice_number:"ENTERPRISE-"+i,issue_date:date,accounting_period:date,lines:[{reference,charge_code:"FREIGHT",net_amount:amount}]}});
    expect(invoice.status()).toBe(201);
  }
  const overview=await (await page.request.get("/api/v1/workspace/overview?month="+date)).json();
  await page.goto("/");
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  await page.getByRole("button",{name:/Facturas por aplicar/}).click();
  await expect(page.locator(".home-queue-banner")).toContainText("Facturas por aplicar");
  await expect(page.locator(".finance-table")).toContainText("ENTERPRISE-1");
  expect(await page.locator(".finance-status").count()).toBeGreaterThan(0);
  expect((await page.locator(".finance-status").allTextContents()).every(s=>s.trim()==="Pendiente")).toBe(true);
  expect(overview.pending_invoices).toBeGreaterThanOrEqual(1);
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Inicio",exact:true}).click();
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  await page.getByRole("button",{name:/Provisiones vivas/}).click();
  await expect(page.locator(".home-queue-banner")).toContainText("Provisiones vivas");
  await expect(page.locator(".finance-table")).toContainText("TEST-ENTERPRISE-2");
  await expect(page.locator(".finance-table")).not.toContainText("TEST-ENTERPRISE-0");
  expect((await page.locator(".finance-status").allTextContents()).every(s=>s.trim().startsWith("Viva"))).toBe(true);
  expect(overview.live_provisions).toBeGreaterThanOrEqual(1);
});

test("delete row from a filtered master and cancel a provision without losing its history", async ({page}) => {
  await page.goto("/");
  const owners = await (await page.request.get("/api/v1/masters/owners")).json();
  const owner = owners.find((o: any) => o.display_name === "MAG");
  const refs = ["DELETE-UI-KEEP", "DELETE-UI-ROW", "DELETE-UI-PROVISION"];
  const created: any[] = [];
  for (const reference_raw of refs) {
    const response = await page.request.post("/api/v1/shipments", {data: {
      owner_id: owner.id, process_code: "RM", reference_year: 2026,
      company_code: "MXG", operation_code: "SI", business_unit: "M01", reference_raw,
    }});
    expect(response.status()).toBe(201);
    created.push(await response.json());
  }
  const nav = page.getByRole("navigation",{name:"Secciones"});
  await nav.getByRole("button",{name:"Referencias",exact:true}).click();
  await chooseOwner(page, owner.id);
  const grid = page.getByRole("grid",{name:"Embarques del master"});
  await page.getByLabel("Buscar referencia en el master").fill(refs[1]);
  await page.getByRole("button",{name:"Buscar",exact:true}).click();
  const cell = grid.locator('td[data-field="reference_raw"]').filter({hasText:refs[1]});
  await expect(cell).toBeVisible();
  await cell.click({button:"right"});
  page.once("dialog", d=>d.accept());
  const deleted = page.waitForResponse(r=>r.url().includes("/row-actions") && r.request().method()==="POST");
  await page.getByRole("menuitem",{name:/Eliminar fila/}).click();
  expect((await deleted).status()).toBe(200);
  await expect(cell).toHaveCount(0);
  expect((await page.request.get("/api/v1/shipments/"+created[1].id)).status()).toBe(404);
  expect((await page.request.get("/api/v1/shipments/"+created[0].id)).status()).toBe(200);

  const suppliers = await (await page.request.get("/api/v1/suppliers")).json();
  const res = await page.request.post("/api/v1/finance/provisions", {data: {
    shipment_id: created[2].id, supplier_id: suppliers.items[0].id, charge_code:"FREIGHT",
    provision_date:"2026-10-25", amount:"300", extra_charges:"0", currency:"USD",
  }});
  expect(res.status()).toBe(201);
  await nav.getByRole("button",{name:"Provisiones",exact:true}).click();
  await page.getByLabel("Mes",{exact:true}).fill("2026-10");
  await page.getByLabel("Buscar provisiones").fill(refs[2]);
  await page.getByRole("button",{name:"Consultar",exact:true}).click();
  const financeRow = page.locator(".finance-table tbody tr").filter({hasText:refs[2]});
  await expect(financeRow).toContainText("Viva");
  await financeRow.getByRole("button",{name:/Eliminar provisión/}).click();
  const form = page.getByRole("region",{name:"Eliminar provisión"});
  await expect(form).toContainText("300.00 USD");
  await form.getByRole("button",{name:"Volver",exact:true}).click();
  await expect(financeRow).toContainText("Viva");
  await financeRow.getByRole("button",{name:/Eliminar provisión/}).click();
  await page.getByLabel("Motivo de cancelación").fill("Duplicada en prueba");
  await page.screenshot({path:"test-results/local/provision-cancel.png"});
  await page.getByRole("button",{name:"Confirmar eliminación",exact:true}).click();
  await expect(financeRow).toHaveCount(0);
  const saved = await (await page.request.get("/api/v1/finance/balances?month=2026-10-01&q="+refs[2])).json();
  expect(saved.total).toBe(0);
  await page.locator('select[formcontrolname="status"]').selectOption("CANCELLED");
  await page.getByRole("button",{name:"Consultar",exact:true}).click();
  await expect(financeRow).toContainText("Cancelada");
  await expect(financeRow).toContainText("Duplicada en prueba");
  await expect(financeRow.getByRole("button",{name:/Eliminar provisión/})).toHaveCount(0);
  const archived = await (await page.request.get("/api/v1/finance/balances?month=2026-10-01&status=CANCELLED&q="+refs[2])).json();
  expect(Number(archived.items[0].closing_amount)).toBe(0);
  expect(Number(archived.items[0].adjustment_amount)).toBe(-300);
});
