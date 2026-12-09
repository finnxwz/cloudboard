import { vi } from 'vitest';
export const requestUrl = vi.fn();

export class TFile {
  path = '';
  name = '';
  basename = '';
  extension = '';
}

export class Component {
  private loaded = false;
  private cleanups: Array<() => void> = [];
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.onload();
  }
  onload(): void {}
  unload(): void {
    if (!this.loaded) return;
    this.loaded = false;
    this.onunload();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }
  onunload(): void {}
  register(cb: () => void): void { this.cleanups.push(cb); }
  registerEvent(event: unknown): unknown {
    if (typeof event === 'function') this.cleanups.push(event as () => void);
    return event;
  }
}

export class MarkdownRenderChild extends Component {
  constructor(public containerEl: HTMLElement) { super(); }
}

export class Keymap {
  static isModEvent(evt?: MouseEvent | KeyboardEvent | null): 'tab' | boolean {
    if (!evt) return false;
    if ('button' in evt && evt.button === 1) return 'tab';
    return evt.ctrlKey || evt.metaKey ? 'tab' : false;
  }
}

export class FileView {
  app: unknown;
  file: TFile | null = null;
  contentEl: HTMLElement;
  constructor(leaf: { app: unknown }) {
    this.app = leaf.app;
    this.contentEl = document.createElement('div');
  }
  registerEvent(event: unknown): unknown { return event; }
}

export class Modal {
  contentEl = document.createElement('div');
  modalEl = document.createElement('div');
  constructor(public app: unknown) {}
  setTitle(_title: string): void {}
  onOpen(): void {}
  onClose(): void {}
  open(): void { this.onOpen(); }
  close(): void { this.onClose(); }
}

export class Notice { constructor(_text: string) {} }
export function setIcon(element: HTMLElement, icon: string): void { element.setAttribute('data-icon', icon); }
export function setTooltip(element: HTMLElement, text: string): void { element.setAttribute('aria-label', text); }
export class SuggestModal<T> extends Modal {
  setPlaceholder(_placeholder: string): void {}
}
export class Setting {}
export function normalizePath(path: string): string { return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''); }
