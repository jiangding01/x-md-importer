// 回退监视:判定用真实 Draft.js 状态验证;接线用页面替身直接运行 injector 本体(见 draftTestKit),
// 覆盖 主提交 → 插图 → 归位 → 换回旧状态 → 写回。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARTICLE,
  base,
  caret,
  EditorState,
  expectedLayout,
  layout,
  loadInjector,
  markerCount,
  mediaCount,
  placed,
  RENDER_MS,
  setup,
  text,
  type,
  UPLOAD_MS,
  useFakePage,
  type Content,
  type Harness,
  type State,
} from './draftTestKit';
import {
  appendRevertStats,
  createCompositionGate,
  createHoldBudget,
  createRevertWatch,
  healPatch,
  uploadBaseline,
} from './revertWatch';
import { ARTICLE_SWITCHED_ERROR } from './protocol';

const watchOf = (initial: State, seen: State[] = []) =>
  createRevertWatch<Content, State>(
    initial,
    seen.map((s) => s.getCurrentContent()),
  );

describe('createRevertWatch 判定(真实 Draft 状态)', () => {
  it('正常推进与选区变化:都更新可信状态', () => {
    const a = base('甲\n乙');
    const w = watchOf(a);
    const moved = caret(a, 1);
    expect(w.observe(moved, 0)).toBe('same');
    expect(w.trusted()).toBe(moved);
    const b = type(moved, 'x');
    expect(w.observe(b, 15)).toBe('advanced');
    expect(w.trusted()).toBe(b);
    expect(w.stats().reverts).toBe(0);
  });

  it('换回见过的旧对象与预置的导入前内容:判回退,可信状态不变', () => {
    const before = base('导入前');
    const a = type(before, '1');
    const b = type(a, '2');
    const w = watchOf(a, [before]);
    w.observe(b, 0);
    expect(w.observe(a, 15)).toBe('reverted');
    expect(w.trusted()).toBe(b);
    expect(w.observe(before, 30)).toBe('reverted');
    expect(w.trusted()).toBe(b);
    expect(w.stats().reverts).toBe(2);
  });

  it('用户撤销 / 重做回到旧对象不算回退,之后继续打字正常推进', () => {
    const a = base('正文');
    const b = type(a, 'x');
    const w = watchOf(a);
    w.observe(b, 0);
    const undone = EditorState.undo(b);
    expect(undone.getCurrentContent()).toBe(a.getCurrentContent()); // 前提:撤销回到的就是旧对象
    expect(w.observe(undone, 15)).toBe('user-history');
    expect(w.trusted()).toBe(undone);
    expect(w.canHeal()).toBe(false);
    expect(w.observe(EditorState.redo(undone), 30)).toBe('user-history');
    expect(w.observe(type(caret(undone, 0), 'y'), 45)).toBe('advanced');
    expect(w.stats()).toMatchObject({ reverts: 0, userHistory: true });
  });

  it('换回自带撤销标记的旧状态:见过的状态对象(含导入前预置的)判回退,不当成用户撤销', () => {
    const undoneBefore = EditorState.undo(type(base('旧'), '多')); // 导入前最后一步是撤销
    const a = type(undoneBefore, '导入');
    const w = createRevertWatch<Content, State>(a, [undoneBefore.getCurrentContent()], [undoneBefore]);
    expect(w.observe(undoneBefore, 0)).toBe('reverted');
    expect(w.trusted()).toBe(a);
    // 导入中用户撤销过,之后又推进:再换回那个撤销后的状态也是回退
    const undone = EditorState.undo(type(caret(a, 0), '用户'));
    w.observe(type(caret(a, 0), '用户'), 15);
    expect(w.observe(undone, 30)).toBe('user-history');
    const later = type(caret(undone, 0), '图');
    expect(w.observe(later, 45)).toBe('advanced');
    expect(w.observe(undone, 60)).toBe('reverted');
    expect(w.trusted()).toBe(later);
  });

  it('撤销后反复读到同一对象、点击改选区、撤销再重做再撤销:都不误判', () => {
    const a = base('正文');
    const b = type(a, 'x');
    const w = watchOf(a);
    w.observe(b, 0);
    const undone = EditorState.undo(b);
    expect(w.observe(undone, 15)).toBe('user-history');
    expect(w.observe(undone, 30)).toBe('same');
    expect(w.observe(caret(undone, 0), 45)).toBe('same');
    expect(w.observe(undone, 60)).toBe('same');
    const redone = EditorState.redo(undone);
    expect(w.observe(redone, 75)).toBe('user-history');
    expect(w.observe(EditorState.undo(redone), 90)).toBe('user-history');
    expect(w.stats().reverts).toBe(0);
  });

  it('提交中:内容离开旧对象之前、或满 500ms 之前不给写回', () => {
    const old = base('A');
    const good = type(old, '+图1');
    const w = watchOf(good, [old]);
    expect(w.observe(old, 0)).toBe('reverted');
    w.noteCommit(old.getCurrentContent(), 0); // 插件基于可信状态刚提交,尚未渲染
    expect(w.observe(old, 15)).toBe('reverted');
    expect(w.canHeal()).toBe(false);
    w.observe(old, 499);
    expect(w.canHeal()).toBe(false);
    w.observe(old, 500);
    expect(w.canHeal()).toBe(true);
    // 真实内容离开该对象后立即解除
    w.noteCommit(old.getCurrentContent(), 600);
    w.observe(type(good, '+本次'), 615);
    expect(w.observe(good, 630)).toBe('reverted');
    expect(w.canHeal()).toBe(true);
  });

  it('同一对象反复换回:第 3 次写回照常发出,有结果后再被换回才停止,且不把旧内容当成可信', () => {
    const old = base('正文');
    const good = type(old, '+图');
    const w = watchOf(good, [old]);
    let t = 0;
    for (let k = 1; k <= 3; k += 1) {
      expect(w.observe(old, t)).toBe('reverted');
      expect(w.canHeal()).toBe(true);
      w.noteHeal(t);
      w.noteCommit(old.getCurrentContent(), t);
      // 已提交、未渲染时重复读到旧对象:仍是回退,可信状态不变,不再次写回
      expect(w.observe(old, t + 15)).toBe('reverted');
      expect(w.trusted()).toBe(good);
      expect(w.canHeal()).toBe(false);
      expect(w.observe(good, t + 60)).toBe('same');
      t += 2000;
    }
    expect(w.observe(old, t)).toBe('stopped');
    expect(w.trusted()).toBeNull();
    expect(w.canHeal()).toBe(false);
    expect(w.stats()).toMatchObject({ reverts: 4, heals: 3, healed: 3 });
  });

  it('写回 500ms 内未生效也计一次;累计 3 次停止', () => {
    const old = base('正文');
    const w = watchOf(type(old, '+图'), [old]);
    const verdicts: string[] = [];
    for (const t of [0, 500, 1000, 1500]) {
      verdicts.push(w.observe(old, t));
      if (w.canHeal()) w.noteHeal(t);
    }
    expect(verdicts).toEqual(['reverted', 'reverted', 'reverted', 'stopped']);
    expect(w.stats()).toMatchObject({ reverts: 1, heals: 3, healed: 0 });
  });

  it('在两个旧对象之间来回换也会停止,不会无限写回', () => {
    const a = base('A');
    const b = type(a, 'B');
    const w = watchOf(type(b, 'C'), [a, b]);
    let t = 0;
    let verdict = '';
    for (; t < 50_000 && verdict !== 'stopped'; t += 600) {
      verdict = w.observe((t / 600) % 2 ? a : b, t);
      if (w.canHeal()) w.noteHeal(t);
    }
    expect(verdict).toBe('stopped');
    expect(w.stats().heals).toBeLessThanOrEqual(6);
  });

  it('stop 是永久闩锁:之后读到任何状态都不再判回退', () => {
    const old = base('A');
    const good = type(old, 'B');
    const w = watchOf(good, [old]);
    w.stop();
    for (const s of [old, good, type(good, 'C')]) expect(w.observe(s, 0)).toBe('stopped');
    expect(w.trusted()).toBeNull();
    expect(w.canHeal()).toBe(false);
  });
});

describe('写回辅助', () => {
  it('healPatch:清掉原生渲染标记与过期的组合标记,内容对象不变', () => {
    const s = type(base('A'), 'B');
    const stale = EditorState.set(s, { nativelyRenderedContent: s.getCurrentContent(), inCompositionMode: true });
    for (const focused of [true, false]) {
      const healed = EditorState.set(stale, healPatch(focused));
      expect(healed.getCurrentContent()).toBe(s.getCurrentContent());
      expect(healed.getNativelyRenderedContent()).toBeNull();
      expect(healed.isInCompositionMode()).toBe(false);
      expect(healed.mustForceSelection()).toBe(focused);
    }
  });

  it('输入法判定:组合中搁置,结束后再等 50ms;失焦清除过期初值', () => {
    const g = createCompositionGate(false);
    expect(g.active(0)).toBe(false);
    g.start();
    expect(g.active(60_000)).toBe(true);
    g.end(60_000);
    expect(g.active(60_049)).toBe(true);
    expect(g.active(60_050)).toBe(false);
    const stale = createCompositionGate(true);
    expect(stale.active(0)).toBe(true);
    stale.blur(10);
    expect(stale.active(60)).toBe(false);
  });

  it('搁置预算只累计连续等待,且跨次累加', () => {
    const b = createHoldBudget(100);
    expect(b.hold(0)).toBe(false);
    expect(b.hold(60)).toBe(false);
    b.release();
    expect(b.hold(1000)).toBe(false);
    expect(b.hold(1039)).toBe(false);
    expect(b.hold(1040)).toBe(true);
  });

  it('上传快照并入其他图的 key(写回后重现的旧图不被认成新图),但不并入本图原 key', () => {
    const set = uploadBaseline(['在场'], ['别的图', '本图'], '本图');
    expect([...set].sort()).toEqual(['别的图', '在场'].sort());
  });

  it('失败明细追加统计,超长时截原文、不截统计', () => {
    const stats = { reverts: 3, heals: 2, healed: 1, userHistory: false };
    expect(appendRevertStats(undefined, stats)).toBe('reverts=3 healed=1');
    const out = appendRevertStats('x'.repeat(300), stats);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith('; reverts=3 healed=1')).toBe(true);
  });
});

let warned: (part: string) => unknown[][];

describe('injector 端到端(真实 Draft + 延迟渲染替身)', () => {
  beforeAll(loadInjector);
  beforeEach(() => {
    warned = useFakePage();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('替身自检:没有回退时正常导入,不发生写回', async () => {
    const h = setup();
    h.start(3);
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 3, imageFail: 0 });
    expect(layout(h.page.state)).toEqual(expectedLayout(3));
    expect(warned('已写回')).toHaveLength(0);
  });

  it('每张图归位后都被换回归位前的状态:全部写回,数量与顺序不变,不重传', async () => {
    const h = setup();
    h.start(4);
    for (let n = 1; n <= 4; n += 1) {
      await h.until(placed(h, n, 4));
      const old = h.page.history.findLast((s) => mediaCount(s) === n - 1)!; // 第 n 张图插入之前
      await vi.advanceTimersByTimeAsync(300); // 下一张已在上传、尚未插入
      h.page.revertTo(old);
      expect(mediaCount(h.page.state)).toBe(n - 1);
      await vi.advanceTimersByTimeAsync(100);
      expect(mediaCount(h.page.state)).toBeGreaterThanOrEqual(n);
    }
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 4, imageFail: 0 });
    expect(h.result?.ok && h.result.imageFailures).toBeUndefined();
    expect(layout(h.page.state)).toEqual(expectedLayout(4));
    expect(h.page.uploadsAt).toHaveLength(4);
    expect(warned('已写回').length).toBeGreaterThanOrEqual(4);
    expect(warned('汇总')).toHaveLength(1);
  });

  it('上传回调被调用时,真实状态必含此前全部图片(回退发生在钉光标之后)', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 1, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 0)!;
    const commits = h.page.commits.length;
    await h.until(() => h.page.commits.length > commits); // 第 2 张图的钉光标提交
    await vi.advanceTimersByTimeAsync(RENDER_MS + 5); // 光标已渲染,仍在上传前的 80ms 等待里
    h.fire('compositionstart'); // 写回被搁置,上传也必须一起等
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.page.uploadsAt).toHaveLength(1);
    h.fire('compositionend');
    await h.until(() => h.page.uploadsAt.length === 2);
    expect(mediaCount(h.page.uploadsAt[1]!)).toBe(1);
    await h.until(() => h.result !== null);
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
  });

  it('归位那一刻停在旧内容上:基于可信状态归位,且渲染前不被写回盖掉', async () => {
    const h = setup();
    h.start(1);
    await h.until(() => h.page.uploadsAt.length === 1);
    const old = h.page.state;
    // 上传 640ms 后图片出现,700ms 时轮询确认,820ms 时归位提交
    await vi.advanceTimersByTimeAsync(750);
    expect(mediaCount(h.page.state)).toBe(1);
    h.fire('compositionstart');
    h.page.revertTo(old);
    const commits = h.page.commits.length;
    await vi.advanceTimersByTimeAsync(35);
    h.fire('compositionend'); // 835ms 起允许写回,此时归位已提交、尚未渲染
    await h.until(() => h.page.commits.length > commits);
    expect(layout(h.page.commits.at(-1)!)).toEqual(expectedLayout(1));
    await vi.advanceTimersByTimeAsync(RENDER_MS + 10);
    expect(layout(h.page.state)).toEqual(expectedLayout(1));
    expect(h.page.commits).toHaveLength(commits + 1);
    expect(warned('已写回')).toHaveLength(0);
  });

  it('等图期间短暂停在旧内容上:不当成图片消失,放行计时不重置', async () => {
    const h = setup({ pendingMedia: true });
    h.start(1);
    await h.until(() => h.page.uploadsAt.length === 1);
    const old = h.page.state;
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(10_000);
    h.fire('compositionstart');
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(1000);
    h.fire('compositionend');
    await h.until(placed(h, 1, 1));
    expect(Date.now() - from).toBeLessThan(23_000); // 出现满 20s 即放行;若计时被重置则要到 31s 之后
  });

  it('收尾时停在旧内容上且写回被搁置:不核对、不误报,恢复后结果完整', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 2, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    await vi.advanceTimersByTimeAsync(700);
    h.fire('compositionstart');
    h.page.revertTo(old);
    const commits = h.page.commits.length;
    await vi.advanceTimersByTimeAsync(8000);
    expect(h.page.commits).toHaveLength(commits); // 组合输入中不写回,也不拿旧内容核对(写回原文 / 补传)
    expect(h.result).toBeNull();
    h.fire('compositionend');
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
  });

  it('组合输入一直不结束:等满上限后停止监视,按真实状态继续并返回', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 2, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    h.fire('compositionstart');
    h.page.revertTo(old);
    await h.until(() => h.result !== null);
    expect(warned('等待超过上限')).toHaveLength(1);
    expect(warned('已写回')).toHaveLength(0);
    expect(h.result?.ok).toBe(true);
    expect(markerCount(h.page.state)).toBe(0); // 现有流程(补传)接手
  });

  it('同一旧状态反复换回:写回 3 次后停止监视,不把旧内容写回,现有补传兜底', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 2, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    for (let k = 0; k < 4; k += 1) {
      h.page.revertTo(old);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(warned('已写回')).toHaveLength(3);
    expect(warned('停止监视')).toHaveLength(1);
    expect(h.page.commits.at(-1)!.getCurrentContent()).not.toBe(old.getCurrentContent());
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    expect(h.page.uploadsAt).toHaveLength(3); // 补传 1 张
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
  });

  it('切走再切回:永久停止写入,如实返回已切换', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 1, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 0)!;
    await h.until(() => h.page.uploadsAt.length === 2);
    await vi.advanceTimersByTimeAsync(30);
    h.location.pathname = '/compose/articles/edit/2';
    await vi.advanceTimersByTimeAsync(30); // 只离开一瞬间(两次上传轮询之间),只有监视定时器看得到
    h.location.pathname = ARTICLE;
    const commits = h.page.commits.length;
    h.page.revertTo(old);
    await h.until(() => h.result !== null);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.result).toMatchObject({ ok: false, error: ARTICLE_SWITCHED_ERROR });
    expect(h.page.commits).toHaveLength(commits);
    expect(markerCount(h.page.state)).toBe(2); // 只有 X 自己的插图落进来,插件没再动正文
  });

  it('守护期:继续写回;焦点在标题框时不抢焦点;守护停止后不再写回、监听已摘', async () => {
    const h = setup();
    h.start(1);
    await h.until(() => h.result !== null);
    const old = h.page.history.findLast((s) => mediaCount(s) === 0)!;
    h.focusTitle();
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(100);
    expect(layout(h.page.state)).toEqual(expectedLayout(1));
    expect(h.page.state.mustForceSelection()).toBe(false);
    expect(h.page.state.getSelection().getHasFocus()).toBe(false);
    expect(h.listenerCount('compositionstart')).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.listenerCount('compositionstart')).toBe(0);
    const commits = h.page.commits.length;
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.page.commits).toHaveLength(commits);
  });

  it('守护期用户撤销:不写回,守护与监视一起停止', async () => {
    const h = setup();
    h.start(1);
    await h.until(() => h.result !== null);
    const commits = h.page.commits.length;
    const undone = EditorState.undo(h.page.state);
    h.page.render(undone);
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.page.state).toBe(undone);
    expect(h.page.commits).toHaveLength(commits);
    expect(h.listenerCount('compositionstart')).toBe(0);
  });

  it('守护期写回被输入法搁置:不核对(不把占位换成原文),组合结束后恢复', async () => {
    const h = setup();
    h.start(1);
    await h.until(() => h.result !== null);
    const old = h.page.history.findLast((s) => mediaCount(s) === 0 && markerCount(s) === 1)!;
    h.fire('compositionstart');
    h.page.revertTo(old);
    const commits = h.page.commits.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.page.commits).toHaveLength(commits);
    h.fire('compositionend');
    await vi.advanceTimersByTimeAsync(200);
    expect(layout(h.page.state)).toEqual(expectedLayout(1));
  });

  it('导入前的状态自带撤销标记:导入中、守护中换回它都写回,守护不因此停止', async () => {
    const orig = EditorState.undo(type(base('旧文章'), '多'));
    const h = setup({ initial: orig });
    h.start(2);
    await h.until(placed(h, 1, 2));
    h.page.revertTo(orig);
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
    expect(h.page.uploadsAt).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    h.fire('compositionstart'); // 写回被搁置,守护轮次会直接读到带撤销标记的旧状态
    h.page.revertTo(orig);
    await vi.advanceTimersByTimeAsync(3000);
    h.fire('compositionend');
    await vi.advanceTimersByTimeAsync(200);
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
  });

  it('导入中用户撤销过,之后 X 换回那个撤销后的状态:写回', async () => {
    const h = setup();
    h.start(3);
    await h.until(placed(h, 1, 3));
    h.page.render(type(caret(h.page.state, 0), 'abc'));
    await vi.advanceTimersByTimeAsync(30);
    const undone = EditorState.undo(h.page.state);
    h.page.render(undone);
    await h.until(placed(h, 3, 3));
    await vi.advanceTimersByTimeAsync(30); // 让监视看到归位后的状态
    h.page.revertTo(undone);
    await vi.advanceTimersByTimeAsync(200);
    expect(layout(h.page.state)).toEqual(expectedLayout(3));
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 3, imageFail: 0 });
    expect(h.page.uploadsAt).toHaveLength(3);
  });

  it('换回导入前的各种内容(撤销栈里的、导入前那一刻的、取样后的、主提交本身的):都写回', async () => {
    const older = base('旧文章');
    const cases: Array<[string, State, (h: Harness) => State]> = [
      ['撤销栈里的更早内容', type(older, '又打了字'), () => older],
      ['导入前那一刻', older, () => older],
      ['空稿取样之前', base(''), (h) => h.page.history[0]!],
      ['空稿取样之后', base(''), (h) => h.page.history.find((s) => text(s) === 'x')!],
      ['主提交(X 落盘时换了内容对象)', older, (h) => h.page.commits[0]!],
    ];
    for (const [name, initial, pick] of cases) {
      let first = true;
      const h = setup({
        initial,
        onSubmit: (s) => {
          if (!first) return s;
          first = false;
          return EditorState.push(s, s.getCurrentContent().set('selectionAfter', caret(s, 0).getSelection()), 'change-block-data');
        },
      });
      h.start(2);
      await h.until(placed(h, 1, 2));
      const old = pick(h);
      expect(mediaCount(old), name).toBe(0);
      h.page.revertTo(old);
      await h.until(() => h.result !== null);
      expect(h.result, name).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
      expect(layout(h.page.state), name).toEqual(expectedLayout(2));
      expect(h.page.uploadsAt, name).toHaveLength(2);
      h.dispose();
    }
  });

  it('等图到预算终点仍停在旧内容上:先恢复再重读一次,不误报超时', async () => {
    const h = setup();
    h.start(2);
    await h.until(() => h.page.uploadsAt.length === 2);
    const from = Date.now();
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    await vi.advanceTimersByTimeAsync(UPLOAD_MS + RENDER_MS + 5); // 图 2 已插入,尚未被轮询看到
    h.fire('compositionstart');
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(43_000); // 上传预算 40s 已过,仍在组合输入
    expect(h.result).toBeNull();
    h.fire('compositionend');
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
    expect(h.page.uploadsAt).toHaveLength(2);
    expect(Date.now() - from).toBeLessThan(60_000);
  });

  it('等图到预算终点且组合输入一直不结束:最多多等 10s 上限,之后按真实状态处理', async () => {
    const h = setup();
    h.start(2);
    await h.until(() => h.page.uploadsAt.length === 2);
    const from = Date.now();
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    await vi.advanceTimersByTimeAsync(UPLOAD_MS + RENDER_MS + 5);
    h.fire('compositionstart');
    h.page.revertTo(old);
    await h.until(() => warned('等待超过上限').length === 1);
    expect(Date.now() - from).toBeGreaterThan(49_000);
    expect(Date.now() - from).toBeLessThan(51_500);
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 1, imageFail: 1 });
  });

  it('上传前等一致的耗时从上传预算里扣,总耗时不放大', async () => {
    const h = setup({ dropMedia: (nth) => nth === 2 });
    h.start(2);
    await h.until(placed(h, 1, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 0)!;
    const commits = h.page.commits.length;
    await h.until(() => h.page.commits.length > commits); // 钉光标提交
    await vi.advanceTimersByTimeAsync(RENDER_MS + 5);
    const from = Date.now();
    h.fire('compositionstart');
    h.page.revertTo(old);
    await vi.advanceTimersByTimeAsync(8000);
    expect(h.page.uploadsAt).toHaveLength(1);
    h.fire('compositionend');
    await h.until(() => markerCount(h.page.state) === 0); // 图 2 超时,占位换回原文
    expect(h.page.uploadsAt).toHaveLength(2);
    expect(Date.now() - from).toBeLessThan(43_000);
  });

  it('停止监视后带着旧内容上传,X 再换回来:重现的图 1 不会被认成图 2', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 1, 2));
    await vi.advanceTimersByTimeAsync(20);
    const good = h.page.state;
    h.fire('compositionstart');
    h.page.revertTo(h.page.history.findLast((s) => mediaCount(s) === 0)!);
    await h.until(() => h.page.uploadsAt.length === 2); // 组合输入等满上限,监视已停
    expect(mediaCount(h.page.uploadsAt[1]!)).toBe(0);
    h.page.revertTo(good);
    await h.until(() => h.result !== null);
    expect(h.result).toMatchObject({ ok: true, imageOk: 2, imageFail: 0 });
    expect(layout(h.page.state)).toEqual(expectedLayout(2));
  });

  it('输入法监听的摘除:导入期间停止监视不摘;失败、切走、无守护都在导入结束时摘掉', async () => {
    const h = setup();
    h.start(2);
    await h.until(placed(h, 2, 2));
    const old = h.page.history.findLast((s) => mediaCount(s) === 1)!;
    for (let k = 0; k < 4; k += 1) {
      h.page.revertTo(old);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(warned('停止监视')).toHaveLength(1);
    expect(h.listenerCount('compositionstart')).toBe(1);
    await h.until(() => h.result !== null);
    expect(h.listenerCount('compositionstart')).toBe(1); // 守护接手
    await vi.advanceTimersByTimeAsync(61_000);
    for (const type of ['compositionstart', 'compositionend', 'focusout']) expect(h.listenerCount(type), type).toBe(0);
    h.dispose();

    const away = setup();
    away.start(2);
    await away.until(placed(away, 1, 2));
    away.location.pathname = '/compose/articles/edit/2';
    await away.until(() => away.result !== null);
    expect(away.result?.ok).toBe(false);
    expect(away.listenerCount('compositionstart')).toBe(0);
    away.dispose();

    const broken = setup({ onSubmit: () => null }); // 主提交一直不落盘:监视从未启动
    broken.start(1);
    await broken.until(() => broken.result !== null);
    expect(broken.result?.ok).toBe(false);
    expect(broken.listenerCount('compositionstart')).toBe(0);
  });

  it('连续两次导入:监听不累积', async () => {
    const h = setup();
    h.start(1);
    await h.until(() => h.result !== null);
    const first = h.result;
    h.start(1);
    await h.until(() => h.result !== first);
    expect(h.listenerCount('compositionstart')).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.listenerCount('compositionstart')).toBe(0);
  });

  it('无图导入不启动监视', async () => {
    const h = setup();
    h.start(0);
    await h.until(() => h.result !== null);
    expect(h.result?.ok).toBe(true);
    const commits = h.page.commits.length;
    h.page.revertTo(h.page.history[0]!);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.page.commits).toHaveLength(commits);
    expect(h.listenerCount('compositionstart')).toBe(0);
    expect(text(h.page.state)).toBe('旧文章');
  });
});
