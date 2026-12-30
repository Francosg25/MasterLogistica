import { calendarDate, dateTime, money } from "./finance-format";
import { FinanceSearch } from "./financial-control.types";
import { MonthlyReportComponent } from "./monthly-report.component";
import { NgTemplateOutlet } from "@angular/common";
import {
  Component,
  Input,
  Output,
  EventEmitter,
  SimpleChanges,
  OnChanges,
  OnDestroy,
  HostListener,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  signal,
  ViewChild,
} from "@angular/core";
import { FormBuilder, ReactiveFormsModule, Validators } from "@angular/forms";
import { Breakdown, DIRECTION_LABELS, InvoiceSelection, UNASSIGNED, validAnalyticsPeriod } from "./analytics.types";
import { ApiError, ApiService } from "./api.service";
import { ColumnSelections, ColumnValueFilterComponent, FilterOption } from "./column-value-filter.component";
import { InvoiceImportComponent } from "./invoice-import.component";
import { InvoiceReconcileBatchComponent } from "./invoice-reconcile-batch.component";
import { MonthlyCloseComponent } from "./monthly-close.component";
import { ProvisionSimulatorComponent } from "./provision-simulator.component";
import { ProvisionImportComponent, ProvisionImportResult } from "./provision-import.component";
import { ReferenceActivityComponent } from "./reference-activity.component";
import { IconComponent } from "./icon.component";
import { AutoDismissDirective } from "./auto-dismiss.directive";
import { ColumnResize, ColumnResizeHandleComponent } from "./column-resize-handle.component";
import { ReferencePickerComponent } from "./reference-picker.component";
import { SortDirection, SortHeaderComponent, TableOrder } from "./sort-header.component";
import {
  Catalogs,
  Owner,
  Page,
  Supplier,
  User,
  OPERATIONS,
  STATUS,
} from "./types";
import {
  Balance,
  CurrencyTotal,
  INVOICE_CONCEPTS,
  conceptLabel,
  EVENTS,
  FIELDS,
  FINANCE_STATUS,
  HistoryRow,
  HomeQueue,
  InvoiceRow,
  Report,
  Section,
} from "./finance.types";

type FinanceSortKey =
  | "invoice_number" | "issue_date" | "net_amount" | "applied_amount" | "pending_amount"
  | "reference" | "provision_date" | "total_amount" | "released_amount" | "closing_amount";

interface FinanceColumn {
  key: string;
  label: string;
  sort?: FinanceSortKey;
  fields?: readonly FilterOption[];
}
interface FinanceFilterValue {
  value: string;
  display: string;
}

const DEMO_MONTH = "2026-10";
const validMonth = (value: string) => /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value);
const currencyColumn = { key: "currency", label: "Moneda" };
const statusColumn = { key: "status", label: "Estado" };
const collator = new Intl.Collator("es-MX", { numeric: true, sensitivity: "base" });
const breakdownFilter: Record<Breakdown, string> = {
  business_unit: "business_unit", operation: "operation_code", reference: "reference",
  concept: "charge_code", supplier: "supplier_name", status: "shipment_status", direction: "direction", account: "account_code",
};
const referenceDimensions = [
  { value: "business_unit", label: "BU" },
  { value: "operation_code", label: "Tipo de operación" },
  { value: "shipment_status", label: "Estado operativo" },
  { value: "direction", label: "Flujo logístico" },
  { value: "account_code", label: "Cuenta contable" },
];
const unassignedLabels: Record<string, string> = {
  business_unit: "Sin BU", operation_code: "Sin clasificar", reference: "Sin referencia",
  charge_code: "Sin concepto", supplier_name: "Sin proveedor", shipment_status: "Sin estado", direction: "Sin clasificación", account_code: "Sin cuenta asignada",
};

@Component({
  selector: "finance-workspace",
  standalone: true,
  imports: [MonthlyCloseComponent, ProvisionSimulatorComponent, AutoDismissDirective, MonthlyReportComponent, ReactiveFormsModule, NgTemplateOutlet, InvoiceImportComponent, InvoiceReconcileBatchComponent, ProvisionImportComponent, ReferenceActivityComponent, IconComponent, ReferencePickerComponent, SortHeaderComponent, ColumnResizeHandleComponent, ColumnValueFilterComponent],
  templateUrl: "./finance-workspace.component.html",
})
export class FinanceWorkspaceComponent implements OnChanges, OnDestroy {
  @ViewChild(InvoiceImportComponent) importer?: InvoiceImportComponent;
  importOpen = signal(false);
  monthlyOpen = signal(false);
  simulatorOpen = signal(false);
  provisionImportOpen = signal(false);
  batchOpen = signal(false);
  activity = signal<{ id: string; reference: string } | null>(null);
  @Input({ required: true }) section!: Section;
  @Input({ required: true }) user!: User;
  @Input({ required: true }) catalogs!: Catalogs;
  @Input() suppliers: Supplier[] = [];
  @Input() demo = false;
  @Output() navigated = new EventEmitter<Section>();
  @Input() captureTarget: {kind:"provision"|"invoice";reference:string;company:string}|null = null;
  @Input() startView: "list" | "import" | "report" = "list";
  @Input() startMonth = "";
  @Input() invoiceSelection: InvoiceSelection | null = null;
  @Input() homeQueue: HomeQueue | null = null;
  @Input() startSearch: FinanceSearch | null = null;
  @Output() homeQueueCleared = new EventEmitter<void>();
  @Output() invoiceSelectionCleared = new EventEmitter<void>();
  @Output() suppliersChanged = new EventEmitter<Supplier[]>();
  private api = inject(ApiService);
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private injector = inject(Injector);
  private fb = new FormBuilder().nonNullable;
  loading = signal(false);
  readonly extraFiltersOpen = signal(false);
  private readonly columnWidths = signal<Partial<Record<"invoices" | "provisions", number[]>>>({});
  readonly columnFilters = signal<ColumnSelections>({});
  readonly provisionColumns: readonly FinanceColumn[] = [
    { key: "reference", label: "Referencia / responsable", sort: "reference", fields: [
      { value: "reference", label: "Referencia" }, { value: "owner_name", label: "Responsable" },
      { value: "operation_code", label: "Operación" },
    ] },
    { key: "supplier_name", label: "Proveedor / concepto", fields: [
      { value: "supplier_name", label: "Proveedor" }, { value: "charge_code", label: "Concepto" },
      { value: "company_code", label: "Empresa" },
    ] },
    { key: "provision_date", label: "Fecha de provisión", sort: "provision_date" },
    currencyColumn,
    { key: "total_amount", label: "Provisión", sort: "total_amount" },
    { key: "released_amount", label: "Aplicado este mes", sort: "released_amount" },
    { key: "closing_amount", label: "Saldo pendiente", sort: "closing_amount" },
    statusColumn,
  ];
  readonly invoiceColumns: readonly FinanceColumn[] = [
    { key: "invoice_number", label: "Factura / proveedor", sort: "invoice_number", fields: [
      { value: "invoice_number", label: "Folio" }, { value: "supplier_name", label: "Proveedor" },
      { value: "company_code", label: "Empresa" },
    ] },
    { key: "reference", label: "Referencia", fields: [
      { value: "reference", label: "Referencia" }, { value: "charge_code", label: "Concepto" },
    ] },
    { key: "issue_date", label: "Fecha", sort: "issue_date", fields: [
      { value: "issue_date", label: "Fecha de factura" }, { value: "accounting_period", label: "Periodo contable" },
    ] },
    currencyColumn,
    { key: "net_amount", label: "Importe", sort: "net_amount" },
    { key: "applied_amount", label: "Aplicado", sort: "applied_amount" },
    { key: "pending_amount", label: "Pendiente", sort: "pending_amount" },
    statusColumn,
    { key: "actions", label: "Acciones" },
  ];
  private readonly metricsInvoiceColumns = this.invoiceColumns.map(column => column.key === "reference"
    ? { ...column, fields: [...column.fields!, ...referenceDimensions] } : column);
  busy = signal(false);
  error = signal("");
  notice = signal("");
  balances = signal<Balance[]>([]);
  invoices = signal<InvoiceRow[]>([]);
  history = signal<HistoryRow[]>([]);
  totals = signal<CurrencyTotal[]>([]);
  report = signal<Report | null>(null);
  owners = signal<Pick<Owner, "id" | "display_name">[]>([]);
  readonly concepts = ["FREIGHT", "BROKER", "STORAGE"];
  readonly invoiceConcepts = INVOICE_CONCEPTS;
  readonly conceptLabel = conceptLabel;
  total = signal(0);
  offset = signal(0);
  private ordering = signal<TableOrder<FinanceSortKey>>({ key: "", direction: "desc" });
  limit = 20;
  formOpen = signal(false);
  reportOpen = signal(false);
  cancelTarget = signal<InvoiceRow | null>(null);
  provisionCancelTarget = signal<Balance | null>(null);
  expandedInvoice = signal("");
  readonly pendingReasons = signal<Record<string, string>>({});
  readonly reasonsError = signal("");
  private reasonsController?: AbortController;
  labels = FINANCE_STATUS;
  events = EVENTS;
  fields = FIELDS;
  operations = OPERATIONS;
  eventCodes = Object.keys(EVENTS);
  // API enforces these same roles; demo never sends operational requests.
  get canWrite() {
    return !this.demo && !this.invoiceSelection && ["FINANCE", "SUPER_ADMIN"].includes(this.user.role);
  }
  get canReadInvoices() {
    return (
      this.demo ||
      ["FINANCE", "MANAGER", "SUPER_ADMIN"].includes(this.user.role)
    );
  }
  get title() {
    return this.section === "provisions"
      ? "Provisiones por referencia"
      : this.section === "invoices"
        ? "Facturas"
        : "Historial de cambios";
  }
  get visibleInvoiceColumns() {
    return this.invoiceSelection ? this.metricsInvoiceColumns : this.invoiceColumns;
  }
  get invoiceFilterTags() {
    const selections = this.columnFilters();
    const tags = this.metricsInvoiceColumns.flatMap(column =>
      (column.fields ?? [{ value: column.key, label: column.label }]).flatMap(({ value: key, label }) => {
        const values = selections[key];
        if (!values?.length) return [];
        const value = key.endsWith("_amount") || values.length > 2 ? `${values.length} seleccionados`
          : values.map(item => this.displayColumnValue(key, item)).join(", ");
        return [{ key, label, value }];
      }),
    );
    if (this.applied["company_code"] && !selections["company_code"]) {
      tags.push({ key: "company_code", label: "Empresa", value: this.applied["company_code"] });
    }
    if (this.applied["reference"] && !selections["reference"]) {
      tags.push({ key: "reference", label: "Referencia contiene", value: this.applied["reference"] });
    }
    return tags;
  }
  get month() {
    return this.filters.controls.month.value + "-01";
  }
  get invoiceEndMonth() {
    return this.applied["to_month"]?.slice(0, 7) ?? this.currentMonth;
  }
  get invoiceStartMonth() {
    return this.applied["from_month"]?.slice(0, 7) ?? this.currentMonth;
  }
  get batchSupplierId() {
    return this.applied["supplier_id"] ?? "";
  }
  get multipleInvoiceMonths() {
    return this.applied["from_month"] !== this.applied["to_month"];
  }
  private today = new Date();
  private currentMonth = `${this.today.getFullYear()}-${String(this.today.getMonth() + 1).padStart(2, "0")}`;
  private day = `${this.currentMonth}-${String(this.today.getDate()).padStart(2, "0")}`;
  filters = this.fb.group({
    month: [this.currentMonth, Validators.required],
    from_month: [this.currentMonth],
    to_month: [this.currentMonth],
    q: [""],
    reference: [""],
    report_q: [""],
    owner_id: [""],
    operation_code: [""],
    status: [""],
    currency: [""],
    supplier_id: [""],
    company_code: [""],
    charge_code: [""],
    actor: [""],
    action: [""],
    date_from: [""],
    date_to: [""],
  });
  provisionForm = this.fb.group({
    reference: ["", Validators.required],
    supplier_id: ["", Validators.required],
    charge_code: [
      "FREIGHT",
      [Validators.required, Validators.pattern(/^(FREIGHT|BROKER|STORAGE)$/)],
    ],
    line_no: [1, Validators.min(1)],
    provision_date: [this.day, Validators.required],
    amount: ["", [Validators.required, Validators.min(0)]],
    extra_charges: ["0", [Validators.required, Validators.min(0)]],
    currency: ["USD", Validators.required],
  });
  newLine() {
    return this.fb.group({
      reference: ["", Validators.required],
      charge_code: [
        "FREIGHT",
        [Validators.required, Validators.pattern(/^(FREIGHT|BROKER|STORAGE|OTHER)$/)],
      ],
      net_amount: ["", [Validators.required, Validators.min(0.0001)]],
      tax_amount: ["0", [Validators.required, Validators.min(0)]],
    });
  }
  invoiceForm = this.fb.group({
    supplier_id: ["", Validators.required],
    company_code: ["", Validators.required],
    invoice_number: ["", Validators.required],
    issue_date: [this.day, Validators.required],
    accounting_period: [this.currentMonth, Validators.required],
    currency: ["USD", Validators.required],
    fx_mxn_per_usd: ["", [Validators.pattern(/^[0-9]{1,10}(\.[0-9]{1,10})?$/), Validators.min(0.0000000002)]],
    fx_rate_date: [this.day],
    lines: this.fb.array([this.newLine()]),
  });
  reconciliationFxForm = this.fb.group({
    mxn_per_usd: ["", [Validators.pattern(/^[0-9]{1,10}(\.[0-9]{1,10})?$/), Validators.min(0.0000000002)]],
    rate_date: [this.day],
  });
  toggleInvoice(row: InvoiceRow) {
    if (this.busy()) return;
    if (this.reconciliationFxForm.dirty && !this.canLeave()) return;
    const closing = this.expandedInvoice() === row.id;
    this.reconciliationFxForm.reset({ mxn_per_usd: row.fx?.mxn_per_usd ?? "", rate_date: row.fx?.rate_date ?? row.issue_date });
    this.expandedInvoice.set(closing ? "" : row.id);
    void this.loadInvoiceReasons(closing ? undefined : row);
  }
  private async loadInvoiceReasons(row?: InvoiceRow) {
    this.reasonsController?.abort();
    this.pendingReasons.set({});
    this.reasonsError.set("");
    if (!row || this.demo || this.invoiceSelection || !["RECEIVED", "UNDER_REVIEW"].includes(row.status) || Number(row.pending_amount) <= 0) return;
    const controller = new AbortController();
    this.reasonsController = controller;
    try {
      const reasons = await this.api.request<Record<string, string>>(
        `/finance/invoices/${row.id}/pending-reasons`, "GET", undefined, controller.signal,
      );
      if (!controller.signal.aborted && this.expandedInvoice() === row.id) this.pendingReasons.set(reasons);
    } catch {
      if (!controller.signal.aborted && this.expandedInvoice() === row.id)
        this.reasonsError.set("No se pudo consultar el motivo del saldo pendiente.");
    }
  }
  cancelForm = this.fb.group({
    period_month: [this.currentMonth, Validators.required],
    reason: ["", [Validators.required, Validators.minLength(3)]],
  });
  private requestNumber = 0;
  private controller?: AbortController;
  private applied: Record<string, string> = {};
  get lines() {
    return this.invoiceForm.controls.lines;
  }
  ngOnChanges(changes: SimpleChanges) {
    if (Object.keys(changes).every(key => key === "suppliers" || (key === "homeQueue" && !this.homeQueue) || (key === "startSearch" && !this.startSearch))) return;
    if (changes["section"] || changes["invoiceSelection"] || (changes["homeQueue"] && this.homeQueue)) {
      this.ordering.set({ key: this.invoiceSelection ? "net_amount" : "", direction: "desc" });
      this.columnFilters.set({});
      this.extraFiltersOpen.set(false);
      this.filters.patchValue({ supplier_id: "", company_code: "", charge_code: "" });
    }
    if (changes["invoiceSelection"] && this.invoiceSelection) {
      afterNextRender(() => {
        this.host.nativeElement.querySelector<HTMLElement>(".finance-heading h1")?.focus();
      }, { injector: this.injector });
    }
    this.expandedInvoice.set("");
    this.importOpen.set(false);
    this.monthlyOpen.set(false);
    this.simulatorOpen.set(false);
    this.provisionImportOpen.set(false);
    this.batchOpen.set(false);
    this.formOpen.set(false);
    this.reportOpen.set(false);
    this.report.set(null);
    this.cancelTarget.set(null);
    this.provisionCancelTarget.set(null);
    this.filters.controls.status.setValue("");
    this.error.set("");
    this.notice.set("");
    const previousSelection: InvoiceSelection | null = changes["invoiceSelection"]?.previousValue ?? null;
    if (this.demo) {
      this.filters.controls.month.setValue(DEMO_MONTH);
      if (changes["demo"]) this.filters.patchValue({ from_month: DEMO_MONTH, to_month: DEMO_MONTH });
    } else if (this.startView === "report" && this.startMonth) {
      this.filters.controls.month.setValue(this.startMonth);
    }
    if (changes["invoiceSelection"] && this.invoiceSelection) this.setInvoiceSelection(this.invoiceSelection);
    if (previousSelection && !this.invoiceSelection) {
      this.filters.patchValue({ q: "", reference: "", currency: "" });
      if (this.section === "invoices" && this.startView === "list") {
        this.filters.patchValue({ from_month: this.invoiceStartMonth, to_month: this.invoiceEndMonth });
      }
    }
    if (changes["homeQueue"] && this.homeQueue?.section === this.section) {
      const month = this.homeQueue.month.slice(0, 7);
      if (validMonth(month)) {
        this.filters.patchValue({ month, from_month: month, to_month: month, q: "", status: "",
          reference: "", owner_id: "", operation_code: "", currency: this.homeQueue.currency ?? "", supplier_id: "", company_code: "", charge_code: "" });
        if (this.section === "invoices") this.filters.controls.status.setValue("UNDER_REVIEW");
        else this.columnFilters.set({ status: ["OPEN", "PARTIALLY_MATCHED"] });
      }
    }
    if (changes["startSearch"] && this.startSearch?.section === this.section) {
      const month = this.startSearch.month?.slice(0,7) || (this.demo ? DEMO_MONTH : this.currentMonth);
      this.filters.patchValue({ q: this.startSearch.query, status: "", reference: "", currency: this.startSearch.currency ?? "",
        owner_id: "", operation_code: "", supplier_id: "", company_code: "", charge_code: "",
        month, from_month: this.startSearch.month ? month : month.slice(0,4) + "-01", to_month: month });
      this.columnFilters.set({});
    }
    const requestedSection = this.section, requestedView = this.startView;
    if (!this.demo && !this.invoiceSelection) void this.loadOwners();
    if (requestedView === "report") {
      this.controller?.abort();
      this.requestNumber++;
      this.loading.set(false);
      this.reportOpen.set(true);
      void this.showReport();
      return;
    }
    void this.apply().then(() => {
      if (this.section !== requestedSection || this.startView !== requestedView) return;
      if (requestedView === "import" && this.canWrite) this.importOpen.set(true);
      if (this.captureTarget && requestedView === "list") {
        this.openForm();
        if (this.captureTarget.kind === "provision") this.provisionForm.controls.reference.setValue(this.captureTarget.reference);
        else {this.lines.at(0).controls.reference.setValue(this.captureTarget.reference);this.invoiceForm.controls.company_code.setValue(this.captureTarget.company || this.catalogs.company_codes[0] || "");}
      }
    });
  }
  private setInvoiceSelection({ query, category }: InvoiceSelection) {
    this.filters.patchValue({
      from_month: query.from_month, to_month: query.to_month,
      currency: query.currency, company_code: query.company, reference: query.reference, q: "",
    });
    const selections: Record<string, readonly string[]> = {};
    if (query.business_unit.length) selections["business_unit"] = query.business_unit;
    if (query.operation_code.length) selections["operation_code"] = query.operation_code;
    if (category) selections[breakdownFilter[category.dimension]] = [category.key];
    this.columnFilters.set(selections);
  }
  ngOnDestroy() {
    this.controller?.abort();
    this.reasonsController?.abort();
    this.requestNumber++;
  }
  @HostListener("window:beforeunload", ["$event"])
  beforeUnload(event: BeforeUnloadEvent) {
    if (this.dirty() || this.busy()) {
      event.preventDefault();
      event.returnValue = "";
    }
  }
  dirty() {
    return (
      !!this.importer?.dirty() ||
      (this.formOpen() &&
        (this.section === "provisions"
          ? this.provisionForm.dirty
          : this.invoiceForm.dirty)) ||
      ((!!this.cancelTarget() || !!this.provisionCancelTarget()) && this.cancelForm.dirty)
      || (!!this.expandedInvoice() && this.reconciliationFxForm.dirty)
    );
  }
  canLeave() {
    return (
      !this.busy() &&
      (!this.dirty() ||
        window.confirm("Hay datos sin registrar. ¿Quieres descartarlos?"))
    );
  }
  async loadOwners() {
    try {
      this.owners.set(await this.api.request<Owner[]>("/finance/owners"));
    } catch (e) {
      this.error.set(this.message(e));
    }
  }
  message(e: unknown) {
    return e instanceof Error
      ? e.message
      : "No se pudo completar la operación.";
  }
  readonly money = money;
  readonly dateTime = dateTime;
  readonly calendarDate = calendarDate;
  value(value: unknown) {
    if (value === null || value === undefined || value === "") return "Vacío";
    if (typeof value === "boolean") return value ? "Sí" : "No";
    if (typeof value === "object") return JSON.stringify(value);
    return this.labels[String(value)] || STATUS[String(value)] || String(value);
  }
  query(extra: Record<string, string> = {}) {
    return new URLSearchParams({ ...this.applied, ...extra }).toString();
  }
  get listColumnWidths() {
    const section = this.section;
    return section === "invoices" || section === "provisions" ? this.columnWidths()[section] : undefined;
  }
  get listTableWidth() {
    return this.listColumnWidths?.reduce((total, width) => total + width, 0) ?? null;
  }
  resizeListColumn({ header, width }: ColumnResize) {
    const section = this.section;
    const row = header.parentElement;
    if (!(row instanceof HTMLTableRowElement) || (section !== "invoices" && section !== "provisions")) return;
    const widths = this.listColumnWidths ?? Array.from(row.cells, cell => Math.round(cell.getBoundingClientRect().width));
    this.columnWidths.update(current => ({ ...current, [section]: widths.map((value, index) => index === header.cellIndex ? width : value) }));
  }
  toggleExtraFilters() {
    this.extraFiltersOpen.update(open => !open);
  }
  hasColumnFilters() {
    return Object.keys(this.columnFilters()).length > 0;
  }
  get queueLabel(): string {
    if (!this.homeQueue) return "";
    const v = this.filters.getRawValue();
    const month = this.homeQueue.month.slice(0, 7);
    if (this.homeQueue.section === "invoices" && v.status === "UNDER_REVIEW" &&
        v.from_month === month && v.to_month === month) return "Facturas por aplicar";
    const statuses = this.columnFilters()["status"];
    if (this.homeQueue.section === "provisions" && v.month === month && !v.status &&
        statuses?.length === 2 && statuses.includes("OPEN") && statuses.includes("PARTIALLY_MATCHED")) return "Provisiones vivas";
    return "";
  }
  async clearHomeQueue() {
    if (this.loading() || !this.canLeave()) return;
    this.homeQueueCleared.emit();
    await this.clearListFilters();
  }
  async clearListFilters() {
    if (this.busy() || this.loading() || !this.canLeave()) return;
    this.filters.patchValue({ q: "", reference: "", status: "", currency: "", owner_id: "", operation_code: "", supplier_id: "", company_code: "", charge_code: "" });
    this.columnFilters.set({});
    await this.apply();
  }
  async filterColumn(change: { key: string; values: string[] }, triggerId: string) {
    if (this.loading() || !this.canLeave()) return;
    const { key, values } = change;
    const selections = { ...this.columnFilters() };
    if (!values.length && !selections[key]) return;
    if (values.length) selections[key] = values;
    else delete selections[key];
    this.columnFilters.set(selections);
    const generation = this.requestNumber + 1;
    await this.reloadFilteredList();
    if (generation !== this.requestNumber) return;
    afterNextRender(() => {
      const host = this.host.nativeElement;
      if (generation === this.requestNumber && host.ownerDocument.activeElement === host.ownerDocument.body) {
        host.querySelector<HTMLButtonElement>(`button[popovertarget="${triggerId}"]`)?.focus({ preventScroll: true });
      }
    }, { injector: this.injector });
  }
  async clearColumnFilters() {
    if (this.loading() || !this.canLeave()) return;
    this.columnFilters.set({});
    await this.reloadFilteredList();
  }
  private reloadFilteredList() {
    this.expandedInvoice.set("");
    this.reconciliationFxForm.markAsPristine();
    this.offset.set(0);
    return this.load();
  }
  private get listPath() {
    const route = this.section === "provisions" ? "balances" : this.section === "invoices" ? "invoices" : "history";
    return `${this.invoiceSelection ? "/analytics" : "/finance"}/${route}`;
  }
  readonly columnOptions = async (key: string, signal: AbortSignal): Promise<FilterOption[]> => {
    let values: FinanceFilterValue[];
    if (this.demo && this.invoiceSelection) {
      const result = await this.demoMetricsInvoices(key);
      values = result.values.map(value => ({ value, display: value }));
    } else if (this.demo) {
      const { demoReport, demoInvoices } = await import("./finance-demo");
      const rows: (Balance | InvoiceRow)[] = this.section === "provisions" ? demoReport.balances : demoInvoices;
      values = [...new Set(this.demoList(rows, key).flatMap(row => this.demoColumnValues(row, key)))]
        .map(value => ({ value, display: value }));
    } else {
      const response = await this.api.request<{ values: FinanceFilterValue[] }>(
        `${this.listPath}/query?${this.query()}`, "POST",
        { values_for: key, filters: this.columnFilters() }, signal,
      );
      values = response.values;
    }
    const amount = key.endsWith("_amount");
    return values.map(({ value, display }) => ({
      value,
      label: !display ? "(Vacío)" : amount ? this.money(display) : this.displayColumnValue(key, display),
    })).sort((a, b) => collator.compare(a.label, b.label));
  };
  private displayColumnValue(key: string, value: string) {
    if (!value) return "(Vacío)";
    if (value === UNASSIGNED) return unassignedLabels[key] ?? value;
    if (key === "status") {
      return this.section === "invoices" && value === "UNDER_REVIEW" ? "Pendiente" : this.labels[value] ?? value;
    }
    if (key === "shipment_status") return STATUS[value] ?? value;
    if (key === "direction") return DIRECTION_LABELS[value] ?? value;
    if (key === "charge_code") return conceptLabel(value);
    if (key === "operation_code") return this.operations[value] ? `${value} · ${this.operations[value]}` : value;
    if (key === "accounting_period") return value.slice(0, 7);
    if ((key === "issue_date" || key === "provision_date") && value.length === 10) return this.calendarDate(value);
    return value;
  }
  async apply() {
    if (this.busy()) return;
    const v = this.filters.getRawValue();
    if ((this.reportOpen() || this.section === "provisions") && !validMonth(v.month)) {
      this.error.set("Selecciona un mes contable válido.");
      return;
    }
    if (this.reportOpen()) { await this.showReport(); return; }
    const invoiceList = this.section === "invoices";
    if (invoiceList) {
      if (!validMonth(v.from_month) || !validMonth(v.to_month)) {
        this.error.set("Selecciona el mes inicial y el mes final.");
        return;
      }
      if (v.from_month > v.to_month) {
        this.error.set("El mes inicial debe ser anterior o igual al mes final.");
        return;
      }
      if (this.invoiceSelection && !validAnalyticsPeriod(v.from_month, v.to_month)) {
        this.error.set("Selecciona un periodo válido de hasta 12 meses consecutivos.");
        return;
      }
    }
    const keys =
      this.section === "history"
        ? [
            "q",
            "actor",
            "action",
            "date_from",
            "date_to",
            "owner_id",
            "operation_code",
          ]
        : this.section === "invoices"
          ? ["q", "status", "currency", "supplier_id", "company_code", "charge_code"]
          : ["q", "owner_id", "operation_code", "status", "currency", "supplier_id", "company_code", "charge_code"];
    this.applied = Object.fromEntries(
      keys.map((k) => [k, v[k as keyof typeof v].trim()]).filter(([, v]) => !!v),
    );
    if (this.section === "provisions") this.applied["month"] = this.month;
    if (invoiceList) {
      this.applied["from_month"] = v.from_month + "-01";
      this.applied["to_month"] = v.to_month + "-01";
    }
    if (this.invoiceSelection) {
      this.applied["currency"] = v.currency;
      if (v.reference.trim()) this.applied["reference"] = v.reference.trim();
    }
    this.offset.set(0);
    this.report.set(null);
    this.reportOpen.set(false);
    await this.load();
  }
  sortDirection(key: FinanceSortKey): SortDirection | "" {
    const order = this.ordering();
    return order.key === key ? order.direction : "";
  }
  async sortBy(key: FinanceSortKey, direction: SortDirection) {
    if (this.loading() || this.busy() || this.reportOpen() || this.formOpen() || this.cancelTarget() || this.provisionCancelTarget() || !this.canLeave()) return;
    this.ordering.set({ key, direction });
    this.expandedInvoice.set("");
    this.reconciliationFxForm.markAsPristine();
    this.offset.set(0);
    const generation = this.requestNumber + 1;
    await this.load();
    if (generation !== this.requestNumber) return;
    afterNextRender(() => {
      const host = this.host.nativeElement;
      if (generation === this.requestNumber && host.ownerDocument.activeElement === host.ownerDocument.body)
        host.querySelector<HTMLButtonElement>(`[data-sort-key="${key}"] button`)?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }
  private listQuery() {
    const order = this.ordering();
    return this.query({
      limit: String(this.limit),
      offset: String(this.offset()),
      ...(order.key ? { sort_by: order.key, sort_direction: order.direction } : {}),
    });
  }
  async load() {
    this.controller?.abort();
    this.reasonsController?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const generation = ++this.requestNumber;
    this.loading.set(true);
    this.error.set("");
    this.balances.set([]);
    this.invoices.set([]);
    this.history.set([]);
    this.totals.set([]);
    this.total.set(0);
    try {
      if (this.demo) {
        await this.loadDemo(generation);
        return;
      }
      if (this.section === "invoices" && !this.canReadInvoices) return;
      const filters = this.hasColumnFilters() ? this.columnFilters() : null;
      const path = `${this.listPath}${filters ? "/query" : ""}?${this.listQuery()}`;
      const fetchPage = () => this.api.request<
        Page<Balance & InvoiceRow & HistoryRow> & { totals?: CurrencyTotal[] }
      >(path, filters ? "POST" : "GET", filters ? { filters } : undefined, controller.signal);
      let result = await fetchPage();
      if (generation !== this.requestNumber) return;
      if (this.section === "provisions" && this.canWrite) {
        let activated = false;
        for (const row of result.items.filter(row => row.current_status === "DRAFT" && row.currency && Number(row.total_amount) > 0)) {
          if (generation !== this.requestNumber) return;
          try {
            await this.api.request(`/finance/provisions/${row.id}/approve`, "POST", { expected_version: row.row_version });
            activated = true;
          } catch (e) {
            this.notice.set("Una provisión anterior sigue pendiente: " + this.message(e));
          }
        }
        if (activated) result = await fetchPage();
        if (generation !== this.requestNumber) return;
      }
      this.total.set(result.total);
      if (this.section === "provisions") {
        this.balances.set(result.items);
        this.totals.set(result.totals ?? []);
      } else if (this.section === "invoices") {
        this.invoices.set(result.items);
        void this.loadInvoiceReasons(result.items.find(row => row.id === this.expandedInvoice()));
      }
      else this.history.set(result.items);
    } catch (e) {
      if (
        generation === this.requestNumber &&
        !(e instanceof DOMException && e.name === "AbortError")
      )
        this.error.set(this.message(e));
    } finally {
      if (generation === this.requestNumber) this.loading.set(false);
    }
  }
  async page(direction: number) {
    this.offset.update((v) => Math.max(0, v + direction * this.limit));
    await this.load();
  }
  openForm() {
    if (!this.canWrite) return;
    if (this.reconciliationFxForm.dirty && !this.canLeave()) return;
    this.expandedInvoice.set("");
    this.reconciliationFxForm.markAsPristine();
    this.provisionForm.reset({
      reference: "",
      supplier_id: "",
      charge_code: "FREIGHT",
      line_no: 1,
      provision_date: this.filters.controls.month.value === this.currentMonth ? this.day : "",
      amount: "",
      extra_charges: "0",
      currency: "USD",
    });
    this.invoiceForm.reset({
      supplier_id: "",
      company_code: this.catalogs.company_codes[0] ?? "",
      invoice_number: "",
      issue_date: this.day,
      accounting_period: this.invoiceEndMonth,
      currency: "USD",
      fx_mxn_per_usd: "",
      fx_rate_date: this.day,
    });
    this.lines.clear();
    this.lines.push(this.newLine());
    this.invoiceForm.markAsPristine();
    this.formOpen.set(true);
    this.error.set("");
  }
  closeForm() {
    if (this.canLeave()) this.formOpen.set(false);
  }
  async write(action: () => Promise<unknown>, success: string | (() => string)) {
    if (!this.canWrite || this.busy()) return;
    this.busy.set(true);
    this.error.set("");
    this.notice.set("");
    try {
      await action();
      this.notice.set(typeof success === "function" ? success() : success);
      this.report.set(null);
      this.reportOpen.set(false);
      await this.load();
    } catch (e) {
      this.error.set(
        e instanceof ApiError && e.status === 0
          ? "No se confirmó el registro. Actualiza la lista y comprueba si aparece antes de reintentarlo; el folio de factura y la línea de provisión evitan duplicados."
          : this.message(e),
      );
    } finally {
      this.busy.set(false);
    }
  }
  async provisionsImported(result: ProvisionImportResult) {
    this.filters.controls.month.setValue(result.period_month.slice(0, 7));
    this.applied["month"] = result.period_month;
    this.offset.set(0);
    const registered = result.imported === 1 ? "1 provisión registrada." : `${result.imported} provisiones registradas.`;
    this.notice.set(result.pending ? `${registered} Pendientes de revisión: ${result.pending}.` : registered);
    await this.load();
  }
  async saveProvision() {
    if (this.provisionForm.invalid) {
      this.provisionForm.markAllAsTouched();
      return;
    }
    await this.write(async () => {
      const v = this.provisionForm.getRawValue();
      const rows = await this.api.request<{ id: string; reference: string }[]>(
        "/finance/references?q=" + encodeURIComponent(v.reference.trim()),
      );
      const reference = rows.find(
        (x) =>
          x.reference.replace(/\s/g, "").toUpperCase() ===
          v.reference.replace(/\s/g, "").toUpperCase(),
      );
      if (!reference)
        throw new Error("Selecciona una referencia existente del master.");
      const { reference: unused, ...data } = v;
      await this.api.request("/finance/provisions", "POST", {
        ...data,
        shipment_id: reference.id,
        month_accrued: v.provision_date.slice(0, 7) + "-01",
      });
      this.filters.controls.month.setValue(v.provision_date.slice(0, 7));
      this.applied["month"] = this.month;
      this.offset.set(0);
      this.provisionForm.markAsPristine();
      this.formOpen.set(false);
    }, "Provisión guardada y aprobada automáticamente.");
  }
  async saveInvoice() {
    if (this.invoiceForm.invalid) {
      this.invoiceForm.markAllAsTouched();
      return;
    }
    if (this.invoiceForm.controls.fx_mxn_per_usd.value && !this.invoiceForm.controls.fx_rate_date.value) {
      this.invoiceForm.controls.fx_rate_date.setErrors({ required: true });
      this.error.set("Indica la fecha del tipo de cambio.");
      return;
    }
    let message = "Factura guardada. Su importe se aplicó a las provisiones disponibles.";
    await this.write(async () => {
      const {fx_mxn_per_usd, fx_rate_date, ...v} = this.invoiceForm.getRawValue();
      const result = await this.api.request<InvoiceRow>(
        "/finance/invoices",
        "POST",
        { ...v, accounting_period: v.accounting_period + "-01", ...(fx_mxn_per_usd ? { fx: { mxn_per_usd: fx_mxn_per_usd, rate_date: fx_rate_date } } : {}) },
      );
      if (result.fx_required) message = "Factura guardada. Completa el tipo de cambio en Detalle para aplicarla a las provisiones en otra moneda.";
      this.includeInvoiceMonth(v.accounting_period);
      this.offset.set(0);
      this.invoiceForm.markAsPristine();
      this.formOpen.set(false);
      this.expandedInvoice.set("");
    }, () => message);
  }
  private includeInvoiceMonth(month: string) {
    const period = month + "-01";
    const { from_month, to_month } = this.applied;
    if (from_month && to_month && from_month <= period && period <= to_month) return;
    this.filters.patchValue({ from_month: month, to_month: month });
    this.applied["from_month"] = period;
    this.applied["to_month"] = period;
  }
  async invoiceImported(month: string) {
    if (month) this.includeInvoiceMonth(month);
    await this.apply();
    try {
      const suppliers: Supplier[] = [];
      let total = 1;
      for (let offset = 0; offset < total; offset += 100) {
        const page = await this.api.request<Page<Supplier>>(`/suppliers?limit=100&offset=${offset}`);
        suppliers.push(...page.items); total = page.total;
      }
      this.suppliersChanged.emit(suppliers);
    } catch (e) { this.error.set(this.message(e)); }
  }
  openBatch() {
    if (!this.canWrite || !this.canLeave()) return;
    this.expandedInvoice.set("");
    this.reconciliationFxForm.markAsPristine();
    this.batchOpen.set(true);
  }
  async batchApplied(count: number) {
    this.batchOpen.set(false);
    this.notice.set(count === 1 ? "Se aplicó saldo a 1 factura." : `Se aplicó saldo a ${count} facturas.`);
    await this.load();
  }
  async reconcile(row: InvoiceRow) {
    const values = this.reconciliationFxForm.getRawValue();
    if (this.reconciliationFxForm.invalid || (values.mxn_per_usd && !values.rate_date)) {
      this.error.set("Revisa el tipo de cambio y su fecha. Usa punto decimal: por ejemplo, 20 significa 20 MXN por 1 USD.");
      this.reconciliationFxForm.markAllAsTouched();
      return;
    }
    await this.write(
      async () => {
        await this.api.request(`/finance/invoices/${row.id}/reconcile`, "POST", {
          expected_version: row.row_version,
          period_month: row.accounting_period,
          ...(values.mxn_per_usd ? { fx: values } : {}),
        });
        this.reconciliationFxForm.markAsPristine();
      },
      "Conciliación revisada. Los importes sin provisión compatible permanecen pendientes.",
    );
  }
  startCancelProvision(row: Balance) {
    if (!this.canWrite || !row.can_cancel || this.busy() || this.loading()) return;
    this.error.set("");
    this.notice.set("");
    this.provisionCancelTarget.set(row);
    this.cancelForm.reset({ period_month: row.period_month.slice(0, 7), reason: "" });
  }
  async cancelProvision() {
    const row = this.provisionCancelTarget();
    const v = this.cancelForm.getRawValue();
    if (!row || this.cancelForm.invalid || v.reason.trim().length < 3) {
      this.cancelForm.markAllAsTouched();
      return;
    }
    await this.write(async () => {
      await this.api.request(`/finance/provisions/${row.id}/cancel`, "POST", {
        expected_version: row.row_version,
        period_month: v.period_month + "-01",
        reason: v.reason.trim(),
      });
      this.cancelForm.markAsPristine();
      this.provisionCancelTarget.set(null);
      this.offset.set(0);
      this.filters.controls.month.setValue(v.period_month);
      this.applied["month"] = v.period_month + "-01";
    }, "Provisión eliminada de la lista. Para verla, elige Cancelada en Estado.");
  }
  startCancel(row: InvoiceRow) {
    this.cancelTarget.set(row);
    this.cancelForm.reset({
      period_month: row.accounting_period.slice(0, 7),
      reason: "",
    });
  }
  async cancelInvoice() {
    const row = this.cancelTarget();
    if (!row || this.cancelForm.invalid) {
      this.cancelForm.markAllAsTouched();
      return;
    }
    await this.write(async () => {
      const v = this.cancelForm.getRawValue();
      await this.api.request(`/finance/invoices/${row.id}/cancel`, "POST", {
        expected_version: row.row_version,
        period_month: v.period_month + "-01",
        reason: v.reason,
      });
      this.cancelForm.markAsPristine();
      this.cancelTarget.set(null);
    }, "Factura cancelada. Se restituyeron las provisiones mediante movimientos de reversión.");
  }
  private reportParams = "";
  reportQuery() {
    const v = this.filters.getRawValue();
    return new URLSearchParams(Object.fromEntries(Object.entries({ month: this.month, q: this.section === "invoices" ? v.report_q : v.q, owner_id: this.section === "provisions" ? v.owner_id : "", operation_code: this.section === "provisions" ? v.operation_code : "" }).filter(([, value]) => !!value))).toString();
  }
  closeReport() { if(this.startView === "report") {this.navigated.emit("provisions");return;} this.reportOpen.set(false); void this.apply(); }
  async showReport() {
    if (this.busy() || this.loading()) return;
    this.busy.set(true);
    this.error.set("");
    try {
      if (!this.reportOpen() && this.section === "invoices") {
        this.filters.patchValue({ month: this.demo ? DEMO_MONTH : this.invoiceEndMonth, report_q: "" });
      }
      const params = this.reportQuery();
      if (this.demo) {
        const { demoReport } = await import("./finance-demo");
        this.report.set(demoReport);
      } else
        this.report.set(
          await this.api.request<Report>(
            "/finance/report?" + params,
          ),
        );
      this.reportParams = params;
      this.reportOpen.set(true);
    } catch (e) {
      this.error.set(this.message(e));
    } finally {
      this.busy.set(false);
    }
  }
  async exportReport() {
    if (this.demo || this.busy()) return;
    this.busy.set(true);
    this.error.set("");
    try {
      const blob = await this.api.request<Blob>(
        "/finance/report.csv?" + this.reportParams,
        "GET",
        undefined,
        undefined,
        "blob",
      );
      const url = URL.createObjectURL(blob),
        a = document.createElement("a");
      a.href = url;
      a.download = `conciliacion-${this.report()?.month.slice(0, 7) ?? this.filters.controls.month.value}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      this.error.set(this.message(e));
    } finally {
      this.busy.set(false);
    }
  }
  private orderDemoRows<T extends Balance | InvoiceRow>(rows: T[]): T[] {
    const { key, direction } = this.ordering();
    if (!key) return rows;
    const value = (row: T) => {
      if (key === "provision_date" && "month_accrued" in row) return row.provision_date || row.month_accrued;
      if ("selection" in row && row.selection && key in row.selection) {
        return String(row.selection[key as keyof typeof row.selection]);
      }
      return String(row[key as keyof T] ?? "");
    };
    return rows.sort((a, b) => {
      const comparison = key.endsWith("_amount")
        ? Number(value(a)) - Number(value(b))
        : value(a).localeCompare(value(b), "es-MX", { sensitivity: "base" });
      return direction === "asc" ? comparison : -comparison;
    });
  }
  private demoColumnValues(row: Balance | InvoiceRow, key: string, valuesFor?: string): string[] {
    if ("lines" in row && (key === "reference" || key === "charge_code")) {
      const selections = this.columnFilters();
      const concept = this.applied["charge_code"];
      const otherKey = key === "reference" ? "charge_code" : "reference";
      const others = otherKey === valuesFor ? undefined : selections[otherKey];
      return row.lines
        .filter(line => (!concept || line.charge_code === concept) &&
          (!others?.length || others.includes(line[otherKey] ?? "")))
        .map(line => line[key] ?? "");
    }
    if (key === "provision_date" && "month_accrued" in row) {
      return [row.provision_date || row.month_accrued.slice(0, 7)];
    }
    const value = String(row[key as keyof typeof row] ?? "");
    if (!key.endsWith("_amount")) return [value];
    const [whole, fraction = ""] = value.split(".");
    return [`${whole}.${fraction.padEnd(4, "0")}`];
  }
  private demoList<T extends Balance | InvoiceRow>(rows: readonly T[], valuesFor?: string): T[] {
    const { status, currency, company_code: company, charge_code: concept, from_month, to_month } = this.applied;
    const q = (this.applied["q"] ?? "").toLowerCase();
    const matchesText = (value: string | null | undefined) => (value ?? "").toLowerCase().includes(q);
    const selections = Object.entries(this.columnFilters()).filter(([key, values]) => values?.length && key !== valuesFor);
    return rows.filter(row => {
      if ((status && row.status !== status) || (currency && row.currency !== currency) ||
        (company && row.company_code !== company)) return false;
      if ("lines" in row) {
        if (row.accounting_period < from_month || row.accounting_period > to_month) return false;
        const lines = row.lines.filter(line => !concept || line.charge_code === concept);
        if ((concept && !lines.length) ||
          ![row.invoice_number, row.supplier_name, ...lines.map(line => line.reference)].some(matchesText)) return false;
      } else if ((concept && row.charge_code !== concept) ||
        ![row.reference, row.supplier_name, row.owner_name].some(matchesText)) return false;
      return selections.every(([key, values]) => this.demoColumnValues(row, key, valuesFor).some(value => values!.includes(value)));
    });
  }
  private async demoMetricsInvoices(valuesFor?: string) {
    const applied = this.applied;
    const columns = this.columnFilters();
    const { demoAnalyticsInvoices } = await import("./analytics-demo");
    return demoAnalyticsInvoices(applied, columns, valuesFor);
  }
  async loadDemo(generation: number) {
    const { demoReport, demoInvoices, demoHistory } =
      await import("./finance-demo");
    if (generation !== this.requestNumber) return;
    if (this.section === "provisions") {
      const rows = this.demoList(demoReport.balances);
      this.balances.set(this.orderDemoRows(rows).slice(this.offset(), this.offset() + this.limit));
      this.totals.set(
        [...new Set(rows.map((r) => r.currency))].map((currency) => {
          const selected = rows.filter(
            (r) => r.currency === currency && r.status !== "DRAFT",
          );
          const sum = (
            key:
              | "opening_amount"
              | "new_amount"
              | "released_amount"
              | "adjustment_amount"
              | "closing_amount",
          ) => String(selected.reduce((value, r) => value + Number(r[key]), 0));
          return {
            currency,
            opening_amount: sum("opening_amount"),
            new_amount: sum("new_amount"),
            released_amount: sum("released_amount"),
            adjustment_amount: sum("adjustment_amount"),
            closing_amount: sum("closing_amount"),
          };
        }),
      );
      this.total.set(rows.length);
    } else if (this.section === "invoices") {
      const rows = this.invoiceSelection
        ? (await this.demoMetricsInvoices()).rows
        : this.demoList(demoInvoices);
      if (generation !== this.requestNumber) return;
      this.invoices.set(this.orderDemoRows(rows).slice(this.offset(), this.offset() + this.limit));
      this.total.set(rows.length);
    } else {
      const q = (this.applied["q"] ?? "").toLowerCase();
      const rows = demoHistory.filter(
        (r) =>
          (r.reference ?? "").toLowerCase().includes(q) &&
          (!this.applied["action"] || r.event_type === this.applied["action"]),
      );
      this.history.set(rows);
      this.total.set(rows.length);
    }
  }
}
