import { Component, AfterViewInit, ElementRef, OnDestroy, inject, input, output, signal, viewChild } from "@angular/core";
import { ApiService } from "./api.service";
import { ControlGroup, ControlItem, ControlPage, QueueKey, controlQueue, FinanceSearch } from "./financial-control.types";
import { calendarDate, money } from "./finance-format";
import { IconComponent } from "./icon.component";
import { conceptLabel } from "./finance.types";

@Component({
  selector: "financial-review",
  standalone: true,
  imports: [IconComponent],
  templateUrl: "./financial-review.component.html",
  styleUrl: "./financial-control.component.css",
})
export class FinancialReviewComponent implements AfterViewInit, OnDestroy {
  readonly queue = input.required<QueueKey>();
  readonly month = input.required<string>();
  readonly group = input.required<ControlGroup>();
  readonly initialOwner = input("");
  readonly demoItems = input<ControlItem[] | null>(null);
  readonly closed = output<void>();
  readonly searchOpened = output<FinanceSearch>();
  readonly referenceOpened = output<{id:string;reference:string}>();
  readonly window = viewChild.required<ElementRef<HTMLDialogElement>>("window");
  readonly loading = signal(false);
  readonly error = signal("");
  readonly rows = signal<ControlItem[]>([]);
  readonly total = signal(0);
  readonly offset = signal(0);
  readonly owner = signal("");
  readonly query = signal("");
  readonly size = 40;
  readonly money = money;
  readonly calendarDate = calendarDate;
  readonly conceptLabel = conceptLabel;
  readonly definition = controlQueue;
  private api = inject(ApiService);
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;

  ngAfterViewInit() {
    this.window().nativeElement.showModal();
    this.owner.set(this.initialOwner());
    void this.load(0);
  }
  ngOnDestroy() { this.controller?.abort(); clearTimeout(this.timer); }
  close(event?: Event) { event?.preventDefault(); this.window().nativeElement.close(); this.closed.emit(); }
  changeOwner(value: string) { this.owner.set(value); clearTimeout(this.timer); void this.load(0); }
  search(value: string) {
    this.query.set(value);
    clearTimeout(this.timer);
    this.controller?.abort();
    this.loading.set(true);
    this.timer = setTimeout(() => void this.load(0), 220);
  }
  async load(offset: number) {
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    this.offset.set(offset); this.loading.set(true); this.error.set(""); this.rows.set([]); this.total.set(0);
    try {
      let page: ControlPage;
      if (this.demoItems() !== null) {
        let rows = this.demoItems()!.filter(row => row.currency === this.group().currency);
        if (this.owner()) rows = rows.filter(row => (row.owner_id ?? "unassigned") === this.owner());
        const q = this.query().trim().toLocaleLowerCase("es-MX");
        if (q) rows = rows.filter(row => [row.reference,row.invoice_number,row.supplier_name,row.owner_name,row.account_code].some(v=>String(v??"").toLocaleLowerCase("es-MX").includes(q)));
        page = {items:rows.slice(offset,offset+this.size),total:rows.length,offset,limit:this.size};
      } else {
        const params = new URLSearchParams({month:this.month(), queue:this.queue(), currency:this.group().currency,
          owner:this.owner(), q:this.query(), limit:String(this.size), offset:String(offset)});
        page = await this.api.request<ControlPage>("/workspace/financial-review?" + params, "GET", undefined, controller.signal);
      }
      if (!controller.signal.aborted) { this.rows.set(page.items); this.total.set(page.total); }
    } catch(error) {
      if (!controller.signal.aborted) this.error.set(error instanceof Error ? error.message : "No se pudieron consultar los pendientes.");
    } finally { if (!controller.signal.aborted) this.loading.set(false); }
  }
  openRecord(row: ControlItem) {
    if (this.loading()) return;
    this.searchOpened.emit({section:row.kind === "invoice" ? "invoices" : "provisions",
      query: row.kind === "invoice" ? row.invoice_number || "" : row.reference || "",
      month:row.kind === "invoice" ? row.month : this.month(),currency:row.currency});
    this.close();
  }
  openReference(row: ControlItem) {
    if (!row.shipment_id) return;
    this.referenceOpened.emit({id:row.shipment_id, reference:row.reference || ""});
    this.close();
  }
}
