// X 新建草稿的「残留标题」判定(injector setTitle 用)。
import { describe, expect, it } from 'vitest';
import {
  INITIAL_TITLE_TRACK,
  isGhostTitle,
  observePath,
  observeTitle,
  observeUserEdit,
  type TitleTrack,
} from './ghostTitle';

const EDIT_A = '/compose/articles/edit/1111111111111111111';
const EDIT_B = '/compose/articles/edit/2222222222222222222';
const EDIT_C = '/compose/articles/edit/3333333333333333333';
const LIST = '/compose/articles';
const TITLE_A = '当 AI 写掉 90% 的代码,软件工程反而更值钱了';

/** 在 A 读到标题后切到 B,B 的标题框仍显示 A 的标题(X 的残留)。 */
const arriveWithGhost = (): TitleTrack => {
  let t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, TITLE_A);
  t = observeTitle(t, EDIT_B, TITLE_A);
  return t;
};

describe('isGhostTitle', () => {
  it('A 改过标题后新建 B,B 标题框带出 A 的标题 → 残留', () => {
    expect(isGhostTitle(arriveWithGhost(), EDIT_B, TITLE_A)).toBe(true);
  });

  it('首尾空白不影响比较', () => {
    expect(isGhostTitle(arriveWithGhost(), EDIT_B, `  ${TITLE_A}\n`)).toBe(true);
  });

  it('路由已切到 B 但轮询还没跑:判定时自行同步,仍认出残留', () => {
    const t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, TITLE_A);
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(true);
  });

  it('经文章列表再新建(A → 列表 → B),上一篇仍是 A', () => {
    let t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, TITLE_A);
    t = observePath(t, LIST);
    t = observeTitle(t, LIST, '不该被记录');
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(true);
  });

  it('刷新后直接进入 B(本页没有上一篇)→ 不是残留', () => {
    const t = observeTitle(INITIAL_TITLE_TRACK, EDIT_B, TITLE_A);
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(false);
  });

  it('仍停留在 A 本身 → 不是残留', () => {
    const t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, TITLE_A);
    expect(isGhostTitle(t, EDIT_A, TITLE_A)).toBe(false);
  });

  it('切到已有草稿 C,显示 C 自己的标题 → 不是残留', () => {
    let t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, TITLE_A);
    t = observeTitle(t, EDIT_C, 'C 的标题');
    expect(isGhostTitle(t, EDIT_C, 'C 的标题')).toBe(false);
  });

  it('切过来后用户手动改过标题(即使改回同样的字)→ 不是残留', () => {
    let t = arriveWithGhost();
    t = observeUserEdit(t, EDIT_B, `${TITLE_A}x`);
    t = observeUserEdit(t, EDIT_B, TITLE_A);
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(false);
  });

  it('上一篇的手动输入不影响新文章的判定', () => {
    let t = observeUserEdit(INITIAL_TITLE_TRACK, EDIT_A, TITLE_A);
    t = observeTitle(t, EDIT_B, TITLE_A);
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(true);
  });

  it('标题框为空、或上一篇标题为空 → 不是残留', () => {
    expect(isGhostTitle(arriveWithGhost(), EDIT_B, '   ')).toBe(false);
    let t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, '');
    t = observeTitle(t, EDIT_B, '');
    expect(isGhostTitle(t, EDIT_B, '')).toBe(false);
  });

  it('上一篇没记录到标题(进入 A 不到一个轮询周期就新建)→ 不算残留,退回原有行为', () => {
    let t = observePath(INITIAL_TITLE_TRACK, EDIT_A);
    t = observeTitle(t, EDIT_B, TITLE_A);
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(false);
  });

  it('上一篇最后半秒打的字没采到:残留与记录不符 → 不算残留(安全方向)', () => {
    let t = observeTitle(INITIAL_TITLE_TRACK, EDIT_A, '当 AI 写掉');
    t = observeTitle(t, EDIT_B, TITLE_A);
    expect(isGhostTitle(t, EDIT_B, TITLE_A)).toBe(false);
  });

  it('B 写入新标题后再新建 C,C 带出的是 B 的新标题 → 残留', () => {
    let t = arriveWithGhost();
    t = observeTitle(t, EDIT_B, 'B 的新标题');
    t = observeTitle(t, EDIT_C, 'B 的新标题');
    expect(isGhostTitle(t, EDIT_C, 'B 的新标题')).toBe(true);
  });

  it('A → 新建 B(残留)→ 切回 A:A 显示自己的标题,不是残留', () => {
    let t = arriveWithGhost();
    t = observeTitle(t, EDIT_A, TITLE_A);
    expect(isGhostTitle(t, EDIT_A, TITLE_A)).toBe(false);
  });

  it('A → 新建 B(残留)→ 经列表回 A:同样不是残留', () => {
    let t = arriveWithGhost();
    t = observePath(t, LIST);
    expect(isGhostTitle(t, EDIT_A, TITLE_A)).toBe(false);
  });

  it('B 导入新标题后新建 C → 切回 B:B 显示自己的标题,不是残留', () => {
    let t = arriveWithGhost();
    t = observeTitle(t, EDIT_B, 'B 的新标题');
    t = observeTitle(t, EDIT_C, 'B 的新标题');
    t = observeTitle(t, EDIT_B, 'B 的新标题');
    expect(isGhostTitle(t, EDIT_B, 'B 的新标题')).toBe(false);
  });

  it('切回 A 后再新建 D,D 带出 A 的标题 → 仍认出残留', () => {
    let t = arriveWithGhost();
    t = observeTitle(t, EDIT_A, TITLE_A);
    const EDIT_D = '/compose/articles/edit/4444444444444444444';
    t = observeTitle(t, EDIT_D, TITLE_A);
    expect(isGhostTitle(t, EDIT_D, TITLE_A)).toBe(true);
  });

  it('不在文章编辑页 → 一律不是残留', () => {
    expect(isGhostTitle(arriveWithGhost(), LIST, TITLE_A)).toBe(false);
  });

  it('同一路由带末尾斜杠 / query 视为同一篇,不触发切换', () => {
    let t = arriveWithGhost();
    t = observeTitle(t, `${EDIT_B}/?x=1`, TITLE_A);
    expect(t.previousTitle).toBe(TITLE_A);
    expect(isGhostTitle(t, `${EDIT_B}/`, TITLE_A)).toBe(true);
  });
});
