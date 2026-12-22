import { expect, Page } from "@playwright/test";

export const ownerTabs = (page:Page) => page.getByRole("navigation",{name:"Cambiar de master"});
export const selectedOwner = (page:Page) => ownerTabs(page).locator("button[data-owner-id][aria-pressed=true]");
export async function chooseOwner(page:Page, value:string | {label:string}) {
  const picker = page.getByLabel("Responsable del master",{exact:true});
  const tabs = ownerTabs(page);
  await expect(picker.or(tabs).first()).toBeVisible();
  if (await tabs.isVisible()) {
    if (value === "") {
      await tabs.getByRole("button",{name:"Volver a elegir master"}).click();
      return;
    }
    const tab = typeof value === "string" ? tabs.locator('button[data-owner-id="'+value+'"]') : tabs.getByRole("button",{name:value.label,exact:true});
    if (await tab.getAttribute("aria-pressed") !== "true") await tab.click();
  } else {
    await picker.selectOption(value);
  }
}
