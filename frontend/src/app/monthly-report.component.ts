import { Component, computed, input, linkedSignal, output } from "@angular/core";
import { amountUnits, calendarDate, dateTime, formatUnits, money } from "./finance-format";
import { Balance, FINANCE_STATUS, Movement, Report, conceptLabel } from "./finance.types";
import { IconComponent } from "./icon.component";

type View = "balances" | "movements" | "pending";
const noCurrency = "Sin moneda";
const ageLabels = ["Del mes", "De 1 a 2 meses", "3 meses o más"];
const headings = {
  balances: "Saldo de provisiones",
  movements: "Aplicado en el mes",
  pending: "Facturas por aplicar",
};

function monthIndex(month: string) {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));
}

function distinctInvoices(rows: Movement[]) {
  return new Set(rows.map(m => m.invoice_id ?? JSON.stringify([m.supplier_name, m.invoice_number]))).size;
}

function group(row: Balance | Movement) {
  return row.supplier_group || row.supplier_name || "Sin proveedor";
}

function shareLabel(units: bigint, total: bigint): string {
  const hundredths = (units * 10000n + total / 2n) / total;
  if (!units) return "0 %";
  if (!hundredths) return "<0.01 %";
  if (hundredths === 10000n && units < total) return ">99.99 %";
  return String(Number(hundredths) / 100) + " %";
}

function sum(rows: { units: bigint }[]) {
  return rows.reduce((total, row) => total + row.units, 0n);
}

@Component({
  selector: "monthly-report",
  imports: [IconComponent],
  templateUrl: "./monthly-report.component.html",
  styleUrl: "./monthly-report.component.css",
})
export class MonthlyReportComponent {
  readonly data = input.required<Report>();
  readonly exportDisabled = input(false);
  readonly exportRequested = output<void>();
  readonly referenceOpened = output<{ id: string; reference: string }>();
  readonly labels = FINANCE_STATUS;
  readonly money = money;
  readonly format = formatUnits;
  readonly concept = conceptLabel;
  readonly date = calendarDate;
  readonly time = dateTime;
  readonly headings = headings;
  readonly pageSize = 40;
  readonly currencies = computed(() => {
    const data = this.data();
    const codes = new Set([
      ...data.balances.map(b => b.currency || noCurrency),
      ...data.movements.map(m => m.provision_currency || m.currency),
      ...data.pending_invoices.map(m => m.currency),
    ]);
    return ["USD", "MXN", noCurrency].filter(code => codes.has(code));
  });
  readonly currency = linkedSignal<string[], string>({
    source: this.currencies,
    computation: (codes, prev) => prev && codes.includes(prev.value) ? prev.value : codes[0] || "USD",
  });
  readonly summary = computed(() => {
    const currency = this.currency(), data = this.data();
    const totals = data.totals.find(t => t.currency === currency);
    const balances = data.balances.filter(b => (b.currency || noCurrency) === currency);
    const movements = data.movements.filter(m => (m.provision_currency || m.currency) === currency);
    const pending = data.pending_invoices.filter(m => m.currency === currency);
    const opening = amountUnits(totals?.opening_amount);
    const closing = amountUnits(totals?.closing_amount);
    const released = amountUnits(totals?.released_amount);
    return {
      balances, movements, pending, opening, closing, released,
      added: amountUnits(totals?.new_amount), adjustment: amountUnits(totals?.adjustment_amount),
      live: balances.filter(b => b.status === "OPEN" || b.status === "PARTIALLY_MATCHED").length,
      closed: balances.filter(b => b.status === "CLOSED").length,
      appliedCount: distinctInvoices(movements), pendingCount: distinctInvoices(pending),
      outstanding: pending.reduce((total, m) => total + amountUnits(m.amount), 0n),
    };
  });

  readonly view = linkedSignal<ReturnType<typeof this.summary>, View>({
    source: this.summary,
    computation: (data, prev) => {
      if (this.currency() === noCurrency) return "balances";
      if (!data.balances.length && data.pending.length) return "pending";
      return prev?.value ?? "balances";
    },
  });

  // Applications use the provision currency, even for a cross-currency invoice.
  readonly rows = computed(() => {
    const summary = this.summary(), view = this.view();
    const cutoff = monthIndex(this.data().month);
    return summary[view].map(row => {
      const balance = "total_amount" in row ? row : null;
      const movement = "invoice_number" in row ? row : null;
      const origin = view === "pending" ? row.period_month : row.month_accrued ?? row.period_month;
      const months = cutoff - monthIndex(origin);
      const units = amountUnits(balance?.closing_amount ?? movement?.provision_amount ?? movement?.amount);
      return { balance, movement, supplier: group(row), age: months < 1 ? 0 : months < 3 ? 1 : 2, units };
    }).sort((a, b) => a.units === b.units ? 0 : a.units > b.units ? -1 : 1);
  });
  readonly distribution = computed(() => {
    const suppliers = new Map<string, bigint>();
    const ages = ageLabels.map((label, index) => ({ label, index, units: 0n, count: 0 }));
    for (const row of this.rows()) {
      suppliers.set(row.supplier, (suppliers.get(row.supplier) ?? 0n) + row.units);
      if (row.units === 0n) continue;
      ages[row.age].units += row.units;
      ages[row.age].count++;
    }
    const ranked = [...suppliers].filter(([, amount]) => amount > 0n)
      .sort((a, b) => a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1).slice(0, 3);
    const total = sum(this.rows());
    const showShare = total > 0n && ![...suppliers.values()].some(units => units < 0n);
    const top = ranked.map(([name, units]) => ({
      name, units, share: showShare ? shareLabel(units, total) : "",
      width: Number(units) / Number(showShare ? total : ranked[0][1]) * 100,
    }));
    const showAgeShare = total > 0n && ages.every(a => a.units >= 0n);
    return {
      top, hasAmounts: ages.some(a => a.count),
      ages: ages.map(bucket => ({
        ...bucket, share: showAgeShare ? shareLabel(bucket.units, total) : "",
        width: showAgeShare ? Number(bucket.units) / Number(total) * 100 : 0,
      })),
      names: [...suppliers.keys()].sort((a, b) => a.localeCompare(b, "es-MX")),
    };
  });
  readonly supplier = linkedSignal({ source: this.rows, computation: () => "" });
  readonly age = linkedSignal({ source: this.rows, computation: () => -1 });
  readonly filtered = computed(() => {
    const supplier = this.supplier(), age = this.age();
    const rows = this.rows().filter(row => (!supplier || row.supplier === supplier)
      && (age < 0 || (age === row.age && row.units !== 0n)));
    return { rows, total: sum(rows) };
  });
  readonly offset = linkedSignal({ source: this.filtered, computation: () => 0 });
  readonly visible = computed(() => this.filtered().rows.slice(this.offset(), this.offset() + this.pageSize));

  clearFilters() {
    this.supplier.set("");
    this.age.set(-1);
  }
}
