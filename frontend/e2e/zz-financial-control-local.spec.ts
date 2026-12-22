import { test, expect } from "@playwright/test";

test("financial control uses the ledger, retains the period and opens queue and account details", async ({page})=>{
  const owner = "f0000000-0000-0000-0000-000000000002";
  const supplier = "f0000000-0000-0000-0000-000000000003";
  const month = "2024-04", period = month+"-01";
  const rows = [];
  for (let i=0;i<3;i++){
    const reference = "DEMO-CONTROL-"+i;
    const response = await page.request.post("/api/v1/shipments", {data:{
      owner_id:owner, company_code:"MXG",process_code:"RM",operation_code:"SI",reference_year:2024,
      business_unit:i===2?"M19":"M23",reference_raw:reference
    }});
    expect(response.status()).toBe(201);
    rows.push(await response.json());
  }
  for(const [index, amount, currency, origin] of [[0,120,"USD","2024-01-01"],[2,900,"MXN",period]] as const){
    const response = await page.request.post("/api/v1/finance/provisions",{data:{
      shipment_id:rows[index].id,supplier_id:supplier,charge_code:"FREIGHT",provision_date:origin,
      currency,amount,extra_charges:0
    }});
    expect(response.status()).toBe(201);
  }
  const invoice=await page.request.post("/api/v1/finance/invoices",{data:{supplier_id:supplier,company_code:"MXG",currency:"USD",
    invoice_number:"DEMO-CONTROL-USD",issue_date:period,accounting_period:period,lines:[
      {reference:rows[0].reference_raw,charge_code:"FREIGHT",net_amount:"140",account_code:"00123"},
      {reference:rows[1].reference_raw,charge_code:"FREIGHT",net_amount:"10",account_code:"00123"}
    ]
  }});
  expect(invoice.status()).toBe(201);
  await page.goto("/");
  await expect(page.getByRole("list",{name:"Masters disponibles"})).toBeVisible();
  await expect(page.locator("financial-control")).toHaveCount(0);
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  const control = page.getByRole("region",{name:"Centro de control financiero"});
  await expect(control).toBeVisible();
  const monthInput = page.getByLabel("Mes contable del centro de control");
  await monthInput.fill(month);
  await expect(control.getByRole("button",{name:"USD",exact:true})).toHaveAttribute("aria-pressed","true");
  await expect(control.locator(".control-metrics")).toContainText("150.00");
  await expect(control.locator(".control-metrics")).toContainText("80%");
  await expect(control.locator(".control-all-pending")).toContainText("30.00 USD");
  await expect(control.getByRole("button",{name:/Sin provisión compatible/})).toContainText("10.00");
  await expect(control.getByText("Referencias activas")).toHaveCount(0);
  await control.getByRole("button",{name:"MXN",exact:true}).click();
  await expect(control.locator(".balance-metric")).toContainText("900.00");
  await expect(control.locator(".control-metrics")).not.toContainText("150.00");
  await control.getByRole("button",{name:"USD",exact:true}).click();
  await control.getByRole("button",{name:/Aplicadas parcialmente/}).click();
  const review=page.getByRole("dialog",{name:"Aplicadas parcialmente"});
  await expect(review.getByRole("table")).toContainText("DEMO-CONTROL-USD");
  await expect(review.getByRole("table")).toContainText("20.00");
  await review.getByLabel("Buscar en pendientes").fill("inexistente");
  await expect(review.getByRole("table")).toContainText("No hay registros");
  await review.getByLabel("Buscar en pendientes").fill("DEMO-CONTROL");
  await expect(review.getByRole("table")).toContainText("DEMO-CONTROL-USD");
  await review.getByRole("button",{name:"Buscar factura"}).click();
  await expect(page.locator(".finance-table")).toContainText("DEMO-CONTROL-USD");
  await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Inicio",exact:true}).click();
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  await expect(monthInput).toHaveValue(month);
  await control.getByRole("button",{name:"Ver facturas de 00123"}).click();
  await expect(page.locator(".finance-table")).toContainText("DEMO-CONTROL-USD");
  await page.getByRole("button",{name:"Volver a Inicio",exact:true}).click();
  await page.getByRole("button",{name:"Resumen financiero",exact:true}).click();
  await expect(monthInput).toHaveValue(month);
  await page.getByRole("button",{name:"Volver a Inicio",exact:true}).click();
  await expect(page.getByRole("list",{name:"Masters disponibles"})).toBeVisible();
});
