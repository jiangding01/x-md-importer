/**
 * 导入收拢(纯函数):把一次导入在撤销栈里留下的许多步,收成「导入前内容 → 导入完成」一步。
 *
 * 不收拢时整次导入与随后的归位 / 清扫各占撤销步,用户改两个字再按 Cmd+Z 会一路撤掉大半篇文章。
 * 收拢后的撤销栈(栈顶在右):
 * - 导入前为空:`[导入完成]`——撤到底仍是完整文章;
 * - 导入前有内容:`[…导入前自己的撤销栈, 导入前内容, 导入完成]`——继续撤能找回原文。
 * 「导入前自己的撤销栈」只算本篇:X 站内换文章时不清撤销栈,上一篇的内容要先裁掉(见 ownHistory)。
 * 当前内容是「导入完成」的**新副本**(块相同、对象不同),多垫的这一层有两个用处:
 * - 输入法提交的文字不单独进撤销栈(Draft 先 set 再 push 同一对象),第一次 Cmd+Z 会退到栈顶;没有这层
 *   就直接越过整次导入;
 * - 回退监视按对象身份认内容,新对象才能把「X 换回收拢前的旧状态」认出来。
 *
 * 不依赖 Draft 类型:对象都来自页面运行时,方法一律可选,缺任何一个即返回 null,由调用方跳过。
 */

export interface HistorySelection {
  getAnchorKey?(): string;
  getAnchorOffset?(): number;
  getFocusKey?(): string;
  getFocusOffset?(): number;
  getIsBackward?(): boolean;
}

export interface HistoryContent {
  getBlockMap(): {
    /** 回调返回 false 时停止遍历(Immutable 约定)。 */
    forEach(cb: (block: { getText(): string; getKey(): string }) => void): void;
    has?(key: string): boolean;
  };
  getSelectionBefore?(): HistorySelection;
  set(key: string, value: unknown): HistoryContent;
}

/** Immutable.Stack:push 压到栈顶,toArray 从栈顶开始。 */
export interface HistoryStack {
  toArray?(): HistoryContent[];
  clear?(): HistoryStack;
  push?(content: HistoryContent): HistoryStack;
}

export interface HistoryState {
  getSelection(): HistorySelection;
  getCurrentContent(): HistoryContent;
  getLastChangeType?(): string | null;
  getUndoStack?(): HistoryStack;
  getRedoStack?(): HistoryStack;
  isInCompositionMode?(): boolean;
}

/** 收拢后的最近变更类型:非打字类型,避免用户接着打的字并入导入这一步。 */
const COMPACTED_CHANGE_TYPE = 'insert-fragment';

/**
 * 按字段重建一个新的选区对象。不能用 `merge({})` 或原对象:Immutable 的 set 在值相同时返回原对象,
 * 「新副本」就成了栈顶那个对象本身。hasFocus 固定为 true:撤销只会在正文有焦点时发生,记着 false
 * (如导入时焦点在侧边栏)会让撤销后光标不显示。
 */
function rebuildSelection(sel: HistorySelection): object | null {
  const SelStatic = (sel as unknown as { constructor: { createEmpty?(key: string): { merge?(p: object): object } } })
    .constructor;
  const anchorKey = sel.getAnchorKey?.();
  const focusKey = sel.getFocusKey?.();
  const anchorOffset = sel.getAnchorOffset?.();
  const focusOffset = sel.getFocusOffset?.();
  if (!anchorKey || !focusKey || anchorOffset === undefined || focusOffset === undefined) return null;
  const isBackward = sel.getIsBackward?.() ?? false;
  const fields = { anchorOffset, focusKey, focusOffset, isBackward, hasFocus: true };
  return SelStatic.createEmpty?.(anchorKey).merge?.(fields) ?? null;
}

/**
 * 相邻两步是否属于同一篇文章。Draft 每压一步撤销都把 selectionBefore 记成上一步里的选区,所以整篇替换也认得出;
 * 正文若被直接换掉而不经撤销栈,selectionBefore 可能指向新块,再看有没有保留下来的块。X 换文章则两样都没有。
 * 读不到所需字段时按同一篇处理(宁可多留,不丢用户内容)。
 */
function isSameArticle(newer: HistoryContent, older: HistoryContent): boolean {
  const olderBlocks = older.getBlockMap();
  const anchor = newer.getSelectionBefore?.().getAnchorKey?.();
  if (!anchor || typeof olderBlocks.has !== 'function' || olderBlocks.has(anchor)) return true;
  let shared = false;
  newer.getBlockMap().forEach((block) => {
    shared = olderBlocks.has?.(block.getKey()) === true;
    return !shared;
  });
  return shared;
}

/**
 * 撤销栈里属于本篇文章的部分(从栈顶开始);从当前内容逐步往下核对,第一处换文章以下全部丢弃。
 * 读不到撤销栈时返回 null。
 */
function ownHistory(state: HistoryState): HistoryContent[] | null {
  const stack = state.getUndoStack?.().toArray?.();
  if (!stack) return null;
  let newer = state.getCurrentContent();
  const cut = stack.findIndex((older) => {
    const same = isSameArticle(newer, older);
    newer = older;
    return !same;
  });
  return cut < 0 ? stack : stack.slice(0, cut);
}

/**
 * 导入前是否为空:当前内容**和**本篇的撤销栈都没有非空内容(只有取样字符的内容不算,判定由调用方传入)。
 * 用户刚清空旧文章再导入时撤销栈里还有旧文章,必须按「有内容」处理,否则再也撤不回来。
 * 读不到撤销栈时按「有内容」处理(宁可多留,不丢用户内容)。
 */
export function isBlankBefore(before: HistoryState, isSample: (text: string) => boolean): boolean {
  const stack = ownHistory(before);
  if (!stack) return false;
  return [before.getCurrentContent(), ...stack].every((content) => {
    let text = '';
    content.getBlockMap().forEach((b) => {
      text += b.getText();
    });
    return text === '' || isSample(text);
  });
}

/** 收拢导入历史,返回新的 EditorState;页面对象缺少所需方法时返回 null。 */
export function compactImportHistory<S extends HistoryState>(input: {
  current: S;
  /** 导入前的状态(空稿取样前)。 */
  before: S;
  wasEmpty: boolean;
}): S | null {
  const { current, before, wasEmpty } = input;
  const StateStatic = (current as unknown as { constructor: { set?(s: S, put: object): S } }).constructor;
  const redoStack = current.getRedoStack?.().clear?.();
  const caret = rebuildSelection(current.getSelection());
  if (typeof StateStatic.set !== 'function' || !redoStack || !caret) return null;

  let done = current.getCurrentContent();
  let base: HistoryStack | undefined;
  if (wasEmpty) {
    base = current.getUndoStack?.().clear?.();
  } else {
    // 撤销到某一步时,光标取自**被撤掉那一步**的 selectionBefore:「导入完成」须指向导入前的选区,
    // 沿用原值会指向导入前并不存在的块,编辑器会崩。
    const beforeCaret = rebuildSelection(before.getSelection());
    if (!beforeCaret) return null;
    done = done.set('selectionBefore', beforeCaret);
    const full = before.getUndoStack?.();
    const own = ownHistory(before);
    base = full;
    if (own && own.length < (full?.toArray?.().length ?? 0)) {
      base = full?.clear?.();
      for (const content of [...own].reverse()) base = base?.push?.(content); // 从最旧的压起,保持原顺序
    }
    base = base?.push?.(before.getCurrentContent());
  }
  const undoStack = base?.push?.(done);
  if (!undoStack) return null;
  const copy = done.set('selectionBefore', caret);
  if (copy === done) return null; // 多垫的一层没垫上:宁可不收拢
  return StateStatic.set(current, {
    currentContent: copy,
    undoStack,
    redoStack,
    lastChangeType: COMPACTED_CHANGE_TYPE,
    nativelyRenderedContent: null,
    forceSelection: false, // 只动历史,不碰 DOM 选区(焦点可能在标题框)
  });
}

/**
 * 收拢是否已落盘:「导入完成」那一层(收拢结果的栈顶)已在撤销栈里,或用户已撤回到它。不要求它仍在栈顶
 * ——X 会紧接着追加一步看不见的 change-block-data,用户也可能马上开始打字。
 */
export function isHistoryCompacted(state: HistoryState, compacted: HistoryState): boolean {
  const done = compacted.getUndoStack?.().toArray?.()[0];
  if (!done) return false;
  return state.getCurrentContent() === done || (state.getUndoStack?.().toArray?.() ?? []).includes(done);
}

export type CompactSkipReason = 'user-undo' | 'content-gone' | 'composing';

/** 不该收拢的情形(都为了不毁掉用户自己的撤销 / 重做余地);null = 可以收拢。 */
export function compactSkipReason(
  current: HistoryState,
  facts: {
    /** 导入期间监视到用户撤销 / 重做(无监视时为 false,靠下面的状态判断)。 */
    userUndid: boolean;
    composing: boolean;
    /** 本次导入的非图片块是否已全部不在(没有这类块时为 false)。 */
    importGone: boolean;
  },
): CompactSkipReason | null {
  const change = current.getLastChangeType?.() ?? null;
  const redo = current.getRedoStack?.().toArray?.() ?? [];
  if (facts.userUndid || change === 'undo' || change === 'redo' || redo.length > 0) return 'user-undo';
  if (facts.importGone) return 'content-gone';
  // 状态标记也看:无图导入没有输入法监听;标记若已过期,后果只是少收拢一次。
  if (facts.composing || current.isInCompositionMode?.() === true) return 'composing';
  return null;
}
