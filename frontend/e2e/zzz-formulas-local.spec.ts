import { chooseOwner } from "./master-navigation";
import { expect, test } from "@playwright/test";
import { loadEngine, compile, evaluate, translate } from "../src/app/formula-engine";
import { calculate, formulaAt, masterRules, parseFormula } from "../src/app/master-formulas";

test("formulas follow the five masters and support bounded master ranges", async () => {
  await loadEngine();
  for (const [code, columns] of Object.entries({ANDREA:"I Z AA AE", DENI:"I Z AA AE", MAG:"I Z AA", NAT:"I Z AA", ALEXA:"I"})) {
    expect(masterRules(code).map(r => r.letter).join(" ")).toBe(columns);
  }
  const [date,cost,security,bl] = masterRules("DENI");
  const fields: Record<string,string> = {F:"29",G:"2",H:"2024",O:"1,960.00",P:"MXN",R:"Demo",T:"00123"};
  const read = (c:string) => fields[c] ?? "";
  const catalog = {rates:{"2":"19.60"},security:{DEMO:"Verificado"}};
  expect([date,cost,security,bl].map(rule => calculate(rule,"auto",read,catalog).value))
    .toEqual(["2024-02-29","100","Verificado","00123"]);
  fields.H = "2026";
  expect(calculate(date,"auto",read,catalog).warning).toBeTruthy();
  expect(calculate(cost,"auto",read,{}).warning).toBeTruthy();
  expect(calculate(security,"auto",read,{}).warning).toBeTruthy();
  fields.P = "USD";
  expect(calculate(cost,"auto",read,{}).value).toBe("0");
  expect(parseFormula('=IF(P2="MXN",O2/(VLOOKUP(G2,BD!R:S,2,0)),0)',2,cost)).toBe("auto");
  expect(parseFormula('=F2&-G2&-H2',2,date)).toBe("auto");
  expect(formulaAt(parseFormula('="BL1-"&T2',2,bl),19)).toBe('="BL1-"&T19');
  expect(parseFormula("=O3",2,cost)).toBe("=O3");
  const run = (expr:string) => evaluate(compile(expr),{col:17,row:2},a=>String(a.row*10));
  expect(run("=23+32")).toBe("55");
  expect(() => run("=23 32")).toThrow();
  expect(() => run("=SUMA(O1:O2:O3)")).toThrow();
  expect(run("=SUMA(O1:O3)")).toBe("60");
  expect(run("=AVERAGE(O1:O3)")).toBe("20");
  expect(run('=SI(SUMA(O1:O3)>50;"Sí";"No")')).toBe("Sí");
  expect(translate('=O2+$Q$1+O$1+$B2',2,1)).toBe("=P4+$Q$1+P$1+$B4");
  expect(() => run("=SUM(A1:Z20000)")).toThrow();
  expect(() => run('=WEBSERVICE("https://example.org")')).toThrow();
  for (const value of ["=1/0","=window.alert(1)","=[1]BD!R1","=1+","=1e9"]) {
    expect(() => calculate(cost,value,read,catalog)).toThrow();
  }
});

test("editing the grid calculates, overrides, restores and persists formulas in SQLite", async ({page}) => {
  test.setTimeout(60_000);
  const id = "f0000000-0000-0000-0000-000000000014";
  const ref = "RM4-9981SI26-M01-MAT";
  const result = await page.request.post("/api/v1/shipments", {data:{
    owner_id:id,reference_raw:ref,company_code:"MXG",process_code:"RM",operation_code:"SI",
    reference_year:2026,business_unit:"M01",department_code:"MAT",
  }});
  expect(result.status(),await result.text()).toBe(201);
  const item = await result.json();
  const open = async () => {
    await page.goto("/");
    await page.getByRole("navigation",{name:"Secciones"}).getByRole("button",{name:"Referencias",exact:true}).click();
    await chooseOwner(page, id);
    await expect(page.locator("tbody")).toContainText(ref);
  };
  await open();
  const row = page.locator("tbody tr").filter({hasText:ref}).first();
  const cell = (key:string) => row.locator('td[data-field="'+key+'"]');
  const number = Number(await cell("ship_date").getAttribute("data-row"))+1;
  const paste = async (key:string, value:string) => {
    const target = cell(key);
    await target.click();
    await target.evaluate((element, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
    },value);
  };
  const save = async () => {
    await page.keyboard.press("Control+s");
    await expect(row.locator(".dirty-cell")).toHaveCount(0);
  };
  await cell("origin").click();
  await page.keyboard.type("=23+32");
  await page.keyboard.press("Enter");
  await expect(cell("origin")).toHaveText("55");
  await save();
  await paste("master.day","17\t12\t2026");
  await expect(cell("ship_date")).toHaveText("17/12/2026");
  await save();
  await paste("master.transport_document","BL-009");
  await expect(cell("master.ocean_bl")).toHaveText("BL-009");
  await save();
  await paste("master.ocean_bl","Manual");
  await save();
  await paste("master.transport_document","BL-010");
  await expect(cell("master.ocean_bl")).toHaveText("Manual");
  await save();
  await cell("master.ocean_bl").click();
  await page.getByRole("button",{name:"Restaurar fórmula del master"}).click();
  await expect(cell("master.ocean_bl")).toHaveText("BL-010");
  await save();
  await paste("master.amount","200\tUSD");
  await expect(cell("master.usd_standard_cost")).toHaveText("0");
  await save();
  await cell("master.usd_standard_cost").click();
  const bar = page.getByLabel("Contenido de celda");
  await bar.fill("=(O"+number+"+10)/2");
  await bar.press("Enter");
  await expect(cell("master.usd_standard_cost")).toHaveText("105");
  await save();
  await open();
  await cell("master.usd_standard_cost").click();
  await expect(bar).toHaveValue("=(O"+number+"+10)/2");
  await cell("origin").click();
  await expect(bar).toHaveValue("=23+32");
  await expect(cell("origin")).toHaveText("55");
  await paste("master.amount","300");
  await expect(cell("master.usd_standard_cost")).toHaveText("155");
  await save();
  await cell("origin").click();
  await page.getByRole("button", { name: "Aplicar color de relleno" }).click();
  await page.getByRole("button", { name: "Color de letra", exact: true }).click();
  await page.getByRole("button", { name: "Granate", exact: true }).click();
  await save();
  await open();
  await cell("origin").click();
  await expect(cell("origin")).toHaveCSS("background-color", "rgb(255, 242, 179)");
  await expect(cell("origin").locator(".cell-text")).toHaveCSS("color", "rgb(192, 0, 0)");
  await expect(bar).toHaveValue("=23+32");
  await expect(cell("origin")).toHaveText("55");
  const saved = await (await page.request.get("/api/v1/shipments/"+item.id)).json();
  expect(saved.master_data.usd_standard_cost).toBe("155");
  expect(saved.ship_date).toBe("2026-12-17");
  expect(saved.cell_fills.origin).toBe("#fff2b3");
  expect(saved.cell_font_colors.origin).toBe("#c00000");
});
