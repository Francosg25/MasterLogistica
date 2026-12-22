import { AfterViewInit, Component, ElementRef, OnDestroy, inject, input, output, signal, viewChild } from "@angular/core";
import { ApiService } from "./api.service";

export interface CellHistoryTarget {
  id: string; label: string; key: string; address: string; reference: string; pending: boolean;
  format: (value: string, literal: boolean) => string;
}
interface CellEvent {
  id: string; actor: string; occurred_at: string; created: boolean;
  before: string; after: string; before_fill: string | null; after_fill: string | null;
  before_font: string | null; after_font: string | null;
  before_literal: boolean; after_literal: boolean;
}

@Component({
  selector: "cell-history",
  standalone: true,
  templateUrl: "./cell-history.component.html",
  styleUrl: "./cell-history.component.css",
})
export class CellHistoryComponent implements AfterViewInit, OnDestroy {
  readonly target = input.required<CellHistoryTarget>();
  readonly closed = output<void>();
  readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>("panel");
  private readonly api = inject(ApiService);
  private readonly controller = new AbortController();
  private readonly date = new Intl.DateTimeFormat("es-MX", { dateStyle: "medium", timeStyle: "short" });
  readonly entries = signal<CellEvent[]>([]);
  readonly busy = signal(false);
  readonly error = signal("");
  readonly more = signal(false);
  ngAfterViewInit() {
    this.dialog().nativeElement.showModal();
    void this.load();
  }
  ngOnDestroy() { this.controller.abort(); }
  when(value: string) { return this.date.format(new Date(value)); }
  async load() {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set("");
    const {id, key} = this.target();
    const params = new URLSearchParams({field: key, offset: String(this.entries().length), limit: "25"});
    try {
      const page = await this.api.request<{items: CellEvent[]; has_more: boolean}>(
        "/shipments/" + id + "/cell-history?" + params, "GET", undefined, this.controller.signal);
      this.entries.update(previous => {
        const ids = new Set(previous.map(event => event.id));
        return [...previous, ...page.items.filter(event => !ids.has(event.id))];
      });
      this.more.set(page.has_more);
    } catch (error) {
      if (!this.controller.signal.aborted)
        this.error.set(error instanceof Error ? error.message : "No se pudo leer el historial.");
    } finally { this.busy.set(false); }
  }
}
