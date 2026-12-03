import { Component, computed, input, output, signal } from "@angular/core";
import { IconComponent } from "./icon.component";

export interface FilterOption { value: string; label: string }

@Component({
  selector: "analytics-value-filter",
  standalone: true,
  imports: [IconComponent],
  template: `
    <button type="button" class="analytics-value-trigger" [class.column-trigger]="column()"
      [class.active-filter]="selected().length" [attr.popovertarget]="panelId()"
      [attr.aria-label]="column() ? 'Filtrar ' + label() : label()" [title]="'Filtrar ' + label()"
      (click)="prepare(menu)">
      @if (!column()) { <span>{{ caption() }}</span> }
      <app-icon name="filter" />
    </button>
    <div popover #menu [id]="panelId()" class="analytics-value-menu" role="dialog" [attr.aria-label]="'Filtrar ' + label()">
      <input type="search" aria-label="Buscar valor" placeholder="Buscar valor" autofocus
        [value]="search()" (input)="search.set($any($event.target).value)" (keydown.enter)="$event.preventDefault()" />
      <div class="analytics-value-options">
        <label class="analytics-select-all">
          <input type="checkbox" [checked]="allSelected()" [indeterminate]="!allSelected() && draft().size > 0"
            (change)="selectAll($any($event.target).checked)" />
          Seleccionar todo
        </label>
        @for (option of matches(); track option.value) {
          <label><input type="checkbox" [checked]="draft().has(option.value)"
            (change)="toggle(option.value, $any($event.target).checked)" /> {{ option.label }}</label>
        } @empty { <p>Sin coincidencias</p> }
      </div>
      <footer>
        <button type="button" class="button subtle" (click)="apply(menu, [])">Quitar filtro</button>
        <button type="button" class="button primary" [disabled]="!draft().size" (click)="accept(menu)">Aceptar</button>
      </footer>
    </div>
  `,
})
export class AnalyticsValueFilterComponent {
  readonly panelId = input.required<string>();
  readonly label = input.required<string>();
  readonly choices = input.required<() => readonly FilterOption[]>();
  readonly selected = input<readonly string[]>([]);
  readonly column = input(false);
  readonly applied = output<string[]>();

  private readonly options = signal<readonly FilterOption[]>([]);
  readonly search = signal("");
  readonly draft = signal(new Set<string>());
  readonly matches = computed(() => {
    const search = this.search().trim().toLocaleLowerCase("es-MX");
    return this.options().filter(option => option.label.toLocaleLowerCase("es-MX").includes(search));
  });
  readonly allSelected = computed(() => this.draft().size === this.options().length);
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

  selectAll(checked: boolean) {
    this.draft.set(new Set(checked ? this.options().map(option => option.value) : []));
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
    this.apply(menu, this.allSelected() ? [] : [...this.draft()]);
  }
}
