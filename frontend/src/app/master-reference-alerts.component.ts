import {
  AfterViewInit, Component, ElementRef, EventEmitter, Input, Output, ViewChild, computed, input, signal,
} from "@angular/core";
import { IconComponent } from "./icon.component";
import { MasterReferenceAlerts, ReferenceEntry } from "./reference-audit";

type AlertFilter = "all" | "duplicate" | "format" | "dates";

@Component({
  selector: "master-reference-alerts",
  standalone: true,
  imports: [IconComponent],
  templateUrl: "./master-reference-alerts.component.html",
  styleUrl: "./master-reference-alerts.component.css",
})
export class MasterReferenceAlertsComponent implements AfterViewInit {
  @Input({ required: true }) masterName = "";
  readonly alerts = input.required<MasterReferenceAlerts>();
  @Output() closed = new EventEmitter<void>();
  @Output() masterOpened = new EventEmitter<ReferenceEntry | undefined>();
  @ViewChild("window", { static: true }) private dialog!: ElementRef<HTMLDialogElement>;
  readonly filter = signal<AlertFilter>("all");
  readonly query = signal("");
  readonly page = signal(0);
  readonly pageSize = 40;
  readonly number = new Intl.NumberFormat("es-MX");
  readonly filtered = computed(() => {
    const query = this.query().trim().toLocaleLowerCase("es-MX");
    const filter = this.filter();
    return this.alerts().rows.filter(({ entry, issue }) => {
      if (filter === "duplicate" && !issue.duplicate) return false;
      if (filter === "dates" && !issue.dates.length) return false;
      if (filter === "format" && !issue.format.length) return false;
      return !query || [entry.reference, entry.sec, entry.row, issue.message]
        .some(value => String(value ?? "").toLocaleLowerCase("es-MX").includes(query));
    });
  });
  readonly visible = computed(() => this.filtered().slice(this.page() * this.pageSize, (this.page() + 1) * this.pageSize));

  ngAfterViewInit() { this.dialog.nativeElement.showModal(); }

  setFilter(filter: AlertFilter) { this.page.set(0); this.filter.set(filter); }
  search(value: string) { this.page.set(0); this.query.set(value); }

  nextPage() { if ((this.page() + 1) * this.pageSize < this.filtered().length) this.page.update(n => n + 1); }
  previousPage() { if (this.page() > 0) this.page.update(n => n - 1); }

  close(event?: Event) {
    event?.preventDefault();
    this.dialog.nativeElement.close();
    this.closed.emit();
  }

  openMaster(entry?: ReferenceEntry) {
    this.dialog.nativeElement.close();
    this.masterOpened.emit(entry);
  }
}
