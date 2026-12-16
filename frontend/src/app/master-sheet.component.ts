import {
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostListener,
  Injector,
  OnDestroy,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from "@angular/core";
import { ApiError, ApiService } from "./api.service";
import { missingFields, NewRow, newRowDefaults, RowPatch } from "./master-new-row";
import { Shipment, STATUS, Supplier, OPERATIONS, masterOperationValue, masterStatusValue, supplierValues } from "./types";
import { MasterPracticeService } from "./master-practice.service";
import { IconComponent } from "./icon.component";
import { ColumnValueFilterComponent, FilterOption } from "./column-value-filter.component";
import { ColumnResizeHandleComponent } from "./column-resize-handle.component";
import { CELL_FILL_PREFIX, masterOptions, masterValue, shipmentValues } from "./master-layout";
import { MasterField, MasterLayout } from "./types";
import { SortDirection, SortHeaderComponent, TableOrder } from "./sort-header.component";
import { auditReferences, ReferenceEntry, ReferenceIssue } from "./reference-audit";
import { WorkbookSheetRow } from "./master-workbook";

type Column = MasterField;
type SavedRow = Shipment | (WorkbookSheetRow & { id: string });
type SheetRow = SavedRow | NewRow;
const SPARE_ROWS = 3;
const GROW_BY = 20;
const MAX_NEW_ROWS = 10000;
type Changes = Record<string, Record<string, string | null>>;
interface Position {
  row: number;
  col: number;
}

interface CellChange {
  id: string;
  key: string;
  original: string | null;
  value: string | null;
}

interface RangeDrag {
  controller: AbortController;
  pointer: number;
  viewport: HTMLElement;
  anchor: Position;
  startX: number;
  startY: number;
  x: number;
  y: number;
  started: boolean;
  fillEnd?: number;
}

const ARROW_STEPS = new Map<string, readonly [number, number]>([
  ["ArrowUp", [-1, 0]],
  ["ArrowDown", [1, 0]],
  ["ArrowLeft", [0, -1]],
  ["ArrowRight", [0, 1]],
]);
const ROW_OVERSCAN = 6;

@Component({
  selector: "master-sheet",
  standalone: true,
  imports: [IconComponent, SortHeaderComponent, ColumnValueFilterComponent, ColumnResizeHandleComponent],
  templateUrl: "./master-sheet.component.html",
})
export class MasterSheetComponent implements OnDestroy {
  private api = inject(ApiService);
  private injector = inject(Injector);
  private practiceStore = inject(MasterPracticeService);
  private element: ElementRef<HTMLElement> = inject(ElementRef);
  private changeDetector = inject(ChangeDetectorRef);
  sourceRows = input.required<SavedRow[]>({ alias: "rows" });
  workbookView = input(false);
  layout = input<MasterLayout | null>(null);
  ordering = input<TableOrder>({ key: "", direction: "asc" });
  showColumnFilters = input(false);
  columnFilters = input<Readonly<Partial<Record<string, string[]>>>>({});
  columnWidths = input<Readonly<Partial<Record<string, number>>>>({});
  readOnly = input(true);
  readOnlyReason = input("Tu perfil permite consultar esta hoja. La edición requiere permisos de Operaciones o Administración.");
  practice = input(false);
  suppliers = input<Supplier[]>([]);
  businessUnits = input<string[]>([]);
  masterName = input("");
  referenceEntries = input<ReferenceEntry[]>([]);
  referenceColumn = input("reference_raw");
  readonly showReferenceIssues = signal(false);
  readonly referenceIssueMode = signal<"all" | "duplicate" | "format">("all");
  private readonly baseReferenceEntries = computed(() => {
    const entries = new Map(this.referenceEntries().map(entry => [entry.id, entry]));
    const key = this.referenceColumn();
    for (const row of this.sourceRows()) {
      const original = entries.get(row.id);
      const reference = "values" in row ? row.values[key] ?? "" : masterValue(row, key);
      entries.set(row.id, {
        ...original, id: row.id,
        owner_id: "values" in row ? original?.owner_id ?? "" : row.owner_id,
        master: original?.master ?? this.masterName(),
        reference, sec: "values" in row ? original?.sec : masterValue(row, "master.sec"),
        row: "values" in row ? row.row : original?.row,
      });
    }
    return entries;
  });
  private readonly savedReferenceIssues = computed(() => auditReferences(this.baseReferenceEntries().values()));
  readonly referenceIssues = computed(() => {
    const key = this.referenceColumn();
    const drafts = this.drafts();
    const changed = Object.entries(drafts).filter(([, patch]) => Object.hasOwn(patch, key));
    if (!changed.length) return this.savedReferenceIssues();
    const entries = new Map(this.baseReferenceEntries());
    for (const [id, patch] of changed) {
      const original = entries.get(id);
      entries.set(id, {
        ...original, id, owner_id: original?.owner_id ?? this.createOwner(),
        master: original?.master ?? this.masterName(), reference: patch[key] ?? "",
        sec: patch["master.sec"] ?? original?.sec,
      });
    }
    return auditReferences(entries.values());
  });
  readonly referenceCounts = computed(() => {
    const issues = this.referenceIssues();
    const rows = [...this.sourceRows(), ...this.slots().filter(row => this.drafts()[row.id])];
    let total = 0, duplicates = 0, formats = 0;
    for (const row of rows) {
      const issue = issues.get(row.id);
      if (!issue) continue;
      total++;
      if (issue.duplicate) duplicates++;
      if (issue.format.length) formats++;
    }
    return { total, duplicates, formats };
  });
  toggleReferenceIssues(): void {
    if (this.saving() || !this.commit()) return;
    this.referenceIssueMode.set("all");
    this.showReferenceIssues.update(value => !value);
  }
  setReferenceIssueMode(value: string): void {
    if (!this.saving() && this.commit() && (value === "all" || value === "duplicate" || value === "format")) this.referenceIssueMode.set(value);
  }
  opened = output<Shipment>();
  activity = output<Shipment>();
  updated = output<Shipment>();
  created = output<Shipment[]>();
  createOwner = input("");
  readonly canAppend = computed(() => !!this.createOwner() && !this.readOnly() && !this.workbookView() && !this.practice());
  private nextSlot = 0;
  private slots = signal<NewRow[]>(this.makeSlots(SPARE_ROWS));
  private makeSlots(count: number): NewRow[] {
    return Array.from({ length: count }, () => ({ id: "new-" + this.nextSlot++, pending: true }));
  }
  sorted = output<TableOrder>();
  columnFiltered = output<{ key: string; values: string[] }>();
  columnResized = output<{ key: string; width: number }>();
  drafts = signal<Changes>({});
  saving = signal(false);
  error = signal("");
  notice = signal("");
  issues = signal<Record<string, string>>({});
  private readonly blocked = signal<ReadonlySet<string>>(new Set());
  readonly savedRows = computed(() => {
    const mode = this.referenceIssueMode();
    const matches = (issue: ReferenceIssue | undefined) =>
      !!issue && (mode === "all" || (mode === "duplicate" ? issue.duplicate : issue.format.length > 0));
    const rows = this.showReferenceIssues()
      ? this.sourceRows().filter(row => matches(this.savedReferenceIssues().get(row.id)) || matches(this.referenceIssues().get(row.id)) || !!this.drafts()[row.id])
      : this.sourceRows();
    const selected = this.columnFilters();
    const filters = this.columns().flatMap(column => {
      const values = selected[column.key];
      return values?.length ? [{ column, values: new Set(values) }] : [];
    });
    // Use saved cell values so editing or undoing a draft cannot move the selected row.
    return filters.length ? rows.filter(row => filters.every(({ column, values }) => values.has(this.filterValue(row, column)))) : rows;
  });
  readonly rows = computed<SheetRow[]>(() => this.canAppend()
    ? [...this.savedRows(), ...this.slots()] : this.savedRows());
  readonly usedLength = computed(() => {
    const drafts = this.drafts();
    const slots = this.slots();
    let count = this.canAppend() ? slots.length : 0;
    while (count && !drafts[slots[count - 1].id]) count--;
    return this.savedRows().length + count;
  });
  readonly currentRow = computed(() => this.rows()[this.active().row]);
  readonly activeReferenceIssue = computed(() => {
    const row = this.currentRow();
    return row && this.activeColumn().key === this.referenceColumn()
      ? this.referenceIssues().get(row.id) : undefined;
  });
  isNew(row: SheetRow | undefined): row is NewRow { return !!row && "pending" in row; }
  private ensureSpace(index: number): boolean {
    if (!this.canAppend() || this.saving()) return index < this.rows().length;
    const count = index - this.savedRows().length + 1;
    if (count > MAX_NEW_ROWS) {
      this.error.set("Guarda las filas nuevas antes de agregar más. El límite por captura es de 10,000 filas.");
      return false;
    }
    if (count >= this.slots().length && this.slots().length < MAX_NEW_ROWS) {
      const next = Math.min(MAX_NEW_ROWS, count + GROW_BY);
      this.slots.update(rows => [...rows, ...this.makeSlots(next - rows.length)]);
    }
    return true;
  }
  appendRow(): void {
    if (!this.canAppend() || this.saving() || !this.commit()) return;
    this.toolsOpen.set(false);
    const row = this.usedLength();
    if (!this.ensureSpace(row)) return;
    this.pick(row, Math.max(0, this.columns().findIndex(c => c.key === "reference_raw")));
  }
  readonly active = linkedSignal<SheetRow[], Position>({
    source: this.rows,
    computation: (rows, previous) => {
      if (!previous) return { row: 0, col: 0 };
      const { row, col } = previous.value;
      const id = previous.source[row]?.id;
      if (id && rows[row]?.id === id) return previous.value;
      return { row: Math.max(0, rows.findIndex(item => item.id === id)), col };
    },
  });
  readonly anchor = linkedSignal<SheetRow[], Position>({
    source: this.rows,
    computation: (rows, previous) => {
      if (previous && rows.length >= previous.source.length && previous.source.every((row, index) => row.id === rows[index].id))
        return previous.value;
      return untracked(this.active);
    },
  });
  editing = signal<Position | null>(null);
  editingBar = signal(false);
  editBar(value: string): void {
    const { row, col } = this.active();
    if (!this.editable(row, col)) return;
    this.directEntry.set(false);
    this.editValue = value;
    this.editingBar.set(true);
    this.editing.set({ row, col });
  }
  barKey(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (this.editingBar() && this.editing()) this.editorKey(event);
    else if (event.key === "Enter") {
      event.preventDefault();
      this.move(event.shiftKey ? -1 : 1, 0);
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.focus();
    }
  }
  directEntry = signal(false);
  editValue = "";
  private history: Changes[] = [];
  private forward: Changes[] = [];
  readonly toolsOpen = signal(false);
  readonly colorPalette = [
    { label: "Amarillo", color: "#fff2b3" },
    { label: "Naranja", color: "#fbdab9" },
    { label: "Rojo", color: "#ffd6d6" },
    { label: "Rosa", color: "#f8d5e7" },
    { label: "Verde", color: "#d3edc2" },
    { label: "Turquesa", color: "#c8efe7" },
    { label: "Azul", color: "#cce5fc" },
    { label: "Morado", color: "#e3d8f7" },
  ];
  readonly findOpen = signal(false);
  readonly findText = signal("");
  readonly foundIndex = linkedSignal<SheetRow[], number>({ source: this.rows, computation: () => -1 });
  private searchKey(text: string) {
    return text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("es-MX");
  }
  readonly found = computed(() => {
    const query = this.searchKey(this.findText().trim());
    if (!this.findOpen() || !query) return [];
    const matches: Position[] = [];
    this.rows().forEach((shipment, row) => this.columns().forEach((column, col) => {
      if (this.searchKey(this.display(shipment, column)).includes(query)) matches.push({ row, col });
    }));
    return matches;
  });
  readonly selectionSize = computed(() => {
    const a = this.anchor(), b = this.active();
    return {rows: Math.abs(a.row - b.row) + 1, columns: Math.abs(a.col - b.col) + 1};
  });
  readonly selectionStats = computed(() => {
    const { rows, columns } = this.selectionSize();
    if (rows * columns <= 1) return null;
    const shipments = this.rows(), fields = this.columns();
    let count = 0, numbers = 0, sum = 0, min = Infinity, max = -Infinity;
    for (const { row, col } of this.range()) {
      const value = this.value(shipments[row], fields[col]).trim();
      if (!value) continue;
      count++;
      if (!/^[+-]?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]+)?$/.test(value)) continue;
      const number = Number(value.replace(/,/g, ""));
      if (Number.isFinite(number)) {
        numbers++;
        sum += number;
        min = Math.min(min, number);
        max = Math.max(max, number);
      }
    }
    return { count, sum, min, max, average: numbers ? sum / numbers : null };
  });
  readonly selectionNumber = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 4 });
  readonly goToOpen = signal(false);
  readonly goToError = signal("");
  private focusFrame = 0;
  private readonly viewport = viewChild.required<ElementRef<HTMLDivElement>>("sheetViewport");
  private readonly scrollTop = signal(0);
  private readonly viewportHeight = signal(0);
  private resizeObserver?: ResizeObserver;
  private rangeDrag?: RangeDrag;
  private dragFrame = 0;
  private ignoreDragClick = false;
  readonly rowHeight = 40;
  private readonly firstVisibleRow = computed(() => Math.floor(this.scrollTop() / this.rowHeight));
  private readonly activeRow = computed(() => this.active().row);
  readonly renderedRows = computed(() => {
    const rows = this.rows();
    const first = this.firstVisibleRow();
    const start = Math.max(0, first - ROW_OVERSCAN);
    const end = Math.min(rows.length, first + Math.ceil(this.viewportHeight() / this.rowHeight) + ROW_OVERSCAN + 1);
    const indexes: number[] = [];
    const active = this.activeRow();
    // Keep the focused row mounted while scrolling so editing and keystrokes still go to the selected cell.
    if (active < start && rows[active]) indexes.push(active);
    for (let index = start; index < end; index++) indexes.push(index);
    if (active >= end && rows[active]) indexes.push(active);
    let previous = -1;
    return indexes.map(index => {
      const gap = index - previous - 1;
      previous = index;
      return { row: rows[index], index, gap };
    });
  });
  readonly trailingRows = computed(() => this.rows().length - (this.renderedRows().at(-1)?.index ?? -1) - 1);
  readonly problemRows = computed(() => {
    const issues = this.issues();
    return Object.keys(issues).length
      ? this.sourceRows().filter((row): row is Shipment => !("values" in row) && !!issues[row.id])
      : [];
  });
  constructor() {
    afterNextRender(() => {
      const viewport = this.viewport().nativeElement;
      const measure = () => {
        this.viewportHeight.set(viewport.clientHeight);
        // Fill unused screen space on short sheets. On long sheets a scroll
        // to the bottom should still reveal the last saved shipment.
        const missing = Math.ceil(viewport.clientHeight / this.rowHeight) - this.rows().length;
        if (this.canAppend() && missing > 0) this.slots.update(rows => [...rows, ...this.makeSlots(missing)]);
      };
      measure();
      this.resizeObserver = new ResizeObserver(measure);
      this.resizeObserver.observe(viewport);
    });
  }
  onScroll(): void {
    const viewport = this.viewport().nativeElement;
    const first = this.firstVisibleRow();
    const down = viewport.scrollTop > this.scrollTop();
    this.scrollTop.set(viewport.scrollTop);
    if (this.canAppend() && down &&
        viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1 && this.slots().length < MAX_NEW_ROWS)
      this.ensureSpace(this.rows().length - 1);
    else if (this.firstVisibleRow() === first) return;
    const document = viewport.ownerDocument;
    const focused = document.activeElement;
    this.changeDetector.detectChanges();
    // Moving a retained table row can drop DOM focus even though its cell still exists.
    if (document.activeElement === document.body && focused instanceof HTMLElement && viewport.contains(focused)) {
      focused.focus({ preventScroll: true });
    }
  }
  tableWidth = computed(() => 44 + this.columns().reduce((sum, column) => sum + this.columnWidth(column), 0));
  columnWidth(column: Column) {
    return this.columnWidths()[column.key] ?? column.width;
  }
  resizeColumn(key: string, width: number) {
    this.columnResized.emit({ key, width });
  }
  fitColumn(column: Column): void {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return;
    const style = getComputedStyle(this.viewport().nativeElement.querySelector("table")!);
    context.font = style.fontSize + " " + style.fontFamily;
    const cap = 640;
    let width = context.measureText(column.label).width + 70;
    const padding = column.key === "reference_raw" ? 54 : 30;
    for (const row of this.rows()) {
      width = Math.max(width, context.measureText(this.display(row, column)).width + padding);
      if (width >= cap) break;
    }
    this.resizeColumn(column.key, Math.min(cap, Math.ceil(width)));
  }
  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.focusFrame);
    this.stopDrag();
  }
  readonly status = STATUS;
  readonly statusCodes = computed(() => [...new Set([
    ...Object.keys(STATUS), ...this.sourceRows().flatMap(row => "values" in row ? [] : [row.status]).filter(Boolean),
  ])]);
  readonly operations = OPERATIONS;
  readonly operationCodes = Object.keys(OPERATIONS);
  private supplierNames = computed(() => new Map(this.suppliers().map(s => [s.id, s.legal_name])));
  readonly columns = computed<Column[]>(() => this.layout()?.fields ?? [
    { key: "reference_raw", label: "Referencia", width: 265, kind: "text", max: 160 },
    { key: "status", label: "Estado", width: 144, kind: "status", max: 100 },
    { key: "business_unit", label: "BU", width: 75, kind: "unit" },
    { key: "operation_code", label: "Tipo de operación", width: 190, kind: "operation", max: 100 },
    { key: "company_code", label: "Empresa", width: 130, kind: "choice", options: [{ value: "MXG", label: "MXG" }, { value: "MXT", label: "MXT" }], max: 32, required: true },
    { key: "ship_date", label: "Fecha de embarque", width: 175, kind: "date" },
    { key: "eta", label: "ETA", width: 135, kind: "date" },
    {
      key: "delivery_date",
      label: "Fecha de entrega",
      width: 175,
      kind: "date",
    },
    {
      key: "sender",
      label: "Remitente / Proveedor",
      width: 210,
      kind: "text",
      max: 250,
    },
    { key: "origin", label: "Origen", width: 170, kind: "text", max: 150 },
    {
      key: "consignee",
      label: "Destinatario / Cliente",
      width: 210,
      kind: "text",
      max: 250,
    },
    {
      key: "destination",
      label: "Destino",
      width: 170,
      kind: "text",
      max: 150,
    },
    { key: "plant_code", label: "Planta", width: 100, kind: "text", max: 32 },
    {
      key: "carrier_broker_id",
      label: "Carrier / Agente",
      width: 200,
      kind: "supplier", max: 250,
    },
    { key: "shipping_line_id", label: "Naviera", width: 200, kind: "supplier", max: 250 },
    {
      key: "comments",
      label: "Comentarios",
      width: 320,
      kind: "text",
      max: 10000,
    },
  ]);
  readonly filterableColumns = computed(() => this.columns().map(column => ({
    column, choices: () => this.filterOptions(column),
  })));
  dirtyCount = computed(() => Object.keys(this.drafts()).length);
  cellCount = computed(() =>
    Object.values(this.drafts()).reduce(
      (sum, row) => sum + new Set(Object.keys(row).map(key =>
        key.startsWith(CELL_FILL_PREFIX) ? key.slice(CELL_FILL_PREFIX.length) : key)).size,
      0,
    ),
  );
  address = computed(() => this.letter(this.active().col) + this.rowNumber(this.rows()[this.active().row], this.active().row));
  activeColumn = computed(() => this.columns()[this.active().col]);
  activeValue = computed(() => {
    const row = this.rows()[this.active().row];
    return row ? this.display(row, this.activeColumn()) : "";
  });
  readonly activeFill = computed(() => {
    const row = this.rows()[this.active().row];
    return row ? this.cellFill(row, this.activeColumn()) : null;
  });
  get canRedo(): boolean { return this.forward.length > 0; }
  get canUndo(): boolean {
    return this.history.length > 0;
  }
  letter(index: number): string {
    if (this.columns()[index]?.source_column) return this.columns()[index].source_column!;
    let label = "";
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
    return label;
  }
  rowNumber(row: SheetRow | undefined, index: number): number {
    return row && "values" in row ? row.row : index + 1;
  }
  workbookIssue(row: SheetRow): string {
    return "values" in row ? row.issues.join(" · ") : "";
  }
  openRow(row: SheetRow | undefined): void {
    if (row && !this.isNew(row) && !("values" in row)) this.opened.emit(row);
  }
  showActivity(row: SheetRow | undefined): void {
    if (row && !this.isNew(row) && !("values" in row)) this.activity.emit(row);
  }
  value(row: SheetRow, column: Column): string {
    const patch = this.drafts()[row.id];
    if (patch && column.key in patch) return String(patch[column.key] ?? "");
    if (this.isNew(row) && patch) {
      if (column.key === "master.owner") return this.masterName();
      if (column.key === "business_unit" || column.key === "operation_code")
        return newRowDefaults(patch, this.businessUnits())[column.key] ?? "";
    }
    return this.storedValue(row, column);
  }
  private storedValue(row: SheetRow, column: Column): string {
    if (this.isNew(row)) return "";
    if ("values" in row) return row.display_dates?.[column.key] ?? row.values[column.key] ?? "";
    if (column.kind === "supplier" && !this.isExcelValue(row, column)) {
      const name = column.key === "carrier_broker_id" ? row.carrier_broker_name : row.shipping_line_name;
      return String(row[column.key as keyof Shipment] || name || "");
    }
    return masterValue(row, column.key, this.masterName());
  }
  isExcelValue(row: SheetRow, column: Column): boolean {
    return !this.isNew(row) && !("values" in row) && !!row.excel_cells && Object.hasOwn(row.excel_cells, column.key);
  }
  display(row: SheetRow, column: Column): string {
    const literal = this.isExcelValue(row, column) && !Object.hasOwn(this.drafts()[row.id] ?? {}, column.key);
    return this.formatValue(this.value(row, column), column, literal);
  }
  private formatValue(value: string, column: Column, literal: boolean): string {
    if (!literal) {
      if (column.kind === "status") return STATUS[value] ?? value;
      if (column.key === "operation_code") return OPERATIONS[masterOperationValue(value)] ?? value;
      if (column.kind === "supplier") return this.supplierNames().get(value) ?? value;
    }
    if (column.kind === "date" || column.key === "master.customs_appointment") {
      const dateTime = /^(\d{4}-\d{2}-\d{2})( \d{2}:\d{2}:\d{2})?$/.exec(value);
      if (dateTime) return dateTime[1].split("-").reverse().join("/") + (dateTime[2] ?? "");
    }
    return value;
  }
  private filterValue(row: SheetRow, column: Column): string {
    return this.formatValue(this.storedValue(row, column), column, this.isExcelValue(row, column)).trim();
  }
  private filterOptions(column: Column): FilterOption[] {
    const values = new Set(this.columnFilters()[column.key] ?? []);
    for (const row of this.sourceRows()) values.add(this.filterValue(row, column));
    return [...values]
      .sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b, "es-MX", { numeric: true }))
      .map(value => ({ value, label: value || "(En blanco)" }));
  }
  applyColumnFilter(key: string, values: string[]) {
    if (this.saving() || !this.commit()) return;
    this.columnFiltered.emit({ key, values });
    this.viewport().nativeElement.scrollTop = 0;
    this.scrollTop.set(0);
  }
  isSelected(row: number, col: number): boolean {
    const a = this.anchor(),
      b = this.active();
    return (
      row >= Math.min(a.row, b.row) &&
      row <= Math.max(a.row, b.row) &&
      col >= Math.min(a.col, b.col) &&
      col <= Math.max(a.col, b.col)
    );
  }
  isActive(row: number, col: number): boolean {
    return this.active().row === row && this.active().col === col;
  }
  isEditing(row: number, col: number): boolean {
    return this.editing()?.row === row && this.editing()?.col === col;
  }
  isDirty(row: SheetRow, column: Column): boolean {
    const patch = this.drafts()[row.id] ?? {};
    return column.key in patch || CELL_FILL_PREFIX + column.key in patch;
  }
  cellFill(row: SheetRow, column: Column): string | null {
    if (this.isNew(row) || "values" in row) return null;
    const patch = this.drafts()[row.id];
    const key = CELL_FILL_PREFIX + column.key;
    return patch && key in patch ? patch[key] : row.cell_fills?.[column.key] ?? null;
  }
  editable(row: number, col: number): boolean {
    return (
      !this.readOnly() &&
      !this.saving() &&
      !!this.rows()[row] &&
      !!this.columns()[col] &&
      this.columns()[col].kind !== "sequence" &&
      !this.blocked().has(this.rows()[row]?.id)
    );
  }
  private focus(immediate = false, preserveFocus = false): void {
    // Coalesce key repeats into one layout pass. Scroll only the sheet, accounting
    // for the sticky headers and row numbers. Data columns all scroll together;
    // focusing a cell must never scroll the document or hide it behind the gutter.
    cancelAnimationFrame(this.focusFrame);
    const reveal = () => {
      const { row, col } = this.active();
      const host = this.element.nativeElement;
      const cell = host.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"]`);
      const viewport = this.viewport().nativeElement;
      if (!cell || (this.editing() && !preserveFocus)) return;
      const box = viewport.getBoundingClientRect();
      const target = cell.getBoundingClientRect();
      const headers = host.querySelector("thead")!.getBoundingClientRect().height;
      const rowNumbers = host.querySelector<HTMLElement>("tbody .row-number");
      const left = Math.max(box.left, rowNumbers?.getBoundingClientRect().right ?? box.left) + 2;
      const right = box.left + viewport.clientWidth - 2;
      const top = box.top + headers + 2;
      const bottom = box.top + viewport.clientHeight - 2;
      if (target.width > right - left) viewport.scrollLeft += target.left - left;
      else if (target.left < left) viewport.scrollLeft -= left - target.left;
      else if (target.right > right) viewport.scrollLeft += target.right - right;
      if (target.height > bottom - top) viewport.scrollTop += target.top - top;
      else if (target.top < top) viewport.scrollTop -= top - target.top;
      else if (target.bottom > bottom) viewport.scrollTop += target.bottom - bottom;
      this.onScroll();
      if (!preserveFocus) cell.focus({ preventScroll: true });
    };
    if (immediate) reveal();
    else this.focusFrame = requestAnimationFrame(reveal);
  }
  pick(row: number, col: number, extend = false): void {
    if (!this.columns()[col] || !this.commit() || !this.ensureSpace(row) || !this.rows()[row]) return;
    this.active.set({ row, col });
    if (!extend) this.anchor.set({ row, col });
    this.focus();
  }
  focusColumn(key: string): void {
    this.pick(0, this.columns().findIndex(column => column.key === key));
  }
  columnOrder(key: string): SortDirection | "" {
    return this.ordering().key === key ? this.ordering().direction : "";
  }
  firstOrder(column: Column): SortDirection {
    return column.kind === "date" || column.kind === "sequence" ? "desc" : "asc";
  }
  sortActiveColumn(): void {
    const column = this.activeColumn();
    const order = this.columnOrder(column.key);
    this.toolsOpen.set(false);
    this.sorted.emit({ key: column.key, direction: order === "asc" ? "desc" : order === "desc" ? "asc" : this.firstOrder(column) });
  }
  openGoTo(): void {
    if (!this.commit()) return;
    this.toolsOpen.set(false);
    this.goToOpen.set(true);
    this.changeDetector.detectChanges();
    const address = this.element.nativeElement.querySelector<HTMLInputElement>(".sheet-go-to");
    address?.focus({ preventScroll: true });
    address?.select();
  }
  closeGoTo(refocus = false): void {
    this.goToOpen.set(false);
    this.goToError.set("");
    if (refocus) this.focus();
  }
  goToKey(event: KeyboardEvent): void {
    if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    if (event.key === "Escape") {
      this.closeGoTo(true);
      return;
    }
    const address = (event.target as HTMLInputElement).value.trim().toUpperCase();
    const match = /^\$?([A-Z]+)\$?([1-9][0-9]*)$/.exec(address);
    const col = match ? this.columns().findIndex((_, c) => this.letter(c) === match[1]) : -1;
    const number = match ? Number(match[2]) : 0;
    const index = this.workbookView()
      ? this.rows().findIndex((row, i) => this.rowNumber(row, i) === number)
      : number - 1;
    if (col < 0 || index < 0 || index >= this.rows().length) {
      this.goToError.set(`Ingresa una celda del master, por ejemplo ${this.address()}.`);
      return;
    }
    this.closeGoTo();
    this.pick(index, col);
  }
  readonly fillHandle = computed(() => {
    const a = this.anchor(), b = this.active();
    if (this.editing() || this.readOnly() || this.saving() || a.col !== b.col ||
        !this.editable(b.row, b.col) || this.columns()[b.col].key === "reference_raw") return null;
    return {row: Math.max(a.row, b.row), col: a.col};
  });
  private extendSeries(first: Position, last: number, end: number): void {
    if (end <= last || this.readOnly() || this.saving()) return;
    const col = first.col, column = this.columns()[col];
    const source = this.rows().slice(first.row, last + 1).map(row => this.value(row, column));
    if (!source.some(Boolean)) {
      this.notice.set("Selecciona una celda con datos para rellenar.");
      return;
    }
    const numeric = source.length === 2 && source.every(v => /^-?(0|[1-9]\d*)$/.test(v) && Number.isSafeInteger(Number(v)));
    const step = numeric ? BigInt(source[1]) - BigInt(source[0]) : 0n;
    const cells = Array.from({length: end - last}, (_, i) => ({
      row: last + i + 1, col,
      value: numeric ? String(BigInt(source[1]) + BigInt(i + 1) * step) : source[i % source.length],
    }));
    if (this.stage(cells)) this.notice.set(numeric ? "Serie extendida." : "Relleno aplicado.");
  }
  startRange(event: PointerEvent, row: number, col: number): void {
    this.stopDrag();
    this.ignoreDragClick = false;
    if (event.pointerType !== "mouse" || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || this.editing()) return;
    if (!(event.target instanceof Element) || event.target.closest("button, input, select")) return;
    const viewport = event.target.closest<HTMLElement>(".sheet-scroll");
    const win = viewport?.ownerDocument.defaultView;
    if (!viewport || !win) return;
    const fill = event.target.closest(".sheet-fill-handle") && this.fillHandle();
    if (fill) event.preventDefault();
    const drag: RangeDrag = {
      controller: new AbortController(), pointer: event.pointerId, viewport,
      anchor: fill ? {row: Math.min(this.anchor().row, this.active().row), col} : event.shiftKey ? this.anchor() : { row, col },
      fillEnd: fill ? row : undefined,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, started: false,
    };
    this.rangeDrag = drag;
    const options = { signal: drag.controller.signal };
    win.addEventListener("pointermove", e => {
      if (e.pointerId !== drag.pointer) return;
      if (!(e.buttons & 1)) {
        if (drag.started) this.focus();
        this.stopDrag();
        return;
      }
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (!drag.started) {
        if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 5) return;
        drag.started = true;
        this.anchor.set(drag.anchor);
        this.active.set({ row, col });
      }
      if (!this.dragFrame) this.dragFrame = requestAnimationFrame(() => this.trackRange(drag));
    }, options);
    win.addEventListener("pointerup", e => {
      if (e.pointerId !== drag.pointer) return;
      if (drag.started) {
        drag.x = e.clientX;
        drag.y = e.clientY;
        this.trackRange(drag, false);
        if (drag.fillEnd !== undefined) this.extendSeries(drag.anchor, drag.fillEnd, this.active().row);
        this.ignoreDragClick = true;
        this.focus();
      }
      this.stopDrag();
    }, options);
    win.addEventListener("pointercancel", e => { if (e.pointerId === drag.pointer) this.stopDrag(); }, options);
    win.addEventListener("blur", () => this.stopDrag(), options);
  }
  private stopDrag(): void {
    this.rangeDrag?.controller.abort();
    this.rangeDrag = undefined;
    cancelAnimationFrame(this.dragFrame);
    this.dragFrame = 0;
  }
  private trackRange(drag: RangeDrag, scroll = true): void {
    cancelAnimationFrame(this.dragFrame);
    this.dragFrame = 0;
    const view = drag.viewport;
    const box = view.getBoundingClientRect(), table = view.querySelector("table")!.getBoundingClientRect();
    const headers = view.querySelector("thead")!.getBoundingClientRect().height;
    const gutter = view.querySelector(".row-number")!.getBoundingClientRect().width;
    const left = box.left + gutter + 1, top = box.top + headers + 1;
    const right = Math.min(box.left + view.clientWidth, table.right) - 1;
    const bottom = Math.min(box.top + view.clientHeight, table.bottom) - 1;
    if (right < left || bottom < top) return;
    const speed = (point: number, min: number, max: number) =>
      point < min + 14 ? -Math.min(32, Math.ceil((min + 14 - point) / 2))
        : point > max - 14 ? Math.min(32, Math.ceil((point - max + 14) / 2)) : 0;
    const previousLeft = view.scrollLeft, previousTop = view.scrollTop;
    if (scroll) {
      if (drag.fillEnd === undefined) view.scrollLeft += speed(drag.x, left, right);
      view.scrollTop += speed(drag.y, top, bottom);
      this.onScroll();
    }
    const cell = view.ownerDocument.elementFromPoint(
      Math.max(left, Math.min(right, drag.x)), Math.max(top, Math.min(bottom, drag.y)),
    )?.closest<HTMLElement>("td[data-row][data-col]");
    if (cell && view.contains(cell)) {
      const row = Math.max(drag.fillEnd ?? 0, Number(cell.dataset["row"]));
      const col = drag.fillEnd === undefined ? Number(cell.dataset["col"]) : drag.anchor.col;
      if (!this.isActive(row, col)) this.active.set({ row, col });
    }
    if (scroll && (view.scrollLeft !== previousLeft || view.scrollTop !== previousTop))
      this.dragFrame = requestAnimationFrame(() => this.trackRange(drag));
  }
  clickCell(event: MouseEvent, row: number, col: number): void {
    if (!this.ignoreDragClick) this.pick(row, col, event.shiftKey);
    this.ignoreDragClick = false;
  }
  begin(row: number, col: number, initial?: string): void {
    if (!this.editable(row, col)) {
      this.notice.set(this.workbookView() ? this.readOnlyReason() : this.columns()[col]?.kind === "sequence" ? "SEC se asigna automáticamente al guardar la referencia." : this.readOnly() ? this.readOnlyReason() :
        "Esta fila está bloqueada. Revisa el aviso y recárgala antes de editar.");
      return;
    }
    if (!this.commit()) return;
    this.active.set({ row, col });
    this.anchor.set({ row, col });
    this.editingBar.set(false);
    this.directEntry.set(initial !== undefined);
    const column = this.columns()[col];
    const options = this.columnOptions(column);
    const current = column.kind === "operation" ? masterOperationValue(this.value(this.rows()[row], column)) : this.value(this.rows()[row], column);
    this.editValue = options.length
      ? initial === undefined ? current : options.find(option => option.value.toLowerCase().startsWith(initial.toLowerCase()))?.value ?? current
      : initial ?? this.display(this.rows()[row], column);
    this.editing.set({ row, col });
    // Render and focus before returning the first key event. Deferring focus
    // loses subsequent characters when typing quickly into a selected cell.
    this.changeDetector.detectChanges();
    this.focus(true, true);
    const control = this.element.nativeElement.querySelector<HTMLInputElement>(".cell-input");
    control?.focus({ preventScroll: true });
    if (initial === undefined && control?.type === "text") control.select();
    else if (control?.type === "text") control.setSelectionRange(control.value.length, control.value.length);
  }
  columnOptions(column: Column): { value: string; label: string }[] {
    return masterOptions(column, this.businessUnits());
  }
  currentOption(column: Column): string | null {
    if (column.kind === "operation" || column.key === "company_code") return null;
    return this.editValue && !this.columnOptions(column).some(option => option.value === this.editValue) ? this.editValue : null;
  }
  private normalize(raw: string, column: Column): string | null {
    let value = raw.trim();
    if (column.max && value.length > column.max)
      throw new Error(`${column.label}: máximo ${column.max} caracteres.`);
    if (column.kind === "status") return masterStatusValue(value);
    if (!value) {
      if (column.required) throw new Error(`${column.label}: ingresa un valor.`);
      return null;
    }
    if (column.kind === "unit") {
      value = value.toUpperCase();
      if (!this.businessUnits().includes(value)) throw new Error("BU: selecciona una opción del catálogo de nomenclatura.");
    }
    if (column.kind === "operation") value = masterOperationValue(value);
    if (column.kind === "choice" || column.kind === "operation") {
      value = value.toUpperCase();
      if (!this.columnOptions(column).some(option => option.value === value))
        throw new Error(`${column.label}: selecciona una opción de la lista.`);
      return value;
    }
    if (column.kind === "date") {
      const match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value);
      if (match)
        value = `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
      const date = new Date(`${value}T00:00:00Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== value
      )
        throw new Error(`${column.label}: usa dd/mm/aaaa o aaaa-mm-dd.`);
    }
    if (column.kind === "supplier") {
      const matches = this.suppliers().filter(
        (s) =>
          s.is_active &&
          [s.id, s.code, s.legal_name].some(
            (v) => v.toLowerCase() === value.toLowerCase(),
          ),
      );
      return matches.length === 1 ? matches[0].id : value;
    }
    return value;
  }
  private stage(cells: { row: number; col: number; value: string }[]): boolean {
    if (this.readOnly() || this.saving()) return false;
    try {
      // Validate the complete paste before staging any cell, so invalid ranges never apply partially.
      const prepared = cells.filter(cell => this.columns()[cell.col]?.kind !== "sequence").map((cell) => {
        const row = this.rows()[cell.row], column = this.columns()[cell.col];
        if (!row || !column)
          throw new Error(
            "El pegado excede las filas o columnas de esta hoja.",
          );
        if (!this.editable(cell.row, cell.col))
          throw new Error(
            `${column.label}: celda de solo lectura.`,
          );
        return {
          id: row.id, key: column.key, original: this.storedValue(row, column) || null,
          value: this.isNew(row) && !cell.value.trim() ? null : this.normalize(cell.value, column),
        };
      });
      this.stageChanges(prepared);
      return true;
    } catch (error) {
      this.error.set(
        error instanceof Error
          ? error.message
          : "No se pudo aplicar el cambio.",
      );
      return false;
    }
  }
  private stageChanges(cells: CellChange[]) {
    const current = this.drafts();
    const next: Changes = structuredClone(current);
    for (const { id, key, original, value } of cells) {
      next[id] ??= {};
      if (original === value) delete next[id][key];
      else next[id][key] = value;
      if (!Object.keys(next[id]).length) delete next[id];
    }
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      this.history.push(current);
      this.forward = [];
      if (this.history.length > 100) this.history.shift();
      this.drafts.set(next);
    }
    this.error.set("");
    this.notice.set("");
  }
  paintCells(color: string | null, palette: HTMLElement): void {
    if (this.readOnly() || this.saving() || !this.rows().length || !this.commit()) return;
    palette.hidePopover();
    const rows = this.rows(), columns = this.columns(), cells = this.range();
    if (cells.some(({ row }) => this.isNew(rows[row]))) {
      this.error.set("Guarda las filas nuevas antes de aplicarles un color.");
      return;
    }
    if (cells.some(({ row }) => this.blocked().has(rows[row].id))) {
      this.error.set("Recarga las filas con errores antes de cambiar su color.");
      return;
    }
    this.stageChanges(cells.map(({ row, col }) => {
      const record = rows[row], column = columns[col].key;
      return {
        id: record.id, key: CELL_FILL_PREFIX + column,
        original: this.isNew(record) || "values" in record ? null : record.cell_fills?.[column] ?? null, value: color,
      };
    }));
    this.focus();
  }
  commit(): boolean {
    const cell = this.editing();
    if (!cell) return true;
    const record = this.rows()[cell.row], column = this.columns()[cell.col];
    if (this.editValue === this.value(record, column) ||
        (!this.columnOptions(column).length && this.editValue === this.display(record, column))) {
      this.editing.set(null);
      return true;
    }
    if (!this.stage([{ ...cell, value: this.editValue }])) {
      if (this.editingBar()) this.element.nativeElement.querySelector<HTMLInputElement>(".sheet-content")?.focus({preventScroll: true});
      return false;
    }
    this.editing.set(null);
    return true;
  }
  editorKey(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void this.save();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.editing.set(null);
      this.error.set("");
      this.changeDetector.detectChanges();
      this.focus(true);
      return;
    }
    // Arrows accept new text in direct entry. Explicit edit mode and native
    // selects keep their caret navigation and option selection.
    const step = this.directEntry() && !event.altKey && event.target instanceof HTMLInputElement
      ? ARROW_STEPS.get(event.key) : undefined;
    if (step || event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      if (!this.commit()) return;
      if (step) this.navigateArrow(event, step);
      else {
        this.move(
          event.key === "Enter" ? (event.shiftKey ? -1 : 1) : 0,
          event.key === "Tab" ? (event.shiftKey ? -1 : 1) : 0,
          false,
          event.key === "Tab",
        );
      }
      this.changeDetector.detectChanges();
      this.focus(true);
    }
  }
  private navigateArrow(event: KeyboardEvent, [dr, dc]: readonly [number, number]): void {
    if (event.ctrlKey || event.metaKey) this.jumpToDataEdge(dr, dc, event.shiftKey);
    else this.move(dr, dc, event.shiftKey);
  }
  private jumpToDataEdge(dr: number, dc: number, extend: boolean): void {
    const { row, col } = this.active();
    const rows = this.rows(), columns = this.columns();
    const vertical = dr !== 0;
    const step = dr || dc;
    let index = vertical ? row : col;
    const edge = step < 0 ? 0 : vertical ? Math.max(row, this.usedLength() - 1) : columns.length - 1;
    const filled = (i: number) => this.value(rows[vertical ? i : row], columns[vertical ? col : i]).length > 0;
    if (index !== edge) {
      // Within a filled block, stop at its edge. Across a gap, stop at the next
      // filled cell or at the edge of the sheet.
      const insideBlock = filled(index) && filled(index + step);
      do {
        index += step;
      } while (index !== edge && (insideBlock ? filled(index + step) : !filled(index)));
    }
    this.pick(vertical ? index : row, vertical ? col : index, extend);
  }
  private move(dr: number, dc: number, extend = false, wrap = false): void {
    let row = this.active().row + dr,
      col = this.active().col + dc;
    if (wrap && col >= this.columns().length) {
      col = 0;
      row++;
    }
    if (wrap && col < 0) {
      col = this.columns().length - 1;
      row--;
    }
    if (row >= this.rows().length && this.canAppend() && !this.ensureSpace(row)) return;
    this.pick(
      Math.max(0, Math.min(this.rows().length - 1, row)),
      Math.max(0, Math.min(this.columns().length - 1, col)),
      extend,
    );
  }
  key(event: KeyboardEvent): void {
    if (!this.rows().length || this.editing() || event.isComposing) return;
    if (event.target instanceof HTMLButtonElement && !event.target.closest("td")) return;
    const command = event.ctrlKey || event.metaKey;
    if (command && event.key === "Enter") {
      event.preventDefault();
      this.openRow(this.rows()[this.active().row]);
      return;
    }
    if (command && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void this.save();
      return;
    }
    const key = event.key.toLowerCase();
    if (command && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (command && key === "f") {
      event.preventDefault();
      this.openFind();
      return;
    }
    if (command && key === "g" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      this.openGoTo();
      return;
    }
    if (event.key === "F3") {
      event.preventDefault();
      if (!this.findOpen()) this.openFind();
      else this.findNext(event.shiftKey ? -1 : 1, false);
      return;
    }
    if (command && key === "a") {
      event.preventDefault();
      this.selectSheet();
      return;
    }
    if (event.key === " " && (command || event.shiftKey)) {
      event.preventDefault();
      if (command) this.selectColumn(this.active().col);
      else this.selectRow(this.active().row);
      return;
    }
    if (this.canAppend() && !event.altKey && (
      (command && (key === "+" || key === "=")) ||
      (key === " " && this.active().row >= this.usedLength() - 1)
    )) {
      event.preventDefault();
      if (key === " " && this.active().row >= this.usedLength()) this.move(1, 0);
      else this.appendRow();
      return;
    }
    if (command && key === ";" && !this.readOnly()) {
      event.preventDefault();
      const date = new Date();
      const today = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, "0")).join("-");
      if (this.activeColumn().kind === "date") this.stage([{...this.active(), value: today}]);
      else this.notice.set("Selecciona una columna de fecha para insertar el día de hoy.");
      return;
    }
    if (command && (key === "d" || key === "r")) {
      event.preventDefault();
      this.fill(key === "d" ? "down" : "right");
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      this.pick(command ? (event.key === "Home" ? 0 : Math.max(0, this.usedLength() - 1)) : this.active().row,
        event.key === "Home" ? 0 : this.columns().length - 1, event.shiftKey);
      return;
    }
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      const viewport = this.viewport().nativeElement;
      const headerHeight = viewport.querySelector("thead")!.offsetHeight;
      const step = Math.max(1, Math.floor((viewport.clientHeight - headerHeight) / this.rowHeight) - 1);
      const remaining = this.usedLength() - 1 - this.active().row;
      this.move(event.key === "PageUp" ? -step : remaining > 0 ? Math.min(remaining, step) : step, 0, event.shiftKey);
      return;
    }
    const step = ARROW_STEPS.get(event.key);
    if (step && !event.altKey) {
      event.preventDefault();
      this.navigateArrow(event, step);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      this.move(0, event.shiftKey ? -1 : 1, false, true);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      this.move(event.shiftKey ? -1 : 1, 0);
      return;
    }
    if (event.key === "F2") {
      event.preventDefault();
      this.begin(this.active().row, this.active().col);
      return;
    }
    if (["Delete", "Backspace"].includes(event.key)) {
      event.preventDefault();
      this.stage(this.range().map((cell) => ({ ...cell, value: "" })));
      return;
    }
    if (
      !command &&
      !event.altKey &&
      event.key.length === 1
    ) {
      event.preventDefault();
      this.begin(this.active().row, this.active().col, event.key);
    }
  }
  private selectBlock(active: Position, anchor: Position) {
    if (!this.commit() || !this.rows().length) return;
    this.toolsOpen.set(false);
    this.active.set(active);
    this.anchor.set(anchor);
    this.focus();
  }
  selectSheet() {
    this.selectBlock({row: 0, col: 0}, {row: Math.max(0, this.usedLength() - 1), col: this.columns().length - 1});
  }
  selectRow(row: number) {
    this.selectBlock({row, col: 0}, {row, col: this.columns().length - 1});
  }
  selectColumn(col: number) {
    this.selectBlock({row: 0, col}, {row: Math.max(0, this.usedLength() - 1), col});
  }
  fill(direction: "down" | "right") {
    if (this.readOnly() || this.saving() || !this.commit()) return;
    this.toolsOpen.set(false);
    const {rows, columns} = this.selectionSize();
    if (direction === "down" ? rows < 2 : columns < 2) {
      this.notice.set(direction === "down" ? "Selecciona al menos dos filas para rellenar hacia abajo." : "Selecciona al menos dos columnas para rellenar hacia la derecha.");
      this.focus();
      return;
    }
    const minRow = Math.min(this.anchor().row, this.active().row);
    const minCol = Math.min(this.anchor().col, this.active().col);
    const canFill = (col: number) => this.columns()[col].kind !== "sequence" && this.columns()[col].key !== "reference_raw";
    const cells = this.range().flatMap(cell => {
      if (!canFill(cell.col)) return [];
      const source = direction === "down" ? {row: minRow, col: cell.col} : {row: cell.row, col: minCol};
      if (!canFill(source.col) || (source.row === cell.row && source.col === cell.col)) return [];
      return [{...cell, value: this.value(this.rows()[source.row], this.columns()[source.col])}];
    });
    if (cells.length && this.stage(cells)) {
      this.notice.set("Relleno aplicado al rango. Guarda los cambios para confirmarlo.");
    } else if (!cells.length) {
      this.notice.set("Para rellenar, selecciona columnas distintas de Referencia y SEC.");
    }
    this.focus();
  }
  openFind() {
    if (!this.commit()) return;
    this.toolsOpen.set(false);
    this.findOpen.set(true);
    this.changeDetector.detectChanges();
    const input = this.element.nativeElement.querySelector<HTMLInputElement>(".sheet-find input");
    input?.focus({preventScroll: true});
    input?.select();
  }
  closeFind() {
    this.findOpen.set(false);
    this.foundIndex.set(-1);
    this.focus();
  }
  updateFind(text: string) {
    this.findText.set(text);
    this.foundIndex.set(-1);
    if (this.found().length) this.findNext(1);
  }
  findNext(direction: number, preserveFocus = true) {
    const matches = this.found();
    if (!matches.length) return;
    const prior = this.foundIndex();
    const index = prior < 0 ? (direction < 0 ? matches.length - 1 : 0) : (prior + direction + matches.length) % matches.length;
    this.foundIndex.set(index);
    this.active.set(matches[index]);
    this.anchor.set(matches[index]);
    this.focus(false, preserveFocus);
  }
  findKey(event: KeyboardEvent) {
    if (event.key === "Escape" || event.key === "Enter" || event.key === "F3") {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") this.closeFind();
      else this.findNext(event.shiftKey ? -1 : 1);
    }
  }
  private range(): Position[] {
    const a = this.anchor(),
      b = this.active(),
      cells: Position[] = [];
    for (let row = Math.min(a.row, b.row); row <= Math.max(a.row, b.row); row++)
      for (
        let col = Math.min(a.col, b.col);
        col <= Math.max(a.col, b.col);
        col++
      )
        cells.push({ row, col });
    return cells;
  }
  copy(event: ClipboardEvent): void {
    if (this.editing() || !this.rows().length || (event.target instanceof Element && event.target.closest("input, select, textarea"))) return;
    const a = this.anchor(),
      b = this.active(),
      lines: string[] = [];
    for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
      const values: string[] = [];
      for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++)
        values.push(
          this.quote(this.display(this.rows()[r], this.columns()[c]), "\t"),
        );
      lines.push(values.join("\t"));
    }
    event.preventDefault();
    event.clipboardData?.setData("text/plain", lines.join("\r\n"));
  }
  paste(event: ClipboardEvent): void {
    if (this.readOnly() || this.saving() || this.editing() || !this.rows().length || (event.target instanceof Element && event.target.closest("input, select, textarea"))) return;
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    try {
      const matrix = this.parseClipboard(text);
      const start = {row: Math.min(this.anchor().row, this.active().row), col: Math.min(this.anchor().col, this.active().col)};
      const single = matrix.length === 1 && matrix[0].length === 1;
      const size = this.selectionSize();
      const height = single ? size.rows : matrix.length, width = single ? size.columns : matrix[0].length;
      if (start.col + width > this.columns().length)
        throw new Error("El pegado excede las columnas de este master.");
      if (!this.ensureSpace(start.row + height - 1)) {
        if (!this.canAppend()) this.error.set("El pegado excede las filas de esta hoja.");
        return;
      }
      const cells = single ? this.range().map(cell => ({ ...cell, value: matrix[0][0] })) : matrix.flatMap((row, r) =>
        row.map((value, c) => ({
          row: start.row + r,
          col: start.col + c,
          value,
        })),
      );
      if (this.stage(cells)) {
        this.anchor.set(start);
        this.active.set({
          row: start.row + height - 1,
          col: start.col + width - 1,
        });
        this.notice.set(
          `${cells.length} celdas pegadas. Pendientes de guardar.`,
        );
        this.focus();
      }
    } catch (error) {
      this.error.set(
        error instanceof Error ? error.message : "Formato de pegado no válido.",
      );
    }
  }
  private parseClipboard(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [],
      value = "",
      quoted = false;
    const input = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (input.length > 1000000)
      throw new Error("Pega un máximo de 1 MB por operación.");
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (ch === '"' && (quoted || value === "")) {
        if (quoted && input[i + 1] === '"') {
          value += '"';
          i++;
        } else quoted = !quoted;
      } else if (!quoted && (ch === "\t" || ch === "\n")) {
        row.push(value);
        value = "";
        if (ch === "\n") {
          rows.push(row);
          row = [];
        }
      } else value += ch;
    }
    if (quoted)
      throw new Error("El texto pegado contiene comillas sin cerrar.");
    if (value || row.length || !input.endsWith("\n")) {
      row.push(value);
      rows.push(row);
    }
    if (!rows.length || rows.some((r) => r.length !== rows[0].length))
      throw new Error(
        "El rango pegado debe tener el mismo número de columnas en cada fila.",
      );
    return rows;
  }
  undo(): void {
    if (this.saving()) return;
    this.editing.set(null);
    const previous = this.history.pop();
    if (previous) {
      this.forward.push(this.drafts());
      this.drafts.set(previous);
    }
    this.error.set("");
    this.notice.set("");
  }
  redo(): void {
    if (this.saving()) return;
    this.editing.set(null);
    const next = this.forward.pop();
    if (next) {
      this.history.push(this.drafts());
      this.drafts.set(next);
    }
    this.error.set("");
    this.notice.set("");
  }
  discard(): void {
    if (
      this.saving() ||
      !window.confirm("¿Descartar los cambios pendientes de esta hoja?")
    )
      return;
    this.clear();
  }
  private clear(): void {
    this.drafts.set({});
    this.blocked.update(ids => new Set([...ids].filter(id => !id.startsWith("new-"))));
    this.slots.set(this.makeSlots(Math.max(SPARE_ROWS, Math.ceil(this.viewportHeight() / this.rowHeight) - this.savedRows().length)));
    this.history = [];
    this.forward = [];
    this.editing.set(null);
    this.error.set("");
    this.notice.set("");
  }
  canLeave(): boolean {
    if (this.saving()) return false;
    if (
      (this.dirtyCount() || this.editing()) &&
      !window.confirm("Hay cambios sin guardar. ¿Descartarlos y continuar?")
    )
      return false;
    this.clear();
    return true;
  }
  @HostListener("window:beforeunload", ["$event"])
  beforeUnload(event: BeforeUnloadEvent): void {
    if (this.dirtyCount() || this.editing() || this.saving()) {
      event.preventDefault();
      event.returnValue = "";
    }
  }
  async save(): Promise<void> {
    if (
      this.readOnly() ||
      this.saving() ||
      !this.commit() ||
      !this.dirtyCount()
    )
      return;
    const drafts = this.drafts();
    const additions = this.slots().filter(slot => drafts[slot.id]);
    if (additions.length && !this.canAppend()) {
      this.error.set("No tienes permiso para crear embarques en este master.");
      return;
    }
    // Check the whole batch locally before sending any write. Preserve sheet
    // order even if the user edited the last row first.
    const creation = new Map<string, RowPatch>();
    for (const slot of additions) {
      const patch = drafts[slot.id];
      const values = { ...newRowDefaults(patch, this.businessUnits()), ...patch };
      const missing = missingFields(values);
      if (missing.length || this.blocked().has(slot.id)) {
        const index = this.rows().indexOf(slot);
        const key = missing[0]?.[0] ?? "reference_raw";
        const column = key === "reference_year" ? "master.year" : key;
        this.pick(index, Math.max(0, this.columns().findIndex(c => c.key === column)));
        this.error.set(this.blocked().has(slot.id)
          ? "Guardado sin confirmar. Exporta tus cambios y actualiza el master para verificar el registro antes de repetirlo."
          : `Fila ${index + 1} · Completa ${missing.map(([, label]) => label).join(", ")} en la hoja.`);
        return;
      }
      creation.set(slot.id, values);
    }
    this.saving.set(true);
    this.error.set("");
    this.notice.set("");
    this.history = [];
    this.forward = [];
    let saved = 0;
    const created = new Map<string, Shipment>();
    const originals = new Map(this.sourceRows().map(row => [row.id, row]));
    const changes = [...Object.entries(drafts).filter(([id]) => !creation.has(id)), ...creation];
    for (const [id, patch] of changes) {
      if (this.blocked().has(id)) continue;
      const original = originals.get(id);
      if (original && "values" in original) continue;
      if (!original && !creation.has(id)) continue;
      try {
        const values = shipmentValues(patch);
        for (const prefix of ["carrier_broker", "shipping_line"] as const) {
          const key = prefix + "_id";
          if (key in values) Object.assign(values, supplierValues(values[key] as string | null, prefix, this.suppliers()));
        }
        if (!original) {
          const row = await this.api.request<Shipment>("/shipments?append_to_sheet=true", "POST", {
            ...values, owner_id: this.createOwner(), reference_year: Number(values["reference_year"]),
          });
          if (!row?.id || row.owner_id !== this.createOwner()) throw new ApiError(0, "Respuesta de alta no válida.");
          created.set(id, row);
          saved++;
          continue;
        }
        const row = this.practice() ? this.practiceStore.save(original, values) : await this.api.request<Shipment>(
          `/shipments/${id}`,
          "PATCH",
          { ...values, expected_version: original.row_version },
        );
        this.updated.emit(row);
        this.drafts.update((items) => {
          const next = { ...items };
          delete next[id];
          return next;
        });
        this.issues.update((items) => {
          const next = { ...items };
          delete next[id];
          return next;
        });
        saved++;
      } catch (error) {
        if (!original) {
          const index = this.rows().findIndex(row => row.id === id);
          const uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
          if (uncertain) this.blocked.update(ids => new Set(ids).add(id));
          this.pick(index, Math.max(0, this.columns().findIndex(c => c.key === "reference_raw")));
          this.error.set(`Fila ${index + 1} · ${uncertain
            ? "Guardado sin confirmar. Exporta los cambios y actualiza el master antes de repetir el alta."
            : error.message}`);
          break;
        }
        const message =
          error instanceof ApiError && error.status === 0
            ? "Guardado sin confirmar. Recarga esta fila para comprobar su estado antes de volver a editar."
            : error instanceof Error
              ? error.message
              : "No se pudo guardar.";
        this.issues.update((items) => ({ ...items, [id]: message }));
        if (error instanceof ApiError && [0, 409].includes(error.status))
          this.blocked.update(ids => new Set(ids).add(id));
        this.error.set(`No se guardó ${original.reference_raw}: ${message}`);
        break;
      }
    }
    if (created.size) {
      const selected = this.currentRow()?.id;
      const targetId = created.get(selected)?.id ?? selected;
      const next = { ...this.drafts() };
      for (const id of created.keys()) delete next[id];
      this.drafts.set(next);
      this.slots.update(rows => [...rows.filter(slot => !created.has(slot.id)), ...this.makeSlots(created.size)]);
      this.created.emit([...created.values()]);
      // The parent will supply the saved rows on its next render. Follow the
      // confirmed record (or the failed draft) by identity, even with filters.
      afterNextRender(() => {
        const row = this.rows().findIndex(item => item.id === targetId);
        if (row >= 0 && !this.editing()) this.pick(row, this.active().col);
      }, { injector: this.injector });
    }
    this.saving.set(false);
    if (saved)
      this.notice.set(
        `${saved} ${saved === 1 ? "fila guardada" : "filas guardadas"}${this.practice() ? " en este navegador" : ""}.${this.dirtyCount() ? ` Quedan ${this.dirtyCount()} pendientes.` : ""}`,
      );
  }
  async reloadRow(row: Shipment): Promise<void> {
    if (
      this.saving() ||
      !this.commit() ||
      !window.confirm(
        "Se descartarán los cambios de esta fila para cargar la versión del servidor. ¿Continuar?",
      )
    )
      return;
    this.saving.set(true);
    try {
      const fresh = await this.api.request<Shipment>(`/shipments/${row.id}`);
      if (fresh.owner_id !== row.owner_id)
        throw new Error("La fila no pertenece a este master.");
      this.updated.emit(fresh);
      this.drafts.update((items) => {
        const next = { ...items };
        delete next[row.id];
        return next;
      });
      this.issues.update((items) => {
        const next = { ...items };
        delete next[row.id];
        return next;
      });
      this.blocked.update(ids => new Set([...ids].filter(id => id !== row.id)));
      this.history = [];
      this.forward = [];
      this.error.set("");
    } catch (error) {
      this.error.set(
        error instanceof Error ? error.message : "No se pudo recargar la fila.",
      );
    } finally {
      this.saving.set(false);
    }
  }
  private quote(value: string, separator: string): string {
    return value.includes(separator) || /[\r\n"]/.test(value)
      ? `"${value.replace(/"/g, '""')}"`
      : value;
  }
  exportSheet(): void {
    if (!this.commit()) return;
    const safe = (value: string) =>
      this.quote(/^[=+@\-\t\r]/.test(value) ? "'" + value : value, ",");
    const lines = [
      this.columns()
        .map((c) => safe(c.label))
        .join(","),
      ...this.rows().filter(row => !this.isNew(row) || this.drafts()[row.id]).map((row) =>
        this.columns()
          .map((c) => safe(this.display(row, c)))
          .join(","),
      ),
    ];
    const url = URL.createObjectURL(
      new Blob(["\uFEFF" + lines.join("\r\n")], {
        type: "text/csv;charset=utf-8",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `master-${this.masterName()}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
