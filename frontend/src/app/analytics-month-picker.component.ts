import { Component, computed, input, output, signal } from "@angular/core";
import { IconComponent } from "./icon.component";

const months = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
].map((label, index) => ({ label, value: String(index + 1).padStart(2, "0") }));

@Component({
  selector: "analytics-month-picker",
  standalone: true,
  imports: [IconComponent],
  styleUrl: "./analytics-month-picker.component.css",
  template: `
    <span class="analytics-month-label" [id]="fieldId() + '-label'">{{ label() }}</span>
    <button class="analytics-month-trigger" type="button" [attr.popovertarget]="fieldId()"
      [attr.aria-labelledby]="fieldId() + '-label ' + fieldId() + '-value'" aria-haspopup="dialog"
      (click)="prepare(picker)">
      <span [id]="fieldId() + '-value'">{{ caption() }}</span><app-icon name="calendar" />
    </button>
    <div class="analytics-month-popover" popover #picker [id]="fieldId()" role="dialog" [attr.aria-label]="label()">
      <div class="analytics-month-controls">
        <label>Mes<select autofocus aria-label="Mes" [value]="month()" (change)="month.set($any($event.target).value)">
          @for (option of options; track option.value) { <option [value]="option.value">{{ option.label }}</option> }
        </select></label>
        <label>Año<input type="number" min="1900" max="9998" step="1" inputmode="numeric" [value]="year()"
          (input)="year.set($any($event.target).value)" (keydown.enter)="$event.preventDefault(); accept(picker)" /></label>
      </div>
      <footer>
        <button class="button subtle" type="button" (click)="picker.hidePopover()">Cancelar</button>
        <button class="button primary" type="button" [disabled]="!validYear()" (click)="accept(picker)">Aceptar</button>
      </footer>
    </div>
  `,
})
export class AnalyticsMonthPickerComponent {
  readonly fieldId = input.required<string>();
  readonly label = input.required<string>();
  readonly value = input.required<string>();
  readonly selected = output<string>();
  readonly options = months;
  readonly month = signal("01");
  readonly year = signal("");
  readonly validYear = computed(() => /^\d{4}$/.test(this.year()) && +this.year() >= 1900 && +this.year() <= 9998);
  readonly caption = computed(() => {
    const [year, month] = this.value().split("-");
    const option = months.find(item => item.value === month);
    return option ? `${option.label} ${year}` : "Elegir mes";
  });

  prepare(picker: HTMLDivElement) {
    if (picker.matches(":popover-open")) return;
    const [year, month] = this.value().split("-");
    this.year.set(year || String(new Date().getFullYear()));
    this.month.set(month || "01");
  }

  accept(picker: HTMLDivElement) {
    if (!this.validYear()) return;
    picker.hidePopover();
    this.selected.emit(`${this.year()}-${this.month()}`);
  }
}
