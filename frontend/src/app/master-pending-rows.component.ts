import { Component, OnDestroy, OnInit, computed, inject, input, signal } from "@angular/core";
import { ApiService } from "./api.service";
import { importSearchKey } from "./excel-import-review";
import { IconComponent } from "./icon.component";
import { WorkbookReviewState } from "./master-workbook";

type PendingFilter = "ALL" | WorkbookReviewState | "UNCLASSIFIED";
const ROWS_PER_VIEW = 50;

interface PendingRow {
  row: number;
  reference: string;
  sec: number | null;
  review_state?: WorkbookReviewState;
  issues: string[];
  values: Record<string, string>;
  formula_columns: string[];
}

interface PendingWorkbook {
  filename: string;
  sheet: string;
  headers: Record<string, string>;
  rows: PendingRow[];
}

@Component({
  selector: "master-pending-rows",
  standalone: true,
  imports: [IconComponent],
  templateUrl: "./master-pending-rows.component.html",
  styleUrl: "./master-pending-rows.component.css",
})
export class MasterPendingRowsComponent implements OnInit, OnDestroy {
  readonly ownerId = input.required<string>();
  private readonly api = inject(ApiService);
  private controller?: AbortController;
  private readonly workbooks = signal<PendingWorkbook[]>([]);
  readonly busy = signal(true);
  readonly error = signal("");
  readonly search = signal("");
  readonly expanded = signal("");
  readonly filter = signal<PendingFilter>("ALL");
  readonly filters = ["ALL", "NEEDS_ACTION", "SAVED", "UNCLASSIFIED"] as const;
  readonly labels = {
    ALL: "Todas", NEEDS_ACTION: "Requieren acción", SAVED: "Guardadas con incidencias",
    UNCLASSIFIED: "Por clasificar",
  };
  private readonly limit = signal(ROWS_PER_VIEW);
  readonly rows = computed(() => this.workbooks().flatMap((book, index) =>
    book.rows.map(row => ({ ...row, book, key: `${index}:${row.row}` })),
  ));
  readonly counts = computed(() => {
    const totals = { ALL: this.rows().length, NEEDS_ACTION: 0, SAVED: 0, UNCLASSIFIED: 0 };
    for (const row of this.rows()) totals[row.review_state ?? "UNCLASSIFIED"]++;
    return totals;
  });
  readonly filtered = computed(() => {
    const query = importSearchKey(this.search());
    const filter = this.filter();
    return this.rows().filter(row =>
      (filter === "ALL" || filter === (row.review_state ?? "UNCLASSIFIED")) && (
        !query || importSearchKey(row.reference).includes(query) ||
        String(row.row) === query || String(row.sec ?? "") === query ||
        row.issues.some(issue => importSearchKey(issue).includes(query))
      ),
    );
  });
  readonly visible = computed(() => this.filtered().slice(0, this.limit()));

  ngOnInit() { void this.load(); }
  ngOnDestroy() { this.controller?.abort(); }

  async load() {
    const controller = new AbortController();
    this.controller?.abort();
    this.controller = controller;
    this.busy.set(true);
    this.error.set("");
    try {
      const params = new URLSearchParams({ owner_id: this.ownerId() });
      const workbooks = await this.api.request<PendingWorkbook[]>(
        `/masters/import/workbook/pending?${params}`, "GET", undefined, controller.signal,
      );
      if (!controller.signal.aborted) this.workbooks.set(workbooks);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.error.set(error instanceof Error ? error.message : "No se pudieron cargar las filas por revisar.");
      }
    } finally { if (!controller.signal.aborted) this.busy.set(false); }
  }

  toggle(key: string) { this.expanded.update(current => current === key ? "" : key); }

  setSearch(value: string) {
    this.search.set(value);
    this.limit.set(ROWS_PER_VIEW);
    this.expanded.set("");
  }

  setFilter(filter: PendingFilter) {
    this.filter.set(filter);
    this.limit.set(ROWS_PER_VIEW);
    this.expanded.set("");
  }

  showMore() { this.limit.update(limit => limit + ROWS_PER_VIEW); }

  cells(row: PendingRow, headers: PendingWorkbook["headers"]) {
    const columns = new Set([...Object.keys(row.values), ...row.formula_columns]);
    return Array.from(columns, column => ({
      column, header: headers[column], value: row.values[column], formula: row.formula_columns.includes(column),
    }));
  }
}
