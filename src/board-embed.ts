import {
  Component, Keymap, MarkdownRenderChild, Plugin, TFile, setIcon,
  type App, type TAbstractFile,
} from 'obsidian';
import {
  BOARD_EXTENSIONS, isBoardExtension, parseBoard, updateBoardColumns,
  type BoardCard, type BoardData,
} from './board-data';
import { BoardImagePreview, resolveCardImageSrc, type BoardViewOptions } from './board-view';
import { t } from './i18n';

export interface EmbedContext {
  app: App;
  containerEl: HTMLElement;
  linktext?: string;
  sourcePath?: string;
  displayMode?: boolean;
}

export type EmbedCreator = (context: EmbedContext, file: TFile, subpath: string) => Component;

export interface EmbedRegistry {
  embedByExtension?: Record<string, EmbedCreator>;
  registerExtension?(extension: string, creator: EmbedCreator): void;
  registerExtensions?(extensions: string[], creator: EmbedCreator): void;
  unregisterExtension?(extension: string): void;
  unregisterExtensions?(extensions: string[]): void;
}

type AppWithEmbedRegistry = App & { embedRegistry?: EmbedRegistry };

interface EmbedSizing {
  width?: number;
  height?: number;
}

type EmbedState =
  | { kind: 'loading' }
  | { kind: 'ready'; board: BoardData }
  | { kind: 'error'; message: string }
  | { kind: 'missing' };

const MIN_EMBED_DIMENSION = 120;
const MAX_EMBED_DIMENSION = 4000;
const DIMENSION_PATTERN = /^(\d+)(?:x(\d+))?$|^x(\d+)$/i;

function parseDimension(value: string | null | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(MAX_EMBED_DIMENSION, Math.max(MIN_EMBED_DIMENSION, parsed));
}

export function parseEmbedSizing(containerEl: HTMLElement, subpath: string): EmbedSizing {
  let width = parseDimension(containerEl.getAttribute('width'));
  let height = parseDimension(containerEl.getAttribute('height'));
  const alt = containerEl.getAttribute('alt')?.trim();
  const altMatch = alt ? DIMENSION_PATTERN.exec(alt) : null;
  if (altMatch) {
    width ??= parseDimension(altMatch[1]);
    height ??= parseDimension(altMatch[2] ?? altMatch[3]);
  }
  const heightMatch = /(?:^|[#&])height=(\d+)(?:$|&)/i.exec(subpath);
  if (heightMatch) height ??= parseDimension(heightMatch[1]);
  const widthMatch = /(?:^|[#&])width=(\d+)(?:$|&)/i.exec(subpath);
  if (widthMatch) width ??= parseDimension(widthMatch[1]);
  return { width, height };
}

export function resolveEmbedTitle(
  file: TFile,
  containerEl: HTMLElement,
  linktext?: string,
  subpath = '',
): string {
  const alt = containerEl.getAttribute('alt')?.trim();
  if (!alt || DIMENSION_PATTERN.test(alt)) return file.basename;
  const lowered = alt.toLowerCase();
  const defaults = new Set(
    [file.path, file.name, file.basename, linktext]
      .filter((value): value is string => Boolean(value))
      .flatMap(value => {
        const lower = value.toLowerCase();
        return subpath ? [lower, `${lower}${subpath.toLowerCase()}`] : [lower];
      }),
  );
  if (defaults.has(lowered)) return file.basename;
  for (const prefix of [file.path, file.name, file.basename]) {
    if (lowered.startsWith(`${prefix.toLowerCase()} > `)) return file.basename;
  }
  return alt;
}

export class BoardEmbed extends MarkdownRenderChild {
  private revision = 0;
  private state: EmbedState = { kind: 'loading' };
  private unloaded = false;
  private hasLoaded = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    private app: App,
    containerEl: HTMLElement,
    public file: TFile,
    private subpath: string,
    private getOptions: () => BoardViewOptions,
    private activeEmbeds?: Set<BoardEmbed>,
    private linktext?: string,
  ) {
    super(containerEl);
  }

  onload(): void {
    this.unloaded = false;
    this.activeEmbeds?.add(this);
    this.containerEl.classList.remove('file-embed', 'mod-generic');
    this.containerEl.addClass('cloudboard-embed');

    this.registerEvent(this.app.vault.on('modify', file => {
      if (file === this.file || this.usesAttachment(file.path)) void this.refresh();
    }));
    const refreshAttachment = (file: TAbstractFile): void => {
      if (this.usesAttachment(file.path)) void this.refresh();
    };
    this.registerEvent(this.app.vault.on('create', refreshAttachment));
    this.registerEvent(this.app.vault.on('delete', file => {
      if (file === this.file) {
        this.revision++;
        this.inFlight = null;
        this.state = { kind: 'missing' };
        this.render();
      } else if (this.usesAttachment(file.path)) {
        void this.refresh();
      }
    }));
    this.registerEvent(this.app.vault.on('rename', file => {
      if (file === this.file) void this.refresh();
    }));

    if (!this.inFlight && !this.hasLoaded) void this.loadFile();
  }

  loadFile(): Promise<void> {
    if (this.unloaded) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const task = this.refresh();
    this.inFlight = task;
    void task.finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });
    return task;
  }

  onunload(): void {
    this.unloaded = true;
    this.revision++;
    this.inFlight = null;
    this.state = { kind: 'loading' };
    this.activeEmbeds?.delete(this);
    this.containerEl.classList.remove('cloudboard-embed');
    this.containerEl.empty();
  }

  applySettings(): void {
    if (this.unloaded || this.state.kind === 'loading') return;
    this.render();
  }

  private usesAttachment(path: string): boolean {
    return this.state.kind === 'ready' &&
      this.state.board.cards.some(card => card.kind === 'local' && card.file === path);
  }

  private async refresh(): Promise<void> {
    if (this.unloaded) return;
    const revision = ++this.revision;
    try {
      const board = parseBoard(await this.app.vault.read(this.file));
      if (this.unloaded || revision !== this.revision) return;
      this.hasLoaded = true;
      this.state = { kind: 'ready', board };
      this.render();
    } catch (error) {
      if (this.unloaded || revision !== this.revision) return;
      this.hasLoaded = true;
      this.state = { kind: 'error', message: error instanceof Error ? error.message : String(error) };
      this.render();
    }
  }

  private openBoard(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    const pane = Keymap.isModEvent(event);
    void this.app.workspace.getLeaf(pane).openFile(this.file);
  }

  private render(): void {
    if (this.unloaded) return;
    const scrollTop = this.containerEl.querySelector('.cloudboard-embed-body')?.scrollTop ?? 0;
    const scrollLeft = this.containerEl.querySelector('.pinterest-board-scroll')?.scrollLeft ?? 0;
    const sizing = parseEmbedSizing(this.containerEl, this.subpath);

    this.containerEl.classList.remove('file-embed', 'mod-generic');
    this.containerEl.addClass('cloudboard-embed');
    this.containerEl.addClass('is-loaded');
    this.containerEl.empty();

    const root = this.containerEl.createDiv({ cls: 'cloudboard-embed-root' });
    if (sizing.width) root.style.maxWidth = `${sizing.width}px`;
    // Prevent Live Preview's CodeMirror ancestor from collapsing the embed on pointer clicks inside the board.
    root.addEventListener('mousedown', event => { event.stopPropagation(); });

    this.renderHeader(root, this.state.kind !== 'missing');

    const body = root.createDiv({ cls: 'cloudboard-embed-body' });
    if (sizing.height) body.style.setProperty('--cloudboard-embed-max-height', `${sizing.height}px`);

    if (this.state.kind === 'missing') {
      const empty = body.createDiv({ cls: 'cloudboard-embed-empty' });
      empty.createEl('p', { text: t('boardMissing') });
      return;
    }

    if (this.state.kind === 'error') {
      const errorBox = body.createDiv({ cls: 'cloudboard-embed-empty' });
      errorBox.createEl('p', {
        cls: 'pinterest-board-error',
        text: t('boardLoadFailed', { error: this.state.message }),
      });
      const retry = errorBox.createEl('button', {
        cls: 'cloudboard-embed-retry',
        text: t('retry'),
        attr: { type: 'button' },
      });
      retry.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        void this.refresh();
      });
      return;
    }

    if (this.state.kind !== 'ready') return;

    const options = this.getOptions();
    const rawBoard = this.state.board;
    const targetColumns = options.columnCount ?? rawBoard.columns;
    // Adjust columns in memory only; viewing an embedded board never modifies the file on disk.
    const board = rawBoard.columns === targetColumns ? rawBoard : updateBoardColumns(rawBoard, targetColumns);

    if (board.cards.length === 0) {
      const empty = body.createDiv({ cls: 'cloudboard-embed-empty' });
      empty.createEl('p', { text: t('emptyBoardEmbed') });
      const open = empty.createEl('button', {
        cls: 'cloudboard-embed-open-cta',
        text: t('openBoard'),
        attr: { type: 'button' },
      });
      open.addEventListener('click', event => this.openBoard(event));
      return;
    }

    const scroll = body.createDiv({ cls: 'pinterest-board-scroll' });
    const grid = scroll.createDiv({ cls: 'pinterest-board-grid cloudboard-embed-grid' });
    grid.style.setProperty('--cloudboard-column-count', String(board.columns));
    grid.style.minWidth = `${board.columns * 100}px`;

    for (let column = 0; column < board.columns; column++) {
      const stack = grid.createDiv({
        cls: 'pinterest-board-column',
        attr: { 'aria-label': t('column', { number: column + 1 }) },
      });
      stack.dataset.column = String(column);
      for (const card of board.cards.filter(item => item.column === column)) {
        this.renderCard(stack, card, options.showCaptionBar);
      }
    }

    scroll.scrollLeft = scrollLeft;
    body.scrollTop = scrollTop;
  }

  private renderHeader(root: HTMLElement, interactive: boolean): void {
    const header = root.createDiv({ cls: 'cloudboard-embed-header' });
    const title = resolveEmbedTitle(this.file, this.containerEl, this.linktext, this.subpath);

    if (!interactive) {
      const titleLabel = header.createDiv({ cls: 'cloudboard-embed-title is-static' });
      const icon = titleLabel.createSpan({ cls: 'cloudboard-embed-title-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(icon, 'images');
      titleLabel.createSpan({ cls: 'cloudboard-embed-title-text', text: title });
      return;
    }

    const titleButton = header.createEl('button', {
      cls: 'cloudboard-embed-title',
      attr: { type: 'button', title: t('openBoard') },
    });
    const icon = titleButton.createSpan({ cls: 'cloudboard-embed-title-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(icon, 'images');
    titleButton.createSpan({ cls: 'cloudboard-embed-title-text', text: title });

    const openButton = header.createEl('button', {
      cls: 'cloudboard-embed-open',
      attr: { type: 'button', 'aria-label': t('openBoard'), title: t('openBoard') },
    });
    setIcon(openButton, 'external-link');

    const bindOpen = (button: HTMLButtonElement): void => {
      button.addEventListener('click', event => this.openBoard(event));
      button.addEventListener('auxclick', event => {
        if (event.button === 1) this.openBoard(event);
      });
    };
    bindOpen(titleButton);
    bindOpen(openButton);
  }

  private renderCard(parent: HTMLElement, card: BoardCard, showCaptionBar: boolean): void {
    const showCaption = showCaptionBar && card.title.trim().length > 0;
    const article = parent.createEl('article', { cls: 'pinterest-board-card cloudboard-embed-card' });
    article.classList.toggle('is-image-only', !showCaption);
    article.dataset.cardId = card.id;

    const media = article.createEl('button', {
      cls: 'pinterest-board-image-button',
      attr: { type: 'button', 'aria-label': t('enlargeImage', { title: card.title || t('image') }) },
    });
    const image = media.createEl('img', { attr: {
      alt: card.title, loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer',
    } });
    image.draggable = false;

    const error = media.createSpan({ cls: 'pinterest-board-image-error', text: t('imageUnavailable') });
    error.hidden = true;
    const { src, errorText } = resolveCardImageSrc(this.app, card);
    if (errorText) error.setText(errorText);
    image.addEventListener('error', () => { image.hidden = true; error.hidden = false; });

    if (src) {
      image.src = src;
      media.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        new BoardImagePreview(this.app, src, card.title).open();
      });
    } else {
      image.hidden = true;
      error.hidden = false;
    }

    if (showCaption) {
      const footer = article.createDiv({ cls: 'pinterest-board-card-footer' });
      footer.createSpan({ cls: 'pinterest-board-card-title', text: card.title });
    }
  }
}

export function registerBoardEmbeds(plugin: Plugin, getOptions: () => BoardViewOptions): () => void {
  const activeEmbeds = new Set<BoardEmbed>();
  const creator: EmbedCreator = (context, file, subpath) => new BoardEmbed(
    context.app ?? plugin.app,
    context.containerEl,
    file,
    subpath,
    getOptions,
    activeEmbeds,
    context.linktext,
  );

  const registry = (plugin.app as AppWithEmbedRegistry).embedRegistry;
  const registeredExtensions: string[] = [];
  let supportsEmbedRegistry = false;

  if (registry && typeof registry.registerExtension === 'function') {
    supportsEmbedRegistry = true;
    for (const ext of BOARD_EXTENSIONS) {
      if (registry.embedByExtension?.[ext]) continue;
      registry.registerExtension(ext, creator);
      registeredExtensions.push(ext);
    }
  } else if (registry && typeof registry.registerExtensions === 'function') {
    supportsEmbedRegistry = true;
    const toRegister = BOARD_EXTENSIONS.filter(ext => !registry.embedByExtension?.[ext]);
    if (toRegister.length) {
      registry.registerExtensions(toRegister, creator);
      registeredExtensions.push(...toRegister);
    }
  }

  if (supportsEmbedRegistry && registry) {
    plugin.register(() => {
      for (const ext of registeredExtensions) {
        if (registry.embedByExtension && registry.embedByExtension[ext] !== creator) continue;
        if (typeof registry.unregisterExtension === 'function') {
          registry.unregisterExtension(ext);
        } else if (typeof registry.unregisterExtensions === 'function') {
          registry.unregisterExtensions([ext]);
        } else if (registry.embedByExtension) {
          delete registry.embedByExtension[ext];
        }
      }
      for (const embed of Array.from(activeEmbeds)) embed.unload();
      activeEmbeds.clear();
    });
  } else {
    // Fallback for Reading View if Obsidian's internal embedRegistry is unavailable.
    plugin.registerMarkdownPostProcessor((element, context) => {
      const embeds = Array.from(element.querySelectorAll<HTMLElement>('.internal-embed'));
      if (element.matches?.('.internal-embed')) embeds.unshift(element);
      for (const embedEl of embeds) {
        if (embedEl.classList.contains('cloudboard-embed')) continue;
        const src = embedEl.getAttribute('src');
        if (!src) continue;
        const hashIndex = src.indexOf('#');
        const linkpath = hashIndex >= 0 ? src.slice(0, hashIndex) : src;
        const subpath = hashIndex >= 0 ? src.slice(hashIndex) : '';
        const file = plugin.app.metadataCache.getFirstLinkpathDest(linkpath, context.sourcePath);
        if (!(file instanceof TFile) || !isBoardExtension(file.extension)) continue;
        const embed = new BoardEmbed(plugin.app, embedEl, file, subpath, getOptions, activeEmbeds, src);
        context.addChild(embed);
        void embed.loadFile();
      }
    });
    plugin.register(() => {
      for (const embed of Array.from(activeEmbeds)) embed.unload();
      activeEmbeds.clear();
    });
  }

  return () => {
    for (const embed of activeEmbeds) embed.applySettings();
  };
}
