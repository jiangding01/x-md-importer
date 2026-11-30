// 图片归位失败的现场归类(injector uploadOneImage 归位失败时用)。
import { describe, expect, it } from 'vitest';
import { classifyRelocateFailure, relocateFailDetail, type RelocateFailScene } from './relocateDiag';

const scene = (over: Partial<RelocateFailScene> = {}): RelocateFailScene => ({
  editorFound: true,
  markerPresent: true,
  targetPresent: false,
  otherNewMedia: 0,
  via: 'pending-stable',
  pendingLate: 0,
  ...over,
});

describe('classifyRelocateFailure', () => {
  it('找不到编辑器 → no-editor', () => {
    expect(classifyRelocateFailure(scene({ editorFound: false }))).toBe('no-editor');
  });

  it('目标块不在、多出别的新 MEDIA 块 → media-swapped(X 换块)', () => {
    expect(classifyRelocateFailure(scene({ otherNewMedia: 1 }))).toBe('media-swapped');
  });

  it('目标块不在、没有别的新 MEDIA 块 → media-lost(回退或删除)', () => {
    expect(classifyRelocateFailure(scene())).toBe('media-lost');
  });

  it('目标块还在 → unknown(异常兜底,不误判成换块或丢失)', () => {
    expect(classifyRelocateFailure(scene({ targetPresent: true, otherNewMedia: 2 }))).toBe('unknown');
  });

  it('占位标记在不在不影响归类,只记进明细', () => {
    expect(classifyRelocateFailure(scene({ markerPresent: false, otherNewMedia: 1 }))).toBe('media-swapped');
  });
});

describe('relocateFailDetail', () => {
  it('带上归类、放行方式、占位标记、新块数量与待追回图片数', () => {
    expect(relocateFailDetail(scene({ otherNewMedia: 1 }))).toBe(
      'diag: media-swapped · via=pending-stable · marker=yes · newMedia=1 · late=0',
    );
    expect(relocateFailDetail(scene({ markerPresent: false, via: 'ready', pendingLate: 2 }))).toBe(
      'diag: media-lost · via=ready · marker=no · newMedia=0 · late=2',
    );
  });

  it('有待追回图片时仍按现场归类,只在明细里记 late(不擅自改判)', () => {
    expect(classifyRelocateFailure(scene({ otherNewMedia: 1, pendingLate: 1 }))).toBe('media-swapped');
  });

  it('找不到编辑器时只给归类、放行方式与待追回图片数', () => {
    expect(relocateFailDetail(scene({ editorFound: false, via: 'ready' }))).toBe('diag: no-editor · via=ready · late=0');
  });
});
