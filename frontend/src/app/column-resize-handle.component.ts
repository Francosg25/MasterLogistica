import { Component, input, output } from "@angular/core";

export interface ColumnResize {
  header: HTMLTableCellElement;
  width: number;
}

@Component({
  selector: "column-resize-handle",
  standalone: true,
  styles: `
    :host { position: absolute; inset-block: 0; inset-inline-end: 0; z-index: 1; width: 8px; }
    button { display: grid; place-items: center; width: 100%; height: 100%; padding: 0; border: 0;
      color: #365c80; background: transparent; cursor: col-resize; touch-action: none; }
    button::after { content: ""; width: 1px; height: 52%; background: currentColor; opacity: .4; }
    button:hover, button:active, button:focus-visible { color: #164b91; background: #d2e5fa; outline-offset: -2px; }
    button:hover::after, button:active::after { width: 2px; opacity: 1; }
  `,
  template: `
    <button type="button" [attr.aria-label]="'Ajustar ancho de ' + label()" title="Arrastrar para ajustar el ancho"
      aria-keyshortcuts="ArrowLeft ArrowRight" (pointerdown)="start($event)" (pointermove)="move($event)"
      (lostpointercapture)="drag = null" (keydown)="key($event)"></button>
  `,
})
export class ColumnResizeHandleComponent {
  readonly label = input.required<string>();
  readonly minimum = input(64);
  readonly resized = output<ColumnResize>();
  drag: { pointer: number; edge: number; header: HTMLTableCellElement; width: number } | null = null;

  start(event: PointerEvent) {
    if (event.button !== 0) return;
    const handle = event.currentTarget as HTMLButtonElement;
    const header = handle.closest("th");
    if (!header) return;
    event.preventDefault();
    this.drag = { pointer: event.pointerId, edge: event.clientX, header, width: header.getBoundingClientRect().width };
    handle.setPointerCapture(event.pointerId);
  }

  move(event: PointerEvent) {
    const { drag } = this;
    if (drag?.pointer === event.pointerId) this.resize(drag.header, drag.width + event.clientX - drag.edge);
  }

  key(event: KeyboardEvent) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const header = (event.currentTarget as HTMLButtonElement).closest("th");
    if (!header) return;
    event.preventDefault();
    this.resize(header, header.getBoundingClientRect().width + (event.key === "ArrowRight" ? 16 : -16));
  }

  private resize(header: HTMLTableCellElement, width: number) {
    this.resized.emit({ header, width: Math.round(Math.min(1000, Math.max(this.minimum(), width))) });
  }
}
