import { ChangeDetectorRef, Component, OnDestroy, computed, inject, input, output, signal } from "@angular/core";
import { IconComponent } from "./icon.component";

export interface FilterOption { value: string; label: string }
export type ColumnSelections = Readonly<Partial<Record<string, readonly string[]>>>;

@Component({
  selector: "column-value-filter",
  standalone: true,
  imports: [IconComponent],
  styleUrl: "./column-value-filter.component.css",
  template: `
    <button type="button" class="value-filter-trigger" [class.column-trigger]="column()" [disabled]="disabled()"
      [class.active-filter]="activeFilter()" [attr.popovertarget]="panelId()"
      [attr.aria-label]="column() ? 'Filtrar ' + label() : label()" [title]="'Filtrar ' + label()"
      [attr.aria-description]="column() && activeFilter() ? 'Filtro activo' : null"
      (click)="prepare(menu)">
      @if (!column()) { <span>{{ caption() }}</span> }
      <app-icon name="filter" />
    </button>
    <div popover #menu [id]="panelId()" class="value-filter-menu" role="dialog" [attr.aria-label]="'Filtrar ' + label()"
      (toggle)="releaseOptions(menu)" (copy)="$event.stopPropagation()" (paste)="$event.stopPropagation()">
      @if (fields().length > 1) {
        <label class="value-filter-field">Filtrar por
          <select [value]="field()" (change)="selectField($any($event.target).value)">
            @for (entry of fields(); track entry.value) {
              <option [value]="entry.value" [selected]="entry.value === field()">
                {{ entry.label }}{{ selectionFor(entry.value).length ? ' · Con filtro' : '' }}
              </option>
            }
          </select>
        </label>
      }
      <input type="search" aria-label="Buscar valor" placeholder="Buscar valor" autofocus
        [value]="search()" (input)="search.set($any($event.target).value)" (keydown.enter)="$event.preventDefault()" />
      <div class="value-filter-options">
        @if (loading()) { <p role="status">Cargando valores…</p> }
        @else if (error()) { <p role="alert">{{ error() }}</p> }
        @else {
        <label class="value-filter-select-all">
          <input type="checkbox" [checked]="allMatchesSelected()" [indeterminate]="!allMatchesSelected() && selectedMatches().length > 0"
            [disabled]="!matches().length"
            (change)="selectAll($any($event.target).checked)" />
          {{ search().trim() ? 'Seleccionar coincidencias' : 'Seleccionar todo' }}
        </label>
        @for (option of matches(); track option.value) {
          <label><input type="checkbox" [checked]="draft().has(option.value)"
            (change)="toggle(option.value, $any($event.target).checked)" /> {{ option.label }}</label>
        } @empty { <p>Sin coincidencias</p> }
        }
      </div>
      <footer>
        <button type="button" class="button subtle" (click)="apply(menu, [])">Quitar filtro</button>
        <button type="button" class="button primary" [disabled]="loading() || !selectedMatches().length" (click)="accept(menu)">Aceptar</button>
      </footer>
    </div>
  `,
})
export class ColumnValueFilterComponent implements OnDestroy {
  readonly panelId = input.required<string>();
  readonly label = input.required<string>();
  readonly choices = input<() => readonly FilterOption[]>(() => []);
  readonly selected = input<readonly string[]>([]);
  readonly fields = input<readonly FilterOption[]>([]);
  readonly fieldSelections = input<ColumnSelections>({});
  readonly loadChoices = input<(key: string, signal: AbortSignal) => Promise<readonly FilterOption[]>>();
  readonly column = input(false);
  readonly disabled = input(false);
  readonly applied = output<string[]>();
  readonly fieldApplied = output<{ key: string; values: string[] }>();

  private readonly changeDetector = inject(ChangeDetectorRef);
  private controller?: AbortController;
  private readonly options = signal<readonly FilterOption[]>([]);
  readonly field = signal("");
  readonly search = signal("");
  readonly draft = signal(new Set<string>());
  readonly loading = signal(false);
  readonly error = signal("");
  readonly activeFilter = computed(() => this.selected().length > 0 ||
    this.fields().some(entry => this.selectionFor(entry.value).length > 0));
  readonly matches = computed(() => {
    const search = this.search().trim().toLocaleLowerCase("es-MX");
    return this.options().filter(option => option.label.toLocaleLowerCase("es-MX").includes(search));
  });
  readonly selectedMatches = computed(() => this.matches().filter(option => this.draft().has(option.value)));
  readonly allMatchesSelected = computed(() => this.matches().length > 0 && this.selectedMatches().length === this.matches().length);
  readonly caption = computed(() => {
    const selected = this.selected();
    if (!selected.length) return "Todas";
    if (selected.length > 1) return `${selected.length} seleccionadas`;
    return this.choices()().find(option => option.value === selected[0])?.label ?? selected[0];
  });

  prepare(menu: HTMLDivElement) {
    if (menu.matches(":popover-open")) return;
    const fields = this.fields();
    const field = fields.find(entry => this.selectionFor(entry.value).length) ?? fields[0];
    void this.selectField(field?.value ?? "");
  }

  selectionFor(key: string): readonly string[] {
    return key ? this.fieldSelections()[key] ?? [] : this.selected();
  }

  async selectField(key: string) {
    this.controller?.abort();
    this.field.set(key);
    this.search.set("");
    this.error.set("");
    this.options.set([]);
    const load = this.loadChoices();
    this.loading.set(!!load);
    const controller = new AbortController();
    this.controller = controller;
    try {
      const options = load ? await load(key, controller.signal) : this.choices()();
      if (controller.signal.aborted) return;
      const selected = this.selectionFor(key);
      this.options.set(options);
      this.draft.set(new Set(selected.length ? selected : options.map(option => option.value)));
    } catch (error) {
      if (!controller.signal.aborted) {
        this.error.set(error instanceof Error ? error.message : "No se pudieron cargar los valores.");
      }
    } finally {
      if (!controller.signal.aborted) this.loading.set(false);
    }
  }

  releaseOptions(menu: HTMLDivElement) {
    if (menu.matches(":popover-open")) return;
    this.controller?.abort();
    this.options.set([]);
  }

  ngOnDestroy() {
    this.controller?.abort();
  }

  selectAll(checked: boolean) {
    const next = new Set(this.draft());
    for (const { value } of this.matches()) {
      if (checked) next.add(value);
      else next.delete(value);
    }
    this.draft.set(next);
    // A user can click an option before Angular paints the bulk update.
    // Synchronize its native checked state before accepting the next click.
    this.changeDetector.detectChanges();
  }

  toggle(value: string, checked: boolean) {
    const next = new Set(this.draft());
    if (checked) next.add(value);
    else next.delete(value);
    this.draft.set(next);
  }

  apply(menu: HTMLDivElement, values: string[]) {
    menu.hidePopover();
    const key = this.field();
    if (key) this.fieldApplied.emit({ key, values });
    else this.applied.emit(values);
  }
  accept(menu: HTMLDivElement) {
    const values = this.selectedMatches().map(option => option.value);
    this.apply(menu, values.length === this.options().length ? [] : values);
  }
}
