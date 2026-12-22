import {
  Component,
  afterNextRender,
  ElementRef,
  Injector,
  EventEmitter,
  Input,
  OnDestroy,
  OnInit,
  Output,
  computed,
  inject,
  signal,
} from "@angular/core";
import { ApiService } from "./api.service";
import { IconComponent } from "./icon.component";
import { CurrencyTotal, HomeQueue, Section } from "./finance.types";
import { FinancialControlComponent } from "./financial-control.component";
import { ControlCurrency, ControlItem, ControlSummary, QueueKey, FinanceSearch, demoControl } from "./financial-control.types";
import { InvoiceSelection } from "./analytics.types";
import { money } from "./finance-format";
import { Catalogs, Owner } from "./types";
import { masterValue } from "./master-layout";
import { MasterPracticeService } from "./master-practice.service";
import { MasterReferenceAlertsComponent } from "./master-reference-alerts.component";
import { groupReferenceAlerts, MasterReferenceAlerts, ReferenceEntry } from "./reference-audit";

interface Overview {
  financial_control?: ControlSummary;
  month: string;
  active_references: number;
  live_provisions: number;
  settled_provisions: number;
  invoices_in_month: number;
  pending_invoices: number;
  totals: CurrencyTotal[];
  recent: {
    id: string;
    reference: string;
    owner_name: string;
    business_unit: string;
    status: string;
    updated_at?: string;
  }[];
}
@Component({
  selector: "workspace-home",
  standalone: true,
  imports: [IconComponent, MasterReferenceAlertsComponent, FinancialControlComponent],
  templateUrl: "./workspace-home.component.html",
  styleUrl: "./workspace-home.component.css",
})
export class WorkspaceHomeComponent implements OnInit, OnDestroy {
  @Input() demo = false;
  @Input() practice = false;
  @Input() owners: Owner[] = [];
  @Input() catalogs: Catalogs | null = null;
  @Input() selectedOwner = "";
  @Input() canRefreshMasters = false;
  @Input() canConsolidate = false;
  @Input() initialMonth = "";
  @Input() initialCurrency: ControlCurrency = "USD";
  @Output() masterOpened = new EventEmitter<string>();
  @Output() refreshMasters = new EventEmitter<void>();
  @Output() reportOpened = new EventEmitter<string>();
  @Output() navigate = new EventEmitter<Section>();
  @Output() queueOpened = new EventEmitter<HomeQueue>();
  @Output() monthChanged = new EventEmitter<string>();
  @Output() currencyChanged = new EventEmitter<ControlCurrency>();
  @Output() searchOpened = new EventEmitter<FinanceSearch>();
  @Output() invoiceSelectionOpened = new EventEmitter<InvoiceSelection>();
  @Output() alertOpened = new EventEmitter<ReferenceEntry>();
  @Output() referenceOpened = new EventEmitter<{
    id: string;
    reference: string;
  }>();
  private api = inject(ApiService);
  private controller?: AbortController;
  private referenceController?: AbortController;
  private practiceStore = inject(MasterPracticeService);
  readonly referenceEntries = signal<ReferenceEntry[] | null>(null);
  readonly referenceLoading = signal(false);
  readonly referenceError = signal("");
  readonly selectedAlertOwner = signal<Owner | null>(null);
  readonly masterAlerts = computed(() => groupReferenceAlerts(this.referenceEntries() ?? []));
  readonly emptyAlerts: MasterReferenceAlerts = { rows: [], duplicates: 0, formats: 0 };
  readonly number = new Intl.NumberFormat("es-MX");
  data = signal<Overview | null>(null);
  error = signal("");
  loading = signal(false);
  view = signal<"masters" | "recent">("masters");
  recentSearch = signal("");
  readonly showControl = signal(false);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  today = new Date();
  month = `${this.today.getFullYear()}-${String(this.today.getMonth() + 1).padStart(2, "0")}-01`;
  readonly currency = signal<ControlCurrency>("USD");
  readonly demoQueues = signal<Partial<Record<QueueKey, ControlItem[]>> | null>(null);
  ngOnInit() {
    if (this.demo) this.month = "2026-10-01";
    else if (this.initialMonth) this.month = this.initialMonth;
    this.currency.set(this.initialCurrency);
    void this.loadReferences();
  }
  ngOnDestroy() {
    this.controller?.abort();
    this.referenceController?.abort();
  }
  private focusHeading(id: string) {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(id)?.focus(), { injector: this.injector });
  }
  selectView(view: "masters" | "recent") {
    this.view.set(view);
    this.recentSearch.set("");
    if (view === "recent" && (!this.data() || this.error()) && !this.loading()) void this.load(false);
  }
  openControl() {
    this.showControl.set(true);
    if ((!this.data() || this.error()) && !this.loading()) void this.load(false);
    this.focusHeading("#home-finance-title");
  }
  returnHome() {
    this.showControl.set(false);
    this.selectView("masters");
    this.focusHeading("#home-title");
  }
  recent() {
    const query = this.recentSearch().trim().toLocaleLowerCase("es-MX");
    return (this.data()?.recent ?? []).filter(row => `${row.reference} ${row.owner_name} ${row.business_unit}`.toLocaleLowerCase("es-MX").includes(query));
  }
  async loadReferences() {
    this.referenceController?.abort();
    const controller = new AbortController();
    this.referenceController = controller;
    const { signal } = controller;
    this.referenceEntries.set(null);
    this.referenceLoading.set(true);
    this.referenceError.set("");
    try {
      let entries: ReferenceEntry[];
      if (this.demo) {
        const demo = await import("./demo");
        if (signal.aborted) return;
        const rows = this.practice ? this.practiceStore.refresh() : demo.masterDemoShipments;
        const names = new Map(demo.demoOwners.map(owner => [owner.id, owner.display_name]));
        entries = rows.map(row => ({
          id: row.id, owner_id: row.owner_id, master: names.get(row.owner_id) ?? "Responsable",
          reference: masterValue(row, "reference_raw"), sec: masterValue(row, "master.sec"),
        }));
      } else {
        entries = await this.api.request<ReferenceEntry[]>("/masters/reference-entries", "GET", undefined, signal);
      }
      if (!signal.aborted) this.referenceEntries.set(entries);
    } catch (error) {
      if (!signal.aborted) this.referenceError.set(error instanceof Error ? error.message : "No se pudieron consultar los avisos.");
    } finally {
      if (!signal.aborted) this.referenceLoading.set(false);
    }
  }
  openAlerts(owner: Owner) {
    if (this.referenceLoading() || this.referenceEntries() === null) return;
    this.selectedAlertOwner.set(owner);
  }
  openAlertMaster(owner: Owner, entry?: ReferenceEntry) {
    this.selectedAlertOwner.set(null);
    if (entry) this.alertOpened.emit(entry);
    else this.masterOpened.emit(owner.id);
  }
  changeMonth(value: string, field: HTMLInputElement) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value) || value > "9998-12" || value < "1900-01") { field.value = this.month.slice(0,7); return; }
    if (value+"-01" !== this.month) {
      this.month = value+"-01";
      this.monthChanged.emit(this.month);
      this.data.set(null);
      void this.load(false);
    }
  }
  setCurrency(value: ControlCurrency) { this.currency.set(value); this.currencyChanged.emit(value); }
  async load(refreshReferences = true) {
    if (refreshReferences) {
      void this.loadReferences();
      // A workbook update invalidates the optional summary without loading it
      // while the user is working in the simple master list.
      if (!this.showControl() && this.view() === "masters") {
        this.controller?.abort();
        this.data.set(null);
        this.error.set("");
        this.loading.set(false);
        return;
      }
    }
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    this.loading.set(true);
    this.error.set("");
    try {
      if (this.demo) {
        const [d, f] = await Promise.all([
          import("./demo"),
          import("./finance-demo"),
        ]);
        if (signal.aborted) return;
        const demo = demoControl(f.demoReport, f.demoInvoices);
        this.demoQueues.set(demo.queues);
        this.data.set({
          financial_control: demo.summary,
          month: "2026-10-01",
          active_references: d.masterDemoShipments.length,
          live_provisions: f.demoReport.balances.filter((b) =>
            ["OPEN", "PARTIALLY_MATCHED"].includes(b.status),
          ).length,
          settled_provisions: 1,
          invoices_in_month: f.demoInvoices.length,
          pending_invoices: 0,
          totals: f.demoReport.totals,
          recent: d.masterDemoShipments
            .slice(0, 6)
            .map((s) => ({
              id: s.id,
              reference: s.reference_raw ?? "Sin referencia",
              owner_name:
                d.demoOwners.find((o) => o.id === s.owner_id)?.display_name ??
                "Responsable",
              business_unit: s.business_unit ?? "",
              status: s.status,
            })),
        });
      } else {
        const overview = await this.api.request<Overview>(
          `/workspace/overview?month=${this.month}`, "GET", undefined, signal,
        );
        if (!signal.aborted) this.data.set(overview);
      }
    } catch (e) {
      if (!signal.aborted)
        this.error.set(
          e instanceof Error ? e.message : "No se pudo cargar el resumen.",
        );
    } finally {
      if (!signal.aborted) this.loading.set(false);
    }
  }
  monthLabel(value: string): string {
    return new Intl.DateTimeFormat("es-MX", {
      month: "long",
      year: "numeric",
      timeZone: "America/Mexico_City",
    }).format(new Date(value + "T12:00:00Z"));
  }
  readonly money = money;
}
