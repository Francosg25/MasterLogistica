import {
  AfterViewInit, Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild,
  computed, inject, input, output, signal,
} from "@angular/core";
import { ApiService } from "./api.service";
import { applyWorkbookReview, previewSourceWorkbook, WorkbookResult } from "./master-workbook";
import { Owner } from "./types";

type UpdateStatus =
  | { state: "waiting" | "reading" | "saving" | "unconfigured" | "cancelled" }
  | { state: "done"; counts: WorkbookResult }
  | { state: "choose-sheet"; sheets: string[] }
  | { state: "error"; message: string };

@Component({
  selector: "master-batch-update",
  standalone: true,
  templateUrl: "./master-batch-update.component.html",
  styleUrl: "./master-batch-update.component.css",
})
export class MasterBatchUpdateComponent implements OnInit, AfterViewInit, OnDestroy {
  readonly owners = input.required<Owner[]>();
  readonly closed = output<void>();
  readonly reviewOpened = output<string>();
  @ViewChild("window", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  private readonly api = inject(ApiService);
  private readController?: AbortController;
  private destroyed = false;
  readonly stopRequested = signal(false);
  readonly busy = signal(false);
  readonly rowCount = new Intl.NumberFormat("es-MX");
  readonly masters = signal<{ owner: Owner; status: UpdateStatus }[]>([]);
  readonly updated = computed(() => this.masters().filter(master => master.status.state === "done").length);
  readonly configured = computed(() => this.masters().filter(master => !!master.owner.source_workbook).length);

  ngOnInit() {
    const owners = this.owners();
    this.masters.set(owners.map(owner => ({
      owner, status: { state: owner.source_workbook ? "waiting" : "unconfigured" },
    })));
    void this.update(owners.filter(owner => !!owner.source_workbook));
  }

  ngAfterViewInit() { this.dialog.nativeElement.showModal(); }
  ngOnDestroy() {
    this.destroyed = true;
    this.readController?.abort();
  }

  cancelUpdate() {
    if (!this.busy() || this.stopRequested()) return;
    this.stopRequested.set(true);
    // Preview is read-only. Abort it immediately; do not abort confirmation,
    // because the server may already have committed an atomic update.
    this.readController?.abort();
    this.masters.update(masters => masters.map(master =>
      master.status.state === "waiting" ? { ...master, status: { state: "cancelled" } } : master,
    ));
  }

  @HostListener("window:beforeunload", ["$event"])
  beforeUnload(event: BeforeUnloadEvent) {
    if (!this.busy()) return;
    event.preventDefault();
    event.returnValue = "";
  }

  close(event?: Event) {
    event?.preventDefault();
    if (this.busy()) { this.cancelUpdate(); return; }
    this.dialog.nativeElement.close();
    this.closed.emit();
  }

  openReview(owner: Owner) {
    if (this.busy()) return;
    this.dialog.nativeElement.close();
    this.reviewOpened.emit(owner.id);
  }

  chooseSheet(event: Event, owner: Owner, sheet: string) {
    event.preventDefault();
    if (sheet) void this.update([owner], sheet);
  }

  async update(owners: Owner[], sheet?: string) {
    if (this.busy()) return;
    const controller = new AbortController();
    this.readController = controller;
    const signal = controller.signal;
    this.stopRequested.set(false);
    this.busy.set(true);
    try {
      for (const owner of owners) {
        if (this.destroyed || this.stopRequested()) break;
        this.setStatus(owner, { state: "reading" });
        try {
          const review = await previewSourceWorkbook(this.api, { owner_id: owner.id, sheet }, signal);
          if (signal.aborted) {
            if (!this.destroyed) this.setStatus(owner, { state: "cancelled" });
            break;
          }
          if (review.sheet) {
            if (review.review_token) this.setStatus(owner, { state: "saving" });
            const counts = await applyWorkbookReview(this.api, review);
            if (!this.destroyed) this.setStatus(owner, { state: "done", counts });
          } else {
            this.setStatus(owner, { state: "choose-sheet", sheets: review.sheets });
          }
        } catch (error) {
          if (this.destroyed) break;
          // An aborted preview is safe to mark cancelled. A confirm failure
          // still requires the usual uncertainty/error notice.
          const saving = this.masters().find(master => master.owner.id === owner.id)?.status.state === "saving";
          if (signal.aborted && !saving) {
            this.setStatus(owner, { state: "cancelled" });
            break;
          }
          this.setStatus(owner, {
            state: "error", message: error instanceof Error ? error.message : "No se pudo actualizar el master.",
          });
        }
      }
    } finally {
      this.readController = undefined;
      this.busy.set(false);
    }
  }

  private setStatus(owner: Owner, status: UpdateStatus) {
    this.masters.update(masters => masters.map(master => master.owner.id === owner.id ? { owner, status } : master));
  }
}
