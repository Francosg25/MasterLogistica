import { Component, computed, effect, inject, input, linkedSignal, signal } from "@angular/core";
import { ApiService } from "./api.service";
import { importSearchKey } from "./excel-import-review";
import { IconComponent } from "./icon.component";
import { MasterSheetComponent } from "./master-sheet.component";
import { WorkbookSheet, WorkbookSheetChoice } from "./master-workbook";
import { TableOrder } from "./sort-header.component";
import { ReferenceEntry } from "./reference-audit";
import { MasterLayout } from "./types";

@Component({
  selector: "master-workbook-sheet",
  standalone: true,
  imports: [IconComponent, MasterSheetComponent],
  templateUrl: "./master-workbook-sheet.component.html",
  styles: [
    `:host { display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; }
    .workbook-controls {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 10px; border-bottom: 1px solid var(--border);
    }
    .workbook-controls label { display: flex; align-items: center; gap: 6px; max-width: 100%; }
    .workbook-controls select { max-width: min(350px, 100%); }
    .workbook-controls input { width: 195px; }
    .workbook-source { font-size: 13px; overflow-wrap: anywhere; }
    .workbook-count { padding: 5px 10px; color: var(--muted); font-size: 12px; }
    .workbook-error { margin: 10px; }`,
  ],
})
export class MasterWorkbookSheetComponent {
  readonly ownerId = input.required<string>();
  readonly choices = input.required<WorkbookSheetChoice[]>();
  readonly masterName = input.required<string>();
  readonly referenceEntries = input<ReferenceEntry[]>([]);
  private readonly api = inject(ApiService);
  private readonly collator = new Intl.Collator("es-MX", { numeric: true, sensitivity: "base" });
  readonly selectedSource = linkedSignal(() => this.choices()[0]?.source_key ?? "");
  private readonly requestVersion = signal(0);
  readonly workbook = signal<WorkbookSheet | null>(null);
  readonly loading = signal(true);
  readonly error = signal("");
  readonly query = signal("");
  readonly showHidden = signal(false);
  readonly showFilters = signal(false);
  readonly order = signal<TableOrder>({ key: "", direction: "asc" });
  readonly filters = signal<Record<string, string[]>>({});
  readonly widths = signal<Record<string, number>>({});

  constructor() {
    effect(onCleanup => {
      const source = this.selectedSource();
      const owner = this.ownerId();
      this.requestVersion();
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      if (source) void this.load(source, owner, controller.signal);
    });
  }

  private async load(source: string, owner: string, signal: AbortSignal) {
    this.loading.set(true);
    this.error.set("");
    this.workbook.set(null);
    try {
      const query = new URLSearchParams({ owner_id: owner });
      const workbook = await this.api.request<WorkbookSheet>(
        `/masters/import/workbook/sheets/${encodeURIComponent(source)}?${query}`, "GET", undefined, signal,
      );
      if (!signal.aborted) this.workbook.set(workbook);
    } catch (error) {
      if (!signal.aborted) this.error.set(error instanceof Error ? error.message : "No se pudo abrir la hoja de Excel.");
    } finally {
      if (!signal.aborted) this.loading.set(false);
    }
  }

  retry() { this.requestVersion.update(version => version + 1); }

  choose(source: string) {
    this.query.set("");
    this.showHidden.set(false);
    this.order.set({ key: "", direction: "asc" });
    this.filters.set({});
    this.widths.set({});
    this.selectedSource.set(source);
  }

  toggleFilters() {
    this.showFilters.update(visible => !visible);
    if (!this.showFilters()) this.filters.set({});
  }

  setFilter({ key, values }: { key: string; values: string[] }) {
    this.filters.update(filters => ({ ...filters, [key]: values }));
  }

  setWidth({ key, width }: { key: string; width: number }) {
    this.widths.update(widths => ({ ...widths, [key]: width }));
  }

  readonly layout = computed<MasterLayout>(() => {
    const book = this.workbook();
    if (!book) return { code: "", label: "", fields: [] };
    const columns = new Set(Object.keys(book.headers));
    for (const row of book.rows) {
      for (const column of Object.keys(row.values)) columns.add(column);
      for (const column of row.formula_columns) columns.add(column);
    }
    const dates = new Set(book.date_columns);
    return {
      code: this.masterName(),
      label: book.sheet,
      fields: [...columns].sort((a, b) => a.length - b.length || a.localeCompare(b)).map(column => {
        const label = book.headers[column] ?? "";
        return {
          key: column, source_column: column, label,
          kind: column === book.sec_column ? "sequence" : dates.has(column) ? "date" : "text",
          width: column === book.reference_column ? 270 : Math.max(105, Math.min(235, label.length * 8 + 50)),
        };
      }),
    };
  });

  readonly allRows = computed(() => (this.workbook()?.rows ?? []).map(row => ({
    ...row, id: String(row.row),
  })));
  readonly workbookReferences = computed<ReferenceEntry[]>(() => {
    const book = this.workbook();
    if (!book) return [];
    // Replace this workbook's saved operations with its literal source rows.
    // Include hidden and searched-out rows without counting the same operation twice.
    const other = this.referenceEntries().filter(entry =>
      entry.owner_id !== this.ownerId() ||
      (entry.filename?.toLowerCase() !== book.filename.toLowerCase() || entry.sheet !== book.sheet),
    );
    return [...other, ...this.allRows().map(row => ({
      id: row.id, owner_id: this.ownerId(), master: this.masterName(),
      reference: row.values[book.reference_column] ?? "",
      sec: book.sec_column ? row.values[book.sec_column] : undefined,
      row: row.row, filename: book.filename, sheet: book.sheet,
    }))];
  });
  readonly hiddenCount = computed(() => this.allRows().filter(row => row.hidden).length);
  readonly rows = computed(() => {
    const book = this.workbook();
    if (!book) return [];
    const { key, direction } = this.order();
    const query = importSearchKey(this.query());
    const showHidden = this.showHidden();
    return this.allRows().filter(row =>
      (showHidden || !row.hidden) && (!query || importSearchKey(row.values[book.reference_column] ?? "").includes(query)),
    ).sort((a, b) => {
      if (!key) return a.row - b.row;
      const left = a.display_dates?.[key] ?? a.values[key] ?? "";
      const right = b.display_dates?.[key] ?? b.values[key] ?? "";
      const comparison = this.collator.compare(left, right);
      return Number(!left) - Number(!right) || (direction === "asc" ? comparison : -comparison) || a.row - b.row;
    });
  });
}
