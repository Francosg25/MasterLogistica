import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { demoCatalogs, demoOwners, masterDemoShipments } from "../src/app/demo";
import { demoReport } from "../src/app/finance-demo";

const layouts = JSON.parse(readFileSync(resolve(__dirname, "../public/master-layouts.json"), "utf8")).layouts;
const owner = demoOwners[0];
const shipment = masterDemoShipments[0];
const dateIssue = "La entrega figura antes del embarque.";

test.beforeEach(async ({ page }) => {
  const empty = { items: [], total: 0, limit: 50, offset: 0 };
  const data: Record<string, unknown> = {
    "/auth/me": { ...owner, role: "SUPER_ADMIN", email: "demo@example.invalid" },
    "/references/catalogs": { ...demoCatalogs, master_layouts: layouts },
    "/suppliers": empty,
    "/masters/owners": demoOwners,
    "/finance/owners": demoOwners,
    "/finance/invoices": empty,
    "/finance/balances": { ...empty, totals: demoReport.totals },
    "/finance/references": [],
    "/finance/history": empty,
    "/finance/report": demoReport,
    "/workspace/overview": {
      month: demoReport.month, active_references: 1, live_provisions: 0, settled_provisions: 0,
      invoices_in_month: 0, pending_invoices: 0, totals: demoReport.totals, recent: [],
    },
    "/masters/shipments": { ...empty, items: [shipment], total: 1 },
    "/masters/summary": { total: 1, by_status: { [shipment.status]: 1 } },
    "/masters/reference-entries": [{
      id: shipment.id, owner_id: owner.id, master: owner.layout_code,
      reference: shipment.reference_raw, date_issues: [dateIssue],
    }],
  };
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    return path in data ? route.fulfill({ json: data[path] }) : route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Masters", exact: true })).toBeVisible();
});

test("TSM date alerts open the exact shipment even with a valid reference", async ({ page }) => {
  await page.getByRole("button", { name: `Ver avisos de ${owner.display_name}: 1`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Avisos de ${owner.display_name}` });
  await dialog.getByRole("button", { name: /Fechas/ }).click();
  await expect(dialog.getByRole("table")).toContainText(dateIssue);
  await dialog.getByRole("button", { name: /Ir a la celda/ }).click();
  await expect(page.locator(".active-cell")).toContainText(shipment.reference_raw!);
});

test("TSM batch review separates currencies, filters safely and sends only counts on demand", async ({ page }) => {
  const requests: unknown[] = [];
  const batch = "**/api/v1/finance/invoices/reconcile-batch";
  const line = (id: string, to_apply: string, pending_after: string, flags: string[], reason: string) =>
    ({ id, reference: "DEMO", concept: "FREIGHT", to_apply, pending_after, flags, reason, provisions: [] });
  await page.route(batch + "/preview", route => route.fulfill({ json: {
    foundry_available: true, preview_token: "b".repeat(64), applicable_invoices: 1,
    totals: {
      USD: { pending_before: "3", to_apply: "2", pending_after: "1" },
      MXN: { pending_before: "1", to_apply: "0", pending_after: "1" },
    },
    rows: [
      { id: "a", invoice_number: "DEMO-A", supplier: "Demo", currency: "USD", lines: [
        line("one", "1", "0", ["repeated"], ""),
        line("two", "1", "1", ["repeated", "balance"], "Saldo insuficiente."),
      ] },
      { id: "b", invoice_number: "DEMO-B", supplier: "Demo", currency: "MXN", lines: [
        line("three", "0", "1", ["fx"], "Falta el tipo de cambio."),
      ] },
    ],
  } }));
  const explanation = "Revisa el tipo de cambio de la línea pendiente.";
  await page.route(batch + "/explain", route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { summary: explanation } });
  });
  let confirmed = false;
  await page.route(batch, route => { confirmed = true; return route.abort(); });
  const menu = page.getByRole("button", { name: "Abrir navegación", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Secciones" }).getByRole("button", { name: "Facturas", exact: true }).click();
  await page.getByRole("button", { name: "Aplicar pendientes en lote" }).click();
  const dialog = page.getByRole("dialog", { name: "Aplicar pendientes en lote" });
  await dialog.getByRole("button", { name: "Ver vista previa" }).click();
  const totals = dialog.locator(".batch-totals > div");
  await expect(totals).toHaveCount(2);
  await expect(totals.filter({ hasText: "USD" })).toHaveCount(1);
  await expect(totals.filter({ hasText: "MXN" })).toHaveCount(1);
  const table = dialog.locator(".batch-table");
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(dialog.getByText("Posible repetición", { exact: true })).toHaveCount(2);
  expect(requests).toEqual([]);
  await dialog.getByRole("button", { name: "Explicar avisos" }).click();
  await expect(dialog).toContainText(explanation);
  expect(requests).toEqual([{ counts: { repeated: 2, balance: 1, fx: 1 } }]);
  await dialog.getByRole("button", { name: /Parciales/ }).click();
  await expect(table.locator("tbody tr")).toHaveCount(1);
  const apply = dialog.getByRole("button", { name: "Aplicar 1 factura" });
  await expect(apply).toHaveCount(0);
  const showAll = dialog.getByRole("button", { name: "Ver lote completo" });
  await showAll.click();
  await dialog.getByLabel("Filtrar por motivo").selectOption("fx");
  await expect(table).toContainText("DEMO-B");
  await expect(table).not.toContainText("DEMO-A");
  await dialog.getByLabel("Buscar en el lote").fill("inexistente");
  await expect(table).toContainText("No hay líneas");
  await showAll.click();
  await expect(apply).toBeEnabled();
  await dialog.getByLabel("Referencia", { exact: true }).fill("OTRA");
  await expect(dialog.locator(".foundry")).toHaveCount(0);
  expect(confirmed).toBe(false);
});
