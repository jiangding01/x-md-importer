// 导入收拢:构造用真实 Draft.js 逐步撤销 / 重做验证;接线用页面替身直接运行 injector 本体(见 draftTestKit)。
import { createRequire } from 'node:module';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  base,
  caret,
  ContentState,
  EditorState,
  expectedLayout,
  layout,
  loadInjector,
  markerCount,
  mediaCount,
  placed,
  RENDER_MS,
  SelectionState,
  setup,
  text,
  type,
  useFakePage,
  type Content,
  type Harness,
  type Selection,
  type State,
} from './draftTestKit';
import { ARTICLE_SWITCHED_ERROR } from './protocol';
import { isSampleResidue } from './sampleResidue';
import { compactImportHistory, compactSkipReason, isBlankBefore, isHistoryCompacted } from './undoHistory';

// 只在本文件用到的 Draft 能力(撤销栈、文本替换)
interface Stack {
  size: number;
  toArray(): Content[];
}
type Full = State & { getUndoStack(): Stack; getRedoStack(): Stack };
type FullContent = Content & { getSelectionBefore(): Selection; getSelectionAfter(): Selection };
const full = (s: State): Full => s as Full;
const { Modifier } = createRequire(import.meta.url)('draft-js') as {
  Modifier: {
    replaceText(c: Content, sel: Selection, t: string): FullContent;
    removeRange(c: Content, sel: Selection, dir: string): FullContent;
  };
};

/** 选区的锚点与焦点所在块都存在。 */
const caretValid = (s: State): boolean => {
  const keys = s.getCurrentContent().getBlocksAsArray().map((b) => b.getKey());
  const sel = s.getSelection() as Selection & { getFocusKey(): string };
  return keys.includes(sel.getAnchorKey()) && keys.includes(sel.getFocusKey());
};
/** 与主提交同构:整体替换 / 追加,再补一步「归位」类修改。 */
const importInto = (s: State, lines: string[], append = false): State => {
  const fresh = ContentState.createFromText(lines.join('\n')).getBlocksAsArray();
  const content = s.getCurrentContent();
  let map = content.getBlockMap() as ReturnType<Content['getBlockMap']> & { clear(): ReturnType<Content['getBlockMap']> };
  if (!append) map = map.clear() as typeof map;
  for (const b of fresh) map = map.set(b.getKey(), b) as typeof map;
  const sel = SelectionState.createEmpty(fresh.at(-1)!.getKey());
  const next = content.set('blockMap', map).set('selectionBefore', sel).set('selectionAfter', sel);
  const done = caret(EditorState.push(s, next, 'insert-fragment'), next.getBlocksAsArray().length - 1);
  return EditorState.push(done, Modifier.replaceText(done.getCurrentContent(), done.getSelection(), '*'), 'move-block');
};
/** Draft 提交输入法文字的真实顺序:先 set 内容,再 push **同一**对象(不进撤销栈)。 */
const ime = (s: State, i: number, t: string): State => {
  const at = caret(s, i);
  const c = Modifier.replaceText(at.getCurrentContent(), at.getSelection(), t);
  const set = EditorState.set(at, { currentContent: c });
  return EditorState.push(EditorState.acceptSelection(set, c.getSelectionAfter()), c, 'insert-characters');
};
/** X 紧接着追加的一步看不见的修改。 */
const xAppend = (s: State): State => {
  const sel = SelectionState.createEmpty(s.getSelection().getAnchorKey());
  return EditorState.push(s, s.getCurrentContent().set('selectionAfter', sel), 'change-block-data');
};
const compact = (current: State, before: State): State => {
  const next = compactImportHistory({ current, before, wasEmpty: isBlankBefore(before, isSampleResidue) });
  if (!next) throw new Error('未收拢');
  return next;
};
/** 一直撤到底,每步校验光标;返回依次出现的不同正文。 */
const undoAll = (s: State): { seen: string[]; last: State; steps: number } => {
  const seen = [text(s)];
  let steps = 0;
  while (full(s).getUndoStack().size) {
    s = EditorState.undo(s);
    steps += 1;
    expect(caretValid(s), `撤销第 ${steps} 步`).toBe(true);
    if (seen.at(-1) !== text(s)) seen.push(text(s));
  }
  return { seen, last: s, steps };
};
const blank = (): State => base('');
/** X 站内换文章:换上全新的正文,撤销栈原样留着(真机取证)。 */
const switchTo = (s: State, t: string): State => {
  const fresh = ContentState.createFromText(t);
  const selection = SelectionState.createEmpty(fresh.getFirstBlock().getKey());
  return caret(EditorState.set(s, { currentContent: fresh, selection }), 0);
};
const cleared = (): State => clearAll(base('旧文章'));
/** 全选删除(单段正文)。 */
const clearAll = (s: State): State => {
  const b = s.getCurrentContent().getFirstBlock();
  const range = SelectionState.createEmpty(b.getKey()).merge({ focusOffset: b.getLength() });
  return EditorState.push(s, Modifier.removeRange(s.getCurrentContent(), range, 'backward'), 'remove-range');
};

describe('compactImportHistory(真实 Draft)', () => {
  const DONE = '一|二|三*';
  for (const how of ['键盘', '输入法'] as const) {
    for (const x of [false, true]) {
      const edit = (s: State): State => (how === '键盘' ? type(type(caret(s, 0), 'a'), 'b') : ime(s, 0, 'ab'));

      it(`空文章 · ${how}${x ? ' · X 追加一步' : ''}:只撤用户输入,撤到底仍是完整导入,重做恢复`, () => {
        const before = blank();
        let s = compact(importInto(before, ['一', '二', '三']), before);
        if (x) s = xAppend(s);
        s = edit(s);
        const r = undoAll(s);
        expect(r.seen).toEqual(['一ab|二|三*', DONE]);
        let redo = r.last;
        for (let i = 0; i < r.steps; i += 1) {
          redo = EditorState.redo(redo);
          expect(caretValid(redo)).toBe(true);
        }
        expect(text(redo)).toBe('一ab|二|三*');
      });

      it(`已有文章 · ${how}${x ? ' · X 追加一步' : ''}:先停在导入完成,再回到原文与用户更早的改动`, () => {
        for (const append of [false, true]) {
          const before = type(caret(type(base('旧'), '改'), 0), '动');
          const imported = append ? `旧改动|${DONE}` : DONE;
          let s = compact(importInto(before, ['一', '二', '三'], append), before);
          if (x) s = xAppend(s);
          s = edit(s);
          const r = undoAll(s);
          expect(r.seen.slice(1, 3)).toEqual([imported, '旧改动']);
          expect(r.seen.at(-1)).toBe('旧');
          let redo = r.last;
          for (let i = 0; i < r.steps; i += 1) {
            redo = EditorState.redo(redo);
            expect(caretValid(redo)).toBe(true);
          }
          expect(text(redo)).toBe(text(s));
        }
      });
    }
  }

  it('收拢前最后一步是用户打字:收拢后接着打不并入导入', () => {
    const before = base('旧');
    const s = compact(type(caret(importInto(before, ['一', '二']), 0), 'ab'), before);
    const typed = type(s, 'cd');
    expect(text(EditorState.undo(typed))).toBe('一ab|二*');
    // 打字自成一步(而不是并进「导入完成」副本那一步)
    expect(full(typed).getUndoStack().size).toBe(full(s).getUndoStack().size + 1);
  });

  it('当前内容与栈顶块相同但不是同一对象;当前选区恰好就是 selectionBefore 时也一样', () => {
    for (const before of [blank(), base('旧')]) {
      const f = importInto(before, ['一']);
      const sel = f.getSelection();
      // 连「选区内容完全相同」都构造出来:当前内容的 selectionBefore 就是当前选区对象
      const same = EditorState.set(f, { currentContent: f.getCurrentContent().set('selectionBefore', sel) });
      for (const current of [f, same]) {
        const s = compact(current, before);
        const top = full(s).getUndoStack().toArray()[0]!;
        expect(top).not.toBe(s.getCurrentContent());
        expect(top.getBlockMap()).toBe(s.getCurrentContent().getBlockMap());
        expect(s.getCurrentContent()).not.toBe(current.getCurrentContent());
      }
    }
  });

  it('只动历史:选区不变、清空重做栈、不强制 DOM 选区', () => {
    const before = blank();
    const f = importInto(before, ['一', '二']);
    const s = compact(f, before);
    expect(s.getSelection()).toBe(f.getSelection());
    const withRedo = EditorState.undo(type(f, 'a'));
    expect(full(withRedo).getRedoStack().size).toBe(1);
    expect(full(compact(withRedo, before)).getRedoStack().size).toBe(0);
    expect(s.mustForceSelection()).toBe(false);
    expect(EditorState.undo(s).getSelection().getHasFocus()).toBe(true);
  });

  it('导入前是反向选区:撤回导入前与重做回来后都保留方向', () => {
    const backward = (s: State): State =>
      EditorState.acceptSelection(s, s.getSelection().merge({ anchorOffset: 1, focusOffset: 0, isBackward: true, hasFocus: true }));
    const isBackward = (s: State): boolean => (s.getSelection() as Selection & { getIsBackward(): boolean }).getIsBackward();
    const before = backward(base('旧'));
    const s = compact(backward(importInto(before, ['一'])), before);
    const once = EditorState.undo(s);
    expect(isBackward(once)).toBe(true); // 当前选区那一份
    const back = EditorState.undo(once);
    expect(text(back)).toBe('旧');
    expect(isBackward(back)).toBe(true); // 导入前选区那一份
  });

  it('清空旧文章后导入:仍能撤回旧文章', () => {
    const before = cleared();
    expect(text(before)).toBe('');
    expect(undoAll(compact(importInto(before, ['一']), before)).seen).toEqual(['一*', '', '旧文章']);
  });

  it('换到新的空文章再导入:撤到底仍是完整导入,上一篇(连同更早几篇)不会出现', () => {
    const prev = type(caret(type(base('上一篇'), '改'), 0), '动');
    const twice = type(switchTo(prev, '第二篇'), '改');
    for (const from of [prev, twice, clearAll(prev)]) {
      const before = switchTo(from, '');
      expect(isBlankBefore(before, isSampleResidue)).toBe(true);
      const r = undoAll(type(caret(compact(importInto(before, ['一', '二']), before), 0), 'a'));
      expect(r.seen).toEqual(['一a|二*', '一|二*']);
    }
  });

  it('新文章里先打过字(或打了又删)再覆盖 / 追加导入:撤得回本篇,撤不到上一篇', () => {
    for (const append of [false, true]) {
      for (const from of [type(base('上一篇'), '改'), type(switchTo(type(base('上一篇'), '改'), '第二篇'), '改')]) {
        const before = type(switchTo(from, ''), '本篇');
        const done = append ? '本篇|一*' : '一*';
        expect(undoAll(compact(importInto(before, ['一'], append), before)).seen).toEqual([done, '本篇', '']);
        const wiped = clearAll(before);
        expect(undoAll(compact(importInto(wiped, ['一']), wiped)).seen).toEqual(['一*', '', '本篇', '']);
      }
    }
  });

  it('同一篇的历史不误裁:连续导入两次、全选粘贴、输入法、未收拢的导入、正文被直接换掉', () => {
    const start = type(base('原'), '文');
    const first = compact(importInto(start, ['一']), start);
    const second = compact(importInto(first, ['二']), first);
    expect(undoAll(second).seen).toEqual(['二*', '一*', '原文', '原']);

    // 全选后粘贴:整篇都是新块,但这一步的 selectionBefore 指向被替换的旧块
    const pasted = ContentState.createFromText('粘贴一\n粘贴二');
    const at = SelectionState.createEmpty(pasted.getFirstBlock().getKey());
    const swapped = start
      .getCurrentContent()
      .set('blockMap', pasted.getBlockMap())
      .set('selectionBefore', start.getSelection())
      .set('selectionAfter', at);
    const paste = EditorState.push(start, swapped, 'insert-fragment');
    expect(undoAll(compact(importInto(paste, ['一']), paste)).seen).toEqual(['一*', '粘贴一|粘贴二', '原文', '原']);

    const typed = type(ime(start, 0, '输入法'), '后');
    expect(undoAll(compact(importInto(typed, ['一']), typed)).seen.at(-1)).toBe('原');

    for (const append of [true, false]) {
      const loose = importInto(start, ['未收拢'], append);
      expect(undoAll(compact(importInto(loose, ['一']), loose)).seen.slice(-2)).toEqual(['原文', '原']);
    }

    // 正文被直接换掉(不进撤销栈)、selectionBefore 指向新块:靠保留下来的块认出是同一篇
    const head = ContentState.createFromText('新段').getFirstBlock();
    const c = start.getCurrentContent();
    const map = c.getBlockMap().set(head.getKey(), head);
    const headSel = SelectionState.createEmpty(head.getKey());
    const rebuilt = EditorState.set(start, { currentContent: c.set('blockMap', map).set('selectionBefore', headSel) });
    const stack = full(compact(importInto(rebuilt, ['一']), rebuilt)).getUndoStack().toArray();
    expect(stack.map((x) => x.getBlocksAsArray().map((b) => b.getText()).join('|'))).toEqual(['一*', '原文|新段', '原']);
  });

  it('读不到判断所需字段时不裁剪', () => {
    const before = switchTo(type(base('上一篇'), '改'), '本篇');
    const c = before.getCurrentContent();
    const hide = <T extends object>(o: T, name: string, value?: unknown): T =>
      new Proxy(o, { get: (t, k) => (k === name ? value : (Reflect.get(t, k, t) as unknown)) });
    const noAnchor = hide(before, 'getCurrentContent', () => hide(c, 'getSelectionBefore'));
    expect(isBlankBefore(hide(before, 'getCurrentContent', () => base('').getCurrentContent()), isSampleResidue)).toBe(true);
    const current = importInto(before, ['一']);
    const s = compactImportHistory({ current, before: noAnchor, wasEmpty: false });
    expect(full(s!).getUndoStack().size).toBe(full(before).getUndoStack().size + 2);
  });

  it('isBlankBefore:空文章、只有取样字符算空;撤销栈里有内容不算空', () => {
    expect(isBlankBefore(blank(), isSampleResidue)).toBe(true);
    expect(isBlankBefore(EditorState.undo(type(blank(), 'x')), isSampleResidue)).toBe(true);
    expect(isBlankBefore(type(type(blank(), 'x'), ''), isSampleResidue)).toBe(true);
    expect(isBlankBefore(base('旧'), isSampleResidue)).toBe(false);
    expect(isBlankBefore(cleared(), isSampleResidue)).toBe(false);
  });

  it('页面对象缺少所需方法时返回 null', () => {
    const before = base('旧');
    const current = importInto(before, ['一']);
    const without = (s: State, name: string): State =>
      new Proxy(s, { get: (t, k) => (k === name ? undefined : (Reflect.get(t, k, t) as unknown)) });
    for (const name of ['getRedoStack', 'constructor']) {
      const cur = name === 'constructor' ? new Proxy(current, { get: (t, k) => (k === name ? {} : (Reflect.get(t, k, t) as unknown)) }) : without(current, name);
      expect(compactImportHistory({ current: cur, before, wasEmpty: false }), name).toBeNull();
    }
    expect(compactImportHistory({ current: without(current, 'getUndoStack'), before, wasEmpty: true })).toBeNull();
    expect(compactImportHistory({ current, before: without(before, 'getUndoStack'), wasEmpty: false })).toBeNull();
    const badSel = { getAnchorKey: () => 'a' };
    const noSel = new Proxy(current, { get: (t, k) => (k === 'getSelection' ? () => badSel : (Reflect.get(t, k, t) as unknown)) });
    expect(compactImportHistory({ current: noSel, before, wasEmpty: false })).toBeNull();
  });

  it('isHistoryCompacted:容许 X 追加一步 / 用户接着改或撤回;未落盘为假', () => {
    const before = base('旧');
    const f = importInto(before, ['一']);
    const s = compact(f, before);
    for (const landed of [s, xAppend(s), type(xAppend(s), 'a'), EditorState.undo(s)]) {
      expect(isHistoryCompacted(landed, s)).toBe(true);
    }
    expect(isHistoryCompacted(f, s)).toBe(false);
  });

  it('compactSkipReason:用户撤销过 / 重做栈非空 / 导入内容已不在 / 组合输入中都跳过', () => {
    const s = importInto(base('旧'), ['一']);
    const facts = { userUndid: false, composing: false, importGone: false };
    expect(compactSkipReason(s, facts)).toBeNull();
    expect(compactSkipReason(s, { ...facts, userUndid: true })).toBe('user-undo');
    const undone = EditorState.undo(s);
    expect(compactSkipReason(undone, facts)).toBe('user-undo');
    // 两条证据各自独立成立
    expect(compactSkipReason(EditorState.set(undone, { lastChangeType: 'move-block' }), facts)).toBe('user-undo');
    expect(compactSkipReason(EditorState.redo(undone), facts)).toBe('user-undo');
    expect(compactSkipReason(s, { ...facts, importGone: true })).toBe('content-gone');
    expect(compactSkipReason(s, { ...facts, composing: true })).toBe('composing');
    expect(compactSkipReason(EditorState.set(s, { inCompositionMode: true }), facts)).toBe('composing');
  });
});

describe('injector 接线:导入收拢(端到端)', () => {
  let warned: (part: string) => unknown[][];
  beforeAll(loadInjector);
  beforeEach(() => {
    warned = useFakePage();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const finish = async (h: Harness): Promise<void> => {
    await h.until(() => h.result !== null);
    await vi.advanceTimersByTimeAsync(RENDER_MS * 2);
  };
  const isCompacted = (s: State): boolean =>
    full(s).getUndoStack().toArray()[0]?.getBlockMap() === s.getCurrentContent().getBlockMap();

  it('空稿(经取样字符)有图 / 无图导入:撤到底仍是完整导入', async () => {
    for (const images of [2, 0]) {
      const h = setup({ initial: blank() });
      h.start(images);
      await finish(h);
      expect(h.result).toMatchObject({ ok: true });
      expect(isCompacted(h.page.state)).toBe(true);
      const want = images ? expectedLayout(images) : ['段0'];
      const r = undoAll(type(caret(h.page.state, 0), '改'));
      expect(layout(r.last)).toEqual(want);
      expect(full(h.page.state).getUndoStack().size).toBe(1);
      h.dispose();
    }
  });

  it('上一篇的历史还在撤销栈里时导入到新的空文章:撤到底仍是完整导入', async () => {
    const h = setup({ initial: switchTo(type(base('上一篇'), '改'), '') });
    h.start(2);
    await finish(h);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    const r = undoAll(type(caret(h.page.state, 0), '改'));
    expect(layout(r.last)).toEqual(expectedLayout(2));
    expect(r.seen.some((t) => t.includes('上一篇'))).toBe(false);
  });

  it('清空旧文章后导入(同样走取样路径):仍能撤回旧文章', async () => {
    const h = setup({ initial: cleared() });
    h.start(1);
    await finish(h);
    const r = undoAll(h.page.state);
    expect(text(r.last)).toBe('旧文章');
    expect(r.seen).not.toContain('x'); // 取样字符不留在撤销历史里
  });

  it('已有文章覆盖 / 追加导入:两步撤回导入前', async () => {
    for (const mode of ['replace', 'append'] as const) {
      const h = setup();
      h.start(1, mode);
      await finish(h);
      const back = EditorState.undo(EditorState.undo(h.page.state));
      expect(text(back)).toBe('旧文章');
      expect(caretValid(back)).toBe(true);
      h.dispose();
    }
  });

  it('守护期 X 换回收拢前的旧状态:写回收拢后的状态', async () => {
    const h = setup({ initial: blank() });
    h.start(1);
    await finish(h);
    const old = h.page.history.findLast((s) => mediaCount(s) === 1 && markerCount(s) === 0 && !isCompacted(s))!;
    expect(full(old).getUndoStack().size).toBeGreaterThan(1);
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(100);
    expect(isCompacted(h.page.state)).toBe(true);
    expect(layout(undoAll(h.page.state).last)).toEqual(expectedLayout(1));
  });

  it('导入途中用户撤销又重做过:跳过收拢,保留撤销余地', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 1, 2));
    await vi.advanceTimersByTimeAsync(100);
    const undone = EditorState.undo(h.page.state);
    h.page.render(undone);
    await vi.advanceTimersByTimeAsync(50);
    h.page.render(EditorState.redo(undone));
    await finish(h);
    expect(h.result?.ok).toBe(true);
    expect(isCompacted(h.page.state)).toBe(false);
  });

  it('无图导入落盘后用户立即撤销:不收拢,重做仍可找回导入', async () => {
    const h = setup();
    h.start(0, 'append');
    h.page.onRender = (s) => {
      if (text(s) !== '旧文章|段0') return;
      h.page.onRender = null;
      setTimeout(() => h.page.render(EditorState.undo(s)), 0);
    };
    await finish(h);
    expect(text(h.page.state)).toBe('旧文章');
    expect(text(EditorState.redo(h.page.state))).toBe('旧文章|段0');
  });

  it('导入内容已被用户全部删掉:不收拢,仍能撤回到导入', async () => {
    const h = setup();
    h.start(0, 'append');
    h.page.onRender = (s) => {
      if (text(s) !== '旧文章|段0') return;
      h.page.onRender = null;
      const kept = h.page.history[0]!.getCurrentContent().getBlockMap();
      const sel = h.page.history[0]!.getSelection();
      const next = s.getCurrentContent().set('blockMap', kept).set('selectionAfter', sel);
      setTimeout(() => h.page.render(EditorState.push(s, next, 'remove-range')), 0);
    };
    await finish(h);
    expect(text(h.page.state)).toBe('旧文章');
    expect(text(EditorState.undo(h.page.state))).toBe('旧文章|段0');
    expect(h.page.commits).toHaveLength(1);
  });

  it('收拢提交被丢弃一次:重试成功;两次都丢:只告警,结果不变', async () => {
    for (const drops of [1, 2]) {
      let dropped = 0;
      const h = setup({ onSubmit: (s) => (isCompacted(s) && dropped < drops ? ((dropped += 1), null) : s) });
      h.start(1);
      await finish(h);
      expect(dropped).toBe(drops);
      expect(h.result).toMatchObject({ ok: true, imageOk: 1, imageFail: 0 });
      expect(h.result?.ok && h.result.settleTimeouts).toBeUndefined();
      expect(isCompacted(h.page.state)).toBe(drops === 1);
      expect(warned('未落盘')).toHaveLength(drops === 1 ? 0 : 1);
      h.dispose();
    }
  });

  it('X 紧接着追加一步:视为已落盘,不重复提交', async () => {
    let compactions = 0;
    const h = setup({
      onSubmit: (s) => {
        if (!isCompacted(s)) return s;
        compactions += 1;
        return xAppend(s);
      },
    });
    h.start(0);
    await finish(h);
    expect(compactions).toBe(1);
    expect(warned('未落盘')).toHaveLength(0);
  });

  it('收拢等待期间切走再切回:如实返回已切换,不启动守护', async () => {
    const h = setup({ onSubmit: (s) => (isCompacted(s) ? null : s) });
    h.start(1);
    const commits = (): boolean => h.page.commits.some(isCompacted);
    await h.until(commits);
    const at = h.location.pathname;
    h.location.pathname = '/compose/articles/edit/2';
    await vi.advanceTimersByTimeAsync(30);
    h.location.pathname = at;
    await finish(h);
    expect(h.result).toMatchObject({ ok: false, error: ARTICLE_SWITCHED_ERROR });
    expect(h.listenerCount('compositionstart')).toBe(0);
  });

  it('取样等待期间正文才载入 / 用户打了字:收拢后仍能撤回那些内容', async () => {
    const cases: Array<[string, (s: State) => State, string]> = [
      ['载入', () => type(base('服务器载入的旧文章'), 'x'), '服务器载入的旧文章'],
      ['打字', (s) => type(s, '用户打的一段字'), '用户打的一段字'],
    ];
    for (const [name, change, want] of cases) {
      const h = setup({ initial: blank() });
      h.start(0);
      setTimeout(() => h.page.render(change(h.page.state)), RENDER_MS + 20);
      await finish(h);
      expect(h.result, name).toMatchObject({ ok: true });
      const r = undoAll(h.page.state);
      expect(r.seen[0], name).toBe('段0');
      expect(r.seen.some((t) => t.includes(want)), name).toBe(true);
      h.dispose();
    }
  });

  it('只有图片的文章同样收拢', async () => {
    const h = setup();
    h.start(2, 'replace', true);
    await finish(h);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    expect(layout(h.page.state)).toEqual(['[图]', '[图]']);
    expect(isCompacted(h.page.state)).toBe(true);
  });

  it('放弃监视后开始组合输入:仍跳过收拢', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 2, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    for (let k = 0; k < 4; k += 1) {
      h.page.revertTo(old);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(warned('停止监视')).toHaveLength(1);
    h.fire('compositionstart');
    await finish(h);
    expect(h.result?.ok).toBe(true);
    expect(isCompacted(h.page.state)).toBe(false);
  });

  it('组合输入中:跳过收拢', async () => {
    const h = setup();
    h.start(1);
    await h.until(placed(h, 1, 1));
    h.fire('compositionstart');
    await finish(h);
    expect(h.result?.ok).toBe(true);
    expect(isCompacted(h.page.state)).toBe(false);
  });
});
