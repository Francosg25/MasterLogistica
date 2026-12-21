import { Directive, ElementRef, effect, inject, input, output, signal } from "@angular/core";

/** Temporary feedback only. A duration of zero keeps an important message visible. */
@Directive({
  selector: "[autoDismiss]",
  standalone: true,
  host: {
    "(pointerenter)": "hovered.set(true)",
    "(pointerleave)": "hovered.set(false)",
    "(focusin)": "focused.set(true)",
    "(focusout)": "onFocusOut($event)",
  },
})
export class AutoDismissDirective {
  readonly autoDismiss = input(0);
  readonly dismissKey = input<unknown>();
  readonly expired = output<void>();
  readonly hovered = signal(false);
  readonly focused = signal(false);
  private readonly host = inject(ElementRef<HTMLElement>);

  constructor() {
    effect(onCleanup => {
      const duration = this.autoDismiss();
      this.dismissKey(); // A new message gets its own full reading time.
      if (duration <= 0 || this.hovered() || this.focused()) return;
      const timer = setTimeout(() => this.expired.emit(), duration);
      onCleanup(() => clearTimeout(timer));
    });
  }

  onFocusOut(event: FocusEvent): void {
    this.focused.set(event.relatedTarget instanceof Node && this.host.nativeElement.contains(event.relatedTarget));
  }
}
