import { Component, computed, input, output, signal } from "@angular/core";
import { IconComponent } from "./icon.component";

export interface FilterOption { value: string; label: string }

@Component({
  selector: "column-value-filter",
  standalone: true,
  imports: [IconComponent],
  styleUrl: "./column-value-filter.component.css",
  template: `
    <button type="button" class="value-filter-trigger" [class.column-trigger]="column()" [disabled]="disabled()"
      [class.active-filter]="selected().length" [attr.popovertarget]="panelId()"
      [attr.aria-label]="column() ? 'Filtrar ' + label() : label()" [title]="'Filtrar ' + label()"
      (click)="prepare(menu)">
      @if (!column()) { <span>{{ caption() }}</span> }
      <app-icon name="filter" />
    </button>
    <div popover #menu [id]="panelId()" class="value-filter-menu" role="dialog" [attr.aria-label]="'Filtrar ' + label()"
      (toggle)="releaseOptions(menu)" (copy)="$event.stopPropagation()" (paste)="$event.stopPropagation()">
      <input type="search" aria-label="Buscar valor" placeholder="Buscar valor" autofocus
        [value]="search()" (input)="search.set($any($event.target).value)" (keydown.enter)="$event.preventDefault()" />
      <div class="value-filter-options">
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
      </div>
      <footer>
        <button type="button" class="button subtle" (click)="apply(menu, [])">Quitar filtro</button>
        <button type="button" class="button primary" [disabled]="!selectedMatches().length" (click)="accept(menu)">Aceptar</button>
      </footer>
    </div>
  `,
})
export class ColumnValueFilterComponent {
  readonly panelId = input.required<string>();
  readonly label = input.required<string>();
  readonly choices = input.required<() => readonly FilterOption[]>();
  readonly selected = input<readonly string[]>([]);
  readonly column = input(false);
  readonly disabled = input(false);
  readonly applied = output<string[]>();

  private readonly options = signal<readonly FilterOption[]>([]);
  readonly search = signal("");
  readonly draft = signal(new Set<string>());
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
    this.options.set(this.choices()());
    this.search.set("");
    const selected = this.selected();
    this.draft.set(new Set(selected.length ? selected : this.options().map(option => option.value)));
  }

  releaseOptions(menu: HTMLDivElement) {
    if (!menu.matches(":popover-open")) this.options.set([]);
  }

  selectAll(checked: boolean) {
    const next = new Set(this.draft());
    for (const { value } of this.matches()) {
      if (checked) next.add(value);
      else next.delete(value);
    }
    this.draft.set(next);
  }

  toggle(value: string, checked: boolean) {
    const next = new Set(this.draft());
    if (checked) next.add(value);
    else next.delete(value);
    this.draft.set(next);
  }

  apply(menu: HTMLDivElement, values: string[]) {
    menu.hidePopover();
    this.applied.emit(values);
  }
  accept(menu: HTMLDivElement) {
    const values = this.selectedMatches().map(option => option.value);
    this.apply(menu, values.length === this.options().length ? [] : values);
  }
}
