import {
  ChangeDetectorRef,
  Component,
  TemplateRef,
  ElementRef,
  HostListener,
  Injector,
  OnDestroy,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import { calculate, formulaAt, formulaKey, FormulaCatalog, FormulaRule, masterRules, parseFormula } from "./master-formulas";
import { columnName, columnNumber, compile, Compiled, evaluate, FormulaSuggestion, loadEngine, suggestFunctions, translate } from "./formula-engine";
import { ApiError, ApiService } from "./api.service";
import { missingFields, NewRow, newRowDefaults, operationDirection, RowPatch } from "./master-new-row";
import { Shipment, STATUS, Supplier, OPERATIONS, MASTER_TYPES, masterOperationValue, masterStatusValue, supplierValues } from "./types";
import { MasterPracticeService } from "./master-practice.service";
import { IconComponent } from "./icon.component";
import { AutoDismissDirective } from "./auto-dismiss.directive";
import { ColumnValueFilterComponent, FilterOption } from "./column-value-filter.component";
import { ColumnResizeHandleComponent } from "./column-resize-handle.component";
import { CELL_FILL_PREFIX, CELL_FONT_PREFIX, defaultOwner, masterOptions, masterValue, shipmentValues } from "./master-layout";
import { MasterField, MasterLayout } from "./types";
import { nextSortDirection, SortDirection, SortHeaderComponent, TableOrder } from "./sort-header.component";
import { InspectorMode, SheetEntry, SheetInspectorComponent } from "./sheet-inspector.component";
import { WorkbookSheetRow } from "./master-workbook";
import { ColumnFormats, ColumnColors, FormatArea, contrastText, isColor, loadColumnFormats, resolveHeader, saveColumnFormats } from "./master-column-format";

import { ColumnView, originalColumns } from "./master-column-view";
import { CellHistoryComponent, CellHistoryTarget } from "./cell-history.component";

type Column = MasterField;
type SavedRow = Shipment | (WorkbookSheetRow & { id: string });
type SheetRow = SavedRow | NewRow;
const SPARE_ROWS = 3;
const GROW_BY = 20;
const MASTER_ROW_TARGET = 20_000;
const MAX_NEW_ROWS = 20_000;
const AUTOSAVE_DELAY = 800;
const MAX_BATCH_ROWS = 1000;
const MAX_CREATE_PER_CYCLE = 20;
interface DraftRecovery {
  rows: { id: string; version?: number; slot?: number; patch: RowPatch; uncertain?: boolean }[];
  atomic: boolean;
}
// Keep the original Excel headings on the grid. The navigator also understands Spanish.
const FIELD_NAMES: Readonly<Record<string, string>> = {
  "master.sec": "Consecutivo", "master.owner": "Responsable", reference_raw: "Referencia",
  "master.week": "Semana", "master.day": "Día", "master.month": "Mes", "master.year": "Año",
  ship_date: "Fecha de embarque", sender: "Remitente", origin: "Origen", destination: "Destino",
  consignee: "Destinatario", "master.io": "Flujo", "master.amount": "Importe",
  "master.currency": "Moneda", "master.extra_charges": "Cargos adicionales",
  carrier_broker_id: "Transportista o agente", "master.transport_document": "Documento de transporte",
  company_code: "Empresa", business_unit: "Unidad de negocio", operation_code: "Tipo de operación",
  delivery_date: "Fecha de entrega", "master.damaged_material": "Material dañado",
  "master.usd_standard_cost": "Costo estándar en USD", "master.scs_security_status": "Estado de seguridad",
  status: "Estado", "master.arrival_port": "Puerto de llegada", "master.container_number": "Número de contenedor",
  "master.ocean_bl": "Conocimiento de embarque", "master.vessel": "Buque",
  "master.etd_origin_port": "Salida estimada del puerto de origen", "master.actual_departure_port": "Salida real del puerto de origen",
  "master.eta_arrival_port": "Llegada estimada al puerto", "master.actual_arrival_port": "Llegada real al puerto",
  "master.days_at_port": "Días en puerto", eta: "Llegada estimada", "master.actual_transit_time": "Tiempo de tránsito",
  "master.requested_by": "Solicitante", "master.pieces": "Piezas", "master.quote": "Cotización", "master.part_number": "Número de parte",
};
const OPTIONAL_MASTER_FIELDS = new Set(["master.sec", "master.owner", "company_code", "business_unit", "operation_code"]);
const ROW_LINKS = [
  ["reference_raw", "Reference"], ["company_code", "Empresa"],
  ["business_unit", "BU"], ["operation_code", "TYPE"],
] as const;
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
  keepBlank?: boolean;
}

type RowAction = "insert" | "move" | "delete" | "restore" | "transfer";
interface SheetSelection { top: number; bottom: number; left: number; right: number; }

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
  imports: [NgTemplateOutlet, IconComponent, CellHistoryComponent, AutoDismissDirective, SheetInspectorComponent, SortHeaderComponent, ColumnValueFilterComponent, ColumnResizeHandleComponent],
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
  workspaceTools = input<TemplateRef<unknown> | null>(null);
  referenceKey = input("reference_raw");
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
  formatScope = input("");
  restoreCursor = input(true);
  readonly canFormatColumns = computed(() => !!this.layout() && !this.workbookView() && !!this.formatScope());
  private readonly formatStorageScope = computed(() => this.canFormatColumns()
    ? this.formatScope() + ":" + this.layout()!.code : "");
  readonly columnFormats = linkedSignal({ source: this.formatStorageScope, computation: loadColumnFormats });
  readonly formatTargetKey = signal("");
  readonly formatArea = signal<FormatArea>("header");
  readonly formatFeedback = signal("");
  readonly formatPanel = viewChild<ElementRef<HTMLElement>>("columnFormatPanel");
  readonly columnFormatPalette = [
    { label: "Azul petróleo", color: "#0b3041" },
    { label: "Azul cielo", color: "#00b0f0" },
    { label: "Rosa", color: "#d86ecc" },
    { label: "Amarillo", color: "#ffff00" },
    { label: "Ámbar", color: "#ffc000" },
    { label: "Blanco", color: "#ffffff" },
    { label: "Verde claro", color: "#d3edc2" },
    { label: "Azul claro", color: "#cce5fc" },
    { label: "Rosa claro", color: "#f8d5e7" },
    { label: "Gris claro", color: "#e7ecf3" },
  ];
  readonly columnStyles = computed(() => {
    const formats = this.columnFormats();
    return Object.fromEntries(this.columns().map(column => {
      const custom = formats[column.key];
      return [column.key, { header: resolveHeader(column, custom), body: custom?.body ?? {} }];
    }));
  });
  readonly formatTarget = computed(() => this.columns().find(column => column.key === this.formatTargetKey()) ?? this.activeColumn());
  readonly formatColors = computed<ColumnColors>(() => this.columnStyles()[this.formatTarget().key]?.[this.formatArea()] ?? {});
  readonly formatPreviewFill = computed(() => this.formatColors().fill ?? (this.formatArea() === "header" ? "#e9eff8" : "#ffffff"));
  readonly formatPreviewText = computed(() => this.formatColors().text ?? (this.formatColors().fill ? contrastText(this.formatColors().fill!) : "#263f60"));
  readonly hasAnyCustomFormat = computed(() => Object.keys(this.columnFormats()).length > 0);
  readonly hasCustomFormat = computed(() => !!this.columnFormats()[this.formatTarget().key]?.[this.formatArea()]);

  openColumnFormat(event: MouseEvent, column: Column = this.activeColumn()): void {
    if (!this.canFormatColumns()) return;
    event.preventDefault();
    event.stopPropagation();
    this.formatTargetKey.set(column.key);
    this.formatArea.set("header");
    this.formatFeedback.set("");
    const panel = this.formatPanel()?.nativeElement;
    if (!panel) return;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const x = event.type === "contextmenu" ? event.clientX : rect.left;
    const y = event.type === "contextmenu" ? event.clientY : rect.bottom + 5;
    if (!panel.matches(":popover-open")) panel.showPopover();
    panel.style.left = Math.max(8, Math.min(x, window.innerWidth - panel.offsetWidth - 8)) + "px";
    panel.style.top = Math.max(8, Math.min(y, window.innerHeight - panel.offsetHeight - 8)) + "px";
  }

  private applyColumnFormats(formats: ColumnFormats): void {
    this.columnFormats.set(formats);
    this.formatFeedback.set(saveColumnFormats(this.formatStorageScope(), formats)
      ? "Formato guardado en este navegador." : "Formato aplicado. No se pudo guardar en este navegador.");
  }

  setColumnColor(part: keyof ColumnColors, color: string | null): void {
    if (!this.canFormatColumns() || (color !== null && !isColor(color))) return;
    const key = this.formatTarget().key, area = this.formatArea();
    const formats = { ...this.columnFormats() };
    const custom = { ...formats[key] }, colors = { ...custom[area] };
    if (color === null) delete colors[part];
    else colors[part] = color.toLowerCase();
    if (colors.fill || colors.text) custom[area] = colors;
    else delete custom[area];
    if (custom.header || custom.body) formats[key] = custom;
    else delete formats[key];
    this.applyColumnFormats(formats);
  }

  resetColumnFormat(): void {
    const key = this.formatTarget().key, area = this.formatArea();
    const formats = { ...this.columnFormats() }, custom = { ...formats[key] };
    delete custom[area];
    if (custom.header || custom.body) formats[key] = custom;
    else delete formats[key];
    this.applyColumnFormats(formats);
  }

  resetMasterFormats(): void {
    if (window.confirm("¿Restaurar todos los colores originales de este master? Los datos y colores individuales de las celdas no se modifican.")) {
      this.applyColumnFormats({});
    }
  }

  bodyColumnText(colors: ColumnColors, cellFill: string | null): string | null {
    const fill = cellFill || colors.fill;
    return colors.text ?? (fill ? contrastText(fill) : null);
  }

  highestSavedSec = input(0);
  naturalOrder = input(true);
  transferOwners = input<{id: string; name: string}[]>([]);
  rowsReplaced = output<Shipment[]>();
  switchMaster = output<string>();
  readonly structureAllowed = computed(() => this.canAppend() && this.naturalOrder() && !this.ordering().key &&
    !Object.keys(this.columnFilters()).length && !!this.layout());
  readonly canDeleteRows = computed(() => this.canAppend() && !!this.layout());
  readonly cutRows = signal<{ ids: string[]; start: number; count: number } | null>(null);
  readonly rowMenuOpen = signal(false);
  readonly dragDestination = signal<Position | null>(null);
  readonly altDrag = signal(false);
  readonly draggingRows = signal(false);
  readonly moveDragActive = signal(false);
  private moveController?: AbortController;
  private atomicMovePending = false;
  private cellCut?: { range: SheetSelection; ids: string[]; values: string[][] };

  readonly owner = computed(() => defaultOwner(this.layout(), this.masterName()));
  opened = output<Shipment>();
  activity = output<Shipment>();
  updated = output<Shipment>();
  created = output<Shipment[]>();
  createOwner = input("");
  readonly canAppend = computed(() => !!this.createOwner() && !this.readOnly() && !this.workbookView() && !this.practice());
  private nextSlot = 0;
  private makeSlots(count: number): NewRow[] {
    return Array.from({ length: count }, () => ({ id: "new-" + this.nextSlot++, pending: true }));
  }
  sorted = output<TableOrder>();
  columnFiltered = output<{ key: string; values: string[] }>();
  columnResized = output<{ key: string; width: number }>();
  drafts = signal<Changes>({});
  saving = signal(false);
  readonly savePaused = signal(false);
  readonly connectionLost = signal(!navigator.onLine);
  readonly retrying = signal(false);
  readonly recoveryUnavailable = signal(false);
  private readonly recoveryReady = signal(false);
  private readonly inFlight = new Set<string>();
  // Only ordinary updates to existing rows permit concurrent editing of other rows.
  private readonly backgroundSaving = signal(false);
  private readonly savingRows = signal<ReadonlySet<string>>(new Set());
  private recoveryFailed = false;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private retryDelay = AUTOSAVE_DELAY;
  private saveTask?: Promise<void>;
  private readonly recoveryKey = computed(() => this.formatScope() && !this.practice() && !this.workbookView()
    ? "masterlogistica.sheet-draft.v1:" + this.formatScope() : "");
  readonly eligibleCount = computed(() => {
    const incomplete = new Set(this.incompleteRows().map(item => item.slot.id));
    return Object.keys(this.pendingDrafts()).filter(id => !incomplete.has(id) && !this.blocked().has(id)).length;
  });
  readonly saveLabel = computed(() => {
    if (this.readOnly()) return "Solo lectura";
    if (this.saving()) return "Guardando…";
    if (this.dirtyCount() && this.connectionLost()) return "Sin conexión · cambios pendientes";
    if (this.dirtyCount() && this.retrying()) return "Reintentando guardado…";
    if (this.dirtyCount() && (this.savePaused() || Object.keys(this.pendingDrafts()).some(id => this.blocked().has(id)))) return "Guardado pendiente de revisión";
    if (this.dirtyCount() && !this.eligibleCount()) return "Filas por completar";
    if (this.dirtyCount()) return this.cellCount() === 1 ? "1 celda sin guardar" : this.cellCount() + " celdas sin guardar";
    if (this.editing()) return "Editando…";
    return "Cambios guardados";
  });
  error = signal("");
  notice = signal("");
  // Rejected local actions are informational; keep save/transport failures inline.
  readonly actionWarning = signal<{ message: string } | null>(null);
  warn(message: string): void {
    this.actionWarning.set({ message });
  }
  dismissWarning(refocus = false): void {
    this.actionWarning.set(null);
    if (refocus) this.focus();
  }
  issues = signal<Record<string, string>>({});
  private readonly blocked = signal<ReadonlySet<string>>(new Set());
  readonly savedRows = computed(() => {
    const rows = this.sourceRows();
    const selected = this.columnFilters();
    const filters = this.allColumns().flatMap(column => {
      const values = selected[column.key];
      return values?.length ? [{ column, values: new Set(values) }] : [];
    });
    // Use saved cell values so editing or undoing a draft cannot move the selected row.
    return filters.length ? rows.filter(row => filters.every(({ column, values }) => values.has(this.filterValue(row, column)))) : rows;
  });
  private readonly minimumSlots = computed(() => this.canAppend() && this.layout()
    ? Math.max(SPARE_ROWS, MASTER_ROW_TARGET - this.savedRows().length) : SPARE_ROWS);
  private readonly slots = linkedSignal<number, NewRow[]>({
    source: this.minimumSlots,
    computation: (minimum, previous) => {
      const old = previous?.value ?? [];
      const drafts = untracked(this.drafts);
      let end = old.length;
      while (end > minimum && !drafts[old[end - 1].id]) end--;
      const rows = old.slice(0, end);
      return rows.length < minimum ? [...rows, ...this.makeSlots(minimum - rows.length)] : rows;
    },
  });
  private readonly slotIndex = computed(() => new Map(this.slots().map((slot, i) => [slot.id, i])));
  private readonly highestSec = computed(() => {
    let highest = Math.max(this.highestSavedSec(), this.sourceRows().length);
    for (const row of this.sourceRows()) {
      if ("values" in row) continue;
      const value = masterValue(row, "master.sec", this.owner()).trim();
      const number = /^\d+$/.test(value) ? Number(value) : 0;
      if (Number.isSafeInteger(number) && number > highest) highest = number;
    }
    return highest;
  });
  private prefilledValue(row: NewRow, key: string): string {
    if (!this.layout()) return "";
    if (key === "master.owner") return this.owner();
    if (key === "master.sec") return String(this.highestSec() + (this.slotIndex().get(row.id) ?? 0) + 1);
    return "";
  }
  // Prefilled cells are a template, so they do not create empty operations.
  private hasCapturedData(patch: RowPatch | undefined): boolean {
    return !!patch && Object.entries(patch).some(([key, value]) =>
      !key.startsWith("master.fx_") && key !== "master.sec" && key !== "master.owner" && !!value);
  }
  readonly pendingDrafts = computed<Changes>(() => Object.fromEntries(Object.entries(this.drafts())
    .filter(([id, patch]) => !id.startsWith("new-") || this.hasCapturedData(patch))));
  private readonly orderedSlots = computed<(SavedRow | null)[]>(() => {
    const rows = this.savedRows();
    if (!this.naturalOrder() || this.ordering().key || Object.keys(this.columnFilters()).length || this.workbookView()) return rows;
    const placed = rows.filter(row => !("values" in row) && !!row.sheet_position)
      .sort((a, b) => (a as Shipment).sheet_position! - (b as Shipment).sheet_position!);
    if (!placed.length) return rows;
    const ordered: (SavedRow | null)[] = [];
    for (const row of placed) {
      const position = Math.min(100000, (row as Shipment).sheet_position!);
      while (ordered.length < position - 1) ordered.push(null);
      ordered.push(row);
    }
    ordered.push(...rows.filter(row => "values" in row || !row.sheet_position));
    return ordered;
  });
  readonly rows = computed<SheetRow[]>(() => {
    if (!this.canAppend()) return this.savedRows();
    const slots = this.slots(), ordered = this.orderedSlots();
    let index = 0;
    const rows: SheetRow[] = [];
    for (const row of ordered) {
      if (row) rows.push(row);
      else if (slots[index]) rows.push(slots[index++]);
    }
    return [...rows, ...slots.slice(index)];
  });
  readonly firstNewIndex = computed(() => this.orderedSlots().length);
  readonly usedLength = computed(() => {
    const drafts = this.pendingDrafts(), rows = this.rows();
    let count = rows.length;
    while (count && this.isNew(rows[count - 1]) && !drafts[rows[count - 1].id]) count--;
    return count;
  });
  readonly currentRow = computed(() => this.rows()[this.active().row]);
  isNew(row: SheetRow | undefined): row is NewRow { return !!row && "pending" in row; }
  private ensureSpace(index: number): boolean {
    if (!this.canAppend() || this.saving()) return index < this.rows().length;
    const count = index - this.savedRows().length + 1;
    if (count > MAX_NEW_ROWS) {
      this.warn("Guarda las filas nuevas antes de agregar más. El límite por captura es de 20,000 filas.");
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
  private readonly gridSource = computed(() => ({rows: this.rows(), columns: this.columns()}));
  readonly active = linkedSignal<{ rows: SheetRow[]; columns: Column[] }, Position>({
    source: this.gridSource,
    computation: ({rows, columns}, previous) => {
      if (!previous) return {row: 0, col: 0};
      const {row, col} = previous.value;
      const id = previous.source.rows[row]?.id;
      const field = previous.source.columns[col]?.key;
      const next = columns.findIndex(item => item.key === field);
      return {
        row: id && rows[row]?.id === id ? row : Math.max(0, rows.findIndex(item => item.id === id)),
        col: next >= 0 ? next : Math.min(col, columns.length - 1),
      };
    },
  });
  readonly anchor = linkedSignal<{ rows: SheetRow[]; columns: Column[] }, Position>({
    source: this.gridSource,
    computation: ({rows, columns}, previous) => {
      if (previous && columns === previous.source.columns && rows.length >= previous.source.rows.length
          && previous.source.rows.every((row, index) => row.id === rows[index].id)) return previous.value;
      return untracked(this.active);
    },
  });
  editing = signal<Position | null>(null);
  editingBar = signal(false);
  readonly formulaMenu = signal<(NonNullable<ReturnType<typeof suggestFunctions>> & {
    left:number; top:number|null; bottom:number|null; width:number; maxHeight:number;
  }) | null>(null);
  readonly formulaChoice = signal(0);
  private formulaEditor(): HTMLInputElement | null {
    return this.element.nativeElement.querySelector<HTMLInputElement>(this.editingBar() ? ".sheet-content" : ".cell-input");
  }
  updateFormulaMenu(editor: HTMLInputElement): void {
    const position = this.editing();
    const caret = editor.selectionStart ?? editor.value.length;
    const suggestions = position && this.ruleByKey().has(this.columns()[position.col]?.key)
      && editor.selectionEnd === caret ? suggestFunctions(editor.value,caret) : null;
    if (!suggestions) { this.formulaMenu.set(null); return; }
    const rect = editor.getBoundingClientRect(), win = editor.ownerDocument.defaultView!;
    const width = Math.min(340, win.innerWidth-16);
    const below = win.innerHeight-rect.bottom-8;
    const above = rect.top-8;
    const useAbove = below < 180 && above > below;
    const maxHeight = Math.min(310, Math.max(80, useAbove ? above : below));
    const left = Math.min(Math.max(8, rect.left), win.innerWidth-width-8);
    const top = useAbove ? null : rect.bottom+4;
    const bottom = useAbove ? win.innerHeight-rect.top+4 : null;
    this.formulaMenu.set({...suggestions,left,top,bottom,width,maxHeight});
    this.formulaChoice.set(0);
  }
  editCellInput(editor:HTMLInputElement): void {
    this.editValue = editor.value;
    this.updateFormulaMenu(editor);
  }
  editFormulaBarInput(editor:HTMLInputElement): void {
    this.editBar(editor.value);
    this.updateFormulaMenu(editor);
  }
  formulaCaret(event:KeyboardEvent): void {
    if (["ArrowLeft","ArrowRight","Home","End"].includes(event.key) && event.target instanceof HTMLInputElement && this.editing())
      this.updateFormulaMenu(event.target);
  }
  @HostListener("window:resize")
  closeFormulaMenu(): void { this.formulaMenu.set(null); }
  chooseFormula(item: FormulaSuggestion): void {
    const menu = this.formulaMenu(), editor = this.formulaEditor();
    if (!menu || !editor || !this.editing()) return;
    const suffix = this.editValue.slice(menu.end);
    const open = /^\s*\(/.exec(suffix);
    const insertion = item.insertName + (open ? "" : "(");
    this.editValue = this.editValue.slice(0,menu.start) + insertion + suffix;
    editor.value = this.editValue;
    const caret = menu.start+insertion.length+(open?.[0].length ?? 0);
    this.closeFormulaMenu();
    editor.focus({preventScroll:true});
    editor.setSelectionRange(caret,caret);
  }
  private formulaMenuKey(event:KeyboardEvent): boolean {
    const menu = this.formulaMenu();
    if (!menu || !this.editing() || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      this.closeFormulaMenu();
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.formulaChoice.update(i=>(i+(event.key === "ArrowDown" ? 1 : -1)+menu.items.length)%menu.items.length);
      this.changeDetector.detectChanges();
      this.element.nativeElement.querySelector("#formula-option-"+this.formulaChoice())?.scrollIntoView({block:"nearest"});
      return true;
    }
    if ((event.key === "Tab" && !event.shiftKey) || (event.key === "Enter" && !!menu.prefix)) {
      event.preventDefault();
      this.chooseFormula(menu.items[this.formulaChoice()]);
      return true;
    }
    return false;
  }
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
  readonly paintTools = [
    { kind: "fill", label: "Color de relleno", reset: "Sin relleno" },
    { kind: "text", label: "Color de letra", reset: "Automático" },
  ] as const;
  readonly lastPaint = signal({ fill: "#fff2b3", text: "#c00000" });
  readonly colorPalette = [
    { label: "Blanco", color: "#ffffff" },
    { label: "Niebla", color: "#f2f2f2" },
    { label: "Plata", color: "#d9d9d9" },
    { label: "Ceniza", color: "#bfbfbf" },
    { label: "Gris", color: "#808080" },
    { label: "Grafito", color: "#595959" },
    { label: "Carbón", color: "#262626" },
    { label: "Negro", color: "#000000" },
    { label: "Amarillo", color: "#fff2b3" },
    { label: "Naranja", color: "#fbdab9" },
    { label: "Rojo", color: "#ffd6d6" },
    { label: "Rosa", color: "#f8d5e7" },
    { label: "Verde", color: "#d3edc2" },
    { label: "Turquesa", color: "#c8efe7" },
    { label: "Azul", color: "#cce5fc" },
    { label: "Morado", color: "#e3d8f7" },
    { label: "Dorado", color: "#ffc000" },
    { label: "Mandarina", color: "#ed7d31" },
    { label: "Escarlata", color: "#ff0000" },
    { label: "Fucsia", color: "#e14993" },
    { label: "Lima", color: "#92d050" },
    { label: "Aguamarina", color: "#00b7a3" },
    { label: "Celeste", color: "#00b0f0" },
    { label: "Violeta", color: "#9966cc" },
    { label: "Ocre", color: "#806000" },
    { label: "Cobre", color: "#a64b00" },
    { label: "Granate", color: "#c00000" },
    { label: "Frambuesa", color: "#99004d" },
    { label: "Bosque", color: "#006100" },
    { label: "Petróleo", color: "#0b3041" },
    { label: "Marino", color: "#1f4e78" },
    { label: "Ciruela", color: "#7030a0" },
  ];
  readonly findOpen = signal(false);
  readonly findText = signal("");
  readonly replaceOpen = signal(false);
  readonly replaceText = signal("");
  readonly replaceCandidates = computed(() => {
    if (!this.replaceOpen() || this.readOnly() || !this.findText().trim()) return [];
    const needle = this.findText().trim();
    const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    return this.found().flatMap(cell => {
      const row = this.rows()[cell.row], column = this.columns()[cell.col];
      if (this.isNew(row) || !this.editable(cell.row, cell.col) ||
          !["origin", "destination", "sender", "consignee", "comments"].includes(column.key)) return [];
      const value = this.value(row, column);
      pattern.lastIndex = 0;
      const replaced = value.replace(pattern, () => this.replaceText());
      return value !== replaced ? [{...cell, value: replaced}] : [];
    });
  });
  replaceMatches(all = false) {
    if (this.saving() || !this.commit()) return;
    const candidates = this.replaceCandidates();
    const active = this.active();
    const cells = all ? candidates : candidates.filter(cell => cell.row === active.row && cell.col === active.col);
    if (!cells.length) { this.warn("Elige una coincidencia en Origen, Destino, Sender, Consignee o Comentarios."); return; }
    if (cells.length > 1000) { this.warn("Aplica un filtro para reemplazar como máximo 1,000 celdas por operación."); return; }
    if (all && !window.confirm(`¿Reemplazar texto en ${cells.length} celdas visibles? Se guardará automáticamente.`)) return;
    if (this.stage(cells)) {
      this.notice.set(`${cells.length} celdas actualizadas. Autoguardado pendiente.`);
      this.foundIndex.set(-1);
      if (!all && this.found().length) this.findNext(1, false);
    }
  }
  readonly foundIndex = linkedSignal<SheetRow[], number>({ source: this.rows, computation: () => -1 });
  private searchKey(text: string) {
    return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  }
  readonly findQuery = computed(() => this.searchKey(this.findText().trim()));
  // Reuse formatted values while the user types. Angular invalidates them on
  // edits, undo, filter and row changes, independently of the query.
  private readonly searchValues = computed(() => {
    if (!this.findOpen()) return [];
    const columns = this.columns();
    const prefilled = columns.flatMap((column, index) => ["master.sec", "master.owner"].includes(column.key) ? [index] : []);
    const drafts = this.drafts();
    return this.rows().map(record => {
      if (!this.isNew(record) || drafts[record.id]) return columns.map(column => this.searchKey(this.display(record, column)));
      const values: string[] = [];
      for (const index of prefilled) values[index] = this.searchKey(this.display(record, columns[index]));
      return values;
    });
  });
  readonly found = computed(() => {
    const query = this.findQuery();
    if (!this.findOpen() || !query) return [];
    const matches: Position[] = [];
    this.searchValues().forEach((values, row) => values.forEach((value, col) => {
      if (value.includes(query)) matches.push({ row, col });
    }));
    return matches;
  });
  isMatch(row: number, col: number) {
    return !!this.findQuery() && this.searchValues()[row]?.[col]?.includes(this.findQuery());
  }
  readonly findSummary = computed(() => {
    if (!this.findQuery()) return "Toda la hoja";
    const count = this.found().length, index = this.foundIndex();
    if (!count) return "Sin coincidencias";
    if (index < 0 || index >= count) return count === 1 ? "1 resultado" : count + " resultados";
    return (index + 1) + " de " + count;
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
    const top = Math.min(this.active().row, this.anchor().row);
    const left = Math.min(this.active().col, this.anchor().col);
    for (let row = top; row < top + rows; row++) for (let col = left; col < left + columns; col++) {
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
  readonly compact = signal(this.compactPreference());
  readonly rowHeight = computed(() => this.compact() ? 30 : 40);
  private compactPreference(): boolean {
    try { return localStorage.getItem("masterlogistica.compact-rows") === "true"; }
    catch { return false; }
  }
  toggleCompact() {
    if (!this.commit()) return;
    const viewport = this.viewport().nativeElement;
    const first = viewport.scrollTop / this.rowHeight();
    this.compact.update(value => !value);
    try { localStorage.setItem("masterlogistica.compact-rows", String(this.compact())); } catch { /* Optional preference. */ }
    this.fillScreen();
    this.changeDetector.detectChanges();
    viewport.scrollTop = first * this.rowHeight();
    this.onScroll();
  }
  private fillScreen() {
    const missing = Math.ceil(this.viewportHeight() / this.rowHeight()) - this.rows().length;
    if (this.canAppend() && missing > 0) this.slots.update(rows => [...rows, ...this.makeSlots(missing)]);
  }
  private readonly firstVisibleRow = computed(() => Math.floor(this.scrollTop() / this.rowHeight()));
  private readonly activeRow = computed(() => this.active().row);
  readonly renderedRows = computed(() => {
    const rows = this.rows();
    const first = this.firstVisibleRow();
    const start = Math.max(0, first - ROW_OVERSCAN);
    const end = Math.min(rows.length, first + Math.ceil(this.viewportHeight() / this.rowHeight()) + ROW_OVERSCAN + 1);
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
    void loadEngine().catch(error => this.error.set(error.message));
    effect(() => {
      const ready = this.recoveryReady();
      const editing = this.editing(), saving = this.saving(), paused = this.savePaused();
      const eligible = this.eligibleCount(), offline = this.connectionLost();
      // Re-arm after every completed cell edit, even when the count is unchanged.
      this.drafts();
      clearTimeout(this.saveTimer);
      if (ready && !this.readOnly() && !editing && !saving && !paused && eligible && !offline) {
        this.saveTimer = setTimeout(() => void this.save(false), this.retryDelay);
      }
    });
    effect(() => {
      this.drafts(); this.blocked(); this.sourceRows(); this.recoveryReady(); this.recoveryKey();
      untracked(() => this.persistRecovery());
    });
    afterNextRender(() => {
      this.restoreRecovery();
      this.recoveryReady.set(true);
      const viewport = this.viewport().nativeElement;
      const measure = () => {
        this.viewportHeight.set(viewport.clientHeight);
        this.viewportWidth.set(viewport.clientWidth);
        // Fill unused screen space on short sheets. On long sheets a scroll
        // to the bottom should still reveal the last saved shipment.
        this.fillScreen();
      };
      measure();
      this.resizeObserver = new ResizeObserver(measure);
      this.resizeObserver.observe(viewport);
      if (this.restoreCursor()) this.restorePosition();
    });
  }
  onScroll(): void {
    if (this.formulaMenu() && !this.editingBar()) this.closeFormulaMenu();
    const viewport = this.viewport().nativeElement;
    const first = this.firstVisibleRow();
    const down = viewport.scrollTop > this.scrollTop();
    this.scrollTop.set(viewport.scrollTop);
    if (this.canAppend() && !this.layout() && down &&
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
    clearTimeout(this.saveTimer);
    this.persistRecovery();
    this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.focusFrame);
    this.stopDrag();
    this.moveController?.abort();
  }
  readonly status = STATUS;
  readonly statusCodes = computed(() => [...new Set([
    ...Object.keys(STATUS), ...this.sourceRows().flatMap(row => "values" in row ? [] : [row.status]).filter(Boolean),
  ])]);
  readonly operations = OPERATIONS;
  readonly operationCodes = Object.keys(OPERATIONS);
  private supplierNames = computed(() => new Map(this.suppliers().map(s => [s.id, s.legal_name])));
  readonly allColumns = computed<Column[]>(() => this.layout()?.fields ?? [
    { key: "reference_raw", label: "Referencia", width: 265, kind: "text", max: 160 },
    { key: "status", label: "Estado", width: 144, kind: "status", max: 100 },
    { key: "business_unit", label: "BU", width: 75, kind: "unit" },
    { key: "operation_code", label: "Tipo de operación", width: 190, kind: "operation", max: 100 },
    { key: "company_code", label: "Empresa", width: 130, kind: "choice", options: [{ value: "MXG", label: "MXG" }, { value: "MXT", label: "MXT" }], max: 32 },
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
  readonly columnView = model<ColumnView>(originalColumns);
  readonly columnQuery = signal("");
  readonly columnList = computed(() => {
    const search = this.searchKey(this.columnQuery().trim());
    return this.allColumns().filter(c => !search ||
      this.searchKey([c.source_column, c.label, FIELD_NAMES[c.key]].join(" ")).includes(search));
  });
  readonly columns = computed(() => {
    const {hidden, pinned} = this.columnView(), fields = this.allColumns();
    if (!hidden.length && !pinned.length) return fields;
    const visible = fields.filter(c => !hidden.includes(c.key));
    return [...visible.filter(c => pinned.includes(c.key)), ...visible.filter(c => !pinned.includes(c.key))];
  });
  private readonly viewportWidth = signal(0);
  readonly pinnedLeft = computed(() => {
    const offsets: number[] = [];
    let left = 44;
    // Leave enough space to edit and scroll to the remaining columns on small screens.
    for (const field of this.columns()) {
      if (!this.columnView().pinned.includes(field.key) ||
          left + this.columnWidth(field) > this.viewportWidth() - 220) break;
      offsets.push(left);
      left += this.columnWidth(field);
    }
    return offsets;
  });
  private changeColumns(next: ColumnView, refocus = false) {
    if (this.saving() || !this.commit()) return;
    this.cellCut = undefined;
    this.cutRows.set(null);
    this.explicitRowAnchor = undefined;
    this.columnView.set(next);
    if (refocus) this.formatPanel()?.nativeElement.hidePopover();
    this.focus(false, !refocus);
  }
  togglePinned(field: Column, refocus = false) {
    const {hidden, pinned} = this.columnView();
    const remove = pinned.includes(field.key);
    if (!remove) {
      const width = this.allColumns().reduce((sum, col) =>
        sum + (col.key === field.key || pinned.includes(col.key) ? this.columnWidth(col) : 0), 44);
      if (width > this.viewportWidth() - 220) {
        this.warn("Falta espacio para fijar esta columna. Reduce su ancho o libera otra columna.");
        return;
      }
    }
    this.changeColumns({hidden: hidden.filter(k => k !== field.key),
      pinned: remove ? pinned.filter(k => k !== field.key) : [...pinned, field.key]}, refocus);
  }
  toggleHidden(field: Column, refocus = false) {
    const {hidden, pinned} = this.columnView();
    const show = hidden.includes(field.key);
    if (!show && this.columns().length === 1) return;
    if (!show && (!this.commit() || Object.values(this.pendingDrafts()).some(patch =>
        field.key in patch || CELL_FILL_PREFIX + field.key in patch || CELL_FONT_PREFIX + field.key in patch))) {
      this.warn("Guarda o revisa los cambios de esta columna antes de ocultarla.");
      return;
    }
    this.changeColumns({hidden: show ? hidden.filter(k => k !== field.key) : [...hidden, field.key],
      pinned: pinned.filter(k => k !== field.key)}, refocus);
  }
  revealColumns(keys: string[]) {
    const {hidden, pinned} = this.columnView();
    if (hidden.some(key => keys.includes(key))) {
      this.cellCut = undefined;
      this.columnView.set({hidden: hidden.filter(k => !keys.includes(k)), pinned});
    }
  }
  resetColumnView() { this.changeColumns(originalColumns); }
  readonly historyAvailable = input(false);
  readonly historyTarget = signal<CellHistoryTarget | null>(null);
  showCellHistory() {
    const row = this.currentRow(), field = this.activeColumn();
    if (!this.historyAvailable() || !row || this.isNew(row) || "values" in row || !this.commit()) return;
    this.toolsOpen.set(false);
    this.historyTarget.set({id: row.id, label: field.label, key: field.key,
      address: this.address(), reference: row.reference_raw ?? "", pending: this.isDirty(row, field),
      format: (value, literal) => this.formatValue(value, field, literal)});
  }
  closeCellHistory() { this.historyTarget.set(null); this.focus(); }

  readonly filterableColumns = computed(() => this.columns().map(column => ({
    column, choices: () => this.filterOptions(column),
  })));
  dirtyCount = computed(() => Object.keys(this.pendingDrafts()).length);
  cellCount = computed(() =>
    Object.values(this.pendingDrafts()).reduce(
      (sum, row) => sum + new Set(Object.keys(row).map(key =>
        this.rules().find(r => formulaKey(r) === key)?.key ?? key.replace(/^cell_(?:fills|font_colors)\./, ""))).size,
      0,
    ),
  );
  address = computed(() => this.letter(this.active().col) + this.rowNumber(this.rows()[this.active().row], this.active().row));
  activeColumn = computed(() => this.columns()[this.active().col]);
  readonly formulaCatalog = input<FormulaCatalog>({});
  private readonly rules = computed(() => {
    const presets = masterRules(this.layout()?.code);
    if (this.workbookView() || !presets.length) return [];
    return this.allColumns().flatMap<FormulaRule>(column => {
      const letter = column.source_column;
      if (!letter || column.key === "reference_raw" || !["text","date"].includes(column.kind)) return [];
      return [presets.find(r => r.key === column.key && r.letter === letter) ??
        {key:column.key, letter, inputs:[], expression:"", help:"Escribir una fórmula"}];
    });
  });
  private readonly byLetter = computed(() => new Map(this.allColumns().map(c => [c.source_column, c])));
  private readonly ruleByKey = computed(() => new Map(this.rules().map(r => [r.key,r])));
  private readonly presets = computed(() => this.rules().filter(r => r.expression));
  readonly activeRule = computed(() => this.ruleByKey().get(this.activeColumn()?.key));

  private savedMode(row: SheetRow, rule: FormulaRule): string | null {
    const mode = this.isNew(row) || "values" in row ? null : row.master_data?.[formulaKey(rule).slice(7)] ?? null;
    return !rule.expression && mode === "auto" ? null : mode;
  }
  private formulaMode(row: SheetRow, rule: FormulaRule): string {
    const draft = this.drafts()[row.id];
    const explicit = draft && formulaKey(rule) in draft ? draft[formulaKey(rule)] : this.savedMode(row, rule);
    if (explicit) return explicit;
    if (!rule.expression) return "manual";
    if (this.isNew(row) || "values" in row || row.excel_formula_columns?.includes(rule.letter)) return "auto";
    const column = this.byLetter().get(rule.letter)!;
    if (rule.letter === "AE" && !this.isExcelValue(row, column)
        && !Object.hasOwn(row.master_data ?? {}, "ocean_bl")) return "auto";
    return this.storedValue(row, column) ? "manual" : "auto";
  }
  private expression(row: SheetRow, column: Column, number: number) {
    const rule = this.ruleByKey().get(column?.key);
    if (!rule || !row) return "";
    const mode = this.formulaMode(row, rule);
    return mode === "manual" ? "" : formulaAt(mode === "auto" ? rule.expression : mode, number);
  }
  readonly activeExpression = computed(() => {
    const {row, col} = this.active();
    return this.expression(this.rows()[row], this.columns()[col], row + 1);
  });
  restoreFormula() {
    const rule = this.activeRule(), cell = this.active();
    if (!rule || !this.editable(cell.row, cell.col) || !this.commit()) return;
    if (rule.expression) {
      this.stage([{...cell, value:formulaAt(rule.expression, cell.row+1)}]);
      this.focus();
    } else {
      this.editBar(this.activeExpression() || "=");
      this.changeDetector.detectChanges();
      const bar = this.element.nativeElement.querySelector<HTMLInputElement>(".sheet-content");
      bar?.focus();
      bar?.setSelectionRange(this.editValue.length,this.editValue.length);
      if (bar) this.updateFormulaMenu(bar);
    }
  }
  private formulaRead(row: SheetRow, pending: RowPatch, letter: string): string {
    const column = this.byLetter().get(letter);
    if (!column || !row) throw Error("La referencia queda fuera del master.");
    const value = Object.hasOwn(pending, column.key) ? pending[column.key] ?? "" : this.value(row, column);
    return column.kind === "supplier" ? this.supplierNames().get(value) ?? value : value;
  }
  readonly formulaWarning = computed(() => {
    const row = this.rows()[this.active().row], rule = this.activeRule();
    if (!row || !rule || this.editing() || this.formulaMode(row,rule) !== "auto") return "";
    return calculate(rule,"auto",c=>this.formulaRead(row,{},c),this.formulaCatalog()).warning ?? "";
  });

  // Only persisted or drafted expressions need a cross-row index. Empty template
  // rows and all the implicit master formulas stay out of the index.
  private readonly customRows = computed(() => {
    const drafts = this.drafts(), result = new Map<number,Map<string,string>>();
    this.rows().forEach((row,index) => {
      const saved = this.isNew(row) || "values" in row ? undefined : row.master_data;
      const patch = drafts[row.id];
      if (!saved && !patch) return;
      const modes = new Map<string,string>();
      for (const key in saved) {
        const mode = saved[key];
        if (key.startsWith("fx_") && mode?.startsWith("=")) modes.set(key.slice(3).toUpperCase(),mode);
      }
      for (const key in patch) {
        if (!key.startsWith("master.fx_")) continue;
        const letter = key.slice(10).toUpperCase(), mode = patch[key];
        if (mode?.startsWith("=")) modes.set(letter,mode);
        else modes.delete(letter);
      }
      if (modes.size) result.set(index,modes);
    });
    return result;
  });

  private applyFormulas(changes: CellChange[], touched: Map<number,RowPatch>) {
    if (!this.rules().length) return "";
    const rows = this.rows(), fields = this.byLetter(), rules = this.ruleByKey();
    const modes = new Map<string,string>(), direct = new Set<string>();
    const updates = new Map<number,RowPatch>();
    const address = (i:number, letter:string) => letter + (i+1);
    const custom = new Map(this.customRows());
    for (const [index,patch] of touched) {
      const row = rows[index], local = new Map(custom.get(index));
      updates.set(index,{...patch});
      for (const [key,raw] of Object.entries(patch)) {
        const rule = rules.get(key);
        if (!rule) continue;
        const previous = this.formulaMode(row,rule);
        if (!raw && !this.value(row,fields.get(rule.letter)!) && previous === "auto") {
          delete updates.get(index)![key];
          continue;
        }
        const mode = raw?.startsWith("=") ? parseFormula(raw,index+1,rule) : "manual";
        const id = address(index,rule.letter);
        direct.add(id);
        modes.set(id,mode);
        if (mode.startsWith("=")) local.set(rule.letter, mode);
        else local.delete(rule.letter);
        if (mode !== previous || (rule.expression && !this.savedMode(row,rule) && mode === "manual")) {
          changes.push({id:row.id,key:formulaKey(rule),original:this.savedMode(row,rule),
            value:mode === "manual" && !rule.expression ? null : mode});
        }
      }
      if (local.size) custom.set(index,local);
      else custom.delete(index);
    }

    const compiled = new Map<string,Compiled>();
    const dependents = new Map<string,Set<string>>();
    const nodes = new Map<string,{index:number; rule:FormulaRule; inputs:string[]}>();
    const fullSheet = this.naturalOrder() && !this.ordering().key && !Object.keys(this.columnFilters()).length;
    const restricted = new Set<string>();
    // @ follows its record. Numeric rows refer to positions in the complete,
    // unsorted sheet, even if the current visible row happens to match.
    const positional = (mode:string) => /[A-Z]+\$?\d+/i.test(mode.replace(/"(?:[^"]|"")*"/g,""));
    const restrict = (mode:string) => {
      const refs = mode.replace(/"(?:[^"]|"")*"/g,"").matchAll(/([A-Z]+)\$?(?:\d+|@)(?:\s*:\s*\$?([A-Z]+)\$?(?:\d+|@))?/gi);
      for (const [,start,end] of refs) {
        const last = columnNumber(end ?? start);
        for (let c=columnNumber(start);c<=last;c++) restricted.add(columnName(c));
      }
    };
    if (Object.keys(this.columnFilters()).length) {
      const visible = new Set(this.savedRows().map(row=>row.id));
      for (const row of this.sourceRows()) {
        if ("values" in row || visible.has(row.id)) continue;
        for (const [key,mode] of Object.entries(row.master_data ?? {})) {
          if (key.startsWith("fx_") && mode?.startsWith("=") && positional(mode))
            restrict(mode);
        }
      }
    }
    let count = 0;
    const link = (index:number,rule:FormulaRule,inputs:string[]) => {
      const id = address(index,rule.letter);
      nodes.set(id,{index,rule,inputs});
      for (const source of inputs) {
        let targets = dependents.get(source);
        if (!targets) dependents.set(source,targets=new Set());
        targets.add(id);
      }
    };
    for (const [index,local] of custom) {
      for (const [letter,mode] of local) {
        const rule = rules.get(fields.get(letter)?.key ?? "");
        if (!rule) continue;
        const id = address(index,letter);
        if (!fullSheet && positional(mode)) {
          if (direct.has(id)) throw Error("Quita el orden y los filtros para usar referencias entre filas.");
          restrict(mode);
          continue;
        }
        const formula = compile(formulaAt(mode,index+1));
        compiled.set(id,formula);
        const inputs: string[] = [];
        for (const {from,to} of formula.areas) {
          if (to.col > 16384 || to.row > 1048576) throw Error("Referencia fuera de la hoja.");
          for (let c=from.col;c<=to.col;c++) {
            const name = columnName(c);
            if (!fields.has(name)) throw Error("La columna " + name + " no existe en este master.");
            if (to.row > rows.length) throw Error("El rango excede las filas del master.");
            for (let r=from.row;r<=to.row;r++) {
              if (++count > 400000) throw Error("Reduce el tamaño de los rangos de cálculo.");
              inputs.push(name+r);
            }
          }
        }
        link(index,rule,inputs);
      }
    }
    const queue: string[] = [];
    const registered = new Set<number>();
    const register = (index:number) => {
      if (registered.has(index)) return;
      registered.add(index);
      for (const rule of this.presets()) {
        const id = address(index,rule.letter);
        if ((modes.get(id) ?? this.formulaMode(rows[index],rule)) === "auto")
          link(index,rule,rule.inputs.map(c=>address(index,c)));
      }
    };
    for (const [index,patch] of touched) {
      register(index);
      for (const key in patch) {
        const letter = this.allColumns().find(c=>c.key === key)?.source_column;
        if (letter) queue.push(address(index,letter));
      }
    }
    const affected = new Set(queue);
    for (const id of queue) {
      if (restricted.has(id.replace(/\d+$/,""))) throw Error("Quita el orden y los filtros para recalcular las fórmulas entre filas.");
      for (const next of dependents.get(id) ?? []) {
        if (affected.has(next)) continue;
        register(nodes.get(next)!.index);
        affected.add(next);
        queue.push(next);
      }
    }

    const done = new Set<string>(), visiting = new Set<string>();
    let warning = "";
    const read = (index:number,letter:string) => this.formulaRead(rows[index],updates.get(index) ?? {},letter);
    const visit = (id:string) => {
      const node = nodes.get(id);
      if (!node || done.has(id) || !affected.has(id)) return;
      if (visiting.has(id)) throw Error("Evita referencias circulares. Revisa " + id + ".");
      if (visiting.size >= 256) throw Error("Hay demasiadas fórmulas encadenadas.");
      visiting.add(id);
      for (const source of node.inputs) visit(source);
      const {index,rule} = node, row = rows[index], column = fields.get(rule.letter)!;
      if (this.blocked().has(row.id) || this.savingRows().has(row.id))
        throw Error("Espera a que se termine de guardar " + id + ".");
      const formula = compiled.get(id);
      const result = formula
        ? {value:evaluate(formula,{row:index+1,col:columnNumber(rule.letter)},
            a=>read(a.row-1,columnName(a.col)),column.kind === "date"),warning:""}
        : calculate(rule,"auto",c=>read(index,c),this.formulaCatalog());
      if (result.warning && !warning) warning = id + " · " + result.warning;
      const original = this.storedValue(row,column) || null;
      const value = this.normalize(result.value,column);
      const patch = updates.get(index) ?? {};
      patch[rule.key] = value;
      updates.set(index,patch);
      changes.push({id:row.id,key:rule.key,original,value});
      if (!formula && !this.savedMode(row,rule) && (original !== value || direct.has(id)))
        changes.push({id:row.id,key:formulaKey(rule),original:null,value:"auto"});
      visiting.delete(id);
      done.add(id);
    };
    for (const id of queue) visit(id);
    return warning;
  }

  activeValue = computed(() => {
    const row = this.rows()[this.active().row];
    return row ? this.display(row, this.activeColumn()) : "";
  });
  readonly rowLinks = computed(() => {
    const row = this.currentRow();
    if (!row || this.workbookView() || !this.layout()) return [];
    const missingFields = this.requiredFields(row);
    return ROW_LINKS.flatMap(([key, label]) => {
      const col = this.columns().findIndex(column => column.key === key);
      if (col < 0) return [];
      const value = this.display(row, this.columns()[col]);
      const missing = missingFields.includes(key);
      const address = this.letter(col) + (this.active().row + 1);
      return [{ key, col, label, value, missing, address }];
    });
  });
  readonly inspector = signal<InspectorMode | null>(null);
  private readonly inspectorPanel = viewChild(SheetInspectorComponent);
  readonly appliedFilters = computed(() => this.allColumns().flatMap(column => {
    const values = this.columnFilters()[column.key];
    if (!values?.length) return [];
    return [{ column, label: values.length > 1 ? values.length + " valores" : values[0] || "(En blanco)" }];
  }));
  private requiredFields(record: SheetRow): string[] {
    const patch = this.pendingDrafts()[record.id];
    if (!this.isNew(record) || !patch) return [];
    return missingFields({ ...newRowDefaults(patch, this.businessUnits()), ...patch })
      .map(([key]) => key === "reference_year" ? "master.year" : key);
  }
  readonly incompleteRows = computed(() => {
    const index = this.slotIndex(), slots = this.slots();
    return Object.keys(this.pendingDrafts()).flatMap(id => {
      const position = index.get(id);
      if (position === undefined) return [];
      const slot = slots[position], missing = this.requiredFields(slot);
      return missing.length ? [{slot, missing, position}] : [];
    }).sort((a, b) => a.position - b.position);
  });
  completeNext() {
    if (!this.commit()) return;
    const first = this.incompleteRows()[0];
    if (first) {
      const missing = first.missing;
      this.revealColumns(missing);
      this.pick(this.rows().indexOf(first.slot), Math.max(0, this.columns().findIndex(c => missing.includes(c.key))));
    }
  }
  private inspectRow(record: SheetRow, row: number, changes: boolean): SheetEntry[] {
    const columns = this.columns();
    const referenceColumn = this.allColumns().find(column => column.key === this.referenceKey());
    const reference = (referenceColumn && this.display(record, referenceColumn))
      || (this.isNew(record) ? "Nueva fila" : "Sin referencia");
    const missing = this.requiredFields(record);
    const patch = this.drafts()[record.id];
    const fields: SheetEntry[] = [];
    for (const [col, column] of columns.entries()) {
      const changed = this.isDirty(record, column);
      if (changes && !changed) continue;
      const letter = this.letter(col);
      const fill = CELL_FILL_PREFIX + column.key;
      const font = CELL_FONT_PREFIX + column.key;
      fields.push({
        id: record.id, row, col, letter, reference, changed, label: column.label,
        hint: FIELD_NAMES[column.key] && FIELD_NAMES[column.key] !== column.label ? FIELD_NAMES[column.key] : "",
        address: row < 0 ? letter : letter + this.rowNumber(record, row),
        missing: missing.includes(column.key),
        value: this.display(record, column),
        before: changed ? this.formatValue(this.storedValue(record, column), column, this.isExcelValue(record, column)) : "",
        color: patch && fill in patch && !this.isNew(record) && !("values" in record)
          ? { before: record.cell_fills?.[column.key] ?? null, after: patch[fill] } : undefined,
        font: patch && font in patch && !this.isNew(record) && !("values" in record)
          ? { before: record.cell_font_colors?.[column.key] ?? null, after: patch[font] } : undefined,
      });
    }
    return fields;
  }
  readonly inspectorEntries = computed(() => {
    if (this.inspector() === "changes") {
      const drafts = this.pendingDrafts();
      const byId = new Map(this.rows().map((row, i) => [row.id, i]));
      const entries = this.sourceRows().filter(row => drafts[row.id])
        .flatMap(row => this.inspectRow(row, byId.get(row.id) ?? -1, true));
      return entries.concat(this.slots().filter(row => drafts[row.id])
        .flatMap(row => this.inspectRow(row, byId.get(row.id) ?? -1, true)));
    }
    const record = this.currentRow();
    return record ? this.inspectRow(record, this.active().row, false) : [];
  });
  toggleInspector(mode: InspectorMode) {
    if (!this.commit()) return;
    this.toolsOpen.set(false);
    if (this.inspector() === mode) return this.closeInspector();
    if (mode === "changes") this.revealColumns(Object.values(this.pendingDrafts())
      .flatMap(patch => Object.keys(patch).map(key => key.replace(/^cell_(?:fills|font_colors)\./, ""))));
    this.inspector.set(mode);
    this.changeDetector.detectChanges();
    this.inspectorPanel()?.focusSearch();
    this.focus(false, true);
  }
  closeInspector() {
    this.inspector.set(null);
    this.focus();
  }
  stepRow(direction: number) {
    const { row, col } = this.active();
    if (!this.rows()[row + direction] || !this.commit()) return;
    this.pick(row + direction, col);
    this.focus(false, true);
  }
  jumpToEntry(entry: SheetEntry) {
    if (this.saving() || !this.commit()) return;
    if (window.matchMedia("(max-width: 800px)").matches) this.inspector.set(null);
    if (entry.row < 0) {
      // The user chose "Quitar filtros e ir". Keep any other compatible filters.
      const record = this.sourceRows().find(row => row.id === entry.id);
      if (!record) return;
      for (const { column } of this.appliedFilters()) {
        if (!this.columnFilters()[column.key]?.includes(this.filterValue(record, column)))
          this.columnFiltered.emit({ key: column.key, values: [] });
      }
      afterNextRender(() => {
        const row = this.rows().findIndex(record => record.id === entry.id);
        if (row >= 0) this.pick(row, entry.col);
      }, { injector: this.injector });
    } else this.pick(entry.row, entry.col);
  }
  revertEntry(entry: SheetEntry) {
    if (this.saving() || this.readOnly() || !this.commit()) return;
    const key = this.columns()[entry.col].key;
    // Removing the draft restores the exact original, including literal Excel values.
    const rule = this.rules().find(r => r.key === key);
    const keys = [key, CELL_FILL_PREFIX + key, CELL_FONT_PREFIX + key];
    if (rule) keys.push(formulaKey(rule));
    this.stageChanges(keys.map(key => ({
      id: entry.id, key, original: null, value: null,
    })));
  }
  activeColor(kind: "fill" | "text") {
    const row = this.rows()[this.active().row];
    return row ? this.cellColor(row, this.activeColumn(), kind) : null;
  }
  get canRedo(): boolean { return this.forward.length > 0; }
  get canUndo(): boolean {
    return this.history.length > 0;
  }
  letter(index: number): string {
    if (this.columns()[index]?.source_column) return this.columns()[index].source_column!;
    index = this.allColumns().indexOf(this.columns()[index]);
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
    if (this.isNew(row) && ["master.sec", "master.owner"].includes(column.key)) return this.prefilledValue(row, column.key);
    if (this.isNew(row) && patch) {
      if (column.key === "business_unit" || column.key === "operation_code" || column.key === "master.io") {
        const defaults = newRowDefaults(patch, this.businessUnits());
        return column.key === "master.io" ? operationDirection(("operation_code" in patch ? patch["operation_code"] : defaults["operation_code"]) ?? "") : defaults[column.key] ?? "";
      }
    }
    return this.storedValue(row, column);
  }
  private storedValue(row: SheetRow, column: Column): string {
    if (this.isNew(row)) return this.prefilledValue(row, column.key);
    if ("values" in row) return row.display_dates?.[column.key] ?? row.values[column.key] ?? "";
    if (column.kind === "supplier" && !this.isExcelValue(row, column)) {
      const name = column.key === "carrier_broker_id" ? row.carrier_broker_name : row.shipping_line_name;
      return String(row[column.key as keyof Shipment] || name || "");
    }
    return masterValue(row, column.key, this.owner());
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
      if (column.key === "operation_code") {
        const code = masterOperationValue(value);
        if (this.layout() && Object.hasOwn(MASTER_TYPES, code)) return MASTER_TYPES[code];
        return OPERATIONS[code] ?? value;
      }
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
    const patch = this.drafts()[row.id];
    return !!patch && (column.key in patch || CELL_FILL_PREFIX + column.key in patch || CELL_FONT_PREFIX + column.key in patch ||
      (this.ruleByKey().has(column.key) && formulaKey(this.ruleByKey().get(column.key)!) in patch));
  }
  cellColor(row: SheetRow, column: Column, kind: "fill" | "text"): string | null {
    if (this.isNew(row) || "values" in row) return null;
    const patch = this.drafts()[row.id];
    const key = (kind === "fill" ? CELL_FILL_PREFIX : CELL_FONT_PREFIX) + column.key;
    const saved = kind === "fill" ? row.cell_fills : row.cell_font_colors;
    return patch && key in patch ? patch[key] : saved?.[column.key] ?? null;
  }
  editable(row: number, col: number): boolean {
    return (
      !this.readOnly() &&
      !this.recoveryFailed &&
      (!this.saving() || (this.backgroundSaving() && !this.isNew(this.rows()[row]) &&
        !this.savingRows().has(this.rows()[row]?.id))) &&
      !!this.rows()[row] &&
      !!this.columns()[col] &&
      !this.blocked().has(this.rows()[row]?.id)
    );
  }
  private positionKey() {
    return this.formatScope() && !this.workbookView() ? "masterlogistica.sheet-position.v1:" + this.formatScope() : "";
  }
  rememberPosition(): void {
    const key = this.positionKey();
    if (!key) return;
    try {
      const {row, col} = this.active(), record = this.rows()[row];
      if (!record || !this.columns()[col]) return;
      const viewport = this.viewport().nativeElement;
      sessionStorage.setItem(key, JSON.stringify({
        id: this.isNew(record) ? null : record.id, row, field: this.columns()[col].key,
        top: viewport.scrollTop, left: viewport.scrollLeft,
      }));
    } catch { /* Position memory is optional. */ }
  }
  private restorePosition(): void {
    const key = this.positionKey();
    if (!key) return;
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return;
      const saved = JSON.parse(raw) as {id: string|null; row: number; field: string; top: number; left: number};
      const rows = this.rows();
      const row = saved.id ? rows.findIndex(item => item.id === saved.id)
        : Number.isInteger(saved.row) && this.isNew(rows[saved.row]) ? saved.row : -1;
      const col = this.columns().findIndex(item => item.key === saved.field);
      if (row < 0 || col < 0) return;
      this.active.set({row, col});
      this.anchor.set({row, col});
      this.changeDetector.detectChanges();
      const viewport = this.viewport().nativeElement;
      viewport.scrollTop = saved.top || 0;
      viewport.scrollLeft = saved.left || 0;
      this.onScroll();
      this.focus(true, true);
    } catch { /* Ignore stale or unavailable preferences. */ }
  }
  focusReference(id: string): boolean {
    this.revealColumns(["reference_raw"]);
    const row = this.rows().findIndex(item => item.id === id);
    const col = this.columns().findIndex(item => item.key === "reference_raw");
    if (row < 0 || col < 0) return false;
    this.pick(row, col);
    return true;
  }
  private focus(immediate = false, preserveFocus = false): void {
    // Coalesce key repeats into one layout pass. Scroll only the sheet, accounting
    // for the sticky headers, row numbers and optional fixed columns.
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
      const fixed = this.pinnedLeft().length;
      const edge = fixed ? host.querySelector<HTMLElement>("thead .column-letters .last-fixed") : rowNumbers;
      const left = Math.max(box.left, edge?.getBoundingClientRect().right ?? box.left) + 2;
      const right = box.left + viewport.clientWidth - 2;
      const top = box.top + headers + 2;
      const bottom = box.top + viewport.clientHeight - 2;
      if (col >= fixed) {
        if (target.width > right - left) viewport.scrollLeft += target.left - left;
        else if (target.left < left) viewport.scrollLeft -= left - target.left;
        else if (target.right > right) viewport.scrollLeft += target.right - right;
      }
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
    if (!this.isActive(row, col)) this.notice.set("");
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
  sortColumn(key: string, direction: SortDirection | ""): void {
    // Clearing only the order restores the stored sheet order; filters remain intact.
    this.sorted.emit(direction ? { key, direction } : { key: "", direction: "asc" });
  }
  sortActiveColumn(): void {
    const key = this.activeColumn().key;
    this.toolsOpen.set(false);
    this.sortColumn(key, nextSortDirection(this.columnOrder(key), "asc", true));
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
  private selectionBounds(): SheetSelection {
    const a = this.anchor(), b = this.active();
    return {top: Math.min(a.row,b.row), bottom: Math.max(a.row,b.row),
      left: Math.min(a.col,b.col), right: Math.max(a.col,b.col)};
  }
  private explicitRowAnchor?: Position;
  private fullRows(range = this.selectionBounds()): boolean {
    // Covering only visible cells must never cut or move hidden data implicitly.
    if (this.columnView().hidden.length && this.explicitRowAnchor !== this.anchor()) return false;
    return range.left === 0 && range.right === this.columns().length - 1;
  }
  showRowMenu(event: MouseEvent, row: number) {
    event.preventDefault();
    event.stopPropagation();
    if (this.saving() || !this.commit()) return;
    if (!this.fullRows() || row < this.selectionBounds().top || row > this.selectionBounds().bottom) this.selectRow(row);
    this.rowMenuOpen.set(true);
    this.showMenuAt(event);
  }
  private showMenuAt(event: MouseEvent | KeyboardEvent) {
    this.toolsOpen.set(false);
    this.changeDetector.detectChanges();
    const menu = this.cellMenu().nativeElement;
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const mouse = event instanceof MouseEvent && (event.clientX || event.clientY);
    const x = mouse ? event.clientX : box.left + 12, y = mouse ? event.clientY : box.bottom;
    menu.showPopover();
    menu.style.left = Math.max(6, Math.min(x, window.innerWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top = Math.max(6, Math.min(y, window.innerHeight - menu.offsetHeight - 6)) + "px";
    menu.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }
  private rowRange(): {row: number; count: number} {
    const b = this.selectionBounds();
    return {row: b.top, count: this.fullRows(b) ? b.bottom-b.top+1 : 1};
  }
  insertRows(below: boolean) {
    const {row, count} = this.rowRange();
    void this.rowAction("insert", below ? row + count : row, count);
  }
  cutSelectedRows() {
    if (!this.structureAllowed() || !this.commit()) return;
    const {row, count} = this.rowRange();
    const list = this.rows().slice(row,row+count);
    if (!list.some(r => !this.isNew(r))) {
      this.notice.set("Selecciona una fila guardada para cortarla."); return;
    }
    this.cellCut=undefined;
    this.cutRows.set({ids:list.map(r=>r.id),start:row,count});
    this.notice.set("Fila cortada. Selecciona el destino y usa Pegar fila o Ctrl+V.");
    this.focus();
  }
  pasteRows() {
    const cut = this.cutRows();
    if (!cut) return;
    if (this.rows().slice(cut.start,cut.start+cut.count).some((r,i)=>r.id!==cut.ids[i])) {
      this.cutRows.set(null); this.warn("La selección cambió. Vuelve a cortar las filas."); return;
    }
    void this.rowAction("move",cut.start,cut.count,this.selectionBounds().top);
  }
  clearSelectedRows() {
    if (this.readOnly() || !this.commit()) return;
    const {row,count}=this.rowRange();
    if (!window.confirm("¿Limpiar el contenido de las filas seleccionadas? Los registros seguirán existiendo. Los cambios se guardarán automáticamente.")) return;
    // Reference and SEC may be cleared using ordinary cell editing, but wiping a
    // whole row must not silently erase the identity of an existing operation.
    const cells = Array.from({length:count},(_,i)=>this.columns().flatMap((c,col)=>
      ["reference_raw","master.sec","master.owner","company_code","business_unit","operation_code"].includes(c.key) ? [] : [{row:row+i,col,value:""}])).flat();
    if (this.stage(cells)) this.notice.set("Contenido operativo limpiado. La identificación se conserva hasta que la edites expresamente.");
    this.focus();
  }
  deleteSelectedRows() {
    this.toolsOpen.set(false);
    if (!this.canDeleteRows() || this.saving() || !this.commit()) return;
    const {row,count} = this.rowRange();
    if (count > 1000) { this.warn("Selecciona hasta 1,000 filas por acción."); return; }
    const records = this.rows().slice(row,row+count);
    const saved = records.filter(r=>!this.isNew(r));
    if (!saved.length && !records.some(r=>this.pendingDrafts()[r.id]) &&
        (row >= this.orderedSlots().length || !this.structureAllowed())) {
      this.notice.set("La fila está disponible para capturar. No hay una operación guardada que eliminar.");
      this.focus();
      return;
    }
    const label = count === 1 ? "la fila " + this.rowNumber(records[0], row) : count + " filas seleccionadas";
    const reference = count === 1 && records[0] && !this.isNew(records[0]) && !("values" in records[0])
      ? records[0].reference_raw : "";
    if (window.confirm(`¿Eliminar ${label}${reference ? " · " + reference : ""}? Se eliminará toda la fila, incluidas las columnas ocultas. Las operaciones vinculadas a facturas, provisiones u otras referencias están protegidas. Si utilizas fórmulas personalizadas que apuntan a otras filas, revisa sus referencias después de eliminar.`))
      void this.rowAction("delete",row,count);
    else this.focus();
  }
  restoreSelectedRows() {
    const {row,count}=this.rowRange();
    void this.rowAction("restore",row,count);
  }
  private async rowAction(action: RowAction, row: number, count: number, target?: number, targetOwner?: string) {
    const byId = action === "delete" && !this.structureAllowed() && this.canDeleteRows();
    if ((!this.structureAllowed() && !byId) || this.saving() || !this.commit()) {
      this.warn("Quita los filtros y el orden de columnas para modificar la estructura del master."); return;
    }
    if (this.dirtyCount()) {
      await this.save();
      if (this.dirtyCount()) { this.warn("Resuelve los cambios pendientes antes de modificar las filas."); return; }
      this.warn("Cambios guardados. Vuelve a seleccionar las filas para confirmar la acción.");
      return;
    }
    if (count > 1000) { this.warn("Selecciona hasta 1,000 filas por acción."); return; }
    const all = this.orderedSlots();
    const records = this.rows().slice(row,row+count);
    const versions = Object.fromEntries(records.filter((r): r is Shipment=> !this.isNew(r) && !("values" in r))
      .map(r=>[r.id,r.row_version]));
    if (row >= all.length) {
      if (action === "insert") { this.pick(Math.min(row,this.rows().length-1),0); this.notice.set("Fila de captura disponible."); return; }
      if (action === "delete" || action === "restore") {
        const ids = new Set(records.map(r=>r.id));
        this.drafts.update(d=>Object.fromEntries(Object.entries(d).filter(([id])=>!ids.has(id))));
        this.notice.set("Fila vacía disponible."); return;
      }
    }
    if (action==="transfer" && !window.confirm("¿Mover las operaciones a otro master? Conservarán su referencia e historial y recibirán el SEC del destino.")) return;
    this.saving.set(true); this.error.set(""); this.dismissWarning(); this.notice.set("");
    let transfer = false;
    try {
      const rows=await this.api.request<Shipment[]>(`/masters/${this.createOwner()}/row-actions`,"POST", {
        action, row, count, target, target_owner_id:targetOwner,
        snapshot: byId ? [] : all.map(r=>r?.id ?? null), versions,
        ...(byId ? {selected_ids: Object.keys(versions)} : {}),
      });
      this.cutRows.set(null);
      this.history=[]; this.forward=[];
      this.drafts.set({});
      if (byId) {
        // Keep the current search and sorting. The API returns the whole master,
        // but only records already in the current view belong in the rendered list.
        const updated = new Map(rows.map(r=>[r.id,r]));
        this.rowsReplaced.emit(this.sourceRows().flatMap(r=>updated.has(r.id) ? [updated.get(r.id)!] : []));
      } else this.rowsReplaced.emit(rows);
      transfer=action==="transfer" && !!targetOwner;
      this.notice.set(action==="restore"?"SEC y Owner recuperados si estaban vacíos.":action==="delete"?"Fila(s) eliminada(s) del master. El historial se conserva.":action==="insert"?"Fila disponible para capturar.":"Filas movidas.");
      afterNextRender(()=>{
        const position=action==="move" && target!==undefined? (target>row ? Math.min(target,all.length)-count:target):row;
        if (!transfer && this.rows().length) this.pick(Math.min(Math.max(0,position),this.rows().length-1),0);
      },{injector:this.injector});
    } catch (error) {this.error.set(error instanceof Error?error.message:"No se pudo modificar la hoja.");}
    finally { this.saving.set(false); }
    if (transfer) this.switchMaster.emit(targetOwner!);
  }
  readonly moveHandle = computed(() => {
    if (this.readOnly() || this.saving() || this.editing() || this.workbookView()) return null;
    const bounds=this.selectionBounds();
    return {row:bounds.top,col:bounds.left};
  });
  private rangeValues(range: SheetSelection): string[][] {
    return Array.from({length:range.bottom-range.top+1},(_,r)=>
      Array.from({length:range.right-range.left+1},(_,c)=>this.value(this.rows()[range.top+r],this.columns()[range.left+c])));
  }
  private canMoveCells(range: SheetSelection): boolean {
    return !this.fullRows(range) && this.columns().slice(range.left,range.right+1).every(c=>
      !["reference_raw","master.sec","master.owner","company_code","business_unit","operation_code"].includes(c.key));
  }
  private moveCells(range: SheetSelection, target: Position) {
    if (!this.canMoveCells(range)) {this.warn("Mueve las filas completas para conservar su identificación. Las celdas SEC, Owner, Reference, empresa, BU y TYPE no se trasladan por separado."); return;}
    const {top,bottom,left,right}=range, h=bottom-top+1,w=right-left+1;
    if (h*w>20000) {this.warn("Selecciona un máximo de 20,000 celdas para mover.");return;}
    if (target.row>=top && target.row<=bottom && target.col>=left && target.col<=right) return;
    const cells: {row:number;col:number;value:string}[]=[];
    const values=this.rangeValues(range);
    let dest={...target};
    if (target.col===left) {
      if (target.row<top) {
        for(let r=target.row;r<top;r++)for(let c=left;c<=right;c++)cells.push({row:r+h,col:c,value:this.value(this.rows()[r],this.columns()[c])});
      } else {
        if(target.row>this.rows().length-1)return;
        for(let r=bottom+1;r<target.row;r++)for(let c=left;c<=right;c++)cells.push({row:r-h,col:c,value:this.value(this.rows()[r],this.columns()[c])});
        dest.row=target.row-h;
      }
    } else if (target.row===top) {
      if(target.col<left) {
        for(let c=target.col;c<left;c++)for(let r=top;r<=bottom;r++)cells.push({row:r,col:c+w,value:this.value(this.rows()[r],this.columns()[c])});
      } else {
        for(let c=right+1;c<target.col;c++)for(let r=top;r<=bottom;r++)cells.push({row:r,col:c-w,value:this.value(this.rows()[r],this.columns()[c])});
        dest.col=target.col-w;
      }
    } else {
      if(target.row+h>this.rows().length || target.col+w>this.columns().length){this.warn("El rango no cabe en el destino.");return;}
      for(let r=target.row;r<target.row+h;r++)for(let c=target.col;c<target.col+w;c++)
        if(!(r>=top&&r<=bottom&&c>=left&&c<=right)&&this.value(this.rows()[r],this.columns()[c])){
          this.warn("El destino tiene datos. Suelta en la misma fila o columna para insertarlos sin sobrescribir.");return;
        }
      for(let r=top;r<=bottom;r++)for(let c=left;c<=right;c++)
        if(!(r>=target.row&&r<target.row+h&&c>=target.col&&c<target.col+w))cells.push({row:r,col:c,value:""});
    }
    for(let r=0;r<h;r++)for(let c=0;c<w;c++)cells.push({row:dest.row+r,col:dest.col+c,value:values[r][c]});
    if(cells.some(cell=>!this.canMoveCells({top:cell.row,bottom:cell.row,left:cell.col,right:cell.col}))){
      this.warn("El destino cruza columnas de identificación protegidas.");return;
    }
    if(cells.length>20000){this.warn("El desplazamiento supera 20,000 celdas.");return;}
    const touched=new Set(cells.map(cell=>this.rows()[cell.row].id));
    const saved=cells.some(cell=>!this.isNew(this.rows()[cell.row]));
    const pending=cells.some(cell=>this.isNew(this.rows()[cell.row]));
    if(saved && (pending || Object.keys(this.pendingDrafts()).some(id=>id.startsWith("new-")))){
      this.warn("Para mover datos guardados, usa un destino guardado y guarda primero las filas nuevas. Para trasladar una operación a una fila vacía, mueve la fila completa.");return;
    }
    if(saved && touched.size>1000){this.warn("Mueve un máximo de 1,000 filas por rango.");return;}
    if(this.stage(cells)){
      this.atomicMovePending ||= saved;
      this.anchor.set(dest);this.active.set({row:dest.row+h-1,col:dest.col+w-1});
      this.notice.set("Celdas cortadas e insertadas. Se guardará automáticamente.");
      this.focus();
    }
  }
  startMove(event: PointerEvent) {
    if(event.button!==0||this.readOnly()||!this.commit())return;
    event.preventDefault();event.stopPropagation();this.stopDrag();
    this.moveController?.abort();
    const start=this.selectionBounds(), whole=this.fullRows(start);
    const controller=new AbortController();this.moveController=controller;
    this.draggingRows.set(whole);this.moveDragActive.set(true);this.altDrag.set(event.altKey&&whole);
    const finish=()=>{controller.abort();this.moveDragActive.set(false);this.altDrag.set(false);this.dragDestination.set(null);this.draggingRows.set(false);this.ignoreDragClick=true;};
    const track=(e:PointerEvent)=>{
      if(e.pointerId!==event.pointerId)return;
      this.altDrag.set(e.altKey&&whole&&this.transferOwners().length>0);
      this.changeDetector.detectChanges();
      const viewport=this.viewport().nativeElement;
      const box=viewport.getBoundingClientRect();
      if(e.clientY>box.bottom-30&&e.clientY<box.bottom+12)viewport.scrollTop+=24;
      if(e.clientY<box.top+75&&e.clientY>box.top)viewport.scrollTop-=24;
      if(e.clientX>box.right-24&&e.clientX<box.right+12)viewport.scrollLeft+=24;
      if(e.clientX<box.left+56&&e.clientX>box.left)viewport.scrollLeft-=24;
      const el=document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>("[data-row][data-col], [data-row-target]");
      if(el){
        const row=Number(el.dataset["row"]??el.dataset["rowTarget"]),col=Number(el.dataset["col"]??0);
        this.dragDestination.set({row,col});
      }else this.dragDestination.set(null);
    };
    const opts={signal:controller.signal};
    window.addEventListener("pointermove",track,opts);
    window.addEventListener("pointerup",e=>{
      if(e.pointerId!==event.pointerId)return;
      track(e);
      const owner=this.altDrag()?document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>("[data-transfer-owner]")?.dataset["transferOwner"]:undefined;
      const dest=this.dragDestination();finish();
      if(owner&&whole)void this.rowAction("transfer",start.top,start.bottom-start.top+1,undefined,owner);
      else if(dest){
        if(whole)void this.rowAction("move",start.top,start.bottom-start.top+1,dest.row);
        else this.moveCells(start,dest);
      }
    },opts);
    window.addEventListener("pointercancel",finish,opts);
    window.addEventListener("blur",finish,opts);
    window.addEventListener("keydown",e=>{if(e.key==="Escape")finish();else if(e.key==="Alt"&&whole){e.preventDefault();this.altDrag.set(this.transferOwners().length>0);}},opts);
    window.addEventListener("keyup",e=>{if(e.key==="Alt")this.altDrag.set(false);},opts);
  }
  isMoveTarget(row:number,col:number):boolean {
    const dest=this.dragDestination();
    return !!dest&&dest.row===row&&(this.draggingRows()||dest.col===col);
  }

  readonly fillHandle = computed(() => {
    const a = this.anchor(), b = this.active();
    if (this.editing() || this.readOnly() || this.saving() || a.col !== b.col ||
        !this.editable(b.row, b.col) || ["sequence"].includes(this.columns()[b.col].kind) || this.columns()[b.col].key === "reference_raw") return null;
    return {row: Math.max(a.row, b.row), col: a.col};
  });
  private extendSeries(first: Position, last: number, end: number): void {
    if (end <= last || this.readOnly() || this.saving()) return;
    const col = first.col, column = this.columns()[col];
    const source = this.rows().slice(first.row, last + 1).map(row => this.value(row, column));
    const formulas = this.rows().slice(first.row, last + 1).map(row => this.expression(row, column, 1));
    if (!source.some(Boolean) && !formulas.some(Boolean)) {
      this.notice.set("Selecciona una celda con datos para rellenar.");
      return;
    }
    const numeric = source.length === 2 && source.every(v => /^-?(0|[1-9]\d*)$/.test(v) && Number.isSafeInteger(Number(v)));
    const step = numeric ? BigInt(source[1]) - BigInt(source[0]) : 0n;
    const cells = Array.from({length: end - last}, (_, i) => ({
      row: last + i + 1, col,
      value: this.copyFormula({row:first.row+i%source.length,col},{row:last+i+1,col}) ||
        (numeric ? String(BigInt(source[1]) + BigInt(i + 1) * step) : source[i % source.length]),
    }));
    if (this.stage(cells)) this.notice.set(numeric ? "Serie extendida." : "Relleno aplicado.");
  }
  private pointFormula(event: PointerEvent, row: number, col: number): boolean {
    const editing = this.editing();
    if (!editing || event.button !== 0 || !this.activeRule() || !this.editValue.startsWith("=") ||
        (editing.row === row && editing.col === col) || (event.target instanceof Element && event.target.closest("input,button,select"))) return false;
    const editor = this.element.nativeElement.querySelector<HTMLInputElement>(this.editingBar() ? ".sheet-content" : ".cell-input");
    if (!editor) return false;
    const start = editor.selectionStart ?? this.editValue.length, end = editor.selectionEnd ?? start;
    const prefix = this.editValue.slice(0,start), suffix = this.editValue.slice(end);
    if (start === end && !/[=+*/^&,;:(<>-]\s*$/.test(prefix)) return false;
    event.preventDefault();
    this.ignoreDragClick = true;
    const insert = (r:number,c:number) => {
      const first = this.letter(Math.min(col,c)) + (Math.min(row,r)+1);
      const last = this.letter(Math.max(col,c)) + (Math.max(row,r)+1);
      const text = first === last ? first : first + ":" + last;
      editor.value = this.editValue = prefix+text+suffix;
      const cursor = start+text.length;
      editor.setSelectionRange(cursor,cursor);
    };
    this.closeFormulaMenu();
    insert(row,col);
    const drag = new AbortController();
    const stop = () => drag.abort();
    window.addEventListener("pointermove", e => {
      if (e.pointerId !== event.pointerId || this.editing() !== editing) return stop();
      const target = document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>("td[data-col][data-row]");
      if (target && this.element.nativeElement.contains(target))
        insert(Number(target.dataset["row"]),Number(target.dataset["col"]));
    }, {signal:drag.signal});
    for (const type of ["pointerup","pointercancel","blur"]) window.addEventListener(type,stop,{signal:drag.signal});
    return true;
  }

  private copyFormula(from:Position, to:Position) {
    const source = this.columns()[from.col], target = this.columns()[to.col];
    if (!this.ruleByKey().has(target.key)) return "";
    const expr = this.expression(this.rows()[from.row],source,from.row+1);
    if (!expr) return "";
    if (source.key !== target.key && this.ruleByKey().get(source.key)?.expression &&
        this.formulaMode(this.rows()[from.row],this.ruleByKey().get(source.key)!) === "auto") return "";
    try {
      return translate(expr,to.row-from.row,columnNumber(this.letter(to.col))-columnNumber(this.letter(from.col)));
    } catch { return "=#REF!"; }
  }
  startRange(event: PointerEvent, row: number, col: number): void {
    this.stopDrag();
    this.ignoreDragClick = false;
    if (this.pointFormula(event,row,col)) return;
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
      this.notice.set(this.readOnly() ? this.readOnlyReason() : this.saving()
        ? "Esta fila se está guardando. Puedes continuar en otras filas disponibles."
        : "Esta fila está bloqueada. Revisa el aviso y recárgala antes de editar.");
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
      : initial ?? (this.expression(this.rows()[row],column,row+1) || this.display(this.rows()[row], column));
    this.editing.set({ row, col });
    // Render and focus before returning the first key event. Deferring focus
    // loses subsequent characters when typing quickly into a selected cell.
    this.changeDetector.detectChanges();
    this.focus(true, true);
    const control = this.element.nativeElement.querySelector<HTMLInputElement>(".cell-input");
    control?.focus({ preventScroll: true });
    if (initial === undefined && control?.type === "text") control.select();
    else if (control?.type === "text") control.setSelectionRange(control.value.length, control.value.length);
    if (control?.type === "text") this.updateFormulaMenu(control);
  }
  columnOptions(column: Column): { value: string; label: string }[] {
    return masterOptions(column, this.businessUnits(), !!this.layout());
  }
  currentOption(column: Column): string | null {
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
    if (this.readOnly()) return false;
    try {
      // Validate the complete paste before staging any cell, so invalid ranges never apply partially.
      const touched = new Map<number, RowPatch>();
      const prepared: CellChange[] = [];
      for (const cell of cells) {
        const row = this.rows()[cell.row], column = this.columns()[cell.col];
        if (!row || !column)
          throw new Error(
            "El pegado excede las filas o columnas de esta hoja.",
          );
        if (!this.editable(cell.row, cell.col))
          throw new Error(
            this.saving() ? "Esta fila se está guardando. Espera la confirmación para editarla." : `${column.label}: celda de solo lectura.`,
          );
        if (column.kind === "sequence" && cell.value.trim()) {
          // A paste may include the already assigned SEC; it requires no update.
          if (cell.value.trim() === this.value(row, column).trim()) continue;
          throw new Error("No se permite asignar un SEC manualmente. Pulsa Esc para salir de la edición. Para eliminar la fila, selecciona su número a la izquierda y usa Ctrl+-.");
        }
        const formula = cell.value.trim().startsWith("=") && this.ruleByKey().has(column.key);
        const value = formula ? cell.value.trim() : this.isNew(row) && !cell.value.trim() ? null : this.normalize(cell.value, column);
        const patch = touched.get(cell.row) ?? {};
        patch[column.key] = value;
        touched.set(cell.row, patch);
        if (!formula && cell.value.trim().startsWith("=") && this.rules().length)
          throw Error("Esta columna requiere una referencia o un valor de catálogo.");
        if (!formula) prepared.push({
          id: row.id, key: column.key, original: this.storedValue(row, column) || null, value,
          keepBlank: this.isNew(row) && OPTIONAL_MASTER_FIELDS.has(column.key),
        });
      }
      const warning = this.applyFormulas(prepared, touched);
      this.stageChanges(prepared);
      if (warning) this.warn(warning);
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
    // Each history entry shares untouched patches. Copy a row once, even on large pastes.
    let next: Changes | undefined;
    for (const { id, key, original, value, keepBlank } of cells) {
      const patch = (next ?? current)[id];
      const same = original === value && !(keepBlank && value === null);
      if (same ? !patch || !(key in patch) : patch?.[key] === value) continue;
      next ??= { ...current };
      if (!patch || patch === current[id]) next[id] = { ...patch };
      if (same) {
        delete next[id][key];
        if (!Object.keys(next[id]).length) delete next[id];
      } else next[id][key] = value;
    }
    if (next) {
      this.history.push(current);
      this.forward = [];
      if (this.history.length > 100) this.history.shift();
      this.drafts.set(next);
      this.savePaused.set(false);
      this.persistRecovery();
    }
    this.error.set(""); this.dismissWarning();
    this.notice.set("");
  }
  paintCells(kind: "fill" | "text", color: string | null, palette?: HTMLElement): void {
    if (color !== null && !isColor(color)) return;
    if (this.readOnly() || this.saving() || !this.rows().length || !this.commit()) return;
    palette?.hidePopover();
    const rows = this.rows(), columns = this.columns(), cells = this.range();
    if (cells.some(({ row }) => this.isNew(rows[row]))) {
      this.warn("Espera a que se guarden las filas nuevas antes de aplicarles un color.");
      return;
    }
    if (cells.some(({ row }) => this.blocked().has(rows[row].id))) {
      this.warn("Recarga las filas con errores antes de cambiar su color.");
      return;
    }
    if (color) this.lastPaint.update(previous => ({ ...previous, [kind]: color }));
    const prefix = kind === "fill" ? CELL_FILL_PREFIX : CELL_FONT_PREFIX;
    this.stageChanges(cells.map(({ row, col }) => {
      const record = rows[row], column = columns[col].key;
      return {
        id: record.id, key: prefix + column,
        original: this.isNew(record) || "values" in record ? null :
          (kind === "fill" ? record.cell_fills : record.cell_font_colors)?.[column] ?? null,
        value: color,
      };
    }));
    this.focus();
  }
  commit(): boolean {
    this.closeFormulaMenu();
    const cell = this.editing();
    if (!cell) return true;
    const record = this.rows()[cell.row], column = this.columns()[cell.col];
    if (this.editValue.startsWith("=") && this.ruleByKey().has(column.key)) {
      if (this.editValue === this.expression(record,column,cell.row+1)) {
        this.editing.set(null);
        return true;
      }
    } else if (
        this.editValue === this.value(record, column) ||
        (column.kind === "operation" && this.editValue === masterOperationValue(this.value(record, column))) ||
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
    if (event.isComposing || this.formulaMenuKey(event)) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void this.save();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.editing.set(null);
      this.error.set(""); this.dismissWarning();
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
    const prefilled = this.layout() && ["master.sec", "master.owner"].includes(columns[col].key);
    const edge = step < 0 ? 0 : vertical ? Math.max(row, (prefilled ? rows.length : this.usedLength()) - 1) : columns.length - 1;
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
  private readonly cellMenu = viewChild.required<ElementRef<HTMLElement>>("cellMenu");
  readonly canCopyAbove = computed(() => {
    const { row, col } = this.active();
    const column = this.columns()[col];
    return row > 0 && this.editable(row, col) && column.kind !== "sequence" && column.key !== "reference_raw"
      && !!this.value(this.rows()[row - 1], column);
  });
  copyAbove() {
    if (this.canCopyAbove()) {
      const { row, col } = this.active();
      if (this.stage([{ row, col, value: this.copyFormula({row:row-1,col},{row,col}) || this.value(this.rows()[row - 1], this.columns()[col]) }]))
        this.notice.set("Valor copiado de la fila anterior.");
    } else this.notice.set("Elige una celda con un dato arriba, distinta de Referencia y SEC.");
    this.focus();
  }
  hasChoices(column: Column) {
    return column.kind === "unit" || column.kind === "choice" || column.kind === "operation";
  }
  showChoices(row: number, col: number) {
    this.begin(row, col);
    const select = this.element.nativeElement.querySelector<HTMLSelectElement>("select.cell-input");
    try { select?.showPicker?.(); } catch { select?.focus(); }
  }
  readonly savedFilterValue = computed(() => {
    const record = this.currentRow();
    if (!record || this.isNew(record)) return null;
    return this.filterValue(record, this.activeColumn());
  });
  showCellMenu(event: MouseEvent | KeyboardEvent, row: number, col: number) {
    if (event.target instanceof Element && event.target.closest("input,select,button")) return;
    event.preventDefault();
    if (this.saving() || !this.commit()) return;
    const bounds = this.selectionBounds();
    const rowSelection = this.fullRows() && row >= bounds.top && row <= bounds.bottom;
    this.rowMenuOpen.set(rowSelection);
    if (!rowSelection) this.pick(row,col);
    this.showMenuAt(event);
  }
  menuKey(event: KeyboardEvent) {
    const menu = this.cellMenu().nativeElement;
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      menu.hidePopover();
      this.focus();
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const actions = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const index = actions.indexOf(event.target as HTMLButtonElement);
      actions[(index + actions.length + (event.key === "ArrowUp" ? -1 : 1)) % actions.length]?.focus();
    }
  }
  @HostListener("document:pointerdown", ["$event"])
  dismissTools(event: PointerEvent) {
    if (this.toolsOpen() && event.target instanceof Element && !event.target.closest(".sheet-tools"))
      this.toolsOpen.set(false);
  }
  key(event: KeyboardEvent): void {
    if (!this.rows().length || this.editing() || event.isComposing) return;
    if (event.target instanceof HTMLButtonElement && !event.target.closest("td")) return;
    const command = event.ctrlKey || event.metaKey;
    const { row, col } = this.active();
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      this.showCellMenu(event, row, col);
      return;
    }
    if (event.altKey && event.key.toLowerCase() === "g") {
      event.preventDefault();
      this.toggleInspector("row");
      return;
    }
    if (event.key === "Escape" && this.inspector()) {
      event.preventDefault();
      this.closeInspector();
      return;
    }
    if (event.altKey && event.key === "ArrowDown" && this.hasChoices(this.activeColumn()) && this.editable(row, col)) {
      event.preventDefault();
      this.showChoices(row, col);
      return;
    }
    if (command && event.key === "'" && !this.readOnly()) {
      event.preventDefault();
      this.copyAbove();
      return;
    }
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
    if (command && key === "-" && this.canDeleteRows()) {
      event.preventDefault();
      this.deleteSelectedRows();
      return;
    }
    if (command && key === "x" && !this.readOnly()) {
      event.preventDefault();
      if (this.fullRows()) this.cutSelectedRows();
      else {
        const range=this.selectionBounds();
        if(!this.canMoveCells(range)){this.warn("Corta una fila completa para mover su identificación.");return;}
        this.cellCut={range,ids:this.rows().slice(range.top,range.bottom+1).map(r=>r.id),values:this.rangeValues(range)};
        this.cutRows.set(null);this.notice.set("Celdas cortadas. Selecciona el destino y pulsa Ctrl+V.");
      }
      return;
    }
    if(command&&key==="v"&&(this.cutRows()||this.cellCut)){
      event.preventDefault();
      if(this.cutRows())this.pasteRows();
      else if(this.cellCut){
        const cut=this.cellCut;this.cellCut=undefined;
        if(this.rows().slice(cut.range.top,cut.range.bottom+1).some((r,i)=>r.id!==cut.ids[i])||
          JSON.stringify(cut.values)!==JSON.stringify(this.rangeValues(cut.range)))this.warn("El rango cambió. Vuelve a cortarlo.");
        else this.moveCells(cut.range,this.active());
      }
      return;
    }
    if(event.key==="Escape"&&(this.cutRows()||this.cellCut)){event.preventDefault();this.cutRows.set(null);this.cellCut=undefined;this.notice.set("");return;}
    if (command && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (command && (key === "f" || key === "h")) {
      event.preventDefault();
      this.openFind(key === "h");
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
      const step = Math.max(1, Math.floor((viewport.clientHeight - headerHeight) / this.rowHeight()) - 1);
      const remaining = this.usedLength() - 1 - this.active().row;
      this.move(event.key === "PageUp" ? -step : remaining > 0 ? Math.min(remaining, step) : step, 0, event.shiftKey);
      return;
    }
    const step = ARROW_STEPS.get(event.key);
    if (step && !event.altKey) {
      event.preventDefault();
      this.navigateArrow(event, step);
      // Keep rapid key presses on the selected cell. If the destination is
      // virtualized, focus() will reveal it after Angular renders the row.
      const next = this.active();
      this.viewport().nativeElement.querySelector<HTMLElement>(
        `td[data-row="${next.row}"][data-col="${next.col}"]`,
      )?.focus({ preventScroll: true });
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
      if (this.readOnly()) return;
      const { rows, columns } = this.selectionSize();
      if (rows * columns >= 50 && !window.confirm(`¿Vaciar ${rows * columns} celdas? El cambio se guardará automáticamente.`)) return;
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
  selectRow(row: number, extend = false) {
    const prior = extend && this.fullRows() ? this.anchor().row : row;
    const anchor = {row:prior, col: this.columns().length - 1};
    this.selectBlock({row, col: 0}, anchor);
    this.explicitRowAnchor = anchor;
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
      return [{...cell, value: this.copyFormula(source,cell) || this.value(this.rows()[source.row], this.columns()[source.col])}];
    });
    if (cells.length && this.stage(cells)) {
      this.notice.set("Relleno aplicado al rango. Guarda los cambios para confirmarlo.");
    } else if (!cells.length) {
      this.notice.set("Para rellenar, selecciona columnas distintas de Referencia y SEC.");
    }
    this.focus();
  }
  openFind(replace = false) {
    if (!this.commit()) return;
    this.replaceOpen.set(replace && !this.readOnly());
    this.toolsOpen.set(false);
    this.findOpen.set(true);
    if (this.findQuery() && this.foundIndex() < 0) this.findNext(1);
    this.changeDetector.detectChanges();
    const input = this.element.nativeElement.querySelector<HTMLInputElement>(".sheet-find input");
    input?.focus({preventScroll: true});
    input?.select();
  }
  closeFind() {
    this.findOpen.set(false);
    this.replaceOpen.set(false);
    this.searchValues(); // Release cached display strings on close.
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
  private formulaClipboard?: {stamp:string; entries:Map<string,{expr:string;row:number;col:number}>};
  copy(event: ClipboardEvent): void {
    if (this.editing() || !this.rows().length || (event.target instanceof Element && event.target.closest("input, select, textarea"))) return;
    const a = this.anchor(),
      b = this.active(),
      lines: string[] = [];
    const entries = new Map<string,{expr:string;row:number;col:number}>();
    for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
      const values: string[] = [];
      for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
        const expr = this.expression(this.rows()[r],this.columns()[c],r+1);
        if (expr && this.value(this.rows()[r],this.columns()[c]))
          entries.set(lines.length+","+values.length,{expr,row:r,col:columnNumber(this.letter(c))});
        values.push(
          this.quote(this.display(this.rows()[r], this.columns()[c]), "\t"),
        );
      }
      lines.push(values.join("\t"));
    }
    event.preventDefault();
    event.clipboardData?.setData("text/plain", lines.join("\r\n"));
    this.formulaClipboard = undefined;
    if (entries.size) {
      const stamp = String(Date.now())+"-"+Math.random();
      this.formulaClipboard = {stamp,entries};
      event.clipboardData?.setData("application/x-master-formula",stamp);
    }
  }
  paste(event: ClipboardEvent): void {
    if (this.readOnly() || this.editing() || !this.rows().length || (event.target instanceof Element && event.target.closest("input, select, textarea"))) return;
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    try {
      const matrix = this.parseClipboard(text);
      const start = {row: Math.min(this.anchor().row, this.active().row), col: Math.min(this.anchor().col, this.active().col)};
      const size = this.selectionSize();
      // Repeat the copied block only when it tiles the selection exactly.
      const tile = size.rows % matrix.length === 0 && size.columns % matrix[0].length === 0;
      const height = tile ? size.rows : matrix.length, width = tile ? size.columns : matrix[0].length;
      if (start.col + width > this.columns().length)
        throw new Error("El pegado excede las columnas de este master.");
      if (!this.ensureSpace(start.row + height - 1)) {
        if (!this.canAppend()) this.warn("El pegado excede las filas de esta hoja.");
        return;
      }
      const cells = [];
      for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
        const row = start.row+r, col = start.col+c, i = r%matrix.length, j = c%matrix[0].length;
        const clip = this.formulaClipboard;
        const source = clip && event.clipboardData?.getData("application/x-master-formula") === clip.stamp
          ? clip.entries.get(i+","+j) : undefined;
        const value = source && this.ruleByKey().has(this.columns()[col].key)
          ? translate(source.expr,row-source.row,columnNumber(this.letter(col))-source.col) : matrix[i][j];
        cells.push({row,col,value});
      }
      if (this.stage(cells)) {
        this.anchor.set(start);
        this.active.set({
          row: start.row + height - 1,
          col: start.col + width - 1,
        });
        this.notice.set(
          cells.length === 1 ? "1 celda pegada. Pendiente de guardar." : `${cells.length} celdas pegadas. Pendientes de guardar.`,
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
      this.savePaused.set(false);
      if (!this.dirtyCount()) this.atomicMovePending = false;
      this.persistRecovery();
    }
    this.error.set(""); this.dismissWarning();
    this.notice.set("");
  }
  redo(): void {
    if (this.saving()) return;
    this.editing.set(null);
    const next = this.forward.pop();
    if (next) {
      this.history.push(this.drafts());
      this.drafts.set(next);
      this.savePaused.set(false);
      this.persistRecovery();
    }
    this.error.set(""); this.dismissWarning();
    this.notice.set("");
  }
  discard(): void {
    if (
      this.saving() ||
      !window.confirm("¿Descartar únicamente los cambios aún no guardados? Los cambios confirmados permanecerán en la base de datos.")
    )
      return;
    this.recoveryFailed = false;
    this.clear();
    this.persistRecovery();
  }
  private clear(): void {
    this.drafts.set({});
    this.savePaused.set(false);
    this.retrying.set(false);
    this.inFlight.clear();
    this.cutRows.set(null);
    this.cellCut=undefined;
    this.atomicMovePending=false;
    this.blocked.update(ids => new Set([...ids].filter(id => !id.startsWith("new-"))));
    this.slots.set(this.makeSlots(Math.max(this.minimumSlots(), Math.ceil(this.viewportHeight() / this.rowHeight()) - this.savedRows().length)));
    this.history = [];
    this.forward = [];
    this.editing.set(null);
    this.error.set(""); this.dismissWarning();
    this.notice.set("");
  }
  async canLeave(): Promise<boolean> {
    if (this.saveTask) await this.saveTask;
    if (this.recoveryFailed) { this.warn("No se pudo recuperar el borrador. Revisa el aviso antes de salir."); return false; }
    if (this.saving() || !this.commit()) return false;
    // Drain bounded creation cycles when a navigation explicitly requests a flush.
    while (this.dirtyCount() && !this.savePaused() && navigator.onLine) {
      const previous = this.dirtyCount();
      await this.save();
      if (this.dirtyCount() >= previous) break;
    }
    if (this.dirtyCount()) {
      this.warn("Hay cambios pendientes. Completa las filas, recupera la conexión o descarta expresamente los cambios antes de salir.");
      return false;
    }
    // Saving a clean sheet before opening a detail must keep its undo history.
    this.rememberPosition();
    this.cutRows.set(null);
    this.cellCut = undefined;
    this.persistRecovery();
    return true;
  }

  @HostListener("window:offline")
  onOffline(): void { this.connectionLost.set(true); }
  @HostListener("window:online")
  onOnline(): void {
    this.connectionLost.set(false);
    this.retryDelay = AUTOSAVE_DELAY;
    // Validation/conflict errors require a deliberate correction, not a blind replay.
  }
  @HostListener("window:beforeunload", ["$event"])
  beforeUnload(event: BeforeUnloadEvent): void {
    this.rememberPosition();
    // Persist completed and valid active edits before the browser prompts.
    if (!this.saving()) this.commit();
    this.persistRecovery();
    if (Object.keys(this.drafts()).length || this.editing() || this.saving()) {
      event.preventDefault();
      event.returnValue = "";
    }
  }

  private persistRecovery(): void {
    const key = this.recoveryKey();
    if (!key || !this.recoveryReady() || this.readOnly() || this.recoveryFailed) return;
    try {
      const drafts = this.drafts();
      if (!Object.keys(drafts).length) {
        sessionStorage.removeItem(key);
      } else {
        const records = new Map(this.sourceRows().map(row => [row.id, row]));
        const entries: DraftRecovery["rows"] = Object.entries(drafts).map(([id, patch]) => {
          const row = records.get(id);
          return { id, patch,
            version: row && !("values" in row) ? row.row_version : undefined,
            slot: this.slotIndex().get(id),
            uncertain: this.inFlight.has(id) || this.blocked().has(id) };
        });
        sessionStorage.setItem(key, JSON.stringify({ rows: entries, atomic: this.atomicMovePending } satisfies DraftRecovery));
      }
      this.recoveryUnavailable.set(false);
    } catch { this.recoveryUnavailable.set(true); }
  }
  downloadRecovery(): void {
    try {
      const key = this.recoveryKey();
      const data = key ? sessionStorage.getItem(key) : null;
      if (!data) { this.warn("No existe un borrador recuperable. Exporta la hoja CSV si necesitas conservar los cambios visibles."); return; }
      const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "master-borrador.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { this.warn("No se pudo leer el borrador. Exporta la hoja CSV antes de salir."); }
  }
  private restoreRecovery(): void {
    const key = this.recoveryKey();
    if (!key || this.readOnly()) return;
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return;
      const recovery = JSON.parse(raw) as DraftRecovery;
      const records = new Map(this.sourceRows().map(row => [row.id, row]));
      const drafts: Changes = {}, issues: Record<string, string> = {};
      const blocked = new Set<string>();
      for (const entry of recovery.rows) {
        let id = entry.id;
        if (entry.slot !== undefined) {
          if (entry.slot >= this.slots().length || !this.canAppend()) {
            throw new Error("No se puede recuperar una fila de captura en esta vista.");
          }
          id = this.slots()[entry.slot].id;
          if (entry.uncertain) blocked.add(id);
        } else {
          const row = records.get(id);
          if (!row || "values" in row) {
            throw new Error("Abre el master completo para recuperar los cambios de sus filas.");
          }
          if (row.row_version !== entry.version || entry.uncertain) {
            blocked.add(id);
            issues[id] = "Comprueba la versión del servidor antes de reintentar este guardado.";
          }
        }
        drafts[id] = entry.patch;
      }
      this.drafts.set(drafts);
      this.issues.set(issues);
      this.blocked.set(blocked);
      this.atomicMovePending = recovery.atomic;
      this.savePaused.set(!!blocked.size);
      if (blocked.size) this.error.set("Se recuperaron cambios de un guardado no confirmado. Revisa las filas antes de continuar; no se repetirán automáticamente.");
      else this.notice.set("Cambios pendientes recuperados de esta pestaña.");
    } catch {
      this.recoveryFailed = true;
      this.recoveryUnavailable.set(true);
      this.error.set("No se pudo recuperar el borrador de esta pestaña. No se sobrescribirá automáticamente.");
      this.savePaused.set(true);
    }
  }

  // Rebase local undo/redo snapshots onto the newly confirmed server values.
  // Undoing an existing cell is another version-checked edit, not a database rollback.
  // Alta/estructura are intentionally not undone by deleting persisted records.
  private rebaseHistory(changes: { before: Shipment; after: Shipment; patch: RowPatch }[]): void {
    const columns = new Map(this.allColumns().map(column => [column.key, column]));
    const stored = (row: Shipment, key: string): string | null => {
      if (key.startsWith("master.fx_")) return row.master_data?.[key.slice(7)] ?? null;
      if (key.startsWith(CELL_FILL_PREFIX)) return row.cell_fills?.[key.slice(CELL_FILL_PREFIX.length)] ?? null;
      if (key.startsWith(CELL_FONT_PREFIX)) return row.cell_font_colors?.[key.slice(CELL_FONT_PREFIX.length)] ?? null;
      const column = columns.get(key);
      return column ? this.storedValue(row, column) || null : null;
    };
    const deltas = changes.map(({before, after, patch}) => ({
      id: before.id, cells: Object.keys(patch).map(key => ({
        key, before: stored(before, key), after: stored(after, key),
      })),
    }));
    const rebase = (snapshot: Changes): Changes => {
      const result = { ...snapshot };
      for (const { id, cells } of deltas) {
        const values = { ...snapshot[id] };
        for (const {key, before, after} of cells) {
          const desired = key in values ? values[key] : before;
          if (desired === after) delete values[key];
          else values[key] = desired;
        }
        if (Object.keys(values).length) result[id] = values;
        else delete result[id];
      }
      return result;
    };
    this.history = this.history.map(rebase);
    this.forward = this.forward.map(rebase);
  }

  async save(commitEditor = true): Promise<void> {
    if (this.saveTask) return this.saveTask;
    if (this.readOnly() || this.recoveryFailed || this.saving() || (commitEditor ? !this.commit() : !!this.editing())) return;
    if (!this.dirtyCount()) return;
    if (!navigator.onLine) { this.connectionLost.set(true); return; }
    clearTimeout(this.saveTimer);
    this.connectionLost.set(false);
    this.savePaused.set(false);
    this.retrying.set(false);
    const task = this.performSave();
    this.saveTask = task;
    try { await task; }
    finally { this.saveTask = undefined; }
  }
  private async performSave(): Promise<void> {
    const drafts = this.pendingDrafts();
    if (this.atomicMovePending && (Object.keys(drafts).some(id => id.startsWith("new-")) || Object.keys(drafts).length > MAX_BATCH_ROWS)) {
      this.error.set("Resuelve el movimiento por separado, sin altas nuevas y con un máximo de 1,000 filas.");
      this.savePaused.set(true); return;
    }
    if (this.atomicMovePending && Object.keys(drafts).some(id => this.blocked().has(id))) {
      this.savePaused.set(true); return;
    }
    const originals = new Map(this.sourceRows().filter((r): r is Shipment => !("values" in r)).map(row => [row.id, row]));
    const existing = Object.entries(drafts).filter(([id]) => originals.has(id) && !this.blocked().has(id));
    const creation = new Map<string, RowPatch>();
    const positions = new Map<string, number>();
    const rowPositions = new Map(this.rows().map((row, i) => [row.id, i]));
    for (const slot of this.slots()) {
      const patch = drafts[slot.id];
      if (!patch || !this.canAppend() || this.blocked().has(slot.id)) continue;
      const values = { ...newRowDefaults(patch, this.businessUnits()), ...patch };
      if (this.layout() && !("master.owner" in patch) && this.allColumns().some(c => c.key === "master.owner"))
        values["master.owner"] = this.prefilledValue(slot, "master.owner");
      if (missingFields(values).length) continue;
      if (creation.size >= MAX_CREATE_PER_CYCLE) break;
      creation.set(slot.id, values);
      const position = rowPositions.get(slot.id)!;
      if (this.structureAllowed() && position < this.orderedSlots().length) positions.set(slot.id, position + 1);
    }
    if (!existing.length && !creation.size) return;
    const valuesFor = (patch: RowPatch) => {
      const values = shipmentValues(patch);
      for (const prefix of ["carrier_broker", "shipping_line"] as const) {
        const key = prefix + "_id";
        if (key in values) Object.assign(values, supplierValues(values[key] as string | null, prefix, this.suppliers()));
      }
      return values;
    };
    this.backgroundSaving.set(!creation.size && !this.atomicMovePending && !Object.keys(this.columnFilters()).length);
    this.savingRows.set(new Set(existing.map(([id]) => id)));
    this.saving.set(true);
    this.error.set(""); this.dismissWarning(); this.notice.set("");
    const created = new Map<string, Shipment>();
    const confirmed = new Map<string, Shipment>();
    let saved = 0;
    let activeIds: string[] = [];
    let creating = false;
    try {
      // Existing rows are saved together in bounded, version-checked transactions.
      // New rows use the existing append/position API, which allocates SEC on the server.
      const batchSize = this.practice() ? 1 : MAX_BATCH_ROWS;
      for (let offset = 0; offset < existing.length; offset += batchSize) {
        const group = existing.slice(offset, offset + batchSize);
        activeIds = group.map(([id]) => id);
        activeIds.forEach(id => this.inFlight.add(id));
        this.persistRecovery();
        const items = group.map(([id, patch]) => ({
          id, patch: { ...valuesFor(patch), expected_version: originals.get(id)!.row_version },
        }));
        let result: Shipment[];
        if (this.practice()) result = group.map(([id, patch]) => this.practiceStore.save(originals.get(id)!, valuesFor(patch)));
        else if (items.length === 1 && !this.atomicMovePending) result = [
          await this.api.request<Shipment>(`/shipments/${items[0].id}`, "PATCH", items[0].patch)
        ];
        else result = await this.api.request<Shipment[]>("/masters/shipments/batch-patch", "POST", { items });
        const byId = new Map(result.map(row => [row.id, row]));
        if (byId.size !== group.length || group.some(([id]) => byId.get(id)?.owner_id !== originals.get(id)!.owner_id))
          throw new ApiError(0, "Respuesta de guardado no válida.");
        this.rebaseHistory(group.map(([id, patch]) => ({
          before: originals.get(id)!, after: byId.get(id)!, patch,
        })));
        for (const [id] of group) {
          confirmed.set(id, byId.get(id)!);
          if (this.practice()) this.updated.emit(byId.get(id)!);
          this.inFlight.delete(id);
          saved++;
        }
        if (!this.practice()) this.rowsReplaced.emit([...originals.values()].map(row => confirmed.get(row.id) ?? row));
        this.drafts.update(items => { const next = { ...items }; for (const id of activeIds) delete next[id]; return next; });
        this.issues.update(items => { const next = { ...items }; for (const id of activeIds) delete next[id]; return next; });
        this.persistRecovery();
      }
      this.atomicMovePending = false;
      creating = true;
      for (const [id, patch] of creation) {
        activeIds = [id]; this.inFlight.add(id); this.persistRecovery();
        const values = valuesFor(patch);
        const row = await this.api.request<Shipment>("/shipments?append_to_sheet=true" + (positions.has(id) ? "&sheet_position=" + positions.get(id) : ""), "POST", {
          ...values, owner_id: this.createOwner(), reference_year: Number(values["reference_year"]),
        });
        if (!row?.id || row.owner_id !== this.createOwner()) throw new ApiError(0, "Respuesta de alta no válida.");
        created.set(id, row);
        this.drafts.update(items => { const next = { ...items }; delete next[id]; return next; });
        this.inFlight.delete(id);
        this.persistRecovery();
        saved++;
      }
      this.retryDelay = AUTOSAVE_DELAY;
      this.retrying.set(false);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      const uncertain = status === 0 || status >= 500;
      const retryable = !creating && uncertain && !this.practice();
      // For existing records the same expected_version is safe to retry: a
      // previously committed write will conflict, not overwrite a later edit.
      // Creation is not idempotent; never retry an uncertain POST automatically.
      if (status === 409 || (creating && uncertain)) {
        this.blocked.update(ids => new Set([...ids, ...activeIds]));
        if (!creating) this.issues.update(items => ({
          ...items, ...Object.fromEntries(activeIds.map(id => [id, "Recarga la fila para revisar la versión confirmada por el servidor."])),
        }));
      }
      this.savePaused.set(!retryable);
      this.retrying.set(retryable);
      if (retryable) this.retryDelay = Math.min(30_000, Math.max(3000, this.retryDelay * 2));
      if (!navigator.onLine) this.connectionLost.set(true);
      this.error.set(creating && uncertain
        ? "Guardado sin confirmar. Exporta los cambios y verifica el alta antes de descartarla. No se repetirá automáticamente."
        : retryable
          ? "No se confirmó el guardado. Los cambios se conservan; se reintentará con la misma versión."
          : error instanceof Error ? (creating ? `Fila ${(rowPositions.get(activeIds[0]) ?? 0) + 1} · ` : "") + error.message : "No se pudo guardar.");
    } finally {
      if (!this.retrying()) this.inFlight.clear();
      if (created.size) {
        const selected = this.currentRow()?.id;
        const targetId = created.get(selected)?.id ?? selected;
        const prune = (snapshot: Changes) => Object.fromEntries(Object.entries(snapshot).filter(([id]) => !created.has(id)));
        const current = JSON.stringify(this.drafts());
        const compact = (stack: Changes[]) => {
          const result: Changes[] = [];
          let next = current;
          for (const snapshot of stack.map(prune).reverse()) {
            const value = JSON.stringify(snapshot);
            if (value !== next) result.push(snapshot);
            next = value;
          }
          return result.reverse();
        };
        this.history = compact(this.history);
        this.forward = compact(this.forward);
        this.slots.update(rows => [...rows.filter(slot => !created.has(slot.id)), ...this.makeSlots(created.size)]);
        this.created.emit([...created.values()]);
        afterNextRender(() => {
          const index = this.rows().findIndex(item => item.id === targetId);
          if (index >= 0 && !this.editing()) this.pick(index, this.active().col);
        }, { injector: this.injector });
      }
      this.backgroundSaving.set(false);
      this.savingRows.set(new Set());
      this.saving.set(false);
      this.persistRecovery();
      if (saved && !this.error()) this.notice.set(`${saved} ${saved === 1 ? "fila guardada" : "filas guardadas"}${this.practice() ? " en este navegador" : ""}.`);
    }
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
      this.savePaused.set(false);
      this.error.set(""); this.dismissWarning();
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
      this.allColumns()
        .map((c) => safe(c.label))
        .join(","),
      ...this.rows().filter(row => !this.isNew(row) || this.pendingDrafts()[row.id]).map((row) =>
        this.allColumns()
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
