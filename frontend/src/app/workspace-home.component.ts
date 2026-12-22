import {
  Component,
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
import { Catalogs, Owner, STATUS } from "./types";
import { masterValue, ownerLayout } from "./master-layout";
import { MasterPracticeService } from "./master-practice.service";
import { MasterReferenceAlertsComponent } from "./master-reference-alerts.component";
import { groupReferenceAlerts, MasterReferenceAlerts, ReferenceEntry } from "./reference-audit";

interface Overview {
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
  imports: [IconComponent, MasterReferenceAlertsComponent],
  templateUrl: "./workspace-home.component.html",
})
export class WorkspaceHomeComponent implements OnInit, OnDestroy {
  @Input() demo = false;
  @Input() practice = false;
  @Input() owners: Owner[] = [];
  @Input() catalogs: Catalogs | null = null;
  @Input() selectedOwner = "";
  @Input() canRefreshMasters = false;
  @Output() masterOpened = new EventEmitter<string>();
  @Output() refreshMasters = new EventEmitter<void>();
  @Output() reportOpened = new EventEmitter<string>();
  @Output() navigate = new EventEmitter<Section>();
  @Output() queueOpened = new EventEmitter<HomeQueue>();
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
  readonly emptyAlerts: MasterReferenceAlerts = { rows: [], duplicates: 0, formats: 0, dates: 0 };
  readonly number = new Intl.NumberFormat("es-MX");
  data = signal<Overview | null>(null);
  error = signal("");
  loading = signal(false);
  view = signal<"masters" | "recent">("masters");
  recentSearch = signal("");
  status = STATUS;
  today = new Date();
  month = `${this.today.getFullYear()}-${String(this.today.getMonth() + 1).padStart(2, "0")}-01`;
  ngOnInit() {
    void this.load();
  }
  ngOnDestroy() {
    this.controller?.abort();
    this.referenceController?.abort();
  }
  layout(owner: Owner) { return ownerLayout(this.catalogs, owner); }
  columnPreview(owner: Owner): string {
    const structure = this.layout(owner);
    if (!structure) return "Columnas propias de este master";
    const others = Object.values(this.catalogs?.master_layouts ?? {}).filter(layout => layout.code !== structure.code);
    const distinctive = structure.fields.filter(field => others.filter(layout => layout.fields.some(other => other.key === field.key)).length <= 1);
    return (distinctive.length ? distinctive : structure.fields.slice(7)).slice(0, 4).map(field => field.label).join(" · ");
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
  async load() {
    void this.loadReferences();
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
        this.data.set({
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
  money(value: string) {
    return Number(value).toLocaleString("es-MX", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    });
  }
}
