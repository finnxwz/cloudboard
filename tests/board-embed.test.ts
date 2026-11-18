// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TFile, type App, type MarkdownPostProcessor, type MarkdownPostProcessorContext, type Plugin } from 'obsidian';
import { addBoardCards, createBoardData, type BoardData } from '../src/board-data';
import {
  BoardEmbed, parseEmbedSizing, registerBoardEmbeds, resolveEmbedTitle,
  type EmbedCreator, type EmbedRegistry,
} from '../src/board-embed';
import { BoardImagePreview, type BoardViewOptions } from '../src/board-view';
import { setLanguage } from '../src/i18n';

beforeEach(() => {
  setLanguage('en');
  const proto = HTMLElement.prototype;
  Object.defineProperty(proto, 'empty', { configurable: true, value: function(this: HTMLElement) { this.replaceChildren(); } });
  Object.defineProperty(proto, 'addClass', { configurable: true, value: function(this: HTMLElement, cls: string) { this.classList.add(cls); } });
  Object.defineProperty(proto, 'setText', { configurable: true, value: function(this: HTMLElement, text: string) { this.textContent = text; } });
  const create = function(this: HTMLElement, tag: string, options: { cls?: string; text?: string; attr?: Record<string, string> } = {}) {
    const element = document.createElement(tag);
    if (options.cls) element.className = options.cls;
    if (options.text) element.textContent = options.text;
    for (const [key, value] of Object.entries(options.attr ?? {})) element.setAttribute(key, value);
    this.append(element);
    return element;
  };
  Object.defineProperty(proto, 'createEl', { configurable: true, value: create });
  Object.defineProperty(proto, 'createDiv', { configurable: true, value: function(this: HTMLElement, options: object) { return create.call(this, 'div', options); } });
  Object.defineProperty(proto, 'createSpan', { configurable: true, value: function(this: HTMLElement, options: object) { return create.call(this, 'span', options); } });
});

function makeFile(path: string): TFile {
  const file = new TFile();
  file.path = path;
  file.name = path.split('/').pop()!;
  file.extension = file.name.split('.').pop()!;
  file.basename = file.name.slice(0, -(file.extension.length + 1));
  return file;
}

function embedFixture(initialBoard: BoardData) {
  const boardFile = makeFile('Ideas/Moodboard.cloud');
  const localPhoto = makeFile('Photos/a.jpg');
  let raw = JSON.stringify(initialBoard);
  const files = new Map<string, TFile>([
    [boardFile.path, boardFile],
    [localPhoto.path, localPhoto],
  ]);
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of Array.from(listeners.get(event) ?? [])) listener(...args);
  };
  const openFile = vi.fn().mockResolvedValue(undefined);
  const getLeaf = vi.fn(() => ({ openFile }));
  const vault = {
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => { listeners.get(event)?.delete(cb); };
    }),
    read: vi.fn(async () => raw),
    process: vi.fn(),
    modify: vi.fn(),
    getAbstractFileByPath: vi.fn((path: string) => files.get(path) ?? null),
    getResourcePath: vi.fn((file: TFile) => `app://local/${file.path}`),
  };
  const embedByExtension: Record<string, EmbedCreator> = {};
  const embedRegistry: EmbedRegistry = {
    embedByExtension,
    registerExtension: vi.fn((ext: string, creator: EmbedCreator) => { embedByExtension[ext] = creator; }),
    unregisterExtension: vi.fn((ext: string) => { delete embedByExtension[ext]; }),
  };
  const app = {
    vault,
    workspace: { getLeaf },
    metadataCache: { getFirstLinkpathDest: vi.fn((path: string) => files.get(path) ?? (path === boardFile.name ? boardFile : null)) },
    embedRegistry,
  };
  return {
    app: app as unknown as App,
    boardFile,
    localPhoto,
    files,
    vault,
    openFile,
    getLeaf,
    embedRegistry,
    embedByExtension,
    emit,
    setBoard(next: BoardData) { raw = JSON.stringify(next); },
    setRaw(next: string) { raw = next; },
  };
}

describe('board embedding in notes', () => {
  it('registers .cloud and .pboard with embedRegistry and cleans up cleanly on unload', async () => {
    const board = addBoardCards(createBoardData('Moodboard'), [
      { id: 'a', column: 0, kind: 'local', file: 'Photos/a.jpg', title: 'Local photo' },
      { id: 'b', column: 2, kind: 'remote', url: 'https://i.pinimg.com/b.jpg', title: 'Online pin' },
    ]);
    const fixture = embedFixture(board);
    const disposers: Array<() => void> = [];
    const plugin = {
      app: fixture.app,
      register: vi.fn((cb: () => void) => { disposers.push(cb); }),
      registerMarkdownPostProcessor: vi.fn(),
    } as unknown as Plugin;

    const options: BoardViewOptions = { showCaptionBar: true, columnCount: 4 };
    const refreshEmbeds = registerBoardEmbeds(plugin, () => options);

    expect(fixture.embedRegistry.registerExtension).toHaveBeenCalledWith('cloud', expect.any(Function));
    expect(fixture.embedRegistry.registerExtension).toHaveBeenCalledWith('pboard', expect.any(Function));
    expect(plugin.registerMarkdownPostProcessor).not.toHaveBeenCalled();

    const containerEl = document.createElement('span');
    containerEl.className = 'internal-embed';
    containerEl.setAttribute('alt', 'Moodboard.cloud');
    const embed = fixture.embedByExtension.cloud!(
      { app: fixture.app, containerEl, linktext: 'Moodboard.cloud' },
      fixture.boardFile,
      '',
    ) as BoardEmbed;

    embed.load();
    await embed.loadFile();

    // onload() + immediate loadFile() should coalesce into a single vault read.
    expect(fixture.vault.read).toHaveBeenCalledTimes(1);
    expect(containerEl.classList.contains('cloudboard-embed')).toBe(true);
    expect(containerEl.classList.contains('is-loaded')).toBe(true);
    expect(containerEl.querySelector('.cloudboard-embed-title-text')!.textContent).toBe('Moodboard');
    expect(containerEl.querySelectorAll('.pinterest-board-column')).toHaveLength(4);
    expect(containerEl.querySelectorAll('img')).toHaveLength(2);
    expect(containerEl.querySelectorAll('img')[0]!.getAttribute('src')).toBe('app://local/Photos/a.jpg');
    expect(containerEl.querySelectorAll('img')[1]!.getAttribute('src')).toBe('https://i.pinimg.com/b.jpg');
    expect(containerEl.querySelectorAll('.pinterest-board-card-title')).toHaveLength(2);

    // Changing global settings refreshes active embeds in memory without writing to disk.
    options.showCaptionBar = false;
    options.columnCount = 2;
    setLanguage('de');
    refreshEmbeds();
    expect(containerEl.querySelectorAll('.pinterest-board-column')).toHaveLength(2);
    expect(containerEl.querySelectorAll('.pinterest-board-card-footer')).toHaveLength(0);
    expect(containerEl.querySelector('.cloudboard-embed-open')!.getAttribute('aria-label')).toBe('Board öffnen');
    expect(fixture.vault.process).not.toHaveBeenCalled();
    expect(fixture.vault.modify).not.toHaveBeenCalled();

    // Unloading the plugin unregisters extensions and unloads mounted embeds.
    for (const dispose of disposers) dispose();
    expect(fixture.embedByExtension.cloud).toBeUndefined();
    expect(fixture.embedByExtension.pboard).toBeUndefined();
    expect(containerEl.children).toHaveLength(0);
  });

  it('opens image lightbox and board file on click while blocking Live Preview collapse', async () => {
    const board = addBoardCards(createBoardData('Moodboard'), [
      { id: 'a', column: 0, kind: 'remote', url: 'https://i.pinimg.com/a.jpg', title: 'Inspiration' },
    ]);
    const fixture = embedFixture(board);
    const parent = document.createElement('div');
    const parentMouseDown = vi.fn();
    const parentClick = vi.fn();
    parent.addEventListener('mousedown', parentMouseDown);
    parent.addEventListener('click', parentClick);
    const containerEl = document.createElement('div');
    parent.append(containerEl);

    const embed = new BoardEmbed(fixture.app, containerEl, fixture.boardFile, '', () => ({ showCaptionBar: true }));
    embed.load();
    await embed.loadFile();

    const root = containerEl.querySelector<HTMLElement>('.cloudboard-embed-root')!;
    root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(parentMouseDown).not.toHaveBeenCalled();

    const previewSpy = vi.spyOn(BoardImagePreview.prototype, 'open');
    containerEl.querySelector<HTMLButtonElement>('.pinterest-board-image-button')!.click();
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
    previewSpy.mockRestore();

    containerEl.querySelector<HTMLButtonElement>('.cloudboard-embed-open')!.click();
    expect(fixture.getLeaf).toHaveBeenCalledWith(false);
    expect(fixture.openFile).toHaveBeenCalledWith(fixture.boardFile);

    containerEl.querySelector<HTMLButtonElement>('.cloudboard-embed-title')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(fixture.getLeaf).toHaveBeenCalledWith('tab');
  });

  it('live-updates on board edits, synced attachments, rename, and deletion', async () => {
    const board = addBoardCards(createBoardData('Moodboard'), [
      { id: 'a', column: 0, kind: 'local', file: 'Photos/delayed.jpg', title: '' },
    ]);
    const fixture = embedFixture(board);
    const containerEl = document.createElement('div');
    const embed = new BoardEmbed(fixture.app, containerEl, fixture.boardFile, '', () => ({ showCaptionBar: true }));
    embed.load();
    await embed.loadFile();

    // Missing attachment renders error and omits empty caption footer.
    expect(containerEl.querySelector<HTMLElement>('.pinterest-board-image-error')!.hidden).toBe(false);
    expect(containerEl.querySelector('.pinterest-board-card-footer')).toBeNull();

    // Attachment arrives via sync -> embed refreshes automatically.
    const delayed = makeFile('Photos/delayed.jpg');
    fixture.files.set(delayed.path, delayed);
    fixture.emit('create', delayed);
    await vi.waitFor(() => {
      expect(containerEl.querySelector('img')!.getAttribute('src')).toBe('app://local/Photos/delayed.jpg');
    });

    // Board file modified -> new card appears.
    fixture.setBoard(addBoardCards(board, [
      { id: 'b', column: 1, kind: 'remote', url: 'https://example.org/new.jpg', title: 'Added' },
    ]));
    fixture.emit('modify', fixture.boardFile);
    await vi.waitFor(() => expect(containerEl.querySelectorAll('.pinterest-board-card')).toHaveLength(2));

    // Board file deleted -> shows missing state without interactive open button.
    fixture.emit('delete', fixture.boardFile);
    expect(containerEl.textContent).toContain('no longer in the vault');
    expect(containerEl.querySelector('.cloudboard-embed-open')).toBeNull();
  });

  it('renders empty state and error recovery cleanly', async () => {
    const fixture = embedFixture(createBoardData('Empty'));
    const containerEl = document.createElement('div');
    const embed = new BoardEmbed(fixture.app, containerEl, fixture.boardFile, '', () => ({ showCaptionBar: true }));
    embed.load();
    await embed.loadFile();

    expect(containerEl.querySelector('.cloudboard-embed-empty')).not.toBeNull();
    containerEl.querySelector<HTMLButtonElement>('.cloudboard-embed-open-cta')!.click();
    expect(fixture.openFile).toHaveBeenCalledWith(fixture.boardFile);

    // Corrupt JSON -> error message + working retry button.
    fixture.setRaw('{broken');
    fixture.emit('modify', fixture.boardFile);
    await vi.waitFor(() => expect(containerEl.querySelector('.pinterest-board-error')).not.toBeNull());

    fixture.setBoard(addBoardCards(createBoardData('Recovered'), [
      { id: 'a', column: 0, kind: 'remote', url: 'https://example.org/ok.jpg', title: 'Back' },
    ]));
    containerEl.querySelector<HTMLButtonElement>('.cloudboard-embed-retry')!.click();
    await vi.waitFor(() => expect(containerEl.querySelectorAll('.pinterest-board-card')).toHaveLength(1));
  });

  it('parses custom aliases, dimensions, and subpath sizing cleanly', () => {
    const file = makeFile('Ideas/Moodboard.cloud');
    const el = document.createElement('span');

    el.setAttribute('alt', 'Ideas/Moodboard.cloud');
    expect(resolveEmbedTitle(file, el, 'Ideas/Moodboard.cloud')).toBe('Moodboard');

    el.setAttribute('alt', 'Moodboard.cloud > height=400');
    expect(resolveEmbedTitle(file, el, 'Moodboard.cloud', '#height=400')).toBe('Moodboard');

    el.setAttribute('alt', 'Summer Mood');
    expect(resolveEmbedTitle(file, el, 'Moodboard.cloud')).toBe('Summer Mood');

    el.setAttribute('alt', '600x350');
    expect(resolveEmbedTitle(file, el, 'Moodboard.cloud')).toBe('Moodboard');
    expect(parseEmbedSizing(el, '')).toEqual({ width: 600, height: 350 });

    el.setAttribute('alt', 'x420');
    expect(resolveEmbedTitle(file, el, 'Moodboard.cloud')).toBe('Moodboard');
    expect(parseEmbedSizing(el, '')).toEqual({ width: undefined, height: 420 });

    el.removeAttribute('alt');
    expect(parseEmbedSizing(el, '#height=500&width=640')).toEqual({ width: 640, height: 500 });
  });

  it('falls back to a Markdown post-processor when embedRegistry is unavailable', async () => {
    const board = addBoardCards(createBoardData('Moodboard'), [
      { id: 'a', column: 0, kind: 'remote', url: 'https://i.pinimg.com/a.jpg', title: 'Fallback' },
    ]);
    const fixture = embedFixture(board);
    delete (fixture.app as unknown as { embedRegistry?: EmbedRegistry }).embedRegistry;

    let postProcessor: MarkdownPostProcessor | undefined;
    const plugin = {
      app: fixture.app,
      register: vi.fn(),
      registerMarkdownPostProcessor: vi.fn((processor: MarkdownPostProcessor) => {
        postProcessor = processor;
        return processor;
      }),
    } as unknown as Plugin;

    registerBoardEmbeds(plugin, () => ({ showCaptionBar: true }));
    expect(postProcessor).toBeDefined();

    const section = document.createElement('div');
    const embedEl = document.createElement('span');
    embedEl.className = 'internal-embed file-embed mod-generic';
    embedEl.setAttribute('src', 'Moodboard.cloud#height=360');
    embedEl.setAttribute('alt', 'Moodboard.cloud');
    section.append(embedEl);

    const children: BoardEmbed[] = [];
    const context = {
      sourcePath: 'Notes/Journal.md',
      addChild: vi.fn((child: BoardEmbed) => { children.push(child); child.load(); }),
    } as unknown as MarkdownPostProcessorContext;

    await postProcessor!(section, context);
    await vi.waitFor(() => expect(embedEl.querySelectorAll('.pinterest-board-card')).toHaveLength(1));
    expect(embedEl.classList.contains('file-embed')).toBe(false);
    expect(embedEl.classList.contains('cloudboard-embed')).toBe(true);
    expect(embedEl.querySelector<HTMLElement>('.cloudboard-embed-body')!.style.getPropertyValue('--cloudboard-embed-max-height'))
      .toBe('360px');
    expect(children).toHaveLength(1);
  });
});
