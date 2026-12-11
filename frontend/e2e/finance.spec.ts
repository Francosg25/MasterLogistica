import { mkdir, readFile, writeFile } from "node:fs/promises";
import { strToU8, zipSync } from "fflate";
import { test, expect, Page } from "@playwright/test";
import { demoCatalogs } from "../src/app/demo";
import { demoReport, demoInvoices, demoHistory } from "../src/app/finance-demo";

test("simple consolidation uses source months and keeps failed or changed previews from being saved", async ({ page }) => {
  await setup(page);
  let confirmed = false;
  let previewFailure = false;
  let submitted: any;
  await page.route("**/api/v1/finance/import/*", async route => {
    if (route.request().url().endsWith("/confirm")) {
      submitted = route.request().postDataJSON(); confirmed = true;
      return route.fulfill({ status: 201, json: { imported: 1 } });
    }
    if (previewFailure) return route.fulfill({ status: 503, json: { detail: "No se pudo actualizar la vista previa" } });
    return route.fulfill({ json: {
      sheet: "CONSOLIDADO 2026", row_count: 2, invoice_count: 2,
      counts: { READY: confirmed ? 0 : 1, REVIEW: 1, DUPLICATE: confirmed ? 1 : 0, OUTSIDE: 0 },
      companies: ["DEMO"], suppliers: ["TRANSPORTES DEMO"],
      groups: [
        { key: "ready", invoice_number: "EXCEL-001", company: "MXG", supplier_name: "Transportes Demo", source_supplier: "TRANSPORTES DEMO", source_company: "DEMO", status: confirmed ? "DUPLICATE" : "READY", usd_amount: "500", issues: [], source_periods: ["2026-09-01"], rows: [{ row: 2, reference: "RM1-0001LI26-M01-MAT", charge_code: "FREIGHT", usd_amount: "500", reference_match: { status: "MATCHED" } }] },
        { key: "review", invoice_number: "EXCEL-002", company: "MXG", supplier_name: "Transportes Demo", source_supplier: "TRANSPORTES DEMO", source_company: "DEMO", status: "REVIEW", usd_amount: "0", issues: ["Importe cero: revisar reparto"], rows: [{ row: 3, reference: "RM1-0002LI26-M01-MAT", charge_code: "FREIGHT", usd_amount: "0", reference_match: { status: "MATCHED" } }] },
      ],
    } });
  });
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Cargar Excel" }).click();
  await expect(page.locator('.import-steps [aria-current="step"]')).toContainText("Cargar Excel");
  await expect(page.locator('.finance-filters')).toBeHidden();
  await expect(page.getByLabel("Mes del consolidado")).toHaveCount(0);
  await page.getByLabel("Archivo consolidado (.xlsx)").setInputFiles({ name: "consolidado.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from("synthetic upload; parser tested on backend") });
  const save = page.getByRole("button", { name: "Consolidar 1 factura", exact: true });
  await expect(save).toBeEnabled();
  await expect(page.locator('.import-steps [aria-current="step"]')).toContainText("Revisar coincidencias");
  await expect(page.getByText("Ajustar proveedor o empresa", { exact: true })).toHaveCount(0);
  await page.getByText("Tipo de cambio para provisiones en pesos", { exact: true }).click();
  await page.getByLabel("Tipo de cambio del lote (MXN por USD)", { exact: true }).fill("20");
  await page.getByLabel("Fecha del tipo de cambio del lote", { exact: true }).fill("2026-09-27");
  await expect(save).toBeDisabled();
  previewFailure = true;
  await page.getByRole("button", { name: "Actualizar revisión" }).click();
  await expect(page.getByRole("alert")).toContainText("El servicio no está disponible");
  await expect(save).toBeDisabled();
  previewFailure = false;
  await page.getByRole("button", { name: "Actualizar revisión" }).click();
  await expect(save).toBeEnabled();
  await page.getByText("Ajustes de importación", { exact: true }).click();
  await page.getByLabel("Mostrar ajustes de proveedor y empresa", { exact: true }).check();
  const readyRow = page.getByRole("row").filter({ hasText: "EXCEL-001" });
  await readyRow.getByText("Ajustar proveedor o empresa", { exact: true }).click();
  await readyRow.getByLabel("Empresa para DEMO", { exact: true }).selectOption("MXG");
  await expect(save).toBeEnabled();
  await page.getByRole("button", { name: "Por revisar 1", exact: true }).click();
  await expect(page.getByText("Importe cero: revisar reparto")).toBeVisible();
  await save.click();
  await expect(page.locator(".import-panel .success")).toContainText("1 factura consolidada");
  await expect(page.locator('.import-steps [aria-current="step"]')).toContainText("Registrar y aplicar");
  expect(submitted.selected).toEqual(["ready"]);
  expect(submitted.fx.mxn_per_usd).toBe("20");
  expect(submitted.use_source_period).toBe(true);
  expect(submitted.create_suppliers).toBe(true);
  expect(submitted.company_map).toEqual({ DEMO: "MXG" });
  await expect(page.getByRole("button", { name: "Consolidar 0 facturas" })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test("reference detail shows its provisions invoices and audit trail", async ({ page }) => {
  await setup(page);
  await page.route("**/api/v1/finance/references/*/activity", route => route.fulfill({ json: {
    reference: demoReport.balances[0].reference,
    provisions: [{ id: "p1", supplier: "Transportes Demo", concept: "FREIGHT", month: "2026-05-01", currency: "USD", total: "500", balance: "200", status: "PARTIALLY_MATCHED" }],
    invoices: [{ id: "l1", invoice_number: "EXCEL-01", supplier: "Transportes Demo", concept: "FREIGHT", month: "2026-10-01", currency: "USD", amount: "300", applied: "300", status: "APPROVED", amount_basis: "USD_AMOUNT" }],
    history: { items: demoHistory, total: demoHistory.length },
  } }));
  await section(page, "Provisiones");
  await page.locator(".reference-link").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Provisiones y facturas", exact: true }).click();
  await expect(dialog).toContainText("200.00 USD");
  await expect(dialog).toContainText("EXCEL-01");
  await expect(dialog).toContainText("USD AMOUNT completo");
  await page.screenshot({ path: "test-results/reference-activity.png", fullPage: true });
  await dialog.getByRole("button", { name: "Cerrar movimientos" }).click();
  await expect(dialog).toHaveCount(0);
});

test("pending invoices show their reason and batch application requires a current preview", async ({ page }) => {
  await setup(page);
  const sample = demoInvoices[0];
  const line = { ...sample.lines[0], pending_amount: "651.0590" };
  const pending = { ...sample, status: "UNDER_REVIEW", pending_amount: "651.0590", lines: [line] };
  await page.route("**/api/v1/finance/invoices?**", route =>
    route.fulfill({ json: { items: [pending], total: 1, limit: 20, offset: 0 } }),
  );
  const reason = "Saldo insuficiente en las provisiones compatibles.";
  await page.route("**/api/v1/finance/invoices/*/pending-reasons", route =>
    route.fulfill({ json: { [line.id]: reason } }),
  );
  let confirmed = false;
  const requests: Record<string, string>[] = [];
  const preview = {
    preview_token: "a".repeat(64), applicable_invoices: 1,
    totals: { USD: { pending_before: "942.5295", to_apply: "291.4705", pending_after: "651.0590" } },
    rows: [{
      id: pending.id, invoice_number: pending.invoice_number, supplier: pending.supplier_name, currency: "USD",
      lines: [{
        id: line.id, reference: line.reference, concept: line.charge_code, to_apply: "291.4705",
        pending_after: "651.0590", reason,
        provisions: [{ provision_id: "p-1", provision_line_no: 2, provision_month: "2026-11-01", provision_currency: "USD", provision_amount: "291.4705" }],
      }],
    }],
  };
  await page.route("**/api/v1/finance/invoices/reconcile-batch/preview", route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: preview });
  });
  await page.route("**/api/v1/finance/invoices/reconcile-batch", route => {
    expect(route.request().postDataJSON()).toEqual({ ...requests.at(-1), preview_token: preview.preview_token });
    confirmed = true;
    return route.fulfill({ json: preview });
  });
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Detalle", exact: true }).click();
  await expect(page.getByText(reason)).toBeVisible();
  await page.getByRole("button", { name: "Aplicar pendientes en lote", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Aplicar pendientes en lote" });
  await dialog.getByLabel("Mes inicial", { exact: true }).fill("2026-10");
  await dialog.getByLabel("Mes final", { exact: true }).fill("2026-11");
  await dialog.getByRole("combobox", { name: "Proveedor", exact: true }).selectOption("supplier-1");
  await dialog.getByLabel("Referencia", { exact: true }).fill(line.reference!);
  await dialog.getByLabel("Mes de aplicación").fill("2026-12");
  await dialog.getByRole("button", { name: "Ver vista previa" }).click();
  await expect(dialog.getByText("Línea 2 · 2026-11 · 291.4705 USD")).toBeVisible();
  await expect(dialog.getByText(reason)).toBeVisible();
  expect(confirmed).toBe(false);
  expect(requests[0]).toMatchObject({
    from_month: "2026-10-01", to_month: "2026-11-01", period_month: "2026-12-01",
    supplier_id: "supplier-1", reference: line.reference,
  });
  await dialog.getByLabel("Referencia", { exact: true }).fill("");
  await expect(dialog.getByRole("button", { name: "Aplicar 1 factura", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Ver vista previa" }).click();
  await dialog.getByRole("button", { name: "Aplicar 1 factura", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Se aplicó saldo a 1 factura.")).toBeVisible();
  expect(confirmed).toBe(true);
});

test("monthly provision import previews the workbook before registering it", async ({ page }) => {
  await setup(page);
  const path = "**/api/v1/finance/provisions/import";
  const requests: any[] = [];
  await page.route(path + "/preview", route => {
    const data = route.request().postDataJSON();
    requests.push(data);
    const review = data.filename === "por-corregir.xlsx";
    return route.fulfill({ json: {
      sheet: "Provisiones", preview_token: "a".repeat(64), ready: review ? 0 : 1,
      duplicates: 0, review: Number(review), totals: review ? {} : { USD: "1234.0000" },
      rows: [{ row: 2, reference: "RM1-0001LI26-M01-MAT", supplier: "Transportes Demo",
        concept: "FREIGHT", date: "2026-11-03", currency: "USD", amount: "1234.0000",
        line: 1, status: review ? "REVIEW" : "READY", reason: review ? "Proveedor activo no encontrado" : null }],
    } });
  });
  let saved = false;
  await page.route(path + "/confirm", route => {
    expect(route.request().postDataJSON()).toEqual({
      ...requests.at(-1), preview_token: "a".repeat(64),
    });
    saved = true;
    return route.fulfill({ status: 201, json: { imported: 1, pending: 0, period_month: "2026-11-01" } });
  });
  await page.route(path + "/template", route => route.fulfill({
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: Buffer.from("Workbook content is exercised by the API tests."),
  }));
  await section(page, "Provisiones");
  await page.getByRole("button", { name: "Importar provisiones", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Importar provisiones" });
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Descargar plantilla", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("Plantilla_Provisiones.xlsx");
  await dialog.getByLabel("Mes de las provisiones").fill("2026-11");
  const file = dialog.getByLabel("Excel de provisiones");
  const changeFile = (name: string) => file.setInputFiles({
    name, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from("Workbook content is exercised by the API tests."),
  });
  await changeFile("por-corregir.xlsx");
  await dialog.getByRole("button", { name: "Revisar Excel" }).click();
  await expect(dialog.getByText("Proveedor activo no encontrado")).toBeHidden();
  await dialog.getByText("Ver filas y omisiones", { exact: true }).click();
  await expect(dialog.getByText("Proveedor activo no encontrado")).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^Registrar / })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cambiar archivo" }).click();
  await changeFile("noviembre.xlsx");
  await dialog.getByRole("button", { name: "Revisar Excel" }).click();
  await expect(dialog.getByText("1,234.00 USD a registrar")).toBeVisible();
  expect(requests.at(-1)?.period_month).toBe("2026-11-01");
  expect(saved).toBe(false);
  await dialog.getByRole("button", { name: "Registrar 1 provisión" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("1 provisión registrada.", { exact: true })).toBeVisible();
  expect(saved).toBe(true);
});

test("monthly closing workbook keeps the review compact and registers ready rows before pending ones", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 650 });
  await setup(page);
  const path = "**/api/v1/finance/provisions/import";
  const booking = { monthly_date: "2026-07-15", monthly_currency: "USD" };
  const concepts = { "1": "BROKER" };
  let saved = 0;
  await page.route(path + "/preview", route => {
    const data = route.request().postDataJSON();
    const configured = !!data.monthly_date;
    const assigned = !!data.monthly_concepts?.[1];
    if (configured) expect(data).toMatchObject({ ...booking, monthly_concepts: assigned ? concepts : {} });
    const ready = configured ? assigned ? 295 : 41 - saved : 0;
    const pending = 336 - saved - ready;
    return route.fulfill({ json: {
      sheet: "PROVISION JULIO 2026", preview_token: "b".repeat(64),
      ready, review: pending, duplicates: saved,
      totals: ready ? { USD: assigned ? "12500.50" : "88533.3332" } : {},
      rows: Array.from({ length: 336 }, (_, index) => {
        const status = index < saved ? "DUPLICATE" : index < saved + ready ? "READY" : "REVIEW";
        return { row: 2 + index, reference: `RM-M-${500 + index}-SI26-M19`, supplier: "Agencia de prueba", status,
          concept: index < 41 ? "STORAGE" : assigned ? "BROKER" : "", date: data.monthly_date ?? "",
          currency: data.monthly_currency ?? "", amount: "150.5000", line: status === "REVIEW" ? "" : 1,
          reason: status === "REVIEW" ? "Selecciona el concepto de este proveedor y cuenta" : "" };
      }),
      monthly: { column: "Provision Jul-2026", carried: 118, excluded: 279, identified: 41, repeated: 1,
        groups: [{ id: 1, supplier: "Agencia de prueba", account: "67115005", count: 295 }] },
    } });
  });
  await page.route(path + "/confirm", route => {
    const data = route.request().postDataJSON();
    const imported = saved ? 295 : 41;
    expect(data).toMatchObject({ ...booking, preview_token: "b".repeat(64), monthly_concepts: saved ? concepts : {} });
    expect(data.ready_only).toBe(saved ? undefined : true);
    saved += imported;
    return route.fulfill({ status: 201, json: { imported, pending: 336 - saved, period_month: "2026-07-01" } });
  });
  await section(page, "Provisiones");
  await page.getByRole("button", { name: "Importar provisiones", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Importar provisiones" });
  await dialog.getByLabel("Mes de las provisiones").fill("2026-07");
  await dialog.getByLabel("Excel de provisiones").setInputFiles({
    name: "PROVISION JULIO 2026.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from("Monthly worksheet validated by the API tests."),
  });
  await dialog.getByRole("button", { name: "Revisar Excel" }).click();
  await expect(dialog.getByLabel("Excel de provisiones")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Ver provisiones" })).toBeDisabled();
  await dialog.getByLabel("Fecha de registro").fill(booking.monthly_date);
  await dialog.getByLabel("Moneda del Excel").selectOption("USD");
  await dialog.getByRole("button", { name: "Ver provisiones" }).click();
  await expect(dialog.getByText("295 pendientes en el Excel.")).toBeVisible();
  await expect(dialog.getByText("88,533.3332 USD a registrar")).toBeVisible();
  await expect(dialog.getByLabel("Fecha de registro")).toHaveCount(0);
  await expect(dialog.getByText("1 fila repetida en el Excel")).toBeHidden();
  const register = dialog.getByRole("button", { name: "Registrar 41 provisiones", exact: true });
  await expect(register).toBeEnabled();
  await expect(register).toBeInViewport();
  await dialog.getByText("Ver filas y omisiones", { exact: true }).click();
  await dialog.getByText("1 fila repetida en el Excel").scrollIntoViewIfNeeded();
  await expect(dialog.getByText("1 fila repetida en el Excel")).toBeVisible();
  await expect(register).toBeInViewport();
  await register.click();
  await expect(dialog.getByText("41 provisiones registradas.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("295 pendientes en el Excel.")).toBeVisible();
  await expect(register).toHaveCount(0);
  await dialog.getByText("Asignar conceptos", { exact: true }).click();
  await dialog.getByLabel("Concepto para Agencia de prueba 67115005").selectOption("BROKER");
  await dialog.getByRole("button", { name: "Actualizar revisión" }).click();
  await expect(dialog.getByText("12,500.50 USD a registrar")).toBeVisible();
  await dialog.getByRole("button", { name: "Registrar 295 provisiones" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("295 provisiones registradas.", { exact: true })).toBeVisible();
});

async function setup(page: Page, role = "FINANCE") {
  const writes: { path: string; body: any }[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname.replace("/api/v1", "");
    const json = (data: unknown, status = 200) =>
      route.fulfill({ json: data, status });
    if (path === "/auth/me")
      return json({
        id: "owner-1",
        display_name: "Finanzas",
        email: "f@example.com",
        role,
        analyst_code: null,
      });
    if (path === "/references/catalogs") return json(demoCatalogs);
    if (["/masters/owners", "/finance/owners"].includes(path))
      return json([
        { id: "owner-1", display_name: "Responsable 1", analyst_code: 1 },
      ]);
    if (path === "/suppliers")
      return json({
        items: [
          {
            id: "supplier-1",
            legal_name: "Transportes Demo",
            code: "DEMO",
            is_active: true,
          },
        ],
        total: 1,
        limit: 100,
        offset: 0,
      });
    if (req.method() === "POST") {
      writes.push({ path, body: req.postDataJSON() });
      return json(
        path === "/finance/invoices"
          ? demoInvoices[0]
          : { id: "new", row_version: 1 },
        201,
      );
    }
    if (path === "/finance/references")
      return json([
        {
          id: "shipment-1",
          reference: demoReport.balances[0].reference,
          company_code: "MXG",
        },
      ]);
    if (path === "/finance/balances")
      return json({
        items: demoReport.balances,
        total: 4,
        limit: 20,
        offset: 0,
        totals: demoReport.totals,
      });
    if (path === "/finance/invoices")
      return json({ items: demoInvoices, total: 2, limit: 20, offset: 0 });
    if (path === "/finance/history")
      return json({ items: demoHistory, total: 2, limit: 20, offset: 0 });
    if (path === "/finance/report") return json(demoReport);
    if (path === "/finance/report.csv")
      return route.fulfill({
        contentType: "text/csv",
        body: "Tipo,Referencia,Factura\r\nMATCH,RM1,DEMO-001",
      });
    return json({ detail: "unexpected " + path }, 404);
  });
  await page.goto("/");
  await expect(
    page.getByRole("navigation", { name: "Secciones" }),
  ).toBeVisible();
  return writes;
}
async function section(page: Page, name: string) {
  const menu=page.getByRole("button",{name:"Abrir navegación",exact:true});
  if(await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Secciones" })
    .getByRole("button", { name, exact: true })
    .click();
}
for (const { name, routeName, key, column, sample } of [
  { name: "Facturas", routeName: "invoices", key: "net_amount", column: "Importe", sample: demoInvoices[0] },
  { name: "Provisiones", routeName: "balances", key: "closing_amount", column: "Saldo pendiente", sample: demoReport.balances[0] },
]) {
  test(`${name} amount header orders all matching rows and reverses with the keyboard`, async ({ page }) => {
    await setup(page);
    const queries: URLSearchParams[] = [];
    const fixtures = Array.from({ length: 25 }, (_, i) => ({
      ...sample, id: `SORT-${i}`, invoice_number: `DEMO-${i}`, reference: `DEMO-${i}`,
      currency: i === 24 ? "MXN" : "USD",
      [key]: String(i === 23 ? 4500.38 : i === 24 ? 9000.99 : i + 1),
    }));
    await page.route(`**/api/v1/finance/${routeName}?**`, route => {
      const params = new URL(route.request().url()).searchParams;
      queries.push(params);
      const rows = fixtures.filter(row => !params.get("currency") || row.currency === params.get("currency"));
      if (params.get("sort_by") === key) rows.sort((a, b) => {
        const scale = params.get("sort_direction") === "desc" ? -1 : 1;
        return scale * (Number(a[key as keyof typeof a]) - Number(b[key as keyof typeof b]));
      });
      const offset = Number(params.get("offset")), limit = Number(params.get("limit"));
      return route.fulfill({ json: { items: rows.slice(offset, offset + limit), offset, limit, total: rows.length } });
    });
    await section(page, name);
    const period = name === "Facturas"
      ? { from_month: "2026-09-01", to_month: "2026-11-01" }
      : { month: "2026-10-01" };
    if (name === "Facturas") {
      await page.getByLabel("Mes inicial", { exact: true }).fill("2026-09");
      await page.getByLabel("Mes final", { exact: true }).fill("2026-11");
    } else {
      await page.getByLabel("Mes", { exact: true }).fill("2026-10");
    }
    await page.getByRole("combobox", { name: "Moneda", exact: true }).selectOption("USD");
    await page.getByRole("searchbox", { name: `Buscar ${name.toLowerCase()}`, exact: true }).fill("DEMO");
    await page.getByRole("button", { name: "Más filtros", exact: true }).click();
    await page.getByLabel("Filtrar por proveedor", { exact: true }).selectOption("supplier-1");
    await page.getByLabel("Filtrar por empresa", { exact: true }).selectOption("MXG");
    await page.getByLabel("Filtrar por concepto", { exact: true }).selectOption("FREIGHT");
    await page.getByRole("button", { name: "Consultar", exact: true }).click();
    await expect(page.locator(".finance-pagination")).toContainText("1–20 de 24");
    const resize = page.getByRole("button", {
      name: name === "Facturas" ? "Ajustar ancho de Factura / proveedor" : "Ajustar ancho de Referencia / responsable",
      exact: true,
    });
    const header = resize.locator("xpath=ancestor::th");
    const originalWidth = (await header.boundingBox())!.width;
    const handle = (await resize.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 75, handle.y + handle.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await header.boundingBox())!.width).toBeGreaterThan(originalWidth + 60);
    await page.getByRole("button", { name: "Siguiente", exact: true }).click();
    await expect(page.locator(".finance-pagination")).toContainText("21–24 de 24");
    expect(Object.fromEntries(queries.at(-1)!)).toMatchObject({
      ...period, offset: "20", supplier_id: "supplier-1", company_code: "MXG", charge_code: "FREIGHT",
    });
    expect((await header.boundingBox())!.width).toBeGreaterThan(originalWidth + 60);

    const sort = page.getByRole("button", { name: `Ordenar por ${column}`, exact: true });
    await sort.press("Enter");
    await expect(sort.locator("..")).toHaveAttribute("aria-sort", "descending");
    await expect(page.locator(".finance-table tbody tr").first()).toContainText("4,500.38");
    await expect(page.locator(".finance-pagination")).toContainText("1–20 de 24");
    expect(Object.fromEntries(queries.at(-1)!)).toMatchObject({
      ...period, sort_by: key, sort_direction: "desc", offset: "0", q: "DEMO", currency: "USD",
    });
    await expect(sort).toBeFocused();
    await page.keyboard.press("Space");
    await expect(sort.locator("..")).toHaveAttribute("aria-sort", "ascending");
    await expect(page.locator(".finance-table tbody tr").first()).toContainText("DEMO-0");
    expect(queries.at(-1)!.get("sort_direction")).toBe("asc");
    await page.getByRole("button", { name: "Limpiar filtros", exact: true }).click();
    await expect.poll(() => queries.at(-1)!.has("supplier_id")).toBe(false);
    expect(Object.fromEntries(queries.at(-1)!)).toMatchObject(period);
    expect([...queries.at(-1)!.keys()]).not.toContain("q");
  });
}

test("finance column menus filter both lists and let users recover from an empty result", async ({ page }) => {
  await setup(page);
  for (const { sectionName, route, heading, sample } of [
    { sectionName: "Facturas", route: "invoices", heading: "Factura / proveedor", sample: demoInvoices[0] },
    { sectionName: "Provisiones", route: "balances", heading: "Proveedor / concepto", sample: demoReport.balances[0] },
  ]) {
    const supplier = "Proveedor de otra página";
    const requests: { filters: Record<string, string[]>; values_for?: string }[] = [];
    await page.route(`**/api/v1/finance/${route}/query?**`, async request => {
      const body = request.request().postDataJSON();
      requests.push(body);
      const search = new URL(request.request().url()).searchParams.get("q");
      if (body.values_for) {
        return request.fulfill({ json: { values: [sample.supplier_name, supplier].map(value => ({ value, display: value })) } });
      }
      return request.fulfill({ json: {
        items: search ? [] : [{ ...sample, supplier_name: supplier }], total: search ? 0 : 1, limit: 20, offset: 0,
      } });
    });
    await section(page, sectionName);
    const search = page.getByRole("searchbox", { name: `Buscar ${sectionName.toLowerCase()}` });
    if (await search.inputValue()) {
      await search.fill("");
      await page.getByRole("button", { name: "Consultar" }).click();
    }
    const filter = page.getByRole("button", { name: `Filtrar ${heading}`, exact: true });
    await filter.click();
    const menu = page.getByRole("dialog", { name: `Filtrar ${heading}` });
    await menu.getByRole("combobox", { name: "Filtrar por" }).selectOption("supplier_name");
    await menu.getByRole("searchbox").fill("otra página");
    await expect(menu.getByRole("checkbox", { name: supplier })).toBeChecked();
    await menu.getByRole("button", { name: "Aceptar" }).click();
    await expect(page.locator(".finance-table tbody tr")).toHaveCount(1);
    await expect(page.locator(".finance-table tbody")).toContainText(supplier);
    expect(requests.at(-1)?.filters).toEqual({ supplier_name: [supplier] });
    await expect(filter).toHaveClass(/active-filter/);

    await search.fill("sin coincidencia");
    await page.getByRole("button", { name: "Consultar" }).click();
    await expect(page.getByText("No hay movimientos con los filtros seleccionados.")).toBeVisible();
    await expect(filter).toBeVisible();
    await page.getByRole("button", { name: "Quitar filtros de columna" }).click();
    await expect(filter).toBeVisible();
    await expect(filter).not.toHaveClass(/active-filter/);
  }
});

test("supplier payments complete the monthly close and can be recorded from the report", async ({ page }) => {
  await setup(page);
  let confirmed = false;
  let recorded = false;
  await page.route("**/api/v1/finance/payments/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith("/history")) return route.fulfill({ json: [] });
    if (url.pathname.endsWith("/invoices/f1")) {
      expect(req.postDataJSON()).toMatchObject({paid_amount: "25.0001", evidence: "Reporte AP", expected_version: null});
      confirmed = true;
      return route.fulfill({json: {changed: true}});
    }
    if (url.pathname.endsWith("/close/record")) {
      expect(req.postDataJSON()).toEqual({fingerprint: "con-pago", revision: 0});
      recorded = true;
      return route.fulfill({json: {revision: 1}});
    }
    expect(url.searchParams.get("currency")).toBe("USD");
    const month = url.searchParams.get("month")!;
    return route.fulfill({json: {
      month, prior_month: "2026-09-01", currency: "USD", company: "MXG",
      counts: {PAID: 0, PARTIAL: +confirmed, UNPAID: 0, UNVERIFIED: +!confirmed},
      billed: "100.0001", verified_paid: confirmed ? "25.0001" : "0", outstanding: confirmed ? "75" : "0",
      unverified: confirmed ? "0" : "100.0001", prior_provision: "30", provision: "80",
      confirmed_subtotal: confirmed ? "125" : "50", result: confirmed ? "125" : null,
      fingerprint: confirmed ? "con-pago" : "sin-confirmar", total: 1,
      recorded: recorded ? {revision: 1, result: "125", fingerprint: "con-pago", recorded_at: "2026-11-01", recorded_by: "Finanzas"} : null,
      items: [{id: "f1", folio: "F-0032", supplier: "Proveedor de prueba", period: month, amount: "100.0001",
        paid_amount: confirmed ? "25.0001" : null, outstanding: confirmed ? "75" : null,
        status: confirmed ? "PARTIAL" : "UNVERIFIED", as_of: confirmed ? "2026-10-20" : null, evidence: null, row_version: confirmed ? 1 : null}],
    }});
  });
  await section(page, "Provisiones");
  await page.getByRole("button", { name: "Ver reporte de este mes", exact: true }).click();
  await page.getByRole("button", { name: "Pagos y cierre", exact: true }).click();
  const panel = page.getByRole("region", { name: "Pagos y cierre mensual" });
  await expect(page.locator(".balance-strip")).toHaveCount(0);
  await expect(panel.getByRole("table")).toHaveCount(0);
  await expect(panel.getByText("Gasto facturado pendiente", {exact: true})).toBeHidden();
  await panel.getByText("Ver cálculo del cierre", {exact: true}).click();
  await expect(panel.getByText("Gasto facturado pendiente", {exact: true})).toBeVisible();
  await panel.getByRole("button", {name:"1 factura sin confirmar"}).click();
  await expect(panel.getByLabel("Estado del pago")).toHaveValue("UNVERIFIED");
  await expect(panel.locator("tbody").getByText("Sin confirmar", {exact: true})).toBeVisible();
  await expect(panel.getByRole("button", {name: "Registrar cierre del mes"})).toHaveCount(0);
  await panel.getByRole("button", {name: "Confirmar pago", exact: true}).click();
  await expect(panel.getByRole("dialog", {name:"Confirmar pago · F-0032"})).toBeVisible();
  await panel.getByLabel("Pagado acumulado (USD)", {exact: true}).fill("25.0001");
  await panel.getByLabel("Comprobante o reporte de Cuentas por Pagar").fill("Reporte AP");
  await panel.getByRole("button", {name: "Guardar confirmación"}).click();
  await expect(panel.getByText("125.00 USD", {exact: true})).toBeVisible();
  await panel.getByRole("button", {name: "Registrar cierre del mes"}).click();
  await expect(panel.getByText("Registrado", {exact: true})).toBeVisible();
  await expect(panel.getByRole("dialog")).toHaveCount(0);
});

test("review a paid week ZIP with nested documents and select which invoices to settle", async ({ page }, testInfo) => {
  await setup(page);
  const rows = [
    {id:"first", folio:"A-101", supplier:"Proveedor", amount:"100.22", paths:["Semana/MXG/Proveedor/A-101.xml"], already:false},
    {id:"other", folio:"A-102", supplier:"Proveedor", amount:"50.00", paths:["Semana/MXG/Proveedor/A-102.pdf"], already:false},
  ];
  await page.route("**/api/v1/finance/payments/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith("/weeks/preview")) {
      const body = req.postDataJSON();
      expect(body.as_of).toBe("2026-10-04");
      expect(body.files).toHaveLength(2);
      expect(body.files.find((f: any) => f.path.endsWith("A-102.pdf")).content).toBeUndefined();
      expect(body.files.some((f: any) => f.path.endsWith("docs.zip/A-101.xml") && f.content)).toBe(true);
      return route.fulfill({json:{rows, review:[{path:"anexo.pdf", reason:"Folio sin coincidencia"}], folders:["Proveedor"], fingerprint:"semana-v1"}});
    }
    if (url.pathname.endsWith("/weeks/confirm")) {
      expect(req.postDataJSON().selected).toEqual(["first"]);
      return route.fulfill({json:{saved:1,unchanged:0}});
    }
    return route.fulfill({json:{
      month:"2026-10-01",company:"MXG",currency:"USD",prior_month:"2026-09-01",
      counts:{UNVERIFIED:2,PAID:0,UNPAID:0,PARTIAL:0}, billed:"150.22",verified_paid:"0",outstanding:"0",unverified:"150.22",
      provision:"0",prior_provision:"0",confirmed_subtotal:"0",result:null,items:[],total:0,fingerprint:"mes",recorded:null,
    }});
  });
  await section(page,"Provisiones");
  await page.getByRole("button",{name:"Ver reporte de este mes",exact:true}).click();
  await page.getByRole("button",{name:"Pagos y cierre",exact:true}).click();
  const launch = page.getByRole("button", {name:"Cargar pagos de la semana"});
  await launch.click();
  const dialog = page.getByRole("dialog", {name:"Pagos de la semana"});
  const folderPath = testInfo.outputPath("Carpeta semanal");
  await mkdir(folderPath + "/MXG/Proveedor", {recursive:true});
  await writeFile(folderPath + "/MXG/Proveedor/A-102.pdf", "ejemplo");
  await dialog.getByLabel("Carpeta de la semana", {exact:true}).setInputFiles(folderPath);
  await expect(dialog.getByText("Carpeta semanal", {exact:true})).toBeVisible();
  await expect(dialog.getByLabel("Archivo ZIP de la semana")).toHaveCount(0);
  await dialog.getByRole("button", {name:"Archivo ZIP",exact:true}).click();
  await expect(dialog.getByText("Carpeta semanal", {exact:true})).toHaveCount(0);
  const archive = zipSync({"Semana/MXG/Proveedor/docs.zip":zipSync({"A-101.xml":strToU8("<invoice/>")}),
    "Semana/MXG/Proveedor/A-102.pdf":strToU8("documento de ejemplo")});
  await page.getByLabel("Archivo ZIP de la semana").setInputFiles({name:"Semana.zip",mimeType:"application/zip",buffer:Buffer.from(archive)});
  await dialog.getByLabel("Fecha de pago o corte").fill("2026-10-04");
  await dialog.getByRole("button",{name:"Revisar semana"}).click();
  await expect(dialog.getByRole("heading", {name:"2 facturas identificadas"})).toBeVisible();
  await expect(dialog.getByText("4 de octubre de 2026", {exact:true})).toBeVisible();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("button",{name:"Registrar 2 pagos"})).toBeVisible();
  await dialog.getByText("Archivos por revisar").click();
  await expect(dialog.getByText("Folio sin coincidencia")).toBeVisible();
  await dialog.getByRole("button", {name:"Ajustar proveedores"}).click();
  await expect(dialog.getByRole("combobox", {name:"Proveedor",exact:true})).toBeVisible();
  await expect(dialog.getByRole("combobox", {name:"Proveedor",exact:true})).toHaveValue("");
  await expect(dialog.getByLabel("Fecha de pago o corte")).toHaveValue("2026-10-04");
  await dialog.getByRole("button",{name:"Revisar semana"}).click();
  await dialog.getByText("Elegir facturas").click();
  await dialog.getByLabel("Buscar en la semana").fill("A-102");
  const all = dialog.getByRole("checkbox", {name:"Seleccionar todas las facturas visibles"});
  await all.uncheck();
  await dialog.getByLabel("Buscar en la semana").fill("");
  await expect(dialog.getByRole("checkbox",{name:/A-101/})).toBeChecked();
  await expect(dialog.getByRole("checkbox",{name:/A-102/})).not.toBeChecked();
  expect(await all.evaluate(el => (el as HTMLInputElement).indeterminate)).toBe(true);
  await page.setViewportSize({ width: 390, height: 667 });
  await expect(dialog.getByRole("button",{name:"Registrar 1 pago"})).toBeInViewport();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const box = await all.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(18);
  expect(box!.height).toBeLessThanOrEqual(18);
  await dialog.getByRole("button",{name:"Registrar 1 pago"}).click();
  await expect(page.getByRole("status").filter({hasText:"1 factura registrada como pagada"})).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(launch).toBeFocused();
});

function paymentOverview(month: string, company: string, currency: string) {
  return {
    month, company, currency, prior_month:"2026-09-01", billed:"100", verified_paid:"0", outstanding:"0",
    unverified:"100", provision:"80", prior_provision:"30", confirmed_subtotal:"50", result:null,
    counts:{UNVERIFIED:1,PAID:0,UNPAID:0,PARTIAL:0}, items:[], total:0, fingerprint:"inicial", recorded:null,
  };
}

test("monthly close keeps Excel and unpaid confirmations inside their own dialogs", async ({page}) => {
  await setup(page);
  let certified = false;
  await page.route("**/api/v1/finance/payments/**", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname.endsWith("/worksheet")) {
      if (req.method() === "GET") return route.fulfill({body:Buffer.from("plantilla")});
      expect(url.searchParams.get("company")).toBe("MXG");
      expect(req.postDataBuffer()?.toString()).toBe("pagos");
      return route.fulfill({json:{saved:1, unchanged:0}});
    }
    if (url.pathname.endsWith("/confirm-unpaid")) {
      expect(req.postDataJSON()).toEqual({all_weeks_reviewed:true, fingerprint:"inicial", evidence:"Semanas 40–44"});
      certified = true;
      return route.fulfill({json:{saved:1}});
    }
    const close = paymentOverview(url.searchParams.get("month")!, "MXG", "USD");
    return route.fulfill({json:certified ? {...close, result:"150", counts:{...close.counts, UNVERIFIED:0, UNPAID:1}} : close});
  });
  await section(page, "Reporte mensual");
  await page.getByRole("button", {name:"Pagos y cierre",exact:true}).click();
  const launch = page.getByRole("button",{name:"Cargar pagos de la semana"});
  await launch.click();
  await page.getByRole("button",{name:"Usar Excel de pagos"}).click();
  const excel = page.getByRole("dialog",{name:"Cargar pagos desde Excel"});
  const downloaded = page.waitForEvent("download");
  await excel.getByRole("button",{name:"Descargar Excel de facturas"}).click();
  expect((await downloaded).suggestedFilename()).toContain("MXG");
  await excel.getByLabel("Archivo de pagos").setInputFiles({name:"pagos.xlsx",mimeType:"application/octet-stream",buffer:Buffer.from("pagos")});
  await excel.getByRole("button",{name:"Registrar pagos del Excel"}).click();
  await expect(excel).toHaveCount(0);
  await expect(page.getByRole("status").filter({hasText:"1 confirmaci"})).toBeVisible();

  await page.getByRole("button",{name:"1 factura sin confirmar"}).click();
  const coverageAction = page.getByRole("button",{name:"Confirmar pendientes sin pagar"});
  await coverageAction.click();
  let coverage = page.getByRole("dialog", {name:"Confirmar pendientes sin pagar"});
  await coverage.getByLabel("Semanas o reporte revisado").fill("Borrador");
  await page.keyboard.press("Escape");
  await expect(coverageAction).toBeFocused();
  await coverageAction.click();
  coverage = page.getByRole("dialog", {name:"Confirmar pendientes sin pagar"});
  await expect(coverage.getByLabel("Semanas o reporte revisado")).toHaveValue("");
  const certify = coverage.getByRole("button",{name:"Confirmar 1 sin pagar al cierre"});
  await expect(certify).toBeDisabled();
  await coverage.getByLabel("Semanas o reporte revisado").fill("Semanas 40–44");
  await coverage.getByRole("checkbox").check();
  await certify.click();
  await expect(coverage).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Registrar cierre del mes"})).toBeEnabled();
});

test("payment report switches accounting month in Spanish and restricts a read-only view", async ({page}) => {
  await setup(page, "MANAGER");
  await page.route("**/api/v1/finance/report?**", route => {
    const month = new URL(route.request().url()).searchParams.get("month");
    return route.fulfill({json:{...demoReport, month}});
  });
  let scope = "";
  await page.route("**/api/v1/finance/payments/close?**", route => {
    const params = new URL(route.request().url()).searchParams;
    const month = params.get("month")!, company = params.get("company")!, currency = params.get("currency")!;
    scope = [month, company, currency].join("/");
    return route.fulfill({json:paymentOverview(month, company, currency)});
  });
  await section(page, "Reporte mensual");
  await page.getByRole("button",{name:"Pagos y cierre",exact:true}).click();
  const panel = page.getByRole("region",{name:"Pagos y cierre mensual"});
  await panel.getByRole("button",{name:/^Mes /}).click();
  const picker = panel.getByRole("dialog",{name:"Mes",exact:true});
  await picker.getByLabel("Año").fill("2027");
  await picker.getByLabel("Mes", {exact:true}).selectOption("03");
  await picker.getByRole("button",{name:"Aceptar"}).click();
  await expect(panel.getByRole("button",{name:"Mes Marzo 2027"})).toBeVisible();
  await panel.getByRole("combobox", {name:"Empresa",exact:true}).selectOption("MXT");
  await panel.getByRole("combobox", {name:"Moneda",exact:true}).selectOption("MXN");
  await expect.poll(() => scope).toBe("2027-03-01/MXT/MXN");
  await expect(panel.getByText("50.00 MXN", {exact:true})).toBeVisible();
  await panel.getByText("Consultar facturas al corte").click();
  await expect(panel.getByRole("table")).toBeVisible();
  await expect(panel.getByRole("button", {name:/Cargar pagos|Registrar cierre|Confirmar pendientes/})).toHaveCount(0);
  await page.getByRole("button",{name:"Estado de provisiones",exact:true}).click();
  await expect(page.locator(".finance-filters").getByLabel("Mes",{exact:true})).toHaveValue("2027-03");
  await expect(page.locator(".report-balances")).toBeVisible();
});

test("carry-forward totals and full report export", async ({ page }) => {
  await setup(page);
  await section(page, "Provisiones");
  await expect(page.locator(".finance-summary").first()).toContainText(
    "700.00",
  );
  await expect(page.locator(".finance-summary").first()).toContainText(
    "8,000.00",
  );
  await expect(page.getByText("2026-05")).toBeVisible();
  await page
    .getByRole("button", { name: "Ver reporte de este mes", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Reporte de conciliación" }),
  ).toContainText("Liquidada");
  await page.getByRole("button", { name: "Facturas aplicadas", exact: true }).click();
  await expect(page.locator(".report-movements")).toContainText("DEMO-001");
  await expect(page.locator(".report-movements")).toContainText("08/10/2026");
  await expect(page.locator(".report-movements")).toContainText("12/10/2026");
  await expect(page.locator(".report-movements")).toContainText("Liquidada");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Descargar CSV para Excel" }).click();
  const stream = await (await download).createReadStream();
  let csv = "";
  for await (const c of stream!) csv += c.toString();
  expect(csv).toContain("DEMO-001");
  await page.screenshot({
    path: "test-results/finance-report.png",
    fullPage: true,
  });
});
test("history identifies actor and cleared fields", async ({ page }) => {
  await setup(page);
  await section(page, "Historial");
  await page.getByText("2 campos · Ver antes y después").click();
  await expect(page.locator("details[open] .audit-changes")).toContainText(
    "Monterrey",
  );
  await expect(page.locator("details[open] .audit-changes")).toContainText(
    "Saltillo",
  );
  await expect(page.locator("details[open] .audit-changes")).toContainText(
    "Vacío",
  );
  await expect(page.locator(".history-table")).toContainText(
    "integrante1@example.com",
  );
  await page.screenshot({ path: "test-results/history.png", fullPage: true });
});
test("multi-reference invoice preserves decimal values", async ({ page }) => {
  const writes = await setup(page);
  await section(page, "Facturas");
  await page
    .getByRole("button", { name: "Agregar factura", exact: true })
    .click();
  await page.getByLabel("Folio de factura").fill("F-003");
  await page.getByLabel("Periodo de registro", { exact: true }).fill("2026-11");
  await page
    .getByLabel("Proveedor de factura", { exact: true })
    .selectOption("supplier-1");
  await page
    .getByLabel("Referencia 1", { exact: true })
    .fill(demoReport.balances[0].reference);
  await page.getByLabel("Neto 1", { exact: true }).fill("500.1234");
  await page
    .getByRole("button", { name: "+ Otra referencia", exact: true })
    .click();
  await page
    .getByLabel("Referencia 2", { exact: true })
    .fill(demoReport.balances[1].reference);
  await page.getByLabel("Neto 2", { exact: true }).fill("300");
  await page
    .getByRole("button", { name: "Guardar factura", exact: true })
    .click();
  await expect(page.locator(".success[role=status]")).toContainText(
    "Factura guardada",
  );
  const body = writes.find((w) => w.path === "/finance/invoices")!.body;
  expect(body.lines).toHaveLength(2);
  expect(body.lines[0].net_amount).toBe("500.1234");
  expect(body.accounting_period).toBe("2026-11-01");
  await expect(page.getByLabel("Mes inicial", { exact: true })).toHaveValue("2026-11");
  await expect(page.getByLabel("Mes final", { exact: true })).toHaveValue("2026-11");
  const query = new URL((await page.requests()).filter(request => request.url().includes("/finance/invoices?")).at(-1)!.url()).searchParams;
  expect(Object.fromEntries(query)).toMatchObject({ from_month: "2026-11-01", to_month: "2026-11-01" });
});
test("provision is saved with automatic approval and preserves unsaved navigation warning", async ({ page }) => {
  const writes = await setup(page);
  await section(page, "Provisiones");
  await page
    .getByRole("button", { name: "Nueva provisión", exact: true })
    .click();
  await page
    .getByLabel("Referencia del master")
    .fill(demoReport.balances[0].reference);
  page.once("dialog", (d) => d.dismiss());
  await section(page, "Historial");
  await expect(
    page.getByRole("heading", { name: "Provisiones por referencia" }),
  ).toBeVisible();
  await page
    .getByLabel("Proveedor", { exact: true })
    .selectOption("supplier-1");
  await page.getByLabel("Fecha de provisión", { exact: true }).fill("2026-11-23");
  await page.getByLabel("Concepto", { exact: true }).selectOption("BROKER");
  await page.getByLabel("Importe neto", { exact: true }).fill("500");
  await page.getByRole("button", { name: "Guardar provisión" }).click();
  await expect(page.locator(".success[role=status]")).toContainText(
    "Provisión guardada y aprobada automáticamente",
  );
  expect(writes[0].body.shipment_id).toBe("shipment-1");
  expect(writes[0].body.amount).toBe("500");
  expect(writes[0].body.provision_date).toBe("2026-11-23");
  expect(writes[0].body.month_accrued).toBe("2026-11-01");
  expect(writes[0].body.charge_code).toBe("BROKER");
  await expect(page.getByLabel("Mes", { exact: true })).toHaveValue("2026-11");
  expect(new URL((await page.requests()).filter(request => request.url().includes("/finance/balances?")).at(-1)!.url()).searchParams.get("month")).toBe("2026-11-01");
});
test("invoice cancellation requires reason and accounting month", async ({
  page,
}) => {
  const writes = await setup(page);
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Detalle", exact: true }).first().click();
  await page
    .getByRole("button", { name: "Cancelar factura", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Confirmar cancelación" }),
  ).toBeDisabled();
  await page.getByLabel("Mes de reversión").fill("2026-11");
  await page.getByLabel("Motivo de cancelación").fill("Factura sustituida");
  await page.getByRole("button", { name: "Confirmar cancelación" }).click();
  await expect(page.locator(".success[role=status]")).toContainText(
    "Factura cancelada",
  );
  expect(writes[0].body.period_month).toBe("2026-11-01");
  expect(writes[0].body.expected_version).toBe(1);
});
test("manager has read-only finance and mobile contains tables", async ({
  page,
}) => {
  await setup(page, "MANAGER");
  await section(page, "Provisiones");
  await expect(
    page.getByRole("button", { name: "Nueva provisión" }),
  ).toHaveCount(0);
  await section(page, "Facturas");
  await expect(
    page.getByRole("button", { name: "Agregar factura" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Cancelar factura", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBeTruthy();
  await page.screenshot({
    path: "test-results/finance-mobile.png",
    fullPage: true,
  });
});
test("production demo finance never calls operational endpoints", async ({
  page,
}) => {
  const paths: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    paths.push(new URL(route.request().url()).pathname);
    return route.fulfill({
      json: {
        enabled: false,
        authority: null,
        frontend_client_id: null,
        scope: null,
      },
    });
  });
  await page.goto("http://127.0.0.1:4301");
  await page.getByText("Opciones de prueba", { exact: true }).click();
  await page.getByRole("button", { name: "Ver demostración" }).click();
  await section(page, "Provisiones");
  await expect(page.locator(".finance-table")).toContainText("Liquidada");
  await section(page, "Historial");
  await expect(page.locator(".history-table")).toContainText(
    "Finanzas · Demostración",
  );
  await section(page, "Métricas");
  await page.getByRole("button", { name: "Ver facturas de la selección", exact: true }).click();
  const invoices = page.locator(".finance-table tbody tr");
  await expect(invoices).toHaveCount(2);
  await expect(invoices.first()).toContainText("DEMO-001");
  await page.getByRole("button", { name: "Ordenar por Importe de la selección", exact: true }).click();
  await expect(invoices.first()).toContainText("DEMO-002");
  await page.getByRole("button", { name: "Filtrar Factura / proveedor", exact: true }).click();
  const filter = page.getByRole("dialog", { name: "Filtrar Factura / proveedor", exact: true });
  await filter.getByRole("checkbox", { name: "DEMO-002", exact: true }).uncheck();
  await filter.getByRole("button", { name: "Aceptar", exact: true }).click();
  await expect(invoices).toHaveCount(1);
  await expect(invoices.first()).toContainText("DEMO-001");
  expect(paths).toEqual(["/api/v1/auth/config"]);
});


test("provision reference picker lists existing references and supports keyboard selection", async ({ page }) => {
  await setup(page);
  await section(page, "Provisiones");
  await page.getByRole("button", { name: "Nueva provisión", exact: true }).click();
  const input = page.getByRole("combobox", { name: "Referencia del master" });
  await input.focus();
  await expect(page.getByRole("listbox", { name: "Referencias disponibles" })).toBeVisible();
  await expect(page.getByRole("option", { name: new RegExp(demoReport.balances[0].reference) })).toBeVisible();
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toHaveValue(demoReport.balances[0].reference);
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByLabel("Concepto", { exact: true }).locator("option")).toHaveText(["FREIGHT", "BROKER", "STORAGE"]);
  await expect(page.getByLabel("Fecha de provisión")).toHaveAttribute("type", "date");
  await input.fill("SIN-COINCIDENCIAS");
  await input.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.screenshot({ path: "test-results/new-provision.png", fullPage: true });
});

test("invoice workspace starts with a compact table and shows special actions only in its detail", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await setup(page);
  await page.route("**/api/v1/finance/invoices?**", route => route.fulfill({ json: {
    items: demoInvoices.map((row, i) => i ? { ...row, status: "UNDER_REVIEW", applied_amount: "150", pending_amount: "150" } : row), total: demoInvoices.length,
  } }));
  await section(page, "Facturas");
  await expect(page.getByRole("button", { name: "Cargar Excel", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Agregar factura", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancelar factura", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Aplicar a provisiones", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Abrir periodo", exact: true })).toHaveCount(0);
  await expect(page.locator(".finance-tools p")).toBeHidden();
  expect((await page.locator(".finance-table tbody tr").first().boundingBox())!.y).toBeLessThan(260);
  await page.screenshot({ path: "docs/invoices-simple-preview.png", fullPage: true });
  await page.getByRole("button", { name: "Detalle", exact: true }).last().click();
  await expect(page.getByRole("button", { name: "Cancelar factura", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Aplicar a provisiones", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cargar Excel", exact: true }).click();
  await expect(page.locator(".finance-table-scroll")).toBeHidden();
  await expect(page.getByLabel("Archivo consolidado (.xlsx)")).toBeVisible();
});

test("complete provisions saved before automatic approval activate without an approval button", async ({ page }) => {
  await setup(page);
  let approvals = 0;
  const row = demoReport.balances[0];
  await page.route("**/api/v1/finance/balances?**", route => route.fulfill({ json: { items: [{ ...row, status: approvals ? "OPEN" : "DRAFT", current_status: approvals ? "OPEN" : "DRAFT" }], total: 1, totals: demoReport.totals } }));
  await page.route("**/api/v1/finance/provisions/*/approve", route => {
    approvals++;
    return route.fulfill({ json: { id: row.id, status: "OPEN", row_version: 2 } });
  });
  await section(page, "Provisiones");
  await expect(page.locator(".finance-status")).toHaveText("Viva");
  expect(approvals).toBe(1);
  await expect(page.getByRole("button", { name: "Aprobar", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Consultar", exact: true }).click();
  await expect(page.locator(".finance-status")).toHaveText("Viva");
  expect(approvals).toBe(1);
});

test("invoice references are visible and each line saves its selected concept", async ({ page }) => {
  const writes = await setup(page);
  const longReference = "RM1-REFERENCIA-COMPLETA-" + "IMPORTACION-TERRESTRE-".repeat(4) + "M01-MAT";
  const references = [
    { id: "ref-long", reference: longReference, company_code: "MXG", owner_name: "DENI", business_unit: "M01" },
    { id: "ref-second", reference: "RM2-SEGUNDA-REFERENCIA-M19-MAT", company_code: "MXG", owner_name: "MAG", business_unit: "M19" },
  ];
  const queries: string[] = [];
  await page.route("**/api/v1/finance/references?**", route => {
    queries.push(new URL(route.request().url()).searchParams.get("company_code") ?? "");
    return route.fulfill({ json: references });
  });
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Agregar factura", exact: true }).click();
  await page.getByLabel("Folio de factura").fill("F-OTHER");
  await page.getByLabel("Proveedor de factura", { exact: true }).selectOption("supplier-1");
  const first = page.getByRole("combobox", { name: "Referencia 1", exact: true });
  await first.focus();
  await page.getByRole("option", { name: new RegExp(longReference) }).click();
  await expect(first).toHaveValue(longReference);
  await expect(page.locator(".reference-current strong")).toHaveText(longReference);
  await expect(page.getByLabel("Concepto 1", { exact: true }).locator("option")).toHaveText(["FREIGHT", "BROKER", "STORAGE", "OTROS"]);
  await page.getByLabel("Concepto 1", { exact: true }).selectOption({ label: "OTROS" });
  await page.getByLabel("Neto 1", { exact: true }).fill("125.1234");
  await page.getByRole("button", { name: "+ Otra referencia", exact: true }).click();
  const second = page.getByRole("combobox", { name: "Referencia 2", exact: true });
  await second.focus();
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(2);
  await second.press("ArrowDown");
  await second.press("ArrowDown");
  await second.press("Enter");
  await expect(second).toHaveValue(references[1].reference);
  await expect(first).toHaveValue(longReference);
  await page.getByLabel("Concepto 2", { exact: true }).selectOption("BROKER");
  await page.getByLabel("Neto 2", { exact: true }).fill("200");
  for (const viewport of [{ width: 1366, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    expect(await page.locator(".reference-current strong").first().evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.screenshot({ path: "test-results/invoice-capture-references.png", fullPage: true });
  await page.getByRole("button", { name: "Guardar factura", exact: true }).click();
  await expect(page.locator(".success")).toContainText("Factura guardada");
  const payload = writes.find(w => w.path === "/finance/invoices")!.body;
  expect(payload.lines.map((line: any) => [line.reference, line.charge_code, line.net_amount])).toEqual([
    [longReference, "OTHER", "125.1234"], [references[1].reference, "BROKER", "200"],
  ]);
  expect(queries.length).toBeGreaterThanOrEqual(2);
  expect(queries.every(company => company === "MXG")).toBeTruthy();
});

test("reference searches keep the latest result and closing a line cancels its suggestions", async ({ page }) => {
  await setup(page);
  let finishSlow!: () => void;
  const slow = new Promise<void>(resolve => finishSlow = resolve);
  let slowStarted = false;
  await page.route("**/api/v1/finance/references?**", async route => {
    const q = new URL(route.request().url()).searchParams.get("q");
    if (q === "LENTA") { slowStarted = true; await slow; }
    await route.fulfill({ json: [{ id: q || "initial", reference: q === "LENTA" ? "REF-ANTERIOR" : "REF-ACTUAL", company_code: "MXG" }] }).catch(() => {});
  });
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Agregar factura", exact: true }).click();
  const input = page.getByRole("combobox", { name: "Referencia 1", exact: true });
  await input.fill("LENTA");
  await expect.poll(() => slowStarted).toBeTruthy();
  await input.fill("RAPIDA");
  await expect(page.getByRole("option", { name: /REF-ACTUAL/ })).toBeVisible();
  finishSlow();
  await expect(page.getByRole("option", { name: /REF-ANTERIOR/ })).toHaveCount(0);
  await input.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.getByRole("button", { name: "+ Otra referencia", exact: true }).click();
  const second = page.getByRole("combobox", { name: "Referencia 2", exact: true });
  await second.focus();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByRole("button", { name: "Quitar línea 2", exact: true }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Referencia 1", exact: true })).toHaveValue("RAPIDA");
});

test("manual invoice captures MXN per USD and its date without changing the original invoice currency", async ({ page }) => {
  const writes = await setup(page);
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Agregar factura", exact: true }).click();
  await page.getByLabel("Folio de factura", { exact: true }).fill("FX-MANUAL-TEST");
  await page.getByLabel("Proveedor de factura", { exact: true }).selectOption("supplier-1");
  await page.getByLabel("Moneda de factura", { exact: true }).selectOption("MXN");
  await page.getByLabel("Tipo de cambio (MXN por USD)", { exact: true }).fill("19.87654321");
  await page.getByLabel("Fecha del tipo de cambio", { exact: true }).fill("2026-10-27");
  await page.getByLabel("Referencia 1", { exact: true }).fill(demoReport.balances[0].reference);
  await page.getByLabel("Neto 1", { exact: true }).fill("5600");
  await page.getByRole("button", { name: "Guardar factura", exact: true }).click();
  await expect(page.locator(".success[role=status]")).toContainText("Factura guardada");
  const body = writes.find(write => write.path === "/finance/invoices")!.body;
  expect(body.currency).toBe("MXN");
  expect(body.lines[0].net_amount).toBe("5600");
  expect(body.fx).toEqual({ mxn_per_usd: "19.87654321", rate_date: "2026-10-27" });
  expect(body).not.toHaveProperty("fx_mxn_per_usd");
});

test("pending invoice detail requests the missing rate and shows both applied currencies", async ({ page }) => {
  await setup(page);
  let submitted: any;
  let row = { ...demoInvoices[0], currency: "MXN", status: "UNDER_REVIEW", fx_required: true, fx: null as any, net_amount: "5600", applied_amount: "0", pending_amount: "5600", lines: [{ ...demoInvoices[0].lines[0], net_amount: "5600", applied_amount: "0", pending_amount: "5600", applications: [] as any[] }] };
  await page.route("**/api/v1/finance/invoices**", async route => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      row = { ...row, status: "APPROVED", fx_required: false, fx: submitted.fx, applied_amount: "5600", pending_amount: "0", lines: [{ ...row.lines[0], applied_amount: "5600", pending_amount: "0", applications: [{ id: "a-fx", provision_id: "p-fx", provision_amount: "280", provision_currency: "USD", invoice_amount: "5600", fx: submitted.fx }] }] };
      return route.fulfill({ json: row });
    }
    return route.fulfill({ json: { items: [row], total: 1, limit: 20, offset: 0 } });
  });
  await section(page, "Facturas");
  await expect(page.locator(".finance-table tbody")).toContainText("Falta tipo de cambio");
  await page.getByRole("button", { name: "Detalle", exact: true }).click();
  const detail = page.locator(".invoice-detail");
  await detail.getByLabel("Tipo de cambio (MXN por USD)", { exact: true }).fill("20");
  await detail.getByLabel("Fecha del tipo de cambio", { exact: true }).fill("2026-10-27");
  await detail.getByRole("button", { name: "Aplicar a provisiones", exact: true }).click();
  await expect(detail).toContainText("5,600.00 MXN descontaron 280.00 USD");
  expect(submitted.fx).toEqual({ mxn_per_usd: "20", rate_date: "2026-10-27" });
  await expect(page.locator(".finance-status")).toHaveText("Aplicada");
});

test("known Excel references are ready in their source month without a month selector", async ({ page }) => {
  await setup(page);
  await page.route("**/api/v1/finance/import/preview", async route => {
    const outside = !route.request().postDataJSON().use_source_period;
    await route.fulfill({ json: {
      sheet: "CONSOLIDADO 2026", row_count: 2, invoice_count: 2,
      counts: { READY: outside ? 0 : 1, REVIEW: outside ? 0 : 1, DUPLICATE: 0, OUTSIDE: outside ? 2 : 0 },
      reference_counts: { MATCHED: 1, OTHER_COMPANY: 0, NOT_FOUND: 1, AMBIGUOUS: 0 },
      available_periods: [{ period_month: "2026-09-01", row_count: 2, invoice_count: 2 }],
      companies: ["DEMO"], suppliers: ["TRANSPORTES DEMO"],
      groups: [
        { key: "found", invoice_number: "DETECTED-TEST", company: "DEMO", supplier_name: "Transportes Demo", source_supplier: "TRANSPORTES DEMO", source_company: "DEMO", status: outside ? "OUTSIDE" : "READY", usd_amount: "500", issues: [], source_periods: ["2026-09-01"], rows: [{ row: 2, reference: "SYNTHETIC-FOUND-REFERENCE", charge_code: "FREIGHT", usd_amount: "500", source_period: "2026-09-01", reference_match: { status: "MATCHED", shipment_id: "ship-1", reference: "SYNTHETIC-FOUND-REFERENCE", company: "DEMO", owner_name: "Analista de prueba" } }] },
        { key: "missing", invoice_number: "MISSING-TEST", company: "DEMO", supplier_name: "Transportes Demo", source_supplier: "TRANSPORTES DEMO", source_company: "DEMO", status: outside ? "OUTSIDE" : "REVIEW", usd_amount: "100", issues: ["Fila 3: Referencia sin coincidencia"], source_periods: ["2026-09-01"], rows: [{ row: 3, reference: "SYNTHETIC-MISSING", charge_code: "BROKER", usd_amount: "100", source_period: "2026-09-01", reference_match: { status: "NOT_FOUND" } }] },
      ],
    } });
  });
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Cargar Excel", exact: true }).click();
  await page.getByLabel("Archivo consolidado (.xlsx)", { exact: true }).setInputFiles({ name: "synthetic.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from("synthetic; parser tested separately") });
  await expect(page.getByRole("button", { name: "Coincidencias 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".import-review-bar")).toContainText("1 factura lista");
  await expect(page.locator(".import-table")).toContainText("septiembre de 2026");
  await expect(page.locator(".import-table tbody")).toContainText("SYNTHETIC-FOUND-REFERENCE");
  await expect(page.locator(".import-reference")).toContainText("Fila 2 · FREIGHT");
  await expect(page.locator(".import-match")).toHaveText("Master de Analista de prueba · DEMO");
  await page.setViewportSize({ width: 1366, height: 768 });
  expect((await page.locator('.import-table tbody tr').first().boundingBox())!.y).toBeLessThan(400);
  await expect(page.getByRole("button", { name: "Consolidar 1 factura", exact: true })).toBeEnabled();
  const search = page.getByLabel("Buscar referencia, factura o fila en el Excel", { exact: true });
  await search.fill(" synthetic- found-reference ");
  await expect(page.locator(".import-table tbody")).toContainText("SYNTHETIC-FOUND-REFERENCE");
  await search.fill("2");
  await expect(page.locator(".import-table tbody")).toContainText("SYNTHETIC-FOUND-REFERENCE");
  const [download] = await Promise.all([
    page.waitForEvent("download"), page.getByRole("button", { name: "Descargar pendientes (CSV)" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("pendientes-facturas.csv");
  const report = await readFile(await download.path(), "utf8");
  expect(report).toContain('"synthetic.xlsx","CONSOLIDADO 2026","3","SYNTHETIC-MISSING","MISSING-TEST","Transportes Demo","Referencia sin coincidencia"');
  expect(report).not.toContain("SYNTHETIC-FOUND-REFERENCE");
  await expect(page.getByLabel("Mes del consolidado")).toHaveCount(0);
  await search.fill("");
  await page.screenshot({ path: "test-results/simple-consolidation.png", fullPage: true });
  await page.getByRole("button", { name: "Sin referencia 1", exact: true }).click();
  await expect(page.locator(".import-table tbody")).toContainText("SYNTHETIC-MISSING");
  await page.screenshot({ path: "test-results/import-reference-detection.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test("unmatched invoices are visible without a catalog of irrelevant supplier mappings", async ({ page }) => {
  await setup(page);
  await page.route("**/api/v1/finance/import/preview", route => route.fulfill({ json: {
    sheet: "CONSOLIDADO 2026", row_count: 1, invoice_count: 1, counts: { READY: 0, REVIEW: 0, DUPLICATE: 0, OUTSIDE: 1 }, companies: ["DEMO"], suppliers: [],
    available_periods: [{ period_month: "2026-09-01", row_count: 1, invoice_count: 1 }],
    groups: [{ key: "outside", invoice_number: "VISIBLE-OUTSIDE-TEST", company: "DEMO", supplier_name: "Pendiente", source_company: "DEMO", source_supplier: "PENDIENTE", status: "OUTSIDE", usd_amount: "100", issues: ["Vincula el proveedor"], source_periods: ["2026-09-01"], rows: [{ row: 2, reference: "SYNTHETIC-MISSING", charge_code: "FREIGHT", usd_amount: "100", reference_match: { status: "NOT_FOUND" } }] }],
  } }));
  await section(page, "Facturas");
  await page.getByRole("button", { name: "Cargar Excel", exact: true }).click();
  await page.getByLabel("Archivo consolidado (.xlsx)", { exact: true }).setInputFiles({ name: "synthetic.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from("synthetic preview") });
  await expect(page.getByRole("button", { name: "Sin referencia 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".import-table tbody")).toContainText("VISIBLE-OUTSIDE-TEST");
  await expect(page.getByText("Corregir nombres del Excel", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Consolidar 0 facturas", exact: true })).toBeDisabled();
});


test("monthly report opens on the final month and preserves the invoice filters on return", async ({ page }) => {
  await setup(page);
  const queries: URLSearchParams[] = [];
  await page.route("**/api/v1/finance/report?**", route => {
    const query = new URL(route.request().url()).searchParams;
    queries.push(query);
    return route.fulfill({ json: { ...demoReport, month: query.get("month") } });
  });
  await section(page, "Facturas");
  const from = page.getByLabel("Mes inicial", { exact: true });
  const to = page.getByLabel("Mes final", { exact: true });
  const consult = page.getByRole("button", { name: "Consultar", exact: true });
  const invoiceSearch = page.getByRole("searchbox", { name: "Buscar facturas", exact: true });
  await from.fill("2026-12");
  await to.fill("2026-11");
  await consult.click();
  await expect(page.getByRole("alert")).toContainText("El mes inicial debe ser anterior o igual al mes final");
  await from.fill("2026-10");
  await page.getByRole("searchbox", { name: "Buscar facturas", exact: true }).fill("DEMO-001");
  await consult.click();
  await page.getByRole("button", { name: "Ver reporte del mes final", exact: true }).click();
  await expect(page.locator(".report-balances")).toContainText("Viva · parcial");
  expect(queries[0].get("q")).toBeNull();
  expect(queries[0].get("month")).toBe("2026-11-01");
  await page.getByLabel("Mes", { exact: true }).fill("2026-09");
  await page.getByLabel("Referencia", { exact: true }).fill("RM1");
  await consult.click();
  await expect(page.locator(".report-overview")).toContainText("2026-09");
  expect(queries.at(-1)!.get("q")).toBe("RM1");
  expect(queries.at(-1)!.get("month")).toBe("2026-09-01");
  await page.getByRole("button", { name: "Volver a facturas", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Facturas", exact: true })).toBeVisible();
  await expect(from).toHaveValue("2026-10");
  await expect(to).toHaveValue("2026-11");
  await expect(invoiceSearch).toHaveValue("DEMO-001");
});
