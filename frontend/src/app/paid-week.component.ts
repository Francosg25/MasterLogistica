import { Component, EventEmitter, Input, OnChanges, Output, inject, signal } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { downloadReviewCsv } from "./excel-import-review";
import { readPaidWeek, WeekFile } from "./paid-week-files";
import { Supplier } from "./types";

interface WeekRow { id: string; folio: string; supplier: string; amount: string; paths: string[]; already: boolean }
interface Plan { rows: WeekRow[]; review: {path: string; reason: string; vendor?: string; folios?: string[]}[]; folders: string[]; fingerprint: string }

@Component({
  standalone: true, selector: "paid-week", imports: [FormsModule],
  templateUrl: "./paid-week.component.html",
  styles: [`
    :host, .intake, .week-files, .choices {display:grid;gap:.65rem}
    .week-files {grid-template-columns:repeat(auto-fit,minmax(13rem,1fr))}
    label {display:grid;gap:.25rem} .pick {display:flex;align-items:center;gap:.5rem}
    .choices {max-height:16rem;overflow:auto}.intake {padding:1rem 0}
    .intake p {margin:0} .button {justify-self:start}
  `],
})
export class PaidWeekComponent implements OnChanges {
  @Input({required: true}) company = "";
  @Input({required: true}) currency = "";
  @Input() suppliers: Supplier[] = [];
  @Output() working = new EventEmitter<boolean>();
  @Output() registered = new EventEmitter<string>();
  private api = inject(ApiService);
  private files: WeekFile[] = [];
  readonly plan = signal<Plan | null>(null);
  readonly busy = signal(false);
  readonly error = signal("");
  readonly selected = signal(new Set<string>());
  source = "";
  asOf = "";
  aliases: Record<string, string> = {};
  folders: string[] = [];
  ngOnChanges() { this.plan.set(null); this.aliases = {}; }
  async choose(input: HTMLInputElement, other: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    if (!files.length) return;
    this.plan.set(null); this.files = []; this.source = ""; this.folders = []; this.aliases = {};
    other.value = "";
    await this.run(async () => {
      this.files = await readPaidWeek(files);
      this.source = files[0].webkitRelativePath.split("/")[0] || files[0].name;
    });
  }
  async preview() {
    this.plan.set(null);
    await this.run(async () => {
      const plan = await this.api.request<Plan>("/finance/payments/weeks/preview", "POST", this.payload());
      this.plan.set(plan);
      this.folders = plan.folders;
      this.selected.set(new Set(plan.rows.filter(r => !r.already).map(r => r.id)));
    });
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
    await this.run(async () => {
      const response = await this.api.request<{saved: number; unchanged: number}>("/finance/payments/weeks/confirm", "POST",
        {...this.payload(), selected: [...this.selected()], fingerprint: plan.fingerprint});
      this.plan.set(null);
      this.registered.emit(response.saved + (response.saved === 1 ? " factura registrada como pagada" : " facturas registradas como pagadas") + " · " + response.unchanged + " sin cambios.");
    });
  }
  private async run(action: () => Promise<void>) {
    if (this.busy()) return;
    this.error.set(""); this.busy.set(true); this.working.emit(true);
    try { await action(); }
    catch (error) { this.error.set(error instanceof Error ? error.message : "No se pudo revisar la semana."); }
    finally { this.busy.set(false); this.working.emit(false); }
  }
}
