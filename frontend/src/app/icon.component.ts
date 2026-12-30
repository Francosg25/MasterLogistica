import { Component, input } from "@angular/core";

export type IconName = "home" | "grid" | "wallet" | "document" | "history" | "arrow" | "plus" | "filter" | "expand" | "save" | "undo" | "download" | "upload" | "refresh" | "paint" | "sign-out" | "keyboard" | "search" | "menu" | "analytics" | "check" | "target" | "calendar" | "warning" | "columns" | "redo" | "rows" | "chevron" | "close" | "edit" | "changes" | "help" | "trash";

// Small, local SVGs keep controls sharp at every scale without loading a font.
@Component({
  selector: "app-icon",
  standalone: true,
  host: { "aria-hidden": "true" },
  template: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true"><path [attr.d]="paths[name()]" /></svg>`,
})
export class IconComponent {
  name = input<IconName>("grid");
  readonly paths: Record<IconName, string> = {
    columns: "M3 4h18v16H3zM10 4v16M14 9h3m-3 4h3",
    redo: "m16 4 5 5-5 5M21 9H10a6 6 0 0 0 0 12",
    rows: "M3 5h18M3 10h18M3 15h18M3 20h18",
    chevron: "m6 9 6 6 6-6",
    close: "m6 6 12 12M18 6 6 18",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6m4-6v6",
    edit: "m15 5 4 4m-15 11 4-1L21 6l-4-4L4 15z",
    help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 4.4 2.65Q12 12.4 12 14m0 3h.01",
    changes: "M10 4h10M10 12h10M10 20h10M3 4l1 1 2-2M3 12l1 1 2-2M3 20l1 1 2-2",
    home: "m3 10 9-7 9 7M5 9v11h5v-6h4v6h5V9",
    grid: "M4 4h16v16H4zM4 9h16M4 14h16M10 4v16",
    wallet: "M4 6h14a2 2 0 0 1 2 2v11H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h13v2M20 11h-5v5h5M16 13.5h.01",
    document: "M14 3H5v18h14V8l-5-5v5h5M8 12h8M8 16h6",
    history: "M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l3 2",
    arrow: "M5 12h14m-5-5 5 5-5 5",
    plus: "M12 5v14M5 12h14",
    filter: "M4 7h16M7 12h10M10 17h4",
    expand: "M9 4H4v5M15 4h5v5M20 15v5h-5M4 15v5h5",
    save: "M5 3h13l3 3v15H3V3h2M7 3v6h10V3M7 21v-8h10v8",
    undo: "m8 4-5 5 5 5M3 9h11a6 6 0 0 1 0 12",
    download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
    upload: "M12 16V4m-5 5 5-5 5 5M4 16v5h16v-5",
    refresh: "M20 4v5h-5m4.8 0A8 8 0 1 0 20 15",
    paint: "m9 3 10 10-6 6a2 2 0 0 1-2.8 0L4 12.8a2 2 0 0 1 0-2.8l6-6m-5 9h14m1 2s-2 2.4-2 4a2 2 0 0 0 4 0c0-1.6-2-4-2-4Z",
    "sign-out": "M10 4H4v16h6M10 12h11m-5-5 5 5-5 5",
    keyboard: "M3 6h18v13H3zM7 10h.01M11 10h.01M15 10h.01M18 10h.01M7 14h.01M10 15h7",
    search: "M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15m5.5 13 5 5",
    menu: "M4 8h16M4 16h16",
    analytics: "M4 4v16h16M8 15v-3m5 3V7m5 8v-5",
    check: "M20 11v1a8 8 0 1 1-5-7.4M10 11l3 3 7-8",
    target: "M20 12a8 8 0 1 1-8-8m5 8a5 5 0 1 1-5-5m0 5 8-8m-4 0h4v4",
    warning: "M10.3 3.9 2.6 17.4A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.6L13.7 3.9a2 2 0 0 0-3.4 0ZM12 9v4m0 3h.01",
    calendar: "M6 5h12a2 2 0 0 1 2 2v12H4V7a2 2 0 0 1 2-2Zm2-2v4m8-4v4M4 10h16m-12 4h1m3 0h1m3 0h1",
  };
}
