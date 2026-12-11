import { Component, ElementRef, EventEmitter, Injector, Input, Output, afterNextRender, computed, inject, signal } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { downloadReviewCsv } from "./excel-import-review";
import { formatPaymentAmount } from "./finance.types";
import { IconComponent } from "./icon.component";
import { readPaidWeek, WeekFile } from "./paid-week-files";
import { Supplier } from "./types";

interface WeekRow { id: string; folio: string; supplier: string; amount: string; paths: string[]; already: boolean }
interface Plan { rows: WeekRow[]; review: {path: string; reason: string; vendor?: string; folios?: string[]}[]; folders: string[]; fingerprint: string }

@Component({
  standalone: true, selector: "paid-week", imports: [FormsModule, IconComponent],
  templateUrl: "./paid-week.component.html",
  styleUrl: "./paid-week.component.css",
})
export class PaidWeekComponent {
  @Input({required: true}) company = "";
  @Input({required: true}) currency = "";
  @Input() suppliers: Supplier[] = [];
  @Output() working = new EventEmitter<boolean>();
  @Output() registered = new EventEmitter<string>();
  @Output() useExcel = new EventEmitter<void>();
  private api = inject(ApiService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private files: WeekFile[] = [];
  readonly plan = signal<Plan | null>(null);
  readonly activity = signal("");
  readonly busy = computed(() => !!this.activity());
  readonly error = signal("");
  readonly selected = signal(new Set<string>());
  readonly allAlready = computed(() => {
    const rows = this.plan()?.rows ?? [];
    return rows.length > 0 && rows.every(row => row.already);
  });
  readonly method = signal<"folder" | "zip">("folder");
  readonly search = signal("");
  readonly visibleRows = computed(() => {
    const query = this.search().trim().toLocaleLowerCase("es");
    const rows = this.plan()?.rows ?? [];
    return query ? rows.filter(row => (row.folio + " " + row.supplier).toLocaleLowerCase("es").includes(query)) : rows;
  });
  readonly selectable = computed(() => this.visibleRows().filter(row => !row.already));
  readonly markedVisible = computed(() => this.selectable().filter(row => this.selected().has(row.id)).length);
  readonly money = formatPaymentAmount;
  private readonly dateFormat = new Intl.DateTimeFormat("es-MX", {day:"numeric", month:"long", year:"numeric", timeZone:"UTC"});
  source = "";
  asOf = "";
  aliases: Record<string, string> = {};
  folders: string[] = [];
  paymentDate() { return this.dateFormat.format(new Date(this.asOf + "T00:00:00Z")); }
  changeMethod(method: "folder" | "zip") {
    if (this.busy() || this.method() === method) return;
    this.method.set(method);
    this.clearSource();
  }
  private clearSource() {
    this.files = []; this.source = ""; this.folders = []; this.aliases = {};
    this.plan.set(null); this.selected.set(new Set()); this.search.set(""); this.error.set("");
  }
  async choose(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    if (this.busy() || !files.length) return;
    this.clearSource();
    input.value = "";
    await this.run("Leyendo documentos…", async () => {
      this.files = await readPaidWeek(files);
      this.source = files[0].webkitRelativePath.split("/")[0] || files[0].name;
    });
  }
  async preview() {
    if (!this.files.length || !this.asOf) return;
    await this.run("Buscando facturas en el consolidado…", async () => {
      const plan = await this.api.request<Plan>("/finance/payments/weeks/preview", "POST", this.payload());
      this.plan.set(plan);
      this.folders = plan.folders;
      this.search.set("");
      this.selected.set(new Set(plan.rows.filter(r => !r.already).map(r => r.id)));
      this.focusStep();
    });
  }
  back(adjustSuppliers = false) {
    if (this.busy()) return;
    this.plan.set(null);
    this.error.set("");
    this.focusStep(adjustSuppliers);
  }
  private focusStep(adjustSuppliers = false) {
    afterNextRender(() => {
      const form = this.host.nativeElement;
      const aliases = form.querySelector<HTMLDetailsElement>(".supplier-aliases");
      if (adjustSuppliers && aliases) {
        aliases.open = true;
        aliases.querySelector("summary")?.focus();
      } else {
        form.querySelector<HTMLElement>("[data-step-heading]")?.focus();
      }
    }, { injector: this.injector });
  }
  private payload() {
    return {company: this.company, currency: this.currency, as_of: this.asOf, files: this.files,
      suppliers: Object.fromEntries(Object.entries(this.aliases).filter(([, id]) => id))};
  }
  toggle(row: WeekRow) {
    const updated = new Set(this.selected());
    if (updated.has(row.id)) updated.delete(row.id); else updated.add(row.id);
    this.selected.set(updated);
  }
  toggleVisible(checked: boolean) {
    const updated = new Set(this.selected());
    for (const row of this.selectable()) {
      if (checked) updated.add(row.id);
      else updated.delete(row.id);
    }
    this.selected.set(updated);
  }
  exportReview(plan: Plan) {
    downloadReviewCsv("revision-semana-pagada.csv", [["Archivo", "Carpeta del proveedor", "Folios buscados", "Motivo"],
      ...plan.review.map(r => [r.path, r.vendor ?? "", r.folios?.join(" / ") ?? "", r.reason])]);
  }
  exportMatches(plan: Plan) {
    downloadReviewCsv("facturas-identificadas-" + this.company + "-" + this.asOf + ".csv",
      [["Empresa", "Proveedor", "Factura", "Importe", "Moneda", "Fecha de corte", "Estado del cruce", "Evidencia"],
       ...plan.rows.map(row => [this.company, row.supplier, row.folio, row.amount, this.currency, this.asOf,
         row.already ? "Ya pagada en el sistema" : "Identificada en carpeta de pagadas", row.paths.join(" | ")])]);
  }
  async register(plan: Plan) {
    if (!this.selected().size || this.busy()) return;
    let message = "";
    await this.run("Registrando pagos…", async () => {
      const response = await this.api.request<{saved: number; unchanged: number}>("/finance/payments/weeks/confirm", "POST",
        {...this.payload(), selected: [...this.selected()], fingerprint: plan.fingerprint});
      const saved = response.saved === 1 ? "1 factura registrada como pagada" : response.saved + " facturas registradas como pagadas";
      message = saved + (response.unchanged ? " · " + response.unchanged + " sin cambios." : ".");
    });
    if (message) this.registered.emit(message);
  }
  private async run(activity: string, action: () => Promise<void>) {
    if (this.busy()) return;
    this.error.set(""); this.activity.set(activity); this.working.emit(true);
    try { await action(); }
    catch (error) { this.error.set(error instanceof Error ? error.message : "No se pudo revisar la semana."); }
    finally { this.activity.set(""); this.working.emit(false); }
  }
}
