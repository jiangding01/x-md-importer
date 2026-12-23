// 测试支架(只给 *.test.ts 用):真实 draft-js 的最小类型收口与状态工具,以及直接运行 injector 本体的页面替身
// (真实 Draft 状态 + 最小 DOM / fiber 形状,提交后延迟渲染)。
import { createRequire } from 'node:module';
import { vi } from 'vitest';
import { ISO_SOURCE, type ImportBlock, type ImportResult } from './protocol';

// ---- draft-js 没有类型声明:只在这里用最小类型收口 ----
export interface Chars {
  clear(): Chars;
  push(c: unknown): Chars;
}
export interface Block {
  getKey(): string;
  getType(): string;
  getText(): string;
  getLength(): number;
  getCharacterList(): Chars;
  getEntityAt(i: number): string | null;
  merge(p: Record<string, unknown>): Block;
}
export interface BlockMap {
  set(k: string, b: Block): BlockMap;
  forEach(cb: (b: Block) => void): void;
}
export interface Content {
  getBlocksAsArray(): Block[];
  getBlockMap(): BlockMap;
  getFirstBlock(): Block;
  createEntity(type: string, mutability: string, data: unknown): Content;
  getLastCreatedEntityKey(): string;
  set(k: string, v: unknown): Content;
}
export interface Selection {
  merge(p: Record<string, unknown>): Selection;
  getHasFocus(): boolean;
  getAnchorKey(): string;
}
export interface State {
  getCurrentContent(): Content;
  getSelection(): Selection;
  getLastChangeType(): string | null;
  getNativelyRenderedContent(): Content | null;
  isInCompositionMode(): boolean;
  mustForceSelection(): boolean;
}
export interface DraftModule {
  EditorState: {
    createWithContent(c: Content): State;
    push(s: State, c: Content, type: string): State;
    set(s: State, p: object): State;
    undo(s: State): State;
    redo(s: State): State;
    acceptSelection(s: State, sel: Selection): State;
  };
  ContentState: { createFromText(t: string): Content };
  SelectionState: { createEmpty(k: string): Selection };
  Modifier: { insertText(c: Content, sel: Selection, t: string): Content };
  CharacterMetadata: { create(p?: object): unknown };
  genKey(): string;
}
export const { EditorState, ContentState, SelectionState, Modifier, CharacterMetadata, genKey } = createRequire(import.meta.url)(
  'draft-js',
) as DraftModule;

export const text = (s: State): string =>
  s
    .getCurrentContent()
    .getBlocksAsArray()
    .map((b) => b.getText())
    .join('|');

/** 光标放到第 i 块末尾。 */
export const caret = (s: State, i: number): State => {
  const b = s.getCurrentContent().getBlocksAsArray()[i]!;
  const at = { anchorOffset: b.getLength(), focusOffset: b.getLength(), hasFocus: true };
  return EditorState.acceptSelection(s, SelectionState.createEmpty(b.getKey()).merge(at));
};
export const base = (t: string): State => caret(EditorState.createWithContent(ContentState.createFromText(t)), 0);
export const type = (s: State, t: string): State =>
  EditorState.push(s, Modifier.insertText(s.getCurrentContent(), s.getSelection(), t), 'insert-characters');
// ---------------------------------------------------------------------------
// 端到端:运行 injector 本体
// ---------------------------------------------------------------------------

export const RENDER_MS = 40;
export const UPLOAD_MS = 600;
export const ARTICLE = '/compose/articles/edit/1';

export const isMedia = (b: Block): boolean => b.getType() === 'atomic';
export const mediaCount = (s: State): number => s.getCurrentContent().getBlocksAsArray().filter(isMedia).length;
export const markerCount = (s: State): number =>
  s.getCurrentContent().getBlocksAsArray().filter((b) => b.getText().includes('__MARKFLOW_IMG_')).length;
/** 块序列的可读形态:文字块原样,图片记作 [图]。 */
export const layout = (s: State): string[] =>
  s.getCurrentContent().getBlocksAsArray().map((b) => (isMedia(b) ? '[图]' : b.getText()));

/** 页面替身:onChange 只排队,RENDER_MS 后最后一次提交生效;X 换回旧状态则立即生效并丢弃排队的提交。 */
export function createPage(initial: State) {
  let state = initial;
  let queued: State | null = null;
  const page = {
    commits: [] as State[],
    /** 每次渲染后的历史状态。 */
    history: [initial],
    onRender: null as null | ((s: State) => void),
    /** 每次上传回调被调用时的真实状态。 */
    uploadsAt: [] as State[],
    get state() {
      return state;
    },
    render(next: State) {
      state = next;
      page.history.push(next);
      page.onRender?.(next);
    },
    submit(next: State) {
      queued = next;
      setTimeout(() => {
        if (queued !== next) return;
        queued = null;
        page.render(next);
      }, RENDER_MS);
    },
    /** X 直接换回旧状态对象。 */
    revertTo(old: State) {
      queued = null;
      state = old;
    },
  };
  return page;
}
export type Page = ReturnType<typeof createPage>;

/** X 的上传:完成后把 MEDIA 块插到文末(真机多见),基于**当时的**真实状态。 */
export const xInsertMedia = (page: Page, id: string | null): void => {
  const content = page.state.getCurrentContent().createEntity('MEDIA', 'IMMUTABLE', id === null ? {} : { mediaId: id });
  const entity = content.getLastCreatedEntityKey();
  const sample = content.getFirstBlock();
  const characterList = sample.getCharacterList().clear().push(CharacterMetadata.create({ entity }));
  const block = sample.merge({ key: genKey(), type: 'atomic', text: ' ', characterList });
  const next = content.set('blockMap', content.getBlockMap().set(block.getKey(), block));
  page.submit(EditorState.push(page.state, next.set('selectionAfter', page.state.getSelection()), 'insert-fragment'));
};

let runInjector: () => void = () => {};

/** 加载 injector 本体(在 beforeAll 里调用一次)。 */
export async function loadInjector(): Promise<void> {
  vi.stubGlobal('defineUnlistedScript', (main: () => void) => main);
  const mod = (await import('@/entrypoints/injector')) as unknown as { default: () => void };
  runInjector = mod.default;
}

/** 假时钟 + 静音控制台;返回按片段取告警的函数。 */
export function useFakePage(): (part: string) => unknown[][] {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return (part) => warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes(part));
}

/**
 * 搭好页面并加载 injector,返回发起导入与派发事件的入口。
 * pendingMedia:上传后一直拿不到 mediaId;initial:导入前的编辑器状态;onSubmit:拦截 / 改写插件提交(返回 null 即丢弃);
 * dropMedia:第 n 次上传(从 1 起)完成后 X 不插图。
 */
export function setup(
  opts: {
    pendingMedia?: boolean;
    initial?: State;
    onSubmit?: (s: State) => State | null;
    dropMedia?: (nth: number) => boolean;
  } = {},
) {
  const page = createPage(opts.initial ?? base('旧文章'));
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const listen = (type: string, fn: (e: unknown) => void): void => {
    docListeners.set(type, (docListeners.get(type) ?? new Set()).add(fn));
  };
  const props = {
    get editorState() {
      return page.state;
    },
    onChange: (s: State) => {
      page.commits.push(s);
      const next = opts.onSubmit ? opts.onSubmit(s) : s;
      if (next) page.submit(next);
    },
    onFilesAdded: () => {
      page.uploadsAt.push(page.state);
      if (opts.dropMedia?.(page.uploadsAt.length)) return;
      const id = opts.pendingMedia ? null : String(1000 + page.uploadsAt.length);
      setTimeout(() => xInsertMedia(page, id), UPLOAD_MS);
    },
  };
  const editor = {
    isConnected: true,
    __reactFiber$test: { return: null, child: null, sibling: null, stateNode: { props }, memoizedProps: null },
    getBoundingClientRect: () => ({ width: 800, height: 600, top: 100 }),
    contains: (n: unknown) => n === editor,
    focus: () => {},
    textContent: '',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const title = {};
  const doc = {
    activeElement: editor as unknown,
    // 空稿取样:浏览器在光标处插入字符,经 Draft 进入状态
    execCommand: (cmd: string, _ui: boolean, ch: string) => {
      if (cmd === 'insertText') page.submit(type(caret(page.state, 0), ch));
      return true;
    },
    querySelectorAll: (sel: string) => (sel.startsWith('[contenteditable') ? [editor] : []),
    addEventListener: listen,
    removeEventListener: (type: string, fn: (e: unknown) => void) => docListeners.get(type)?.delete(fn),
  };
  const location = { pathname: ARTICLE, origin: 'https://x.com' };
  let onMessage: (e: unknown) => void = () => {};
  let result: ImportResult | null = null;
  const win = {
    location,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      if (type === 'message') onMessage = fn;
    },
    postMessage: (m: { kind: string; result?: ImportResult }) => {
      if (m.kind === 'import-result') result = m.result ?? null;
    },
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', location);
  vi.stubGlobal('PerformanceObserver', undefined); // 保存观察不可用:稳定窗退化为按写入时间判定
  runInjector();

  return {
    page,
    location,
    focusTitle: () => {
      doc.activeElement = title;
    },
    fire: (type: string) => docListeners.get(type)?.forEach((fn) => fn({ target: editor })),
    /** 清掉本页遗留的定时器(同一用例里搭多个页面时用)。 */
    dispose: () => vi.clearAllTimers(),
    listenerCount: (type: string) => docListeners.get(type)?.size ?? 0,
    get result() {
      return result;
    },
    /** 每张图前默认带一段文字;imagesOnly 则只有图片。 */
    start(images: number, mode: 'replace' | 'append' = 'replace', imagesOnly = false) {
      const blocks: ImportBlock[] = [];
      for (let i = 0; i < Math.max(images, 1); i += 1) {
        if (!imagesOnly) blocks.push({ kind: 'text', type: 'unstyled', text: `段${i}`, inlineStyleRanges: [], links: [] } as ImportBlock);
        if (i < images) blocks.push({ kind: 'image', fallbackText: `![图${i}](a.png)`, source: 'a.png' } as ImportBlock);
      }
      const files = Array.from({ length: images }, () => ({ file: {} as File }));
      const data = { source: ISO_SOURCE, kind: 'import', nonce: 'n', id: 1, blocks, mode, images: files, cover: null };
      onMessage({ source: win, data });
    },
    /** 推进假时钟直到条件成立(超时即失败)。 */
    async until(cond: () => boolean, maxMs = 200_000) {
      for (let t = 0; t < maxMs; t += 5) {
        if (cond()) return;
        await vi.advanceTimersByTimeAsync(5);
      }
      throw new Error('until 超时');
    },
  };
}
export type Harness = ReturnType<typeof setup>;

export const expectedLayout = (n: number): string[] => Array.from({ length: n }, (_, i) => [`段${i}`, '[图]']).flat();
/** 第 n 张图已归位的那一刻(n 张图、占位剩 total-n)。 */
export const placed = (h: Harness, n: number, total: number) => () =>
  mediaCount(h.page.state) === n && markerCount(h.page.state) === total - n;
