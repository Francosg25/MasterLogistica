import { Component, ElementRef, computed, inject, input, linkedSignal, output } from "@angular/core";
import { IconComponent } from "./icon.component";

export type InspectorMode = "row" | "changes";
export interface SheetEntry {
  id: string;
  row: number;
  col: number;
  letter: string;
  address: string;
  label: string;
  hint: string;
  reference: string;
  value: string;
  before: string;
  missing: boolean;
  changed: boolean;
  color?: { before: string | null; after: string | null };
  font?: { before: string | null; after: string | null };
}

const normalize = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
const PAGE_SIZE = 60;

@Component({
  selector: "sheet-inspector",
  imports: [IconComponent],
  templateUrl: "./sheet-inspector.component.html",
  styleUrl: "./sheet-inspector.component.css",
  host: { "(keydown.escape)": "close.emit()" },
})
export class SheetInspectorComponent {
  readonly mode = input.required<InspectorMode>();
  readonly entries = input.required<SheetEntry[]>();
  readonly active = input.required<{ row: number; col: number }>();
  readonly rowNumber = input.required<number>();
  readonly lastRow = input.required<number>();
  readonly saving = input(false);
  readonly jump = output<SheetEntry>();
  readonly revert = output<SheetEntry>();
  readonly step = output<number>();
  readonly close = output<void>();

  private host: ElementRef<HTMLElement> = inject(ElementRef);
  readonly query = linkedSignal(() => { this.mode(); return ""; });
  readonly onlyMissing = linkedSignal(() => { this.mode(); this.rowNumber(); return false; });
  readonly pending = computed(() => this.entries().filter(entry => entry.missing).length);
  readonly results = computed(() => {
    const term = normalize(this.query());
    const changes = this.mode() === "changes";
    const entries = !changes && this.onlyMissing() && this.pending()
      ? this.entries().filter(entry => entry.missing) : this.entries();
    if (!term) return entries;
    // Prefer an exact column letter (e.g. BA) or address over a partial match.
    const exact: SheetEntry[] = [], matches: SheetEntry[] = [];
    for (const item of entries) {
      if (item.letter.toLowerCase() === term || item.address.toLowerCase() === term) exact.push(item);
      else if (normalize([item.label, item.hint, item.value, ...(changes ? [item.reference, item.before] : [])].join(" ")).includes(term)) matches.push(item);
    }
    return exact.concat(matches);
  });
  readonly cursor = linkedSignal(() => { this.results(); return 0; });
  readonly limit = linkedSignal(() => { this.query(); this.mode(); return PAGE_SIZE; });
  readonly visible = computed(() => this.results().slice(0, this.limit()));
  readonly more = computed(() => this.results().length > this.limit());

  focusSearch() {
    const input = this.host.nativeElement.querySelector<HTMLInputElement>("input");
    input?.focus({ preventScroll: true });
    input?.select();
  }
  showMore() { this.limit.update(limit => limit + PAGE_SIZE); }
  search(term: string) {
    this.query.set(term);
    this.host.nativeElement.querySelector(".entries")?.scrollTo(0, 0);
  }
  searchKey(event: KeyboardEvent) {
    if (event.isComposing || !this.results().length || this.saving()) return;
    if (event.key === "Enter") {
      event.preventDefault();
      this.jump.emit(this.results()[this.cursor()]);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = Math.max(0, Math.min(this.results().length - 1, this.cursor() + (event.key === "ArrowUp" ? -1 : 1)));
      if (next >= this.limit()) this.showMore();
      this.cursor.set(next);
      requestAnimationFrame(() => this.host.nativeElement.querySelector(".candidate")?.scrollIntoView({block: "nearest"}));
    }
  }
}
