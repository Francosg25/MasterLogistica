import {
  Component,
  ElementRef,
  HostListener,
  Injector,
  OnInit,
  ViewChild,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import { FormBuilder, ReactiveFormsModule } from "@angular/forms";
import { IconComponent, IconName } from "./icon.component";
import { AutoDismissDirective } from "./auto-dismiss.directive";
import { AnalyticsComponent } from "./analytics.component";
import { InvoiceSelection } from "./analytics.types";
import { masterValue, operationLabel, ownerLayout } from "./master-layout";
import { MasterBatchUpdateComponent } from "./master-batch-update.component";
import { MasterPendingRowsComponent } from "./master-pending-rows.component";
import { MasterWorkbookSheetComponent } from "./master-workbook-sheet.component";
import { WorkbookSheetChoice } from "./master-workbook";
import { ApiError, ApiService } from "./api.service";
import { FinanceWorkspaceComponent } from "./finance-workspace.component";
import { HomeQueue, Section } from "./finance.types";
import { ControlCurrency, FinanceSearch } from "./financial-control.types";
import { WorkspaceHomeComponent } from "./workspace-home.component";
import { CommandSearchComponent, WorkspaceCommand } from "./command-search.component";
import { ReferenceActivityComponent } from "./reference-activity.component";
import { AuthService } from "./auth.service";
import { ShipmentEditorComponent } from "./shipment-editor.component";
import { MasterSheetComponent } from "./master-sheet.component";
import { MasterPracticeService } from "./master-practice.service";
import { TableOrder } from "./sort-header.component";
import {
  Catalogs,
  canonicalCatalogs,
  Identifier,
  Owner,
  Page,
  Shipment,
  STATUS,
  Summary,
  Supplier,
  User,
} from "./types";

import { ColumnView, loadColumns, normalizeColumns, originalColumns, storeColumns } from "./master-column-view";

interface MasterWorkView {
  columns?: ColumnView;
  filters: Record<string, string>;
  columnFilters: Partial<Record<string, string[]>>;
  widths: Partial<Record<string, number>>;
  showFilters: boolean;
}

@Component({
  selector: "app-root",
  standalone: true,
  imports: [
    ReactiveFormsModule, NgTemplateOutlet,
    WorkspaceHomeComponent,
    CommandSearchComponent,
    IconComponent, AutoDismissDirective,
    ShipmentEditorComponent,
    MasterSheetComponent,
    FinanceWorkspaceComponent,
    ReferenceActivityComponent,
    AnalyticsComponent,
    MasterBatchUpdateComponent,
    MasterPendingRowsComponent,
    MasterWorkbookSheetComponent,
  ],
  templateUrl: "./app.component.html",
})
export class AppComponent implements OnInit {
  activity = signal<Shipment | null>(null);
  @ViewChild("financeWorkspace") finance?: FinanceWorkspaceComponent;
  @ViewChild(WorkspaceHomeComponent) private home?: WorkspaceHomeComponent;
  reportMonth = signal("");
  readonly invoiceSelection = signal<InvoiceSelection | null>(null);
  section = signal<Section>("home");
  readonly homeQueue = signal<HomeQueue | null>(null);
  readonly homeMonth = signal("");
  readonly homeCurrency = signal<ControlCurrency>("USD");
  readonly financeSearch = signal<FinanceSearch | null>(null);
  readonly commandSections = computed(() => this.sections.filter(section => section.id !== "consolidate" || this.canConsolidate()));
  async runCommand(command: WorkspaceCommand) {
    this.commandOpen.set(false);
    if (this.section() === command.section && this.finance && !this.finance.canLeave()) return;
    await this.changeSection(command.section);
    if (this.section() !== command.section) return;
    if (command.owner && command.section === "masters" && command.owner !== this.masterOwner()) await this.chooseMaster(command.owner);
    if (command.query && (command.section === "invoices" || command.section === "provisions")) {
      this.homeQueue.set(null);
      this.invoiceSelection.set(null);
      this.financeSearch.set({section:command.section,query:command.query});
    }
  }
  async openFinancialSearch(search: FinanceSearch) {
    await this.changeSection(search.section);
    if (this.section() === search.section) this.financeSearch.set(search);
  }
  async openHomeQueue(queue: HomeQueue) {
    await this.changeSection(queue.section);
    if (this.section() === queue.section) this.homeQueue.set(queue);
  }
  async jumpToReference(target: {id: string; owner_id?: string}) {
    // Resolve the record by its immutable id, never by SEC or reference text.
    try {
      const record = target.owner_id ? target : this.demo()
        ? this.demoRows.find(row => row.id === target.id)
        : await this.api.request<Shipment>(`/shipments/${target.id}`);
      const owner = record?.owner_id;
      if (!owner || !this.logisticsOwners().some(item => item.id === owner)) {
        this.notice.set("La referencia no está disponible en tus masters."); return;
      }
      if (this.section() !== "masters") await this.changeSection("masters");
      if (this.section() !== "masters") return;
      // A jump must reveal even a row hidden by a search or filter.
      if (this.masterOwner() !== owner || !this.masterReady()) await this.chooseMaster(owner);
      if (this.masterOwner() !== owner) return;
      if (this.sheet && !await this.sheet.canLeave()) return;
      this.activity.set(null); this.commandOpen.set(false);
      this.masterSheetView.set("operations");
      this.filters.reset(); this.masterColumnFilters.set({});
      await this.apply();
      if (!this.rows().some(row => row.id === target.id)) {
        this.notice.set("La referencia ya no está disponible en este master."); return;
      }
      // The sheet is deferred and renders after refresh. The view query may
      // not be populated in the first frame, especially when opening from Inicio.
      this.jumpTarget.set({owner, id: target.id});
    } catch (error) {
      this.notice.set(this.message(error));
    }
  }
  readonly jumpTarget = signal<{owner: string; id: string} | null>(null);
  private readonly jumpEffect = effect(() => {
    const target = this.jumpTarget(), sheet = this.masterSheet();
    if (!target || !sheet || target.owner !== this.masterOwner() || this.loading()) return;
    afterNextRender(() => {
      if (this.jumpTarget() !== target || this.sheet !== sheet) return;
      if (sheet.focusReference(target.id)) this.jumpTarget.set(null);
    }, {injector: this.injector});
  });
  mobileNav = signal(false);
  @ViewChild("navigationToggle") navigationToggle?: ElementRef<HTMLButtonElement>;
  commandOpen = signal(false);
  readonly batchMasterUpdate = signal(false);
  @HostListener("window:keydown", ["$event"])
  keyboard(event: KeyboardEvent) {
    if (event.key === "Escape" && this.mobileNav()) {
      event.preventDefault();
      this.closeNavigation();
      return;
    }
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || this.phase() !== "workspace"
      || this.modal() || this.activity() || this.batchMasterUpdate()) return;
    const key = event.key.toLowerCase();
    if (key === "k") {
      event.preventDefault();
      this.commandOpen.set(!this.commandOpen());
    } else if (key === "l" && event.ctrlKey && event.shiftKey && !event.altKey && !event.repeat
      && this.section() === "masters" && this.sheet && !this.commandOpen()) {
      event.preventDefault();
      this.toggleMasterColumnFilters();
    } else if (["f", "g", "h", "s"].includes(key) && this.section() === "masters" && this.sheet
      && !this.commandOpen() && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (key === "s") void this.sheet.save();
      else if (key === "f" || key === "h") this.sheet.openFind(key === "h");
      else this.sheet.openGoTo();
    }
  }
  closeNavigation() {
    this.mobileNav.set(false);
    this.navigationToggle?.nativeElement.focus();
  }
  async openMasterFromHome(ownerId: string): Promise<void> {
    if (this.section() !== "home" || this.saving() || this.batchMasterUpdate()
      || !this.logisticsOwners().some(owner => owner.id === ownerId)) return;
    this.masterSelection.controls.owner_id.setValue(ownerId);
    this.captureTarget.set(null);
    this.mobileNav.set(false);
    this.section.set("masters");
    await this.chooseMaster();
  }
  openReference(target: { id: string; reference: string }) { this.activity.set({ id: target.id, reference_raw: target.reference } as Shipment); this.commandOpen.set(false); }
  captureTarget = signal<{kind:"provision"|"invoice";reference:string;company:string}|null>(null);
  async captureFinance(target:{kind:"provision"|"invoice";reference:string;company:string}) {
    const section=target.kind === "provision" ? "provisions" : "invoices";
    if(section === this.section() && this.finance && !this.finance.canLeave()) return;
    await this.changeSection(section);
    if(this.section() === section) {this.activity.set(null);this.captureTarget.set(target);}
  }
  movementCreated() { if (this.section() === "masters") void this.refresh(); }

  readonly sections: { id: Section; label: string; icon: IconName }[] = [
    { id: "home", label: "Inicio", icon: "home" },
    { id: "masters", label: "Referencias", icon: "grid" },
    { id: "analytics", label: "Métricas", icon: "analytics" },
    { id: "consolidate", label: "Consolidar", icon: "upload" },
    { id: "provisions", label: "Provisiones", icon: "wallet" },
    { id: "invoices", label: "Facturas", icon: "document" },
    { id: "reports", label: "Reporte mensual", icon: "document" },
    { id: "history", label: "Historial", icon: "history" },
  ];
  readonly canConsolidate = computed(() => !this.demo() && ["FINANCE", "SUPER_ADMIN"].includes(this.user()?.role ?? ""));
  readonly tasks: Record<Section, string> = {
    home: "Ver mis masters y avisos",
    masters: "Abrir una hoja de referencias",
    analytics: "Comparar gastos por periodo",
    consolidate: "Cargar el Excel de facturas",
    provisions: "Consultar saldos pendientes",
    invoices: "Revisar facturas y sus referencias",
    reports: "Consultar el cierre de un mes",
    history: "Ver quién hizo un cambio",
  };
  readonly sectionTip = computed(() => {
    switch (this.section()) {
      case "home": return "Elige el nombre de una persona para abrir su hoja. Selecciona sus avisos para ver qué referencias necesitan revisión.";
      case "masters":
        if (!this.masterReady()) return "Elige a la persona responsable del master. Verás las columnas de su hoja en el orden de Excel.";
        if (this.showExcelMaster()) return "Esta hoja conserva el Excel original. Para trabajar con los datos del sistema, elige Vista de operaciones en la parte inferior.";
        if (this.showPendingMaster()) return "Revisa los datos que faltan en cada fila. Para volver a la tabla, elige Vista de operaciones.";
        if (!this.canEditSheet()) return "Puedes consultar la hoja. Usa Ir a columna para buscar un campo en español o por su letra de Excel.";
        return "Selecciona una celda y escribe. Enter baja una fila y Tab avanza a la derecha. Tus cambios se guardan automáticamente. Ctrl+S permite guardarlos de inmediato.";
      case "analytics": return "Elige el periodo y revisa el desglose. Selecciona un importe para consultar las facturas que lo componen.";
      case "consolidate": return this.canConsolidate()
        ? "Elige el Excel del consolidado. Revisa las referencias y los importes antes de registrar las facturas."
        : "Para cargar el consolidado necesitas acceso de Finanzas o Administración.";
      case "provisions": return "Elige el mes y busca una referencia para consultar cuánto se ha aplicado y cuánto queda pendiente.";
      case "invoices": return "Busca una factura por su número o por la referencia. Comprueba el importe y las referencias incluidas.";
      case "reports": return "Elige el mes que necesitas y revisa los importes por moneda.";
      case "history": return "Busca una referencia y acota las fechas para encontrar el movimiento y quién lo registró.";
    }
  });
  async openMonthlyReport(month: string) {
    await this.changeSection("reports");
    if (this.section() === "reports") this.reportMonth.set(month.slice(0, 7));
  }
  async openAnalyticsInvoices(selection: InvoiceSelection) {
    await this.changeSection("invoices");
    if (this.section() === "invoices") this.invoiceSelection.set(selection);
  }
  async changeSection(section: Section) {
    if (section === this.section() || this.saving() || this.batchMasterUpdate())
      return;
    if (this.sheet && !await this.sheet.canLeave()) return;
    if (this.finance && !this.finance.canLeave()) return;
    const returningToMetrics = section === "analytics" ? this.invoiceSelection() : null;
    this.reportMonth.set("");
    this.homeQueue.set(null);
    this.financeSearch.set(null);
    this.invoiceSelection.set(null);
    this.captureTarget.set(null);
    if (section === "masters") this.restoreMasterCursor.set(true);
    this.section.set(section);
    this.mobileNav.set(false);
    if (returningToMetrics) {
      afterNextRender(() => {
        const target = returningToMetrics.returnTo === "suppliers" ? "#analytics-suppliers"
          : returningToMetrics.category ? "#analytics-details" : "#analytics-title";
        this.host.nativeElement.querySelector<HTMLElement>(target)?.focus();
      }, { injector: this.injector });
    }
    if (section === "masters" && !this.masterReady() && this.masterSelection.controls.owner_id.value) await this.chooseMaster();
  }
  @ViewChild("shipmentEditor") editor?: ShipmentEditorComponent;
  private readonly masterSheet = viewChild<MasterSheetComponent>("operationsSheet");
  get sheet() { return this.masterSheet(); }
  readonly auth = inject(AuthService);
  private api = inject(ApiService);
  private practiceStore = inject(MasterPracticeService);
  phase = signal<"loading" | "unavailable" | "workspace">("loading");
  user = signal<User | null>(null);
  accountName = computed(() => this.auth.local || this.demo() ? "Usuario de pruebas" : this.user()?.display_name ?? "Usuario");
  userInitials = computed(() => this.auth.local || this.demo() ? "UP" : this.accountName().trim().split(/\s+/).slice(0, 2).map(part => part[0] ?? "").join("").toUpperCase());
  demo = signal(false);
  practice = signal(false);
  filtersVisible = signal(false);
  readonly showMasterColumnFilters = signal(true);
  readonly masterColumnFilters = signal<Partial<Record<string, string[]>>>({});
  readonly masterColumnWidths = signal<Partial<Record<string, number>>>({});
  readonly hasMasterColumnFilters = computed(() => Object.keys(this.masterColumnFilters()).length > 0);
  catalog = signal<Catalogs | null>(null);
  suppliers = signal<Supplier[]>([]);
  owners = signal<Owner[]>([]);
  rows = signal<Shipment[]>([]);
  readonly visibleMasterCount = computed(() => this.sheet?.savedRows().length ?? this.rows().length);
  summary = computed<Summary | null>(() => {
    if (this.loading() || this.error()) return null;
    const rows = this.rows();
    const by_status: Record<string, number> = Object.create(null);
    for (const { status } of rows) by_status[status] = (by_status[status] ?? 0) + 1;
    return { total: rows.length, by_status };
  });
  focusedSheet = signal(false);
  readonly restoreMasterCursor = signal(true);
  loading = signal(false);
  error = signal("");
  notice = signal("");
  modal = signal(false);
  selected = signal<Shipment | null>(null);
  identifiers = signal<Identifier[]>([]);
  saving = signal(false);
  detailLoading = signal(false);
  editorError = signal("");
  identifierError = signal("");
  identifiersLoading = signal(false);
  conflict = signal(false);
  readonly views = [
    { status: "", label: "Todas" },
    { status: "IN_TRANSIT", label: "En tránsito" },
    { status: "CUSTOMS", label: "En aduana" },
    { status: "DELIVERED", label: "Entregadas" },
  ];
  activeStatus = signal("");
  async selectStatus(status: string): Promise<void> {
    this.filters.controls.status.setValue(status);
    await this.apply();
  }
  status = STATUS;
  readonly operationLabel = operationLabel;
  get statusCodes(): string[] { return [...new Set([...Object.keys(STATUS), ...this.catalog()?.shipment_statuses ?? [], ...Object.keys(this.summary()?.by_status ?? {}).filter(Boolean)])]; }
  canWrite = computed(
    () =>
      !this.demo() &&
      ["OPERATOR", "SUPER_ADMIN"].includes(this.user()?.role ?? "") &&
      this.catalog()?.master_access?.can_edit !== false,
  );
  canEditSheet = computed(() => this.canWrite() || (this.demo() && this.practice()));
  readOnlyReason = computed(() => {
    if (this.demo()) return "Estás en una demostración con datos ficticios. Activa la práctica para editar una copia en este navegador. Para guardar operaciones reales, inicia sesión con Microsoft y conecta la base de desarrollo.";
    return this.catalog()?.master_access?.read_only_reason ??
      `Tu perfil de ${this.roleName()} permite consultar los masters. La edición operativa corresponde a Operaciones y Administración.`;
  });
  masterOwner = signal("");
  readonly pendingMasterCount = signal(0);
  readonly highestMasterSec = signal(0);
  readonly formulaCatalog = signal<import("./master-formulas").FormulaCatalog>({});
  readonly excelSheets = signal<WorkbookSheetChoice[]>([]);
  private readonly masterSheetView = signal<"operations" | "excel" | "pending" | null>(null);
  readonly showPendingMaster = computed(() => this.masterSheetView() === "pending");
  readonly showExcelMaster = computed(() => !!this.excelSheets().length && this.masterSheetView() === "excel");
  readonly showOperations = computed(() => !this.showExcelMaster() && !this.showPendingMaster());
  masterLayout = computed(() => ownerLayout(this.catalog(), this.owners().find(owner => owner.id === this.masterOwner())));
  editorLayout = computed(() => ownerLayout(this.catalog(), this.owners().find(owner => owner.id === (this.selected()?.owner_id || this.masterOwner()))));
  masterReady = computed(
    () => !!this.masterOwner(),
  );
  masterSelection = new FormBuilder().nonNullable.group({
    owner_id: [""],
  });
  logisticsOwners = computed(() =>
    this.owners().filter(
      (owner) =>
        owner.analyst_code != null &&
        owner.analyst_code >= 1 &&
        owner.analyst_code <= 5,
    ),
  );
  readonly batchMasterOwners = computed(() => this.logisticsOwners().filter(owner => this.canCreateInMaster(owner.id)));
  readonly canRefreshMasters = computed(() => this.batchMasterOwners().some(owner => !!owner.source_workbook));
  otherOwners = computed(() =>
    this.owners().filter(
      (owner) => !this.logisticsOwners().some((item) => item.id === owner.id),
    ),
  );
  readonly columnView = signal<ColumnView>(originalColumns);
  setColumnView(view: ColumnView = originalColumns) {
    const safe = normalizeColumns(this.masterLayout()?.fields ?? [], view);
    this.columnView.set(safe);
    if (!storeColumns(this.viewScope(), safe)) this.notice.set("Las columnas solo se conservarán durante esta sesión.");
  }
  private readonly workViews = new Map<string, MasterWorkView>();
  readonly viewName = signal("");
  readonly savedViews = signal<{name: string; view: MasterWorkView}[]>([]);
  private currentWorkView(): MasterWorkView {
    return {columns: this.columnView(), filters: this.filters.getRawValue(), columnFilters: this.masterColumnFilters(),
      widths: this.masterColumnWidths(), showFilters: this.showMasterColumnFilters()};
  }
  private namedViewKey() { return "masterlogistica.saved-views.v1:" + this.viewScope(); }
  private readNamedViews() {
    this.savedViews.set([]);
    try {
      const value = JSON.parse(localStorage.getItem(this.namedViewKey()) || "[]");
      if (Array.isArray(value)) this.savedViews.set(value.slice(0, 12));
    } catch { /* Optional preferences. */ }
  }
  private storeNamedViews(views: {name: string; view: MasterWorkView}[]) {
    try {
      localStorage.setItem(this.namedViewKey(), JSON.stringify(views));
      this.savedViews.set(views);
      this.viewName.set("");
      this.notice.set("Mis vistas actualizadas.");
    } catch { this.notice.set("No se pudo guardar la vista en este navegador."); }
  }
  saveNamedView() {
    const name = this.viewName().trim().slice(0, 36);
    if (!name || this.loading() || this.sheet?.saving()) return;
    const views = this.savedViews();
    if (views.some(item => item.name === name) && !window.confirm("¿Actualizar esta vista con los filtros y columnas actuales?")) return;
    if (views.length >= 12 && !views.some(item => item.name === name)) {
      this.notice.set("Puedes guardar hasta 12 vistas por master. Elimina una vista anterior."); return;
    }
    this.storeNamedViews([...views.filter(item => item.name !== name), {name, view: this.currentWorkView()}]);
  }
  async loadNamedView(view: MasterWorkView) {
    if (this.loading() || (this.sheet && !await this.sheet.canLeave())) return;
    this.filters.patchValue(view.filters);
    this.masterColumnFilters.set(view.columnFilters);
    this.masterColumnWidths.set(view.widths);
    this.showMasterColumnFilters.set(view.showFilters);
    this.setColumnView(view.columns);
    await this.apply();
  }
  deleteNamedView(name: string) {
    if (window.confirm("¿Eliminar la vista " + name + "? Los datos se conservarán.")) this.storeNamedViews(this.savedViews().filter(item => item.name !== name));
  }
  async originalView() {
    if (this.loading() || (this.sheet && !await this.sheet.canLeave())) return;
    this.filters.reset(); this.masterColumnWidths.set({}); this.masterColumnFilters.set({});
    this.showMasterColumnFilters.set(true);
    this.setColumnView();
    await this.apply();
  }
  private viewScope(owner = this.masterOwner()) { return (this.demo() ? "demo" : this.user()?.id ?? "local") + ":" + owner; }
  private rememberWorkView() {
    if (!this.masterOwner() || this.loading()) return;
    this.workViews.set(this.viewScope(), this.currentWorkView());
  }
  async resetMaster(): Promise<boolean> {
    if (this.sheet && !await this.sheet.canLeave()) {
      this.masterSelection.patchValue({
        owner_id: this.masterOwner(),
      });
      return false;
    }
    this.rememberWorkView();
    this.jumpTarget.set(null);
    this.abort?.abort();
    this.listRequest++;
    this.detailRequest++;
    this.masterOwner.set("");
    this.rows.set([]);
    this.pendingMasterCount.set(0);
    this.formulaCatalog.set({});
    this.excelSheets.set([]);
    this.masterSheetView.set(null);
    this.loading.set(false);
    this.detailLoading.set(false);
    this.modal.set(false);
    this.selected.set(null);
    this.notice.set("");
    this.error.set("");
    this.filters.reset();
    this.masterColumnFilters.set({});
    this.masterColumnWidths.set({});
    this.showMasterColumnFilters.set(true);
    this.applied = {};
    this.activeStatus.set("");
    this.ordering.set({ key: "", direction: "asc" });
    return true;
  }
  readonly masterChoices = computed(() => this.logisticsOwners().map(owner => ({
    owner, columns: ownerLayout(this.catalog(), owner)?.fields.length,
  })));
  readonly switchingMaster = signal(false);
  async chooseMaster(id?: string): Promise<void> {
    if (this.switchingMaster()) return;
    this.switchingMaster.set(true);
    try {
      if (id !== undefined) this.masterSelection.controls.owner_id.setValue(id);
      const selection = this.masterSelection.getRawValue();
      const owner = selection.owner_id;
      if (!await this.resetMaster()) return;
      if (!owner) {
        return;
      }
      if (
        !this.logisticsOwners().some(item => item.id === owner)
      )
        return;
      this.masterOwner.set(owner ?? "");
      this.readNamedViews();
      const view = this.workViews.get(this.viewScope(owner));
      this.columnView.set(view?.columns ?? loadColumns(this.viewScope(owner), this.masterLayout()?.fields ?? []));
      if (view) {
        this.filters.patchValue(view.filters);
        this.masterColumnFilters.set(view.columnFilters);
        this.masterColumnWidths.set(view.widths);
        this.showMasterColumnFilters.set(view.showFilters);
      }
      try { localStorage.setItem("masterlogistica.last-master." + this.user()?.id, owner); } catch { /* Optional preference. */ }
      await this.apply(this.filters.controls.q.value, true);
    } finally {
      this.switchingMaster.set(false);
    }
  }
  canCreate = computed(() => this.canCreateInMaster(this.masterOwner()));
  private canCreateInMaster(ownerId: string): boolean {
    return !!ownerId && this.canWrite() &&
      this.catalog()?.master_access?.can_create !== false &&
      (this.user()?.role === "SUPER_ADMIN" || ownerId === this.user()?.id) &&
      !!this.catalog()?.business_units_configured;
  }
  consolidated = computed(() =>
    ["MANAGER", "SUPER_ADMIN"].includes(this.user()?.role ?? ""),
  );
  unitCodes = computed(() => Object.keys(this.catalog()?.business_units ?? {}));
  roleName = computed(
    () =>
      ({
        OPERATOR: "Operaciones",
        FINANCE: "Finanzas",
        MANAGER: "Gerencia",
        SUPER_ADMIN: "Administración",
      })[this.user()?.role ?? "OPERATOR"],
  );
  filters = new FormBuilder().nonNullable.group({
    q: [""],
    status: [""],
    business_unit: [""],
    company_code: [""],
    operation_code: [""],
    ship_date_from: [""],
    ship_date_to: [""],
    sort_by: [""],
    sort_direction: ["asc"],
  });
  private applied: Record<string, string> = {};
  readonly ordering = signal<TableOrder>({ key: "", direction: "asc" });
  readonly sortLabel = computed(() => this.masterLayout()?.fields.find(field => field.key === this.ordering().key)?.label ?? (this.ordering().key === "plant_code" ? "Planta" : "Columna seleccionada"));
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private injector = inject(Injector);
  private abort?: AbortController;
  private detailRequest = 0;
  private listRequest = 0;
  private demoRows: Shipment[] = [];
  async ngOnInit(): Promise<void> {
    await this.start();
  }
  async start(): Promise<void> {
    this.phase.set("loading");
    this.error.set("");
    try {
      if (await this.auth.initialize()) await this.enter();
      else if (this.auth.configured) await this.auth.login();
      else {
        this.error.set("El servicio no está listo. Comprueba que el piloto esté iniciado y vuelve a intentar.");
        this.phase.set("unavailable");
      }
    } catch (error) {
      this.error.set(this.message(error));
      this.phase.set("unavailable");
    }
  }
  message(error: unknown): string {
    return error instanceof Error
      ? error.message
      : "Ocurrió un error. Intenta nuevamente.";
  }
  async logout(): Promise<void> {
    if (this.finance && !this.finance.canLeave()) return;
    if (this.sheet && !await this.sheet.canLeave()) return;
    if (this.demo()) {
      this.demo.set(false);
      this.practice.set(false);
      this.user.set(null);
      this.catalog.set(null);
      this.rows.set([]);
      this.invoiceSelection.set(null);
      this.section.set("home");
      await this.start();
      return;
    }
    try {
      await this.auth.logout();
    } catch (error) {
      this.error.set(this.message(error));
    }
  }
  private async enter(): Promise<void> {
    this.user.set(await this.api.request<User>("/auth/me"));
    const [catalog, owners] = await Promise.all([
      this.api.request<Catalogs>("/references/catalogs"),
      this.api.request<Owner[]>("/masters/owners"),
    ]);
    const suppliers: Supplier[] = [];
    let offset = 0;
    let total = 1;
    while (offset < total) {
      const page = await this.api.request<Page<Supplier>>(
        `/suppliers?limit=100&offset=${offset}`,
      );
      suppliers.push(...page.items);
      total = page.total;
      offset += 100;
    }
    this.catalog.set(canonicalCatalogs(catalog));
    this.owners.set(owners);
    this.suppliers.set(suppliers);
    await this.resetMaster();
    let previous = "";
    try { previous = localStorage.getItem("masterlogistica.last-master." + this.user()!.id) ?? ""; } catch { /* Optional preference. */ }
    this.masterSelection.reset({owner_id: this.logisticsOwners().some(owner => owner.id === previous) ? previous : this.consolidated() ? "" : this.user()!.id});
    this.phase.set("workspace");
  }
  async preview(practice = false): Promise<void> {
    const data = await import("./demo");
    let layouts: Catalogs["master_layouts"];
    try {
      const response = await fetch("/master-layouts.json");
      if (!response.ok) throw new Error();
      layouts = (await response.json()).layouts;
    } catch { this.error.set("No se pudieron cargar las columnas de los masters. Actualiza la página y vuelve a intentar."); return; }
    this.demo.set(true);
    this.practice.set(false);
    this.user.set(data.demoUser);
    this.catalog.set(canonicalCatalogs({ ...data.demoCatalogs, master_layouts: layouts }));
    this.practiceStore.configure(layouts ?? {});
    this.owners.set(data.demoOwners);
    this.suppliers.set([]);
    this.demoRows = data.masterDemoShipments;
    this.filters.reset();
    this.applied = {};
    this.activeStatus.set("");
    this.error.set("");
    this.notice.set("");
    await this.resetMaster();
    this.masterSelection.reset();
    this.phase.set("workspace");
    if (practice) await this.enablePractice();
  }
  async enablePractice(): Promise<void> {
    if (!this.demo() || (this.sheet && !await this.sheet.canLeave())) return;
    this.invoiceSelection.set(null);
    this.section.set("masters");
    try {
      this.demoRows = this.practiceStore.start(this.demoRows);
      this.practice.set(true);
      if (this.masterReady()) await this.refresh();
      else {
        this.masterSelection.patchValue({ owner_id: this.logisticsOwners()[0]?.id ?? "" });
        await this.chooseMaster();
      }
    } catch (error) { this.error.set(this.message(error)); }
  }
  async resetPractice(): Promise<void> {
    if (!this.demo() || (this.sheet && !await this.sheet.canLeave())) return;
    if (!window.confirm("¿Restablecer los datos ficticios? Se borrarán solo los cambios de práctica de este navegador.")) return;
    try {
      const data = await import("./demo");
      this.practiceStore.reset();
      this.demoRows = data.masterDemoShipments;
      await this.enablePractice();
    } catch (error) { this.error.set(this.message(error)); }
  }
  async apply(referenceQuery = this.filters.controls.q.value, restoreCursor = false): Promise<void> {
    if (!this.masterReady()) return;
    const { sort_by, sort_direction, ...values } = this.filters.getRawValue();
    if (
      values.ship_date_from &&
      values.ship_date_to &&
      values.ship_date_from > values.ship_date_to
    ) {
      this.error.set("La fecha inicial no puede ser posterior a la final.");
      return;
    }
    if (this.sheet && !await this.sheet.canLeave()) return;
    values.q = referenceQuery.trim();
    this.filters.controls.q.setValue(values.q);
    this.activeStatus.set(values.status);
    this.ordering.set({ key: sort_by, direction: sort_direction === "desc" ? "desc" : "asc" });
    this.applied = Object.fromEntries(
      Object.entries(values)
        .map(([key, value]) => [key, value.trim()])
        .filter(([, value]) => value !== ""),
    );
    if (this.masterOwner()) this.applied["owner_id"] = this.masterOwner();
    await this.refresh(restoreCursor);
  }
  setMasterColumnFilter({ key, values }: {key: string; values: string[]}) {
    this.masterColumnFilters.update(current => {
      const next = { ...current };
      if (values.length) next[key] = values;
      else delete next[key];
      return next;
    });
  }
  setMasterColumnWidth({ key, width }: { key: string; width: number }) {
    this.masterColumnWidths.update(widths => ({ ...widths, [key]: width }));
  }
  clearMasterColumnFilters() {
    if (this.sheet?.saving() || this.sheet?.editing()) return;
    this.masterColumnFilters.set({});
  }
  toggleMasterColumnFilters() {
    if (this.sheet?.saving() || this.sheet?.editing()) return;
    this.showMasterColumnFilters.update(visible => !visible);
    if (!this.showMasterColumnFilters()) this.clearMasterColumnFilters();
  }
  async selectMasterSheet(view: "operations" | "excel" | "pending"): Promise<void> {
    if (this.loading() || view === this.masterSheetView() || (this.sheet && !await this.sheet.canLeave())) return;
    this.restoreMasterCursor.set(true);
    this.masterSheetView.set(view);
  }
  async sortMaster(order: TableOrder) {
    if (!this.masterReady() || this.loading() || (this.sheet && !await this.sheet.canLeave())) return;
    const focusKey = order.key || this.ordering().key;
    this.ordering.set(order);
    this.filters.patchValue({ sort_by: order.key, sort_direction: order.direction });
    await this.refreshAndFocusMaster(sheet => sheet.focusColumn(focusKey));
  }
  private async refreshAndFocusMaster(focus: (sheet: MasterSheetComponent) => void) {
    const request = this.listRequest + 1;
    await this.refresh(false);
    if (request !== this.listRequest) return;
    afterNextRender(() => {
      const doc = this.host.nativeElement.ownerDocument;
      if (request === this.listRequest && this.sheet && doc.activeElement === doc.body) focus(this.sheet);
    }, { injector: this.injector });
  }
  async clear(): Promise<void> {
    if (this.sheet && !await this.sheet.canLeave()) return;
    this.filters.reset();
    this.clearMasterColumnFilters();
    await this.apply();
  }
  async refresh(restoreCursor = true): Promise<void> {
    if (!this.masterReady()) return;
    if (this.sheet && !await this.sheet.canLeave()) return;
    this.restoreMasterCursor.set(restoreCursor);
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    const request = ++this.listRequest;
    this.loading.set(true);
    this.error.set("");
    try {
      if (this.demo()) {
        this.highestMasterSec.set(0);
        if (this.practice()) this.demoRows = this.practiceStore.refresh();
        const rows = this.demoRows.filter((row) =>
          Object.entries(this.applied).every(([key, value]) => {
            if (key === "q")
              return [row.reference_raw, row.sender, row.consignee, ...Object.values(row.master_data ?? {})].some(
                (text) => text?.toLowerCase().includes(value.toLowerCase()),
              );
            if (key === "ship_date_from")
              return !!row.ship_date && row.ship_date >= value;
            if (key === "ship_date_to")
              return !!row.ship_date && row.ship_date <= value;
            return row[key as keyof Shipment] === value;
          }),
        );
        const order = this.ordering();
        if (order.key) rows.sort((a, b) => {
          const left = masterValue(a, order.key), right = masterValue(b, order.key);
          if (!left || !right) return Number(!left) - Number(!right);
          const comparison = order.key === "master.sec" ? Number(left) - Number(right) : left.localeCompare(right, "es-MX", { sensitivity: "base" });
          return order.direction === "desc" ? -comparison : comparison;
        });
        this.rows.set(rows);
      } else {
        const query = new URLSearchParams({ ...this.applied, sheet: "true" });
        const order = this.ordering();
        if (order.key) {
          query.set("sort_by", order.key);
          query.set("sort_direction", order.direction);
        }
        const sheet = await this.api.request<Page<Shipment> & {
          formula_catalog?: import("./master-formulas").FormulaCatalog;
          pending_review?: number; excel_sheets?: WorkbookSheetChoice[]; highest_sec?: number;
        }>(
          `/masters/shipments?${query}`,
          "GET",
          undefined,
          controller.signal,
        );
        if (request !== this.listRequest) return;
        if (sheet.items.length !== sheet.total) {
          throw new Error("El servidor entregó una hoja incompleta. Actualiza el servidor y vuelve a intentar.");
        }
        this.highestMasterSec.set(sheet.highest_sec ?? 0);
        this.rows.set(sheet.items);
        this.pendingMasterCount.set(sheet.pending_review ?? 0);
        this.formulaCatalog.set(sheet.formula_catalog ?? {});
        this.excelSheets.set(sheet.excel_sheets ?? []);
        if (!this.pendingMasterCount() && this.showPendingMaster()) this.masterSheetView.set(null);
      }
    } catch (error) {
      if (request !== this.listRequest) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      this.rows.set([]);
      this.error.set(this.message(error));
    } finally {
      if (request === this.listRequest) this.loading.set(false);
    }
  }
  ownerName(id: string): string {
    return (
      this.owners().find((owner) => owner.id === id)?.display_name ?? "Usuario"
    );
  }
  count(status: string): string {
    return this.summary()
      ? String(this.summary()!.by_status[status] ?? 0)
      : "—";
  }
  openBatchMasterUpdate(): void {
    if (this.section() === "home" && this.canRefreshMasters()) this.batchMasterUpdate.set(true);
  }
  closeBatchMasterUpdate(): void {
    this.batchMasterUpdate.set(false);
    void this.home?.load();
    if (this.masterReady()) void this.refresh();
  }
  async openBatchMasterReview(ownerId: string): Promise<void> {
    this.batchMasterUpdate.set(false);
    await this.openMasterFromHome(ownerId);
    if (this.section() === "masters" && this.masterOwner() === ownerId && this.pendingMasterCount()) {
      this.selectMasterSheet("pending");
    }
  }
  async openCreate(): Promise<void> {
    if (!this.canCreate()) return;
    if (this.sheet && !await this.sheet.canLeave()) return;
    this.selected.set(null);
    this.resetEditor();
    this.modal.set(true);
  }
  private resetEditor(): void {
    this.editorError.set("");
    this.identifierError.set("");
    this.conflict.set(false);
    this.identifiers.set([]);
  }
  async open(row: Shipment): Promise<void> {
    if (this.sheet && !await this.sheet.canLeave()) return;
    const request = ++this.detailRequest;
    this.detailLoading.set(true);
    this.error.set("");
    try {
      const fresh = this.demo()
        ? row
        : await this.api.request<Shipment>(`/shipments/${row.id}`);
      if (request !== this.detailRequest) return;
      if (
        fresh.owner_id !== this.masterOwner()
      )
        throw new Error("El registro no pertenece al master seleccionado.");
      this.selected.set(fresh);
      this.resetEditor();
      this.modal.set(true);
      await this.loadIdentifiers();
    } catch (error) {
      this.error.set(this.message(error));
    } finally {
      if (request === this.detailRequest) this.detailLoading.set(false);
    }
  }
  closeEditor(): void {
    this.modal.set(false);
    this.detailRequest++;
  }
  naturalMasterOrder(): boolean {
    return Object.keys(this.applied).every(key=>key==="owner_id") && !this.ordering().key;
  }
  readonly transferableMasters = computed(()=>this.user()?.role==="SUPER_ADMIN"
    ? this.batchMasterOwners().filter(owner=>owner.id!==this.masterOwner()).map(owner=>({id:owner.id,name:owner.display_name})) : []);
  replaceSheetRows(rows: Shipment[]): void {
    this.rows.set(rows);
  }
  appendSheetRows(rows: Shipment[]): void {
    this.rows.update(items => [...items, ...rows.filter(row => row.owner_id === this.masterOwner())]);
  }
  updateSheetRow(row: Shipment): void {
    if (this.demo() && this.practice()) this.demoRows = this.practiceStore.rows;
    if (row.owner_id !== this.masterOwner()) return;
    this.rows.update((items) =>
      items.map((item) => (item.id === row.id ? row : item)),
    );
  }
  async reloadDetail(): Promise<void> {
    const row = this.selected();
    if (row) {
      this.modal.set(false);
      await this.open(row);
    }
  }
  async loadIdentifiers(): Promise<void> {
    const id = this.selected()?.id;
    if (!id || this.demo()) return;
    this.identifiersLoading.set(true);
    this.identifierError.set("");
    try {
      const data = await this.api.request<Identifier[]>(
        `/shipments/${id}/identifiers`,
      );
      if (this.selected()?.id === id) this.identifiers.set(data);
    } catch (error) {
      if (this.selected()?.id === id)
        this.identifierError.set(this.message(error));
    } finally {
      if (this.selected()?.id === id) this.identifiersLoading.set(false);
    }
  }
  async save(data: Record<string, unknown>): Promise<void> {
    if (!this.canWrite() || this.saving() || this.conflict()) return;
    this.saving.set(true);
    this.editorError.set("");
    const previous = this.selected();
    if (!previous && (!this.canCreate() || (
      !String(data["reference_raw"] ?? "").trim() &&
      (!String(data["operation_code"] ?? "").trim() || !String(data["business_unit"] ?? "").trim())
    ))) {
      this.editorError.set("Captura TYPE y BU para generar la referencia automáticamente.");
      this.saving.set(false);
      return;
    }
    try {
      if (!previous) data["owner_id"] = this.masterOwner();
      const row = await this.api.request<Shipment>(
        previous ? `/shipments/${previous.id}` : "/shipments",
        previous ? "PATCH" : "POST",
        data,
      );
      this.selected.set(row);
      this.editor?.acceptSaved(row);
      if (!previous) this.masterSheetView.set("operations");
      this.notice.set(
        previous
          ? "Cambios guardados."
          : row.reference_raw ? `Embarque creado: ${row.reference_raw}. Ya puedes agregar sus documentos.` : "Embarque creado. Puedes completar sus datos más adelante.",
      );
      // Switch the existing form to edit mode immediately: a later read failure must never resubmit a creation.
      await this.loadIdentifiers();
      await this.refresh();
    } catch (error) {
      this.editorError.set(this.message(error));
      if (error instanceof ApiError && error.status === 409 && previous)
        this.conflict.set(true);
      if (error instanceof ApiError && error.status === 0)
        this.editorError.set(
          "No se confirmó el guardado. Cierra el detalle y actualiza la lista para comprobar si se registró antes de intentarlo otra vez.",
        );
    } finally {
      this.saving.set(false);
    }
  }
  async addIdentifier(data: {
    kind: string;
    raw_value: string;
  }): Promise<void> {
    const id = this.selected()?.id;
    if (!id || !this.canWrite() || this.saving()) return;
    this.saving.set(true);
    this.identifierError.set("");
    try {
      const row = await this.api.request<Identifier>(
        `/shipments/${id}/identifiers`,
        "POST",
        data,
      );
      this.identifiers.update((items) => [...items, row]);
      this.editor?.clearIdentifier();
    } catch (error) {
      this.identifierError.set(this.message(error));
    } finally {
      this.saving.set(false);
    }
  }
}
