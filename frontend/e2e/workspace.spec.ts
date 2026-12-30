import { chooseOwner, selectedOwner } from "./master-navigation";
import { test, expect, Page } from "@playwright/test";
import { demoCatalogs, demoOwners, masterDemoShipments } from "../src/app/demo";
import { ReferenceEntry } from "../src/app/reference-audit";
import { demoAnalytics, demoAnalyticsInvoices, metricBusinessUnits } from "../src/app/analytics-demo";
import { demoReport, demoInvoices } from "../src/app/finance-demo";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const layouts = JSON.parse(readFileSync(resolve(__dirname, "../public/master-layouts.json"), "utf8")).layouts;
const row={...masterDemoShipments[0],reference_raw:"RM3-1616SI26-M23-MAT",parent_shipment_id:null,movement_number:null};
const owner=demoOwners.find(o=>o.analyst_code===3)!;
async function setup(page:Page, {historicalCatalog = false, homeOwners = demoOwners, referenceEntries = [] as ReferenceEntry[]} = {}) {
 await page.route("**/api/v1/**",async route=>{
  const path=new URL(route.request().url()).pathname.replace("/api/v1","");
  const json=(data:unknown,status=200)=>route.fulfill({json:data,status});
  if(path==="/auth/me") return json({id:owner.id,role:"SUPER_ADMIN",display_name:"Usuario de pruebas",email:"demo@example.com",analyst_code:3});
  if(path==="/references/catalogs") return json({...demoCatalogs, master_layouts: layouts, ...(historicalCatalog ? {company_codes:["LOCAL","MXG","O"], operation_codes:[...demoCatalogs.operation_codes,"AIR IMPO","FDSG","SEA IMPO"]} : {})});
  if(path==="/suppliers") return json({items:[],total:0});
  if(path==="/masters/owners") return json(historicalCatalog ? [...homeOwners,...[6,7,8].map(code=>({id:"retired-"+code,display_name:"Compliance "+code,analyst_code:code,layout_code:"COMPLIANCE"}))] : homeOwners);
  if(path==="/finance/owners") return json(demoOwners);
  if(path==="/workspace/overview") return json({month:"2026-10-01",active_references:24,live_provisions:3,settled_provisions:1,invoices_in_month:2,pending_invoices:0,totals:demoReport.totals,recent:[{id:row.id,reference:row.reference_raw,owner_name:"DENI",business_unit:"M23",status:"IN_TRANSIT"}]});
  if(path==="/masters/reference-entries") return json(referenceEntries);
  if(path==="/masters/shipments") return json({items:[row],total:1,limit:50,offset:0});
  if(path==="/masters/summary") return json({total:1,by_status:{IN_TRANSIT:1}});
  if(path==="/finance/balances") return json({items:demoReport.balances,total:4,totals:demoReport.totals});
  if(path==="/finance/invoices") return json({items:demoInvoices,total:2});
  if(path==="/finance/history") return json({items:[],total:0});
  if(path==="/finance/report") return json(demoReport);
  if(path==="/finance/references") return json([{id:row.id,reference:row.reference_raw,owner_name:"DENI",company_code:"MXG",business_unit:"M23"}]);
  if(path===`/finance/references/${row.id}/activity`) return json({reference:row.reference_raw,provisions:[],invoices:[],history:{items:[],total:0}});
  if(path===`/shipments/${row.id}/family`) return json({root:row,classification:{process:"RM",operation:"SI",year:2026,business_unit:"M23",department:"MAT"},members:[{id:row.id,reference:row.reference_raw,owner_name:"DENI",status:"IN_TRANSIT",movement_number:null,is_current:true},{id:"child-1",reference:row.reference_raw+".1",owner_name:"DENI",status:"PLANNED",movement_number:1,is_current:false}]});
  return json({detail:"unexpected "+path},404);
 });
 await page.goto("/");
 await expect(page.getByRole("heading",{name:"Masters",exact:true})).toBeVisible();
}
async function navigate(page:Page,label:string){const menu=page.getByRole("button",{name:"Abrir navegación",exact:true});if(await menu.isVisible())await menu.click();await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:label,exact:true}).click();}

test("file workspace opens a master directly and connects references to finance",async({page})=>{
 const overviewRequests: string[] = [];
 page.on("request", request => { if (request.url().includes("/workspace/overview?")) overviewRequests.push(request.url()); });
 await setup(page);
 await expect(page.getByRole("list", {name:"Masters disponibles"}).getByRole("button", {name:/^Abrir master de /})).toHaveCount(demoOwners.length);
 await expect(page.getByRole("button",{name:"Ver avisos de DENI: 0",exact:true}).locator("strong")).toHaveText("0");
 const brand = page.getByRole("button", {name:"Inicio de MasterLogistica",exact:true});
 await expect(brand.locator("small")).toHaveCount(0);
 await expect(brand.locator("img.brand-mark")).toHaveAttribute("src","favicon.svg?v=2");
 await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href","favicon.svg?v=2");
 await expect.poll(() => brand.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
 await expect(page.locator(".home-heading p")).toHaveText("Elige un master para comenzar.");
 await expect(page.locator(".archive-ledger, financial-control, .file-structure")).toHaveCount(0);
 expect(overviewRequests).toHaveLength(0);
 await page.screenshot({path:"test-results/workspace-home.png",fullPage:true,animations:"disabled"});
 await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
 await expect(page.getByRole("button",{name:"Referencias activas 24",exact:true})).toBeVisible();
 await expect(page.locator(".archive-ledger")).toContainText("700.00");
 expect(overviewRequests).toHaveLength(1);
 await page.getByRole("button",{name:"Volver a Inicio",exact:true}).click();
 await expect(page.getByRole("heading",{name:"Inicio",exact:true})).toBeFocused();
 await expect(page.locator(".archive-ledger")).toHaveCount(0);
 await page.getByRole("button",{name:"Referencias recientes",exact:true}).click();
 await expect(page.getByRole("region",{name:"Referencias recientes"})).toContainText(row.reference_raw);
 await page.getByRole("searchbox",{name:"Filtrar referencias recientes",exact:true}).fill("SIN COINCIDENCIAS");
 await expect(page.getByRole("region",{name:"Referencias recientes"})).toContainText("No hay referencias recientes para mostrar.");
 await page.getByRole("button",{name:"Mis masters",exact:false}).click();
 await expect(page.getByRole("searchbox",{name:"Buscar master",exact:true})).toHaveCount(0);
 await expect(page.getByRole("list",{name:"Masters disponibles"}).getByRole("button", {name:/^Abrir master de /})).toHaveCount(demoOwners.length);
 await page.getByRole("button",{name:"Abrir master de DENI",exact:true}).focus();
 await page.keyboard.press("Enter");
 await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", owner.id);
 await expect(page.getByRole("grid",{name:"Embarques del master"})).toContainText(row.reference_raw);
 await navigate(page,"Provisiones");
 await expect(page.locator(".finance-table")).toContainText("Viva");
 await page.screenshot({path:"test-results/corporate-provisions.png",fullPage:true,animations:"disabled"});
 await page.getByRole("button",{name:"Nueva provisión",exact:true}).click();
 await expect(page.getByRole("region",{name:"Captura financiera"})).toBeVisible();
 await page.screenshot({path:"test-results/corporate-provision-form.png",fullPage:true,animations:"disabled"});
 await page.getByRole("button",{name:"Cerrar captura",exact:true}).click();
 await navigate(page,"Facturas");
 await expect(page.locator(".finance-table")).toBeVisible();
 await page.screenshot({path:"test-results/corporate-invoices.png",fullPage:true,animations:"disabled"});
 await navigate(page,"Referencias");
 await chooseOwner(page, owner.id);
 await expect(page.getByRole("grid",{name:"Embarques del master"})).toBeVisible();
 await page.screenshot({path:"test-results/workspace-references.png",fullPage:true,animations:"disabled"});
 await navigate(page,"Consolidar");
 await expect(page.getByRole("heading",{name:"Consolidar facturas",exact:true})).toBeVisible();
 await expect(page.getByLabel("Archivo consolidado (.xlsx)")).toBeVisible();
 await page.screenshot({path:"test-results/workspace-consolidate.png",fullPage:true,animations:"disabled"});
 await navigate(page,"Inicio");
 await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
 await page.getByRole("button",{name:"Ver reporte mensual",exact:true}).click();
 await expect(page.getByLabel("Mes",{exact:true})).toHaveValue("2026-10");
 await expect(page.locator(".report-balances")).toContainText("Liquidada");
 await page.screenshot({path:"test-results/workspace-report.png",fullPage:true,animations:"disabled"});
});

test("one action updates the linked masters from Inicio and reports results independently", async ({ page }) => {
  const linked = demoOwners.map(owner => ({ ...owner, source_workbook: `Master ${owner.display_name}.xlsx` }));
  const [missing, pending, unchanged, multiple, changed] = linked;
  const requested: { owner_id: string; sheet?: string }[] = [];
  const confirmed: string[] = [];
  let missingReads = 0;
  await setup(page, { homeOwners: linked });
  await page.route("**/api/v1/masters/shipments?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: {
      items: [row], total: 1, limit: 1, offset: 0, pending_review: params.get("owner_id") === pending.id ? 7 : 0,
    } });
  });
  await page.route("**/api/v1/masters/import/workbook/**", async route => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: [{
        filename: pending.source_workbook, sheet: "Master template", headers: { D: "Referencia" },
        rows: [
          { row: 7, sec: 103, reference: "FALTA EMPRESA", review_state: "NEEDS_ACTION", issues: ["Empresa: indica MXG o MXT"], values: { D: "FALTA EMPRESA" }, formula_columns: [] },
          { row: 8, sec: 104, reference: "FECHA POR CORREGIR", review_state: "SAVED", issues: ["ETA: usa una fecha válida"], values: { D: "FECHA POR CORREGIR" }, formula_columns: [] },
        ],
      }] });
    }
    const body = route.request().postDataJSON();
    if (route.request().url().endsWith("/confirm")) {
      confirmed.push(body.review_token);
      const reviewOnly = body.review_token === pending.id;
      return route.fulfill({ json: {
        sheet: "Master template", imported: Number(body.review_token === changed.id), updated: 0,
        pending: reviewOnly ? 7 : 0, unchanged: 0,
        needs_action: reviewOnly ? 5 : 0, saved_with_issues: reviewOnly ? 2 : 0,
      }, status: 201 });
    }
    expect(new URL(route.request().url()).searchParams.get("include_rows")).toBe("false");
    requested.push(body);
    if (body.owner_id === missing.id && missingReads++ === 0) {
      return route.fulfill({ json: { detail: "No se encontró el Excel asociado." }, status: 422 });
    }
    if (body.owner_id === multiple.id && !body.sheet) {
      return route.fulfill({ json: { sheet: null, sheets: ["2025", "2026"], rows: [], review_token: null } });
    }
    const reviewOnly = body.owner_id === pending.id;
    const hasNew = body.owner_id === changed.id;
    return route.fulfill({ json: {
      sheet: body.sheet ?? "Master template", sheets: [body.sheet ?? "Master template"], rows: [],
      counts: { NEW: Number(hasNew), UPDATE: 0, REVIEW: reviewOnly ? 7 : 0, UNCHANGED: body.owner_id === unchanged.id ? 14 : 0 },
      ignored_template: body.owner_id === unchanged.id ? 100 : 0,
      review_token: reviewOnly || hasNew ? body.owner_id : null,
    } });
  });

  const update = page.getByRole("button", { name: "Actualizar todos desde Excel", exact: true });
  await update.click();
  const dialog = page.getByRole("dialog", { name: "Actualizar todos desde Excel" });
  await expect(dialog.getByRole("status")).toHaveText("3 de 5 masters actualizados");
  expect(requested.map(request => request.owner_id)).toEqual(linked.map(owner => owner.id));
  expect(confirmed).toEqual([pending.id, changed.id]);
  const result = (owner: (typeof linked)[number]) => dialog.getByRole("listitem").filter({ hasText: owner.source_workbook });
  await expect(result(missing)).toContainText("No se encontró el Excel asociado.");
  await expect(result(pending).locator(".batch-pending dd")).toHaveText("7");
  await expect(result(pending)).toContainText("5 requieren acción · 2 guardadas con incidencias");
  await expect(result(unchanged)).toContainText("Filas de plantilla omitidas 100");
  await expect(result(unchanged).locator("dl div").filter({ hasText: "Sin cambios" }).locator("dd")).toHaveText("14");
  const selection = result(multiple).getByRole("combobox", { name: `Hoja de ${multiple.display_name}` });
  await selection.selectOption("2026");
  await result(multiple).getByRole("button", { name: "Actualizar", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("4 de 5 masters actualizados");
  expect(requested.at(-1)).toEqual({ owner_id: multiple.id, sheet: "2026" });
  await result(missing).getByRole("button", { name: "Reintentar", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("5 de 5 masters actualizados");
  expect(requested.at(-1)).toEqual({ owner_id: missing.id });
  await dialog.getByRole("button", { name: "Cerrar", exact: true }).click();
  await expect(update).toBeFocused();
  await expect(page.getByRole("list", {name:"Masters disponibles"}).getByRole("button", {name:/^Abrir master de /})).toHaveCount(linked.length);

  await update.click();
  await dialog.getByRole("button", { name: `Ver filas por revisar de ${pending.display_name}` }).click();
  const review = page.getByRole("region", { name: "Filas guardadas por revisar" });
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", pending.id);
  await expect(review).toContainText("FALTA EMPRESA");
  await expect(review).toContainText("FECHA POR CORREGIR");
  await page.getByRole("button", { name: "Requieren acción 1", exact: true }).click();
  await expect(review).toContainText("FALTA EMPRESA");
  await expect(review.getByText("FECHA POR CORREGIR")).toHaveCount(0);
  await page.getByRole("button", { name: "Guardadas con incidencias 1", exact: true }).click();
  await expect(review).toContainText("FECHA POR CORREGIR");
  await expect(review.getByText("FALTA EMPRESA")).toHaveCount(0);
});

test("command search opens a reference family and works from the keyboard",async({page})=>{
 await setup(page);
 await page.keyboard.press("Control+k");
 await page.getByLabel("Buscar referencia en todos los masters").fill("1616");
 const command=page.getByRole("dialog",{name:"Buscar referencia",exact:true});
 await expect(command.getByRole("option")).toHaveCount(1);
 await page.getByLabel("Buscar referencia en todos los masters").press("Enter");
 const activity=page.getByRole("dialog",{name:row.reference_raw,exact:true});
 await expect(activity.locator(".reference-family")).toContainText(row.reference_raw+".1");
 await expect(activity.getByRole("button",{name:"Añadir movimiento",exact:true})).toBeVisible();
 await page.screenshot({path:"test-results/workspace-reference-family.png",fullPage:true,animations:"disabled"});
 await activity.getByRole("button",{name:"Historial",exact:true}).click();
 await expect(activity).toContainText("Sin cambios registrados.");
 await activity.getByRole("button",{name:"Cerrar movimientos",exact:true}).click();
 await expect(activity).toHaveCount(0);
});

test("mobile navigation opens and returns focus to a usable page without overflow",async({page})=>{
 await page.setViewportSize({width:390,height:844});
 await page.emulateMedia({reducedMotion:"no-preference"});
 await setup(page);
 const heading = page.locator(".home-heading");
 await expect(heading).toHaveCSS("animation-name","home-heading-enter");
 await expect(heading).toHaveCSS("transform","none");
 await expect(heading.locator("p")).toHaveText("Elige un master para comenzar.");
 await page.emulateMedia({reducedMotion:"reduce"});
 await expect(heading).toHaveCSS("animation-name","none");
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
 await page.screenshot({path:"test-results/workspace-mobile.png",fullPage:true,animations:"disabled"});
 await navigate(page,"Reporte mensual");
 await expect(page.getByRole("heading",{name:"Reporte mensual",exact:true})).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
 await page.getByRole("button",{name:"Abrir navegación",exact:true}).click();
 await expect(page.getByRole("navigation",{name:"Secciones"})).toBeVisible();
 await page.screenshot({path:"test-results/workspace-mobile-nav.png",fullPage:true,animations:"disabled"});
 await page.getByRole("button",{name:"Cerrar navegación",exact:true}).click();
 await expect(page.getByRole("navigation",{name:"Secciones"})).toBeHidden();
 await expect(page.getByRole("button",{name:"Abrir navegación",exact:true})).toBeFocused();
 await page.getByRole("button",{name:"Abrir navegación",exact:true}).click();
 await page.keyboard.press("Escape");
 await expect(page.getByRole("navigation",{name:"Secciones"})).toBeHidden();
 await expect(page.getByRole("button",{name:"Abrir navegación",exact:true})).toBeFocused();
});

test("financial states remain readable and balances explain themselves on demand", async ({ page }) => {
 await page.setViewportSize({ width: 1366, height: 768 });
 await setup(page);
 await navigate(page, "Provisiones");
 await expect(page.locator('.finance-heading .hint')).toBeVisible();
 const statuses = page.locator('.finance-table .finance-status');
 const colors = await statuses.evaluateAll(elements => elements.map(element => getComputedStyle(element).backgroundColor));
 expect(new Set(colors).size).toBeGreaterThanOrEqual(3);
 for (const element of [statuses.nth(0), statuses.nth(1), statuses.nth(2), page.locator('.finance-heading .hint'), page.locator('.finance-heading .primary')]) {
  const contrast = await element.evaluate(element => {
   const rgba = (value: string) => value.match(/[\d.]+/g)!.map(Number);
   const layers: number[][] = [];
   for (let current: Element | null = element; current; current = current.parentElement) layers.push(rgba(getComputedStyle(current).backgroundColor));
   let background = [255, 255, 255];
   for (const layer of layers.reverse()) { const alpha = layer[3] ?? 1; background = background.map((value, index) => layer[index] * alpha + value * (1 - alpha)); }
   const luminance = (rgb: number[]) => rgb.slice(0, 3).map(value => { value /= 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
   const foreground = luminance(rgba(getComputedStyle(element).color)), surface = luminance(background);
   return (Math.max(foreground, surface) + .05) / (Math.min(foreground, surface) + .05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
 }
 const detail = page.locator('.balance-breakdown');
 await expect(detail).toBeHidden();
 await page.getByText('Ver desglose', { exact: true }).click();
 await expect(detail).toBeVisible();
 await expect(detail).toContainText('Inicial');
 await expect(detail).toContainText('Aplicado');
 expect(await detail.locator('p').evaluate(element => {
  const box = element.getBoundingClientRect();
  return !!document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('.balance-breakdown');
 })).toBeTruthy();
 await page.getByText('Ver desglose', { exact: true }).click();
 expect((await page.locator('.finance-table tbody tr').first().boundingBox())!.y).toBeLessThan(350);
});


test("historic companies, operation aliases and retired masters stay out of capture lists",async({page})=>{
 await setup(page,{historicalCatalog:true});
 await expect(page.getByRole("list",{name:"Masters disponibles"}).getByRole("button", {name:/^Abrir master de /})).toHaveCount(5);
 await expect(page.getByRole("list",{name:"Masters disponibles"})).not.toContainText("Compliance");
 await navigate(page,"Provisiones");
 const operation=page.getByRole("combobox",{name:"Operación",exact:true});
 await expect(operation.locator("option")).toHaveCount(15);
 const values=await operation.locator("option").evaluateAll(options=>options.map(option=>(option as HTMLOptionElement).value));
 for(const legacy of ["AIR IMPO","SEA IMPO","FDSG"]) expect(values).not.toContain(legacy);
 await navigate(page,"Facturas");
 await page.getByRole("button",{name:"Agregar factura",exact:true}).click();
 const company=page.getByRole("combobox",{name:"Empresa de factura",exact:true});
 await expect(company.locator("option")).toHaveText(["MXG","MXT"]);
 await company.selectOption("MXT");
 await expect(company).toHaveValue("MXT");
});

async function setupMetrics(page: Page, today = "2026-11-17T12:00:00") {
  await page.clock.setFixedTime(new Date(today));
  return page.route("**/api/v1/analytics/overview?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const from = query.get("from_month") ?? "2026-01-01";
    const to = query.get("to_month") ?? "2026-11-01";
    const currency = query.get("currency") ?? "USD";
    const unit = query.get("business_unit");
    const reference = query.get("reference");
    const row = (key: string, operations: number, billed: number, applied = billed) =>
      ({ key, operations, billing: { billed: String(billed), applied: String(applied), invoices: billed ? 1 : 0 } });
    const m01 = row("M01", 3, currency === "USD" ? 250 : 0, currency === "USD" ? 175 : 0);
    const m23 = row("M23", 7, currency === "USD" ? 750 : 10000);
    const summary = unit === "M23" || reference ? { ...m23, key: "" } : row("", 10, currency === "USD" ? 1000 : 10000, currency === "USD" ? 925 : 10000);
    return route.fulfill({
      json: {
        from_month: from, to_month: to, currency, operations_scope: "all", provisions_scope: "all", summary,
        provisions: { balance: currency === "USD" ? "125" : "5000", live: 2, partial: 1, settled: 3 },
        trend: from === to ? [{ ...summary, key: to.slice(0, 7) }]
          : [row("2026-10", 3, currency === "USD" ? 250 : 0), { ...m23, key: "2026-11" }],
        breakdowns: {
          business_unit: unit === "M23" ? [m23] : [m01, m23],
          operation: [row("LI", 7, 500), row("SI", 3, 500, 425)],
          concept: [row("FREIGHT", 0, 1000, 925)],
          supplier: unit === "M23" || currency === "MXN"
            ? [row("Agencia Norte", 0, +m23.billing.billed, +m23.billing.applied)]
            : [row("=Proveedor de prueba", 0, 450, 375), row("Agencia Norte", 0, 425), row("Carga Express", 0, 125)],
          status: [row("IN_TRANSIT", 10, 0)],
          direction: [row("INBOUND", 7, +summary.billing.billed * .75), row("OUTBOUND", 3, +summary.billing.billed * .25)],
          account: [row("67110002", 0, +summary.billing.billed * .6), row("67130000", 0, +summary.billing.billed * .3), row("__unassigned__", 0, +summary.billing.billed * .1)],
          reference: reference ? [{ ...m23, key: "RM-023-M23" }] : [],
        },
      },
    });
  });
}

test("metrics uses January through the current month and offers Spanish month selection", async ({ page }) => {
  await setup(page);
  await setupMetrics(page, "2027-03-15T12:00:00");
  const open = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/analytics/overview"));
  await navigate(page, "Métricas");
  expect(Object.fromEntries(new URL((await open).url()).searchParams)).toMatchObject({ from_month: "2027-01-01", to_month: "2027-03-01" });
  await expect(page.getByRole("button", { name: "Mes inicial Enero 2027" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mes final Marzo 2027" })).toBeVisible();

  await page.getByRole("button", { name: "Mes inicial Enero 2027" }).click();
  const picker = page.getByRole("dialog", { name: "Mes inicial" });
  await expect(picker.getByLabel("Año")).toHaveValue("2027");
  await picker.getByRole("combobox", { name: "Mes" }).selectOption({ label: "Febrero" });
  await picker.getByRole("button", { name: "Aceptar" }).click();
  const applied = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/analytics/overview"));
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  expect(new URL((await applied).url()).searchParams.get("from_month")).toBe("2027-02-01");

  await page.clock.setFixedTime(new Date("2027-04-01T12:00:00"));
  await page.getByRole("button", { name: "Restablecer", exact: true }).click();
  await expect(page.getByRole("button", { name: "Mes inicial Enero 2027" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mes final Abril 2027" })).toBeVisible();
});

test("metrics exposes spend shares, filters the dashboard, and exports the selected breakdown", async ({ page }) => {
  await setup(page);
  await setupMetrics(page);
  await page.getByRole("button", { name: "Ver métricas", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Métricas de logística" })).toBeVisible();
  await expect(page.locator(".metric-billing")).toContainText("1,000.00 USD");
  await expect(page.locator(".metric-matched")).toContainText("92.5 %");
  await expect(page.locator(".metric-matched")).toContainText("75.00 USD por aplicar");
  const insights = page.getByRole("region", { name: "Principales categorías" });
  await expect(insights.getByRole("button", { name: /BU con mayor gasto.*M23/ })).toContainText("75 % de lo facturado");
  await insights.getByRole("button", { name: /Operación más frecuente/ }).click();
  await expect(page.getByRole("button", { name: "Por operación", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("combobox", { name: "Ordenar por", exact: true })).toHaveValue("operations");
  await expect(page.getByRole("region", { name: "Tabla de desglose" }).getByRole("row").nth(1)).toContainText("Terrestre");

  await page.getByRole("button", { name: "Por proveedor", exact: true }).click();
  const exportEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Descargar CSV" }).click();
  const download = await exportEvent;
  expect(download.suggestedFilename()).toBe("masterlogistica-supplier-2026-11-USD.csv");
  const csv = readFileSync((await download.path())!, "utf-8");
  expect(csv).toContain("'=Proveedor de prueba");
  expect(csv).toContain("% de lo facturado");

  await page.getByRole("button", { name: "Por BU", exact: true }).click();
  const drill = page.waitForRequest(url => url.url().includes("business_unit=M23"));
  await page.getByRole("rowheader", { name: "M23" }).getByRole("button").click();
  await drill;
  await expect(page.getByRole("button", { name: "Unidad de negocio", exact: true })).toContainText("M23");
  await expect(page.locator(".metric-billing")).toContainText("750.00 USD");
  await page.getByLabel("Moneda", { exact: true }).selectOption("MXN");
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  await expect(page.locator(".metric-billing")).toContainText("10,000.00 MXN");
  await expect(page.locator(".metric-balance")).toContainText("5,000.00 MXN");
  await expect(page.locator(".metric-volume")).toContainText("7");
  await page.getByRole("button", { name: "Restablecer", exact: true }).click();
  await expect(page.locator(".metric-billing")).toContainText("1,000.00 USD");
  await expect(page.getByRole("button", { name: "Unidad de negocio", exact: true })).toContainText("Todas");
  await page.getByRole("button", { name: "Mes inicial Enero 2026" }).click();
  const monthPicker = page.getByRole("dialog", { name: "Mes inicial" });
  await monthPicker.getByRole("combobox", { name: "Mes" }).selectOption({ label: "Diciembre" });
  await monthPicker.getByRole("button", { name: "Aceptar" }).click();
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("hasta 12 meses");
});

test("metrics searches by reference and carries multiple BU filters to the invoices", async ({ page }) => {
  await setup(page);
  await setupMetrics(page);
  await page.route("**/api/v1/analytics/invoices/query?*", route => route.fulfill({
    json: { items: [demoInvoices[0]], total: 1, limit: 20, offset: 0 },
  }));
  await navigate(page, "Métricas");
  await page.getByRole("button", { name: "Unidad de negocio", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Filtrar Unidad de negocio" });
  await menu.getByRole("checkbox", { name: "Seleccionar todo" }).uncheck();
  await menu.getByRole("checkbox", { name: "M01", exact: true }).check();
  await menu.getByRole("checkbox", { name: "M23", exact: true }).check();
  await menu.getByRole("button", { name: "Aceptar" }).click();
  const search = page.getByRole("searchbox", { name: "Referencia", exact: true });
  await search.fill(" 023 ");
  await search.press("Enter");
  await expect(page.locator(".metric-billing")).toContainText("750.00 USD");
  await expect(page.getByRole("region", { name: "Tabla de desglose" })).toContainText("RM-023-M23");
  const invoices = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/analytics/invoices/query"));
  await page.getByRole("button", { name: "Ver facturas de la selección" }).click();
  const request = await invoices;
  expect(new URL(request.url()).searchParams.get("reference")).toBe("023");
  expect(request.postDataJSON()).toEqual({ filters: { business_unit: ["M01", "M23"] } });
  await expect(page.getByRole("group", { name: "Filtros activos" })).toContainText("BU M01, M23");
  await page.getByRole("button", { name: "Volver a métricas" }).click();
  await expect(search).toHaveValue("023");
});

test("metrics table filters values in its headers and toggles the controls with the shortcut", async ({ page }) => {
  await setup(page);
  await setupMetrics(page);
  await navigate(page, "Métricas");
  await page.getByRole("button", { name: "Por BU", exact: true }).click();
  const table = page.getByRole("region", { name: "Tabla de desglose" });
  await table.getByRole("button", { name: "Filtrar Unidad de negocio", exact: true }).click();
  const unitFilter = table.getByRole("dialog", { name: "Filtrar Unidad de negocio" });
  await unitFilter.getByRole("checkbox", { name: "Seleccionar todo" }).uncheck();
  await unitFilter.getByRole("searchbox").fill("M23");
  await expect(unitFilter.getByRole("checkbox", { name: "M01", exact: true })).toHaveCount(0);
  await unitFilter.getByRole("checkbox", { name: "M23", exact: true }).check();
  await unitFilter.getByRole("button", { name: "Aceptar" }).click();
  await expect(table.getByRole("rowheader", { name: "M23" })).toBeVisible();
  await expect(table.getByRole("rowheader", { name: "M01" })).toHaveCount(0);
  await expect(page.locator(".metric-billing")).toContainText("1,000.00 USD");
  await table.getByRole("button", { name: "Filtrar Operaciones", exact: true }).click();
  const operationFilter = table.getByRole("dialog", { name: "Filtrar Operaciones", exact: true });
  await operationFilter.getByRole("checkbox", { name: "7", exact: true }).uncheck();
  await operationFilter.getByRole("button", { name: "Aceptar" }).click();
  await expect(table).toContainText("Sin filas con estos filtros de columna");
  await page.keyboard.press("Control+Shift+L");
  const toggle = page.getByRole("button", { name: "Filtros de columna", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(table.getByRole("rowheader", { name: "M01" })).toBeVisible();
  await toggle.click();
  await expect(table.getByRole("button", { name: "Filtrar Operaciones", exact: true })).toBeVisible();
});

test("supplier charts compare billed, applied and pending amounts and open the filtered invoices", async ({ page }) => {
  await setup(page);
  await setupMetrics(page);
  await page.route("**/api/v1/analytics/invoices/query?*", route => route.fulfill({
    json: { items: [demoInvoices[0]], total: 1, limit: 20, offset: 0 },
  }));
  await navigate(page, "Métricas");
  const comparison = page.getByRole("region", { name: "Comparación por proveedor" });
  const high = comparison.getByRole("region", { name: "Mayores importes" });
  const low = comparison.getByRole("region", { name: "Menores importes" });
  await expect(high.getByRole("button").first()).toHaveText(/Proveedor de prueba.*450.00 USD/);
  await expect(low.getByRole("button").first()).toHaveText(/Carga Express.*125.00 USD/);
  await comparison.getByRole("button", { name: "Aplicado a provisiones" }).click();
  await expect(high.getByRole("button").first()).toHaveText(/Agencia Norte.*425.00 USD/);
  await comparison.getByRole("button", { name: "Pendiente de aplicar" }).click();
  await expect(high.getByRole("button").first()).toHaveText(/Proveedor de prueba.*75.00 USD/);
  await expect(low.getByRole("button").first()).toContainText("0.00 USD");

  const invoices = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/analytics/invoices/query"));
  await high.getByRole("button").first().click();
  const request = await invoices;
  const params = new URL(request.url()).searchParams;
  expect(Object.fromEntries(params)).toMatchObject({
    currency: "USD", from_month: "2026-01-01", to_month: "2026-11-01",
  });
  expect(request.postDataJSON()).toEqual({ filters: { supplier_name: ["=Proveedor de prueba"] } });
  await expect(page.getByRole("group", { name: "Filtros activos" })).toContainText("Proveedor =Proveedor de prueba");
  await expect(page.locator(".finance-table")).toBeVisible();
  await page.getByRole("button", { name: "Volver a métricas" }).click();
  await expect(comparison).toBeFocused();
  await expect(comparison.getByRole("button", { name: "Pendiente de aplicar" })).toHaveAttribute("aria-pressed", "true");

  await page.getByLabel("Moneda", { exact: true }).selectOption("MXN");
  await page.getByRole("button", { name: "Aplicar", exact: true }).click();
  await comparison.getByRole("button", { name: "Facturado", exact: true }).click();
  await expect(comparison.getByRole("region", { name: "Importe del proveedor" })).toContainText("10,000.00 MXN");
});

test("metrics stays within a desktop viewport and opens the selected monthly report", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await setup(page);
  await setupMetrics(page);
  await navigate(page, "Métricas");
  await expect(page.locator(".metric-billing")).toContainText("1,000.00 USD");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  const trend = page.getByRole("region", { name: "Tendencia mensual" });
  await trend.getByRole("button", { name: "Operaciones", exact: true }).click();
  const october = trend.getByRole("button", { name: /octubre de 2026: 3 operaciones/i });
  await october.focus();
  await page.keyboard.press("Enter");
  await expect(october).toHaveAttribute("aria-pressed", "true");
  await expect(trend.locator(".trend-selection")).toContainText("3 operaciones");
  await trend.getByRole("button", { name: "Ver solo este mes" }).click();
  await expect(page.getByRole("button", { name: "Mes inicial Octubre 2026" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mes final Octubre 2026" })).toBeVisible();
  await expect(trend.getByRole("button", { name: "Ver solo este mes" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.getByRole("button", { name: "Ir al reporte mensual" }).click();
  await expect(page.getByRole("heading", { name: "Reporte mensual", exact: true })).toBeVisible();
  await expect(page.getByLabel("Mes", { exact: true })).toHaveValue("2026-10");
});

test("metrics filter menus stay inside a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await setupMetrics(page);
  await page.getByRole("button", { name: "Ver métricas", exact: true }).click();
  await page.getByRole("button", { name: "Tipo de operación", exact: true }).click();
  const filters = page.getByRole("dialog", { name: "Filtrar Tipo de operación" });
  await expect(filters).toBeVisible();
  const bounds = (await filters.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test("metrics demo splits shared BU and preserves the original invoice", () => {
  const reference = "RM1-0041LI26-M19 / M45 /M23-MAT.1";
  expect(metricBusinessUnits("M00", reference)).toEqual(["M19", "M23", "M45"]);
  expect(metricBusinessUnits("M19", "RM1-0040LI26-M19-M46-M19-MAT.1")).toEqual(["M19", "M46"]);
  const invoice = demoInvoices[0];
  const line = invoice.lines[0];
  const original = { ...line };
  try {
    Object.assign(line, { reference, net_amount: "100", applied_amount: "50" });
    const query = { from_month: "2026-10", to_month: "2026-10", currency: "USD" as const,
      company: "", reference, business_unit: [], operation_code: [] };
    const data = demoAnalytics(query);
    expect(data.summary.billing).toMatchObject({ billed: "100.0000", applied: "50.0000", invoices: 1 });
    expect(Object.fromEntries(data.breakdowns.business_unit.map(row => [row.key, row.billing?.billed]))).toEqual({
      M19: "33.3334", M23: "33.3333", M45: "33.3333",
    });
    const filtered = demoAnalytics({ ...query, business_unit: ["M23", "M45"] });
    expect(filtered.summary.billing).toMatchObject({ billed: "66.6666", applied: "33.3333", invoices: 1 });
    const rows = demoAnalyticsInvoices({ ...query, business_unit: "", operation_code: "", company_code: "" },
      { business_unit: ["M19", "M23", "M45"] }).rows;
    expect(rows[0].selection).toMatchObject({ net_amount: "100.0000", line_ids: [line.id] });
    expect(line.net_amount).toBe("100");
  } finally {
    Object.assign(line, original);
  }
});

test("home shows per-master alert counters and a color-coded reference review dialog", async ({ page }) => {
  const deni = demoOwners.find(o => o.display_name === "DENI")!;
  const mag = demoOwners.find(o => o.display_name === "MAG")!;
  const nat = demoOwners.find(o => o.display_name === "NAT")!;
  const valid = "RM3-0001SI26-M23-MAT";
  const records: ReferenceEntry[] = [
    { id: "deni-1", owner_id: deni.id, master: deni.display_name, reference: valid, sec: "10", row: 11 },
    { id: "deni-2", owner_id: deni.id, master: deni.display_name, reference: valid.toLowerCase(), sec: "11", row: 12 },
    { id: "deni-3", owner_id: deni.id, master: deni.display_name, reference: "RM3-0002XX26-M23-MAT", sec: "12", row: 13 },
    { id: "deni-4", owner_id: deni.id, master: deni.display_name, reference: valid + ".1", sec: "13", row: 14 },
    { id: "deni-5", owner_id: deni.id, master: deni.display_name, reference: "RM1-0040LI26-M19-M46-MAT.1", sec: "14", row: 15 },
    { id: "deni-6", owner_id: deni.id, master: deni.display_name, reference: "RM1-0041LI26-M19 / M45 /M23-MAT.1", sec: "15", row: 16 },
    { id: "mag-1", owner_id: mag.id, master: mag.display_name, reference: valid, sec: "3", row: 5 },
    { id: "mag-2", owner_id: mag.id, master: mag.display_name, reference: "RM1-0003XX26-M23-MAT", sec: "4", row: 6 },
    { id: "nat-1", owner_id: nat.id, master: nat.display_name, reference: "RM5-0123-PI26-M46-MAI", sec: "8", row: 9 },
  ];
  await setup(page, { referenceEntries: records });
  const deniButton = page.getByRole("button", { name: "Ver avisos de DENI: 3", exact: true });
  await expect(deniButton.locator("strong")).toHaveText("3");
  await expect(deniButton.locator("span")).toHaveText("avisos");
  await expect(deniButton).toHaveClass(/has-duplicates/);
  await expect(page.getByRole("button", { name: "Ver avisos de MAG: 2", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ver avisos de ANDREA: 0", exact: true })).toHaveClass(/is-clear/);
  await expect(page.getByRole("button", { name: "Ver avisos de NAT: 0", exact: true })).toHaveClass(/is-clear/);
  await deniButton.click();
  const dialog = page.getByRole("dialog", { name: "Avisos de DENI" });
  await expect(dialog).toBeVisible();
  const table = dialog.getByRole("table", { name: "Referencias con avisos" });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.locator(".duplicate-reason")).toHaveCount(2);
  await expect(table.locator(".format-reason")).toHaveCount(2);
  await expect(table).toContainText("MAG · SEC 3, fila Excel 5");
  await expect(table).toContainText("Modalidad no reconocida: XX");
  await expect(table).not.toContainText(valid + ".1");
  await dialog.getByRole("button", {name:"Duplicadas 2",exact:true}).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await dialog.getByRole("button", {name:"Formato 2",exact:true}).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await dialog.getByRole("searchbox", {name:"Buscar referencia o SEC"}).fill("0002XX");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table).toContainText("Fila Excel 13");
  await dialog.getByRole("button", {name:"Cerrar", exact:true}).click();
  await expect(deniButton).toBeFocused();
  await page.getByRole("button", {name:"Ver avisos de ANDREA: 0",exact:true}).click();
  const clean = page.getByRole("dialog", {name:"Avisos de ANDREA"});
  await expect(clean.getByText("Sin avisos",{exact:true})).toBeVisible();
  await clean.getByRole("button", {name:"Cerrar",exact:true}).click();
  await deniButton.click();
  await dialog.getByRole("button",{name:"Abrir master",exact:true}).click();
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", deni.id);
});

test("home alerts distinguish a failed request from zero and support retry and pagination", async ({ page }) => {
  await setup(page);
  const deni = demoOwners.find(o => o.display_name === "DENI")!;
  let calls = 0;
  await page.route("**/api/v1/masters/reference-entries", async route => {
    if (calls++ === 0) return route.fulfill({status:503,json:{detail:"Unavailable"}});
    return route.fulfill({json:Array.from({length:45}, (_, i) => ({
      id:"entry-"+i, owner_id:deni.id, master:"DENI", reference:"RM3-0"+String(i).padStart(3,"0")+"XX26-M23-MAT", sec:String(i+1),
    }))});
  });
  await page.reload();
  await expect(page.getByRole("button",{name:"Reintentar avisos"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Avisos de DENI no disponibles",exact:true})).toBeDisabled();
  await page.getByRole("button",{name:"Reintentar avisos"}).click();
  await page.getByRole("button",{name:"Ver avisos de DENI: 45",exact:true}).click();
  const dialog = page.getByRole("dialog",{name:"Avisos de DENI"});
  await expect(dialog.getByRole("table").locator("tbody tr")).toHaveCount(40);
  await expect(dialog.getByText("1–40 de 45",{exact:true})).toBeVisible();
  await dialog.getByRole("button",{name:"Siguiente",exact:true}).click();
  await expect(dialog.getByRole("table").locator("tbody tr")).toHaveCount(5);
  await expect(dialog.getByText("41–45 de 45",{exact:true})).toBeVisible();
  await expect(dialog.getByRole("button",{name:"Siguiente",exact:true})).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("home counters refresh after a linked Excel update", async ({ page }) => {
  const deni = demoOwners.find(o=>o.display_name==="DENI")!;
  await setup(page, {homeOwners: [{...deni,source_workbook:"Master DENI.xlsx"}]});
  await expect(page.getByRole("button",{name:"Ver avisos de DENI: 0",exact:true})).toBeVisible();
  let confirmed = false;
  await page.route("**/api/v1/masters/reference-entries", async route => route.fulfill({json:confirmed ? [
    {id:"new-row",owner_id:deni.id,master:"DENI",reference:"REFERENCIA EXTRAÑA",sec:"99",row:100},
  ] : []}));
  await page.route("**/api/v1/masters/import/workbook/source-preview?*", route => route.fulfill({json:{
    sheet:"Master template",sheets:["Master template"],counts:{NEW:1,UPDATE:0,REVIEW:0,UNCHANGED:0},review_token:"review",
  }}));
  await page.route("**/api/v1/masters/import/workbook/confirm", route => {
    confirmed = true;
    return route.fulfill({json:{sheet:"Master template",imported:1,updated:0,pending:0,unchanged:0},status:201});
  });
  await page.getByRole("button",{name:"Actualizar todos desde Excel",exact:true}).click();
  const batch = page.getByRole("dialog",{name:"Actualizar todos desde Excel"});
  await expect(batch.getByRole("status")).toHaveText("1 de 1 masters actualizados");
  await batch.getByRole("button",{name:"Cerrar",exact:true}).click();
  const counter = page.getByRole("button",{name:"Ver avisos de DENI: 1",exact:true});
  await expect(counter).toHaveClass(/has-format/);
  await expect(counter.locator("strong")).toHaveText("1");
  await expect(counter.locator("span")).toHaveText("aviso");
  await counter.click();
  await expect(page.getByRole("dialog",{name:"Avisos de DENI"})).toContainText("REFERENCIA EXTRAÑA");
});

test("metrics keeps flow last and opens the account-specific invoice view", async ({ page }) => {
  await setup(page);
  await setupMetrics(page);
  await page.route("**/api/v1/analytics/invoices/query?*", route => route.fulfill({
    json: { items: [demoInvoices[0]], total: 1, limit: 20, offset: 0 },
  }));
  await navigate(page, "Métricas");
  const categories = page.getByRole("group", { name: "Desglosar por" });
  const flowButton = page.getByRole("button", { name: "Por flujo", exact: true });
  await expect(page.getByRole("button", { name: "Por BU", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(categories.getByRole("button").last()).toHaveText("Por flujo");
  await flowButton.click();
  await expect(flowButton).toHaveAttribute("aria-pressed", "true");
  const flow = page.getByRole("region", { name: "Tabla de desglose" });
  await expect(flow).toContainText("INBOUND (IMPO)");
  await expect(flow).toContainText("OUTBOUND (EXPO)");
  const accounts = page.getByRole("region", { name: "Cuentas contables", exact: true });
  await expect(accounts).toContainText("2 cuentas");
  await expect(accounts).toContainText("90 %");
  await expect(accounts.getByRole("row", { name: /67110002/ })).toContainText("600.00 USD");
  await expect(accounts).toContainText("Sin cuenta asignada");
  const invoices = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/analytics/invoices/query"));
  await accounts.getByRole("button", { name: "Ver facturas de cuenta 67110002" }).click();
  expect((await invoices).postDataJSON()).toEqual({ filters: { account_code: ["67110002"] } });
  await expect(page.getByRole("group", { name: "Filtros activos" })).toContainText("Cuenta contable 67110002");
});

test("metrics and invoice imports do not offer recovery of historical AE accounts", async ({ page }) => {
  await setup(page);
  await setupMetrics(page);
  await page.route("**/api/v1/finance/import/preview", route => route.fulfill({
    json: {
      sheet: "CONSOLIDADO 2026", row_count: 1, invoice_count: 1,
      counts: { READY: 0, REVIEW: 0, DUPLICATE: 1, OUTSIDE: 0 },
      companies: ["MXG"], suppliers: ["DEMO"],
      account_summary: {
        distinct_accounts: 1, assigned_rows: 1, unassigned_rows: 0,
        recoverable_invoices: 1, recoverable_lines: 1,
        review_invoices: 0, complete_invoices: 0,
      },
      groups: [{
        key: "old-invoice", invoice_number: "OLD-1", supplier_name: "Demo", source_supplier: "DEMO",
        source_company: "MXG", company: "MXG", status: "DUPLICATE", usd_amount: "100", issues: [],
        account_update_count: 1, account_recovery_status: "READY",
        source_periods: ["2026-10-01"],
        rows: [{ row: 2, reference: row.reference_raw, charge_code: "FREIGHT", account_code: "67110002",
          usd_amount: "100", issue_date: "2026-10-01", reference_match: { status: "MATCHED" } }],
      }],
    },
  }));
  await page.route("**/api/v1/finance/import/accounts/confirm", () => {
    throw new Error("Historical account recovery must not be called by the UI");
  });
  await navigate(page, "Métricas");
  await expect(page.getByRole("region", { name: "Cuentas contables", exact: true })).toContainText("Sin cuenta asignada");
  await expect(page.getByRole("button", { name: /Actualizar cuentas desde Excel/ })).toHaveCount(0);
  await navigate(page, "Consolidar");
  await expect(page.getByRole("heading", { name: "Consolidar facturas", exact: true })).toBeVisible();
  await page.getByLabel("Archivo consolidado (.xlsx)").setInputFiles({
    name: "consolidado.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from("synthetic upload; parser tested on backend"),
  });
  await expect(page.getByLabel("Revisión de cuentas contables")).toContainText("1 cuenta en el Excel");
  await expect(page.getByRole("button", { name: "Consolidar 0 facturas" })).toBeDisabled();
  await expect(page.getByRole("button", { name: /Recuperar cuentas AE/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ya registradas 1", exact: true })).toBeVisible();
  await expect(page.getByText("Cuenta 67110002", { exact: false })).toBeVisible();
});

test("enterprise Inicio queues preserve the month and exact pending status", async ({page})=>{
  await setup(page);
  const invoiceRequest = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/finance/invoices") && new URL(req.url()).searchParams.get("status")==="UNDER_REVIEW");
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  await page.getByRole("button",{name:/Facturas por aplicar/}).click();
  const q = new URL((await invoiceRequest).url()).searchParams;
  expect(q.get("from_month")).toBe("2026-10-01");
  expect(q.get("to_month")).toBe("2026-10-01");
  await expect(page.locator(".home-queue-banner")).toContainText("Facturas por aplicar");
  await navigate(page,"Inicio");
  await page.route("**/api/v1/finance/balances/query?**",route=>route.fulfill({json:{items:demoReport.balances.filter(b=>["OPEN","PARTIALLY_MATCHED"].includes(b.status)),total:3,totals:demoReport.totals}}));
  const provisionRequest = page.waitForRequest(req=>new URL(req.url()).pathname.endsWith("/finance/balances/query"));
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  await page.getByRole("button",{name:/Provisiones vivas/}).click();
  const req = await provisionRequest;
  expect(new URL(req.url()).searchParams.get("month")).toBe("2026-10-01");
  expect(req.postDataJSON()).toEqual({filters:{status:["OPEN","PARTIALLY_MATCHED"]}});
  await expect(page.locator(".home-queue-banner")).toContainText("Provisiones vivas");
  await page.getByRole("button",{name:"Ver todos",exact:true}).click();
  await expect(page.locator(".home-queue-banner")).toHaveCount(0);
});

test("enterprise aviso opens its row by id and lands directly on the reference cell", async({page})=>{
  await setup(page,{referenceEntries:[{id:row.id,owner_id:owner.id,master:"DENI",reference:row.reference_raw+".BAD",sec:"1"}]});
  await page.getByRole("button",{name:"Ver avisos de DENI: 1",exact:true}).click();
  await page.getByRole("button",{name:/Ir a la celda de/}).click();
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", owner.id);
  await expect(page.locator(".active-cell")).toHaveAttribute("data-field","reference_raw");
  await expect(page.locator(".active-cell")).toContainText(row.reference_raw);
});

test("enterprise Ctrl K opens an authorized master or searches invoice folios", async ({page})=>{
  await setup(page);
  await page.keyboard.press("Control+k");
  const input=page.getByLabel("Buscar referencia en todos los masters");
  await input.fill("master DENI");
  await page.getByRole("option",{name:/Abrir master DENI/}).click();
  await expect(selectedOwner(page)).toHaveAttribute("data-owner-id", owner.id);
  await expect(page.locator(".sheet-scroll")).toBeVisible();
  await page.keyboard.press("Control+k");
  await input.fill("factura PRUEBA-52");
  const request = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/finance/invoices") && new URL(req.url()).searchParams.get("q")==="PRUEBA-52");
  await page.getByRole("option",{name:/Buscar facturas: PRUEBA-52/}).click();
  expect(new URL((await request).url()).searchParams.get("from_month")).toMatch(/-01-01$/);
  await expect(page.getByRole("heading",{name:"Facturas",exact:true})).toBeVisible();
});

test("provision simulator keeps tariffs private, separates concepts and checks later invoices",async({page})=>{
  await setup(page);
  await navigate(page,"Provisiones");
  const url="**/api/v1/finance/provisions/simulation?*";
  const visits:string[]=[];
  await page.route(url,route=>{
    const req=route.request();
    const month=new URL(req.url()).searchParams.get("month")!;
    visits.push(req.method()+" "+month);
    const entry={id:"a",company:"MXG",owner:"Analista",reference:"TEST-001",date:month,
      carrier:"Carga",origin:"AAA",destination:"BBB",operation:"LI",sample:10,route_match:true,
      issue:"",weight:"2.5000",missed:[],charges:[
        {supplier_id:"b",supplier:"Agencia",concept:"BROKER",matches:7,invoices:[],registered:[],later:["B-2"]},
        {supplier_id:"f",supplier:"Carga",concept:"FREIGHT",matches:10,invoices:["F-1","F-2"],registered:[],later:[]},
        {supplier_id:"s",supplier:"Patio",concept:"STORAGE",matches:3,invoices:[],registered:[{amount:"8.75",currency:"MXN",draft:false}],later:[]}]};
    return route.fulfill({json:{month,history_from:"2026-01-01",items:[entry,{...entry,id:"b",reference:"TEST-002",owner:"Otra",charges:[],issue:"Referencia repetida"}]}});
  });
  await page.getByRole("button",{name:"Simular provisiones"}).click();
  const panel=page.getByRole("dialog",{name:"Simulador de provisiones"});
  await expect(panel).toContainText("TEST-001");
  await expect(panel).toContainText("1 con factura identificada");
  await expect(panel).toContainText("1 referencia");
  await expect(panel).toContainText("Simulación de cierre");
  await panel.locator("input[type=month]").fill("2027-01");
  await panel.getByRole("button",{name:"Simular",exact:true}).click();
  await expect(panel).toContainText("2027-01");
  await expect(panel.getByRole("checkbox")).toHaveCount(1);
  await expect(panel).toContainText("F-1, F-2");
  await expect(panel).toContainText("8.75 MXN");
  await panel.getByRole("button",{name:"Tarifas",exact:true}).click();
  await panel.getByRole("button",{name:"Pegar desde Excel"}).click();
  const paste=panel.getByLabel("Tarifas desde Excel");
  await paste.fill("incorrecta");
  await panel.getByRole("button",{name:"Aplicar tarifas"}).click();
  await expect(panel.getByRole("alert")).toContainText("fila 1");
  const previous="MXG\tAgencia\tBROKER\tLI\tAAA\tBBB\t2026-01\t2026-12\tUSD\tKG\t30";
  await paste.fill(previous+"\nMXG\tOther\tBROKER\tLI\tAAA\tBBB\t2026-01\t2026-12\t\tSERVICIO\t");
  await panel.getByRole("button",{name:"Aplicar tarifas"}).click();
  await expect(panel).toContainText("Provisional dic. 2026");
  await expect(panel.getByRole("checkbox")).not.toBeChecked();
  await panel.getByRole("checkbox").check();
  await expect(panel).toContainText("75.00 USD");
  await panel.getByRole("button",{name:"Comparar con el cierre"}).click();
  await expect(panel).toContainText("1 de 1 sugerencias");
  await expect(panel).toContainText("B-2");
  await page.screenshot({path:"test-results/simulator.png",animations:"disabled"});
  const download=page.waitForEvent("download");
  await panel.getByRole("button",{name:"Exportar selección"}).click();
  const data=readFileSync(await (await download).path(),"utf8");
  expect(data).toContain("Agencia\tBROKER\tUSD\t75.00");expect(data).not.toContain("FREIGHT");
  await panel.getByRole("checkbox").uncheck();
  await panel.getByRole("button",{name:/TEST-002/}).click();
  await expect(panel).toContainText("Referencia repetida");
  await panel.getByRole("button",{name:"Tarifas",exact:true}).click();
  await panel.getByRole("button",{name:"Pegar desde Excel"}).click();
  const january="MXG\tAgencia\tBROKER\tLI\tAAA\tBBB\t2027-01\t2027-12\tMXN\tSERVICIO\t42.55";
  await paste.fill(previous+"\n"+january);
  await panel.getByRole("button",{name:"Aplicar tarifas"}).click();
  await expect(panel).toContainText("Tarifa vigente");
  await panel.getByRole("checkbox").check();
  await expect(panel).toContainText("42.55 MXN");
  await expect(panel).toContainText("0.00 USD");
  await panel.getByRole("checkbox").uncheck();
  await panel.getByRole("button",{name:"Tarifas",exact:true}).click();
  await panel.getByRole("button",{name:"Pegar desde Excel"}).click();
  await paste.fill(january+"\n"+january);
  await panel.getByRole("button",{name:"Aplicar tarifas"}).click();
  await expect(panel).toContainText("Varias tarifas");
  await expect(panel.getByRole("checkbox")).toBeDisabled();
  await panel.getByLabel("Estado de la simulación").selectOption("review");
  await panel.getByLabel("Importe de BROKER").pressSequentially("12.34");
  await panel.getByLabel("Moneda de BROKER").selectOption({label:"USD"});
  // Resolving this item removes it from the review filter immediately.
  await panel.getByRole("checkbox").click();
  await expect(panel).toContainText("12.34 USD");
  await panel.getByLabel("Estado de la simulación").selectOption("all");
  await panel.getByLabel("Importe de BROKER").fill("80.75");
  await expect(panel.getByRole("checkbox")).not.toBeChecked();
  await panel.getByRole("checkbox").check();
  await expect(panel).toContainText("80.75 USD");
  await panel.getByRole("checkbox").uncheck();
  await panel.getByRole("button",{name:"Tarifas",exact:true}).click();
  await panel.getByRole("button",{name:"Pegar desde Excel"}).click();
  await paste.fill(january);
  await panel.getByRole("button",{name:"Aplicar tarifas"}).click();
  await expect(panel.getByLabel("Importe de BROKER")).toHaveValue("80.75");
  page.once("dialog",d=>d.accept());
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(visits).toHaveLength(2);
  expect(visits[1]).toBe("GET 2027-01-01");
});

test("rate catalog previews raw files, groups routes and reuses confirmed prices",async({page})=>{
  await setup(page);
  await navigate(page,"Provisiones");
  let catalog={revision:0,rates:[] as unknown[],offers:[] as unknown[]};
  const offer={supplier:"Test",operation:"LI",origin:"AAA",destination:"BBB",unit:"SERVICIO",
    detail:"Normal",validity:"",currency:"",price:"36.75",source:"bid.xlsx · Data · 3"};
  await page.route("**/api/v1/finance/provisions/simulation?*",route=>{
    const month=new URL(route.request().url()).searchParams.get("month")!;
    const charge={supplier_id:"s",supplier:"Test Transport",concept:"FREIGHT",matches:9,
      invoices:[],registered:[],later:[]};
    const entry={company:"MXG",owner:"Test",date:month,carrier:"Test",origin:"AAA",destination:"BBB",
      operation:"LI",sample:12,route_match:true,issue:"",weight:null,missed:[],charges:[charge]};
    const data=Array.from({length:35},(_,i)=>({...entry,id:String(i),reference:"TEST-"+(100+i),
      owner:i===0?"Second":"Test"}));
    const extra=[
      {...entry,id:"other",reference:"TEST-500",company:"MXT"},
      {...entry,id:"check",reference:"TEST-600",charges:[charge,{...charge,supplier_id:"a",supplier:"Two"}]},
      {...entry,id:"billed",reference:"TEST-700",charges:[{...charge,invoices:["F1"]}]},
    ];
    return route.fulfill({json:{month,catalog,history_from:"2025-10-01",items:[...data,...extra]}});
  });
  await page.route("**/api/v1/finance/provisions/tariffs/preview",route=>{
    expect(route.request().postData()).toBe("test blob");
    return route.fulfill({json:{offers:[offer],rates:[],books:1,ignored:2,skipped:["empty.xlsx"],invalid:0,examples:[]}});
  });
  await page.route("**/api/v1/finance/provisions/tariffs",route=>{
    const changes=route.request().postDataJSON();
    expect(changes.revision).toBe(catalog.revision);
    catalog={revision:catalog.revision+1,rates:catalog.rates.concat(changes.rates),offers:catalog.offers.concat(changes.offers)};
    return route.fulfill({json:catalog});
  });
  await page.getByRole("button",{name:"Simular provisiones"}).click();
  const panel=page.getByRole("dialog",{name:"Simulador de provisiones"});
  await panel.getByRole("button",{name:"Completar por ruta"}).click();
  await expect(panel.locator("tbody tr")).toHaveCount(3);
  await panel.getByLabel("Archivo de tarifas").setInputFiles({name:"sample.zip",mimeType:"application/zip",buffer:Buffer.from("test blob")});
  await expect(panel).toContainText("Ofertas por revisar · 1");
  page.once("dialog",d=>d.accept());
  await panel.getByRole("button",{name:"Guardar ofertas"}).click();
  await expect(panel).toContainText("38 requieren tarifa");
  await panel.getByRole("button",{name:"Completar por ruta"}).click();
  await page.screenshot({path:"test-results/rate-groups.png",animations:"disabled"});
  const row=panel.locator("tbody tr").filter({hasText:"MXG"}).filter({hasText:"Test Transport"});
  await row.getByRole("button",{name:"Ofertas · 1"}).click();
  page.once("dialog",d=>d.accept());
  await panel.getByRole("button",{name:"Elegir"}).click();
  await expect(row.getByLabel("Precio para Test Transport")).toHaveValue("36.75");
  await panel.getByRole("button",{name:"Guardar y aplicar"}).click();
  await expect(panel.getByRole("alert")).toContainText("moneda");
  await row.getByLabel("Moneda para Test Transport").selectOption("USD");
  page.once("dialog",d=>d.accept());
  await panel.getByRole("button",{name:"Guardar y aplicar"}).click();
  await expect(panel).toContainText("35 listos para incluir");
  await panel.getByLabel("Master del escenario").selectOption({label:"Test"});
  await panel.getByRole("button",{name:"Incluir 34 con tarifa"}).click();
  await expect(panel).toContainText("1,249.50 USD");
  await panel.getByRole("button",{name:"Desmarcar filtrados"}).click();
  await panel.getByRole("button",{name:"Cerrar simulador"}).click();
  await page.getByRole("button",{name:"Simular provisiones"}).click();
  await panel.getByRole("button",{name:"Incluir 35 con tarifa"}).click();
  await expect(panel).toContainText("1,286.25 USD");
  expect(catalog.rates).toHaveLength(1);
  await page.screenshot({path:"test-results/rate-month.png",animations:"disabled"});
});

test("rate catalog reuses a common price only within a supplier, company, operation and concept",async({page})=>{
  await setup(page);
  await navigate(page,"Provisiones");
  await page.route("**/api/v1/finance/provisions/simulation?*",route=>{
    const month=new URL(route.request().url()).searchParams.get("month")!;
    const entry={owner:"Example",date:month,carrier:"Example",origin:"AAA",
      sample:10,route_match:true,issue:"",weight:null,missed:[]};
    const items=[
      ["BBB","MXG","SI","BROKER","Test"],["CCC","MXG","SI","BROKER","Test"],
      ["DDD","MXT","SI","BROKER","Test"],["EEE","MXG","LI","BROKER","Test"],
      ["FFF","MXG","SI","STORAGE","Test"],["GGG","MXG","SI","BROKER","Other"],
    ].map(([destination,company,operation,concept,supplier],i)=>({...entry,destination,company,operation,
      id:String(i),reference:"TEST-"+i,charges:[{supplier_id:supplier,supplier,concept,matches:8,
        invoices:[],registered:[],later:[]}]}));
    return route.fulfill({json:{month,history_from:"2025-12-01",items}});
  });
  await page.getByRole("button",{name:"Simular provisiones"}).click();
  const panel=page.getByRole("dialog",{name:"Simulador de provisiones"});
  await panel.getByRole("button",{name:"Completar por ruta"}).click();
  const row=panel.locator("tbody tr").filter({hasText:"BBB"});
  await row.getByLabel("Precio para Test").fill("15");
  await row.getByLabel("Moneda para Test").selectOption("MXN");
  page.once("dialog",d=>d.accept());
  await row.getByRole("button",{name:"Repetir en 1"}).click();
  await expect(panel).toContainText("2 grupos · 2 cargos");
  await panel.getByRole("button",{name:"Aplicar tarifas"}).click();
  await panel.getByRole("button",{name:"Incluir 2 con tarifa"}).click();
  await expect(panel).toContainText("30.00 MXN");
  await expect(panel).toContainText("4 requieren tarifa");
});

test("monthly close separates pending work and requires confirmation",async({page})=>{
  await setup(page);
  await navigate(page,"Provisiones");
  let writes=0;
  const rows=Array.from({length:12},(_,i)=>({
    key:String(i),reference:"TEST-00"+(i+1),owner:"Logística",company:"MXG",carrier:"Transportista de prueba",
    supplier:"Transportista de prueba",supplier_id:"test",operation:"LI",concept:i===1?null:"FREIGHT",original:i%2?"M19":"M00",unit:"M19",
    currency:"USD",amount:"800",account:"100010",usd:"800",billed:"160",balance:"640",invoices:["TEST-F"+i],
    date:"2026-10-10",state:i===1?"review":i===2?"booked":"ready",reason:i===1?"Indica el servicio del proveedor.":"",
    source:"Embarque"
  }));
  await page.route("**/api/v1/finance/monthly-close/*",async route=>{
    if(route.request().url().endsWith("/confirm"))writes++;
    await route.fulfill({json:{rows,ready:10,added:"6400",carried:"640",total:"7040",review:1,token:"test",
      groups:[{account:"100010",flow:"I",company:"MXG",total:"3200",count:5,
        units:[{unit:"M19",percent:"100",target:"3200",actual:"3200",difference:"0"}]}]}});
  });
  await page.getByRole("button",{name:"Preparar cierre"}).click();
  const panel=page.getByRole("dialog",{name:"Cierre de provisiones"});
  await expect(panel).toContainText("7,040.00");
  await page.screenshot({path:"test-results/monthly-close.png"});
  await panel.getByRole("button",{name:"TEST-001",exact:true}).click();
  await expect(panel.locator("aside")).toContainText("TEST-F0");
  await panel.getByRole("button",{name:"Cerrar detalle"}).click();
  await panel.getByRole("button",{name:/Completar servicios/}).click();
  const service=panel.locator(".services select").first();
  await service.selectOption("BROKER");
  await expect(panel.getByRole("button",{name:/Aplicar a 1 fila/})).toBeEnabled();
  await service.selectOption("");
  await panel.getByRole("button",{name:"Distribución BU"}).click();
  await expect(panel.locator(".groups")).toContainText("3,200.00");
  await panel.locator("nav").getByRole("button",{name:/Por revisar/}).click();
  await expect(panel.locator("tbody tr")).toHaveCount(1);
  await panel.getByRole("button",{name:/Registrar listas/}).click();
  await expect(panel).toContainText("incluso las ocultas");
  await panel.getByRole("button",{name:"Volver",exact:true}).click();
  await panel.getByRole("button",{name:"Cerrar",exact:true}).click();
  expect(writes).toBe(0);
});
