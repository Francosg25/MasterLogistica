import { Component, computed, input, output } from "@angular/core";

export type SortDirection = "asc" | "desc";

/** A neutral order is opt-in: finance and metrics retain their two-state sort. */
export function nextSortDirection(current: SortDirection | "", first: SortDirection, allowClear = false): SortDirection | "" {
  if (!current) return first;
  if (allowClear && current !== first) return "";
  return current === "asc" ? "desc" : "asc";
}
export interface TableOrder<Key extends string = string> {
  key: Key | "";
  direction: SortDirection;
}

@Component({
  selector: "th[sortHeader]",
  standalone: true,
  host: {
    "scope": "col",
    "class": "sort-header",
    "[attr.aria-sort]": "direction() ? (direction() === 'asc' ? 'ascending' : 'descending') : null",
  },
  template: `
    <button type="button" [disabled]="disabled()" [tabIndex]="tabIndex()"
      [attr.aria-label]="'Ordenar por ' + label()"
      [title]="next() === '' ? 'Recuperar orden original' : 'Ordenar por ' + label() + (next() === 'desc' ? ' · Descendente' : ' · Ascendente')"
      (click)="activate()">
      <span class="sort-label">{{ label() }}</span>
      <svg class="sort-mark" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor"
        stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
        <path [attr.d]="direction() === 'asc' ? 'M8 13V3M5 6l3-3 3 3' : direction() === 'desc' ? 'M8 3v10M5 10l3 3 3-3' : 'M8 3v10M5 6l3-3 3 3M5 10l3 3 3-3'" />
      </svg>
    </button>
    <ng-content />
  `,
})
export class SortHeaderComponent {
  label = input.required<string>({ alias: "sortHeader" });
  direction = input<SortDirection | "">("");
  first = input<SortDirection>("asc");
  allowClear = input(false);
  disabled = input(false);
  tabIndex = input(0);
  sorted = output<SortDirection>();
  cleared = output<void>();
  next = computed(() => nextSortDirection(this.direction(), this.first(), this.allowClear()));
  activate(): void {
    const next = this.next();
    if (next) this.sorted.emit(next);
    else this.cleared.emit();
  }
}
