import { amountUnits } from "./finance-format";
import { NgTemplateOutlet } from "@angular/common";
import { Component, ElementRef, EventEmitter, Input, OnDestroy, OnInit, Output, ViewEncapsulation, computed, inject, signal } from "@angular/core";
import { FormBuilder, ReactiveFormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { AnalyticsOverview, AnalyticsQuery, Breakdown, Currency, DIRECTION_LABELS, InvoiceSelection, MetricRow, UNASSIGNED, analyticsParams, validAnalyticsPeriod } from "./analytics.types";
import { ColumnValueFilterComponent, FilterOption } from "./column-value-filter.component";
import { AnalyticsMonthPickerComponent } from "./analytics-month-picker.component";
import { IconComponent } from "./icon.component";
import { SortDirection, SortHeaderComponent } from "./sort-header.component";
import { Catalogs, OPERATIONS, STATUS } from "./types";

const fields = [
  { id: "business_unit", title: "Por BU" },
  { id: "operation", title: "Por operación" },
  { id: "reference", title: "Por referencia" },
  { id: "concept", title: "Por concepto" },
  { id: "supplier", title: "Por proveedor" },
  { id: "direction", title: "Por flujo" },
] satisfies { id: Breakdown; title: string }[];
const dimensionTitles: Record<Breakdown, string> = {
  business_unit: "Unidad de negocio", operation: "Tipo de operación", reference: "Referencia",
  concept: "Concepto", supplier: "Proveedor", status: "Estado operativo", direction: "Flujo logístico", account: "Cuenta contable",
};
const supplierMeasures = [
  { id: "billed", label: "Facturado" },
  { id: "applied", label: "Aplicado a provisiones" },
  { id: "pending", label: "Pendiente de aplicar" },
] as const;
type SupplierMeasure = typeof supplierMeasures[number]["id"];
type TableColumn = "category" | "operations" | "billed" | "share" | "invoices" | "pending";
type MasterFilter = "business_unit" | "operation_code";

const defaults: AnalyticsQuery = {
  from_month: "", to_month: "", business_unit: [], operation_code: [], company: "", currency: "USD", reference: "",
};

@Component({
  selector: "logistics-analytics",
  standalone: true,
  imports: [ReactiveFormsModule, IconComponent, SortHeaderComponent, ColumnValueFilterComponent, AnalyticsMonthPickerComponent, NgTemplateOutlet],
  templateUrl: "./analytics.component.html",
  styleUrl: "../analytics.css",
  encapsulation: ViewEncapsulation.None,
  host: { "(document:keydown.control.shift.l)": "toggleTableFilters($any($event))" },
})
export class AnalyticsComponent implements OnInit, OnDestroy {
  @Input({ required: true }) catalogs!: Catalogs;
  @Input() demo = false;
  @Input() canRecoverAccounts = false;
  @Output() accountImportOpened = new EventEmitter<void>();
  @Output() reportOpened = new EventEmitter<string>();
  @Output() invoicesOpened = new EventEmitter<InvoiceSelection>();

  private readonly api = inject(ApiService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly form = inject(FormBuilder).nonNullable;
  readonly filters = this.form.group({
    ...defaults,
    business_unit: this.form.control(defaults.business_unit),
    operation_code: this.form.control(defaults.operation_code),
  });
  private readonly applied = signal(defaults);
  private controller?: AbortController;
  readonly data = signal<AnalyticsOverview | null>(null);
  readonly loading = signal(true);
  readonly error = signal("");
  readonly dimension = signal<Breakdown>("business_unit");
  readonly view = signal<"billing" | "operations">("billing");
  readonly sort = signal<"billing" | "operations">("billing");
  readonly sortDirection = signal<SortDirection>("desc");
  readonly supplierMeasures = supplierMeasures;
  readonly supplierMeasure = signal<SupplierMeasure>("billed");
  readonly appliedReference = computed(() => this.applied().reference);
  readonly showTableFilters = signal(true);
  private readonly tableFilters = signal<Partial<Record<TableColumn, string[]>>>({});
  readonly hasTableFilters = computed(() => Object.values(this.tableFilters()).some(values => values.length));
  readonly selectedMonth = signal("");
  readonly page = signal(0);
  readonly pageSize = 12;
  readonly previousPage = (page: number) => page - 1;
  readonly nextPage = (page: number) => page + 1;
  readonly operations = OPERATIONS;

  private readonly amounts = new Intl.NumberFormat("es-MX", {minimumFractionDigits: 2, maximumFractionDigits: 2});
  private readonly counts = new Intl.NumberFormat("es-MX", {maximumFractionDigits: 0});
  private readonly percents = new Intl.NumberFormat("es-MX", {maximumFractionDigits: 1});
  private readonly short = new Intl.NumberFormat("es-MX", {notation: "compact", maximumFractionDigits: 1});
  private readonly monthFormat = new Intl.DateTimeFormat("es-MX", {month: "long", year: "numeric", timeZone: "UTC"});
  private readonly shortMonth = new Intl.DateTimeFormat("es-MX", {month: "short", year: "2-digit", timeZone: "UTC"});

  readonly showAllAccounts = signal(false);
  readonly toggleAccountRows = (value: boolean) => !value;
  readonly accounts = computed(() => this.ranking("account", "billing").filter(row => row.key !== UNASSIGNED));
  readonly unassignedAccount = computed(() => this.data()?.breakdowns.account?.find(row => row.key === UNASSIGNED));
  readonly accountRows = computed(() => [
    ...(this.showAllAccounts() ? this.accounts() : this.accounts().slice(0, 5)),
    ...(this.unassignedAccount() ? [this.unassignedAccount()!] : []),
  ]);
  readonly accountCoverage = computed(() => {
    const total = this.metric(this.data()?.summary, "billing");
    return this.share(total - this.metric(this.unassignedAccount(), "billing"), total);
  });
  readonly canReadBilling = computed(() => !!this.data()?.summary.billing);
  readonly usesOperations = computed(() => this.dimension() === "reference"
    ? !!this.appliedReference() : !["concept", "supplier", "account"].includes(this.dimension()));
  readonly tabs = computed(() => fields.filter(tab =>
    this.canReadBilling() || (tab.id === "reference" ? !!this.appliedReference() : !["concept", "supplier"].includes(tab.id)),
  ));
  readonly dimensionTitle = computed(() => dimensionTitles[this.dimension()]);
  readonly unitOptions = computed(() => [...new Set([
    ...Object.keys(this.catalogs.business_units ?? {}),
    ...(this.data()?.breakdowns.business_unit ?? []).map(row => row.key).filter(key => key !== UNASSIGNED),
  ])].sort().concat(UNASSIGNED).map(value => ({ value, label: this.label("business_unit", value) })));
  readonly operationOptions = () => [...new Set([...this.catalogs.operation_codes, UNASSIGNED])]
    .map(value => ({ value, label: this.label("operation", value) }));

  readonly sortMode = computed(() =>
    this.canReadBilling() && (!this.usesOperations() || this.sort() === "billing") ? "billing" : "operations",
  );
  readonly availableRows = computed(() => this.ranking(this.dimension(), this.sortMode(), this.sortDirection()));
  readonly ranked = computed(() => {
    const rows = this.availableRows();
    const filters = Object.entries(this.tableFilters())
      .filter(([, values]) => values.length)
      .map(([column, values]) => ({ column: column as TableColumn, values: new Set(values) }));
    return filters.length ? rows.filter(row => filters.every(({column, values}) => values.has(this.columnValue(column, row)))) : rows;
  });
  readonly columns = computed(() => {
    const column = (id: TableColumn, label: string, sort?: "billing" | "operations") => ({
      id, label, sort, choices: () => this.columnOptions(id),
    });
    const currency = this.data()?.currency ?? "USD";
    return [
      column("category", this.dimensionTitle()),
      ...(this.usesOperations() ? [column("operations", "Operaciones", "operations")] : []),
      ...(this.canReadBilling() ? [
        column("billed", `Facturado (${currency})`, "billing"),
        column("share", "Participación del gasto"),
        column("invoices", "Facturas"),
        column("pending", `Por aplicar (${currency})`),
      ] : [column("share", "Participación de operaciones")]),
    ];
  });
  readonly visibleRows = computed(() => this.ranked().slice(this.page() * this.pageSize, (this.page() + 1) * this.pageSize));
  readonly topUnit = computed(() => this.best("business_unit", "billing"));
  readonly topConcept = computed(() => this.best("concept", "billing"));
  readonly topSupplier = computed(() => this.best("supplier", "billing"));
  readonly supplierComparison = computed(() => {
    const measure = this.supplierMeasure();
    const ranking = (this.data()?.breakdowns.supplier ?? [])
      .filter(row => row.key !== UNASSIGNED && row.billing?.invoices)
      .map(row => {
        const billed = amountUnits(row.billing!.billed);
        const applied = amountUnits(row.billing!.applied);
        const pending = billed > applied ? billed - applied : 0n;
        return { row, label: this.label("supplier", row.key), units: { billed, applied, pending }[measure] };
      })
      .sort((a, b) => a.units === b.units ? a.label.localeCompare(b.label, "es-MX") : a.units > b.units ? -1 : 1);
    const max = Number(ranking[0]?.units ?? 0n);
    const count = ranking.length;
    const highCount = Math.min(5, Math.ceil(count / 2));
    const lowCount = Math.min(5, count - highCount);
    const chartRows = (items: typeof ranking) => items.map(({ row, label, units }) => ({
      row, label, amount: Number(units) / 10000,
      width: this.share(Number(units), max),
    }));
    const groups = [{ title: count === 1 ? "Importe del proveedor" : "Mayores importes", items: chartRows(ranking.slice(0, highCount)) }];
    if (lowCount) groups.push({ title: "Menores importes", items: chartRows(ranking.slice(-lowCount).reverse()) });
    return { count, groups };
  });
  readonly topOperation = computed(() => this.best("operation", "operations"));
  readonly topOperationBilling = computed(() => this.best("operation", "billing"));
  readonly hasActivity = computed(() => {
    const d = this.data();
    return d && (d.summary.operations > 0 || !!d.summary.billing?.invoices || d.provisions.live + d.provisions.settled > 0);
  });

  readonly activeTrend = computed(() => this.view() === "billing" && this.canReadBilling() ? "billing" : "operations");
  readonly highlights = computed(() => {
    const total = this.data()?.summary;
    const rows: {dimension: Breakdown; title: string; row: MetricRow | undefined; mode: "billing" | "operations"}[] = [
      { dimension: "business_unit", title: "BU con mayor gasto", row: this.topUnit(), mode: "billing" },
      { dimension: "operation", title: "Operación más frecuente", row: this.topOperation(), mode: "operations" },
      { dimension: "operation", title: "Operación con mayor gasto", row: this.topOperationBilling(), mode: "billing" },
      { dimension: "concept", title: "Concepto con mayor gasto", row: this.topConcept(), mode: "billing" },
      { dimension: "supplier", title: "Proveedor con mayor gasto", row: this.topSupplier(), mode: "billing" },
    ];
    return rows.filter(item => !!item.row).map(item => ({
      ...item,
      label: this.label(item.dimension, item.row!.key),
      value: item.mode === "billing" ? this.money(this.metric(item.row!, "billing")) : this.count(item.row!.operations),
      share: item.mode === "billing"
        ? this.share(this.metric(item.row!, "billing"), this.metric(total, "billing"))
        : this.share(item.row!.operations, total?.operations ?? 0),
    }));
  });
  readonly chartMax = computed(() => {
    const max = Math.max(0, ...(this.data()?.trend ?? []).map(row => this.metric(row, this.activeTrend())));
    if (max === 0) return 0;
    const raw = 10 ** Math.floor(Math.log10(max / 4));
    const base = this.activeTrend() === "operations" ? Math.max(1, raw) : raw;
    return Math.ceil((max / 4) / base) * base * 4;
  });
  readonly ticks = computed(() => [1, .75, .5, .25, 0].map(fraction => this.chartMax() * fraction));
  readonly currentMonth = computed(() => {
    const trend = this.data()?.trend ?? [];
    return trend.find(row => row.key === this.selectedMonth())
      ?? [...trend].reverse().find(row => this.metric(row, this.activeTrend()) > 0)
      ?? trend.at(-1);
  });

  ngOnInit() { void this.load(true); }
  ngOnDestroy() { this.controller?.abort(); }

  async load(defaultPeriod = false) {
    const values = this.filters.getRawValue();
    if (!defaultPeriod && !validAnalyticsPeriod(values.from_month, values.to_month)) {
      this.error.set("Selecciona un periodo válido de hasta 12 meses consecutivos.");
      return;
    }
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.loading.set(true);
    this.error.set("");
    const query = { ...values, reference: values.reference.trim() };
    if (defaultPeriod && !this.demo) {
      const today = new Date();
      const year = today.getFullYear();
      query.from_month = `${year}-01`;
      query.to_month = `${year}-${String(today.getMonth() + 1).padStart(2, "0")}`;
    }
    try {
      const result = this.demo
        ? (await import("./analytics-demo")).demoAnalytics(query)
        : await this.api.request<AnalyticsOverview>(`/analytics/overview?${analyticsParams(query)}`, "GET", undefined, controller.signal);
      if (controller.signal.aborted) return;
      const firstLoad = !this.data();
      const referenceChanged = query.reference !== this.appliedReference();
      this.applied.set({
        ...query,
        from_month: result.from_month.slice(0, 7), to_month: result.to_month.slice(0, 7),
        currency: result.currency,
      });
      this.data.set(result);
      if (firstLoad && this.metric(result.summary, "billing") === 0 && result.summary.operations > 0) {
        this.selectTrend("operations");
      }
      const { from_month, to_month, reference } = this.applied();
      this.filters.patchValue({ from_month, to_month, reference });
      if (referenceChanged && reference) this.selectDimension("reference");
      if (!this.tabs().some(tab => tab.id === this.dimension())) this.selectDimension("business_unit");
      this.showAllAccounts.set(false);
      this.clearTableFilters();
      this.selectedMonth.set("");
    } catch (error) {
      if (!controller.signal.aborted) {
        this.data.set(null);
        this.error.set(error instanceof Error ? error.message : "No se pudieron cargar las métricas.");
      }
    } finally {
      if (!controller.signal.aborted) this.loading.set(false);
    }
  }

  clear() {
    this.filters.reset(defaults);
    this.selectSort("billing");
    void this.load(true);
  }

  selectDimension(dimension: Breakdown) {
    if (dimension !== this.dimension()) this.clearTableFilters();
    this.dimension.set(dimension);
    this.page.set(0);
  }
  selectSort(sort: "billing" | "operations", direction: SortDirection = "desc") {
    this.sort.set(sort);
    this.sortDirection.set(direction);
    this.page.set(0);
  }
  applyMasterFilter(filter: MasterFilter, values: string[]) {
    this.filters.controls[filter].setValue(values);
    void this.load();
  }
  toggleTableFilters(event?: KeyboardEvent) {
    if (event) {
      if (event.repeat || this.host.nativeElement.closest("[hidden]") || !this.hasActivity()) return;
      event.preventDefault();
    }
    this.showTableFilters.update(visible => !visible);
    if (!this.showTableFilters()) this.clearTableFilters();
  }
  clearTableFilters() {
    this.tableFilters.set({});
    this.page.set(0);
  }
  tableSelection(column: TableColumn) { return this.tableFilters()[column] ?? []; }
  filterColumn(column: TableColumn, values: string[]) {
    this.tableFilters.update(filters => ({ ...filters, [column]: values }));
    this.page.set(0);
  }
  private columnOptions(column: TableColumn): FilterOption[] {
    return [...new Set(this.availableRows().map(row => this.columnValue(column, row)))]
      .map(value => ({ value, label: column === "category" ? this.label(this.dimension(), value) : value }))
      .sort((a, b) => a.label.localeCompare(b.label, "es-MX", { numeric: true }));
  }
  private columnValue(column: TableColumn, row: MetricRow): string {
    switch (column) {
      case "category": return row.key;
      case "operations": return this.count(row.operations);
      case "billed": return this.money(row.billing?.billed ?? 0);
      case "invoices": return this.count(row.billing?.invoices ?? 0);
      case "pending": return this.money(this.pending(row));
      case "share": {
        const mode = this.canReadBilling() ? "billing" : "operations";
        return this.percentage(this.share(this.metric(row, mode), this.metric(this.data()?.summary, mode)));
      }
    }
  }
  selectTrend(mode: "billing" | "operations") {
    this.view.set(mode);
    this.selectedMonth.set("");
  }

  focusBreakdown(dimension: Breakdown, mode: "billing" | "operations") {
    this.selectDimension(dimension);
    this.selectSort(mode);
    const details = document.getElementById("analytics-details");
    details?.focus();
  }

  drill(dimension: Breakdown, value: string) {
    if (dimension !== "business_unit" && dimension !== "operation") return;
    this.applyMasterFilter(dimension === "business_unit" ? "business_unit" : "operation_code", [value]);
    document.getElementById("analytics-filters")?.scrollIntoView({block: "nearest"});
  }
  filterMonth(month: string) {
    this.filters.patchValue({from_month: month, to_month: month});
    void this.load();
  }
  openInvoices(row?: MetricRow, dimension = this.dimension(), returnTo?: InvoiceSelection["returnTo"]) {
    if (!(row ?? this.data()?.summary)?.billing?.invoices) return;
    this.invoicesOpened.emit({
      query: this.applied(),
      returnTo,
      ...(row ? { category: { dimension, key: row.key } } : {}),
    });
  }
  private ranking(dimension: Breakdown, mode: "billing" | "operations", direction: SortDirection = "desc") {
    const rows = this.data()?.breakdowns[dimension] ?? [];
    const values = rows.map(row => {
      if (mode === "operations") return { row, value: BigInt(row.operations) };
      return { row, value: amountUnits(row.billing?.billed) };
    });
    return values.sort((a, b) => {
      if (a.value === b.value) return this.label(dimension, a.row.key).localeCompare(this.label(dimension, b.row.key), "es-MX");
      return (a.value < b.value ? -1 : 1) * (direction === "asc" ? 1 : -1);
    }).map(item => item.row);
  }
  private best(dimension: Breakdown, mode: "billing" | "operations") {
    const [first] = this.ranking(dimension, mode);
    return this.metric(first, mode) > 0 ? first : undefined;
  }

  label(dimension: Breakdown, key: string): string {
    if (key === UNASSIGNED) return ({
      business_unit: "Sin BU", operation: "Sin clasificar", concept: "Sin concepto",
      supplier: "Sin proveedor", status: "Sin estado", reference: "Sin referencia",
      direction: "Sin clasificación", account: "Sin cuenta asignada",
    })[dimension];
    if (dimension === "operation") return this.operations[key] ?? key;
    if (dimension === "status") return STATUS[key] ?? key;
    if (dimension === "direction") return DIRECTION_LABELS[key] ?? key;
    return key;
  }
  money(value: string | number, currency: Currency = this.data()?.currency ?? "USD") {
    return `${this.amounts.format(Number(value))} ${currency}`;
  }
  count(value: number) { return this.counts.format(value); }
  percentage(value: number) { return this.percents.format(value) + " %"; }
  share(value: number, total: number) { return total > 0 ? (value / total) * 100 : 0; }
  metric(row: MetricRow | undefined, mode: "billing" | "operations") {
    return mode === "billing" ? Number(row?.billing?.billed ?? 0) : row?.operations ?? 0;
  }
  pending(row: MetricRow) { return Math.max(0, Number(row.billing?.billed ?? 0) - Number(row.billing?.applied ?? 0)); }
  axisLabel(value: number) { return this.activeTrend() === "operations" ? this.percents.format(value) : this.short.format(value); }
  trendValue(row: MetricRow) {
    return this.activeTrend() === "billing" ? this.money(this.metric(row, "billing")) : this.count(row.operations) + " operaciones";
  }
  barSize(row: MetricRow) { return this.share(this.metric(row, this.activeTrend()), this.chartMax()); }
  month(value: string, small = false) {
    return (small ? this.shortMonth : this.monthFormat).format(new Date(value.slice(0, 7) + "-01T12:00:00Z"));
  }

  download() {
    const d = this.data();
    if (!d || !this.ranked().length) return;
    const columns = [
      this.dimensionTitle(), "Desde", "Hasta",
      ...(this.usesOperations() ? ["Operaciones"] : []),
      ...(this.canReadBilling() ? ["Moneda", "Facturado", "% de lo facturado", "Facturas", "Aplicado", "Pendiente de aplicar"] : []),
    ];
    const rows = this.ranked().map(row => [
      this.label(this.dimension(), row.key), d.from_month.slice(0, 7), d.to_month.slice(0, 7),
      ...(this.usesOperations() ? [row.operations] : []),
      ...(this.canReadBilling() && row.billing ? [
        d.currency, row.billing.billed,
        this.share(Number(row.billing.billed), this.metric(d.summary, "billing")).toFixed(2),
        row.billing.invoices, row.billing.applied, this.pending(row).toFixed(4),
      ] : []),
    ]);
    const escaped = (cell: string | number) => {
      const value = String(cell);
      const safe = typeof cell === "string" && /^[\s]*[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
      return '"' + safe.replaceAll('"', '""') + '"';
    };
    const csv = "\ufeff" + [columns, ...rows].map(row => row.map(escaped).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], {type: "text/csv;charset=utf-8"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = `masterlogistica-${this.dimension()}-${d.to_month.slice(0, 7)}-${d.currency}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
