/**
 * 图片「已上传但归位失败」(upload-relocate-failed)的现场归类(纯函数,injector 只负责读编辑器现场)。
 *
 * 背景(真机 2026-11-30):导入一篇 8 图文章,最后一张报「已上传但归位失败」,控制台未留存,无从判断。
 * 该失败只在一种情形出现:插件已认定 X 收到图片(waitForNewMedia 返回已确认的 MEDIA 块),但挪回占位处时
 * 这个块已不在编辑器里(fallbackIndex 兜底也找不到它)。两个嫌疑:
 * - X 换块:放行时块还没有 mediaId(pending-stable / pending-cap),之后 X 用一个新 key 的块替换了它;
 * - X 回退:编辑器被整体换回更早的快照,刚插入的块随之消失(0.5.1 已确认存在这种回退)。
 * 归位失败时把现场归成下面几类,写进控制台告警与报告失败明细,下次复现即可据此定修法。
 */

/** 归位失败时的现场。 */
export interface RelocateFailScene {
  /** 是否还能找到编辑器的 Draft 实例。 */
  editorFound: boolean;
  /** 本张图的占位标记是否还在正文里。 */
  markerPresent: boolean;
  /** 放行时认定的那个 MEDIA 块(按 key)是否还在。 */
  targetPresent: boolean;
  /** 上传前不存在、现在存在、且不是目标块的 MEDIA 块数量(换块时 X 新插的块会落在这里)。 */
  otherNewMedia: number;
  /** 放行方式:ready(已有 mediaId)/ pending-stable / pending-cap(尚无 mediaId)。 */
  via: string;
  /**
   * 此前超时、仍在等追回的图片数。不为 0 时,otherNewMedia 里的块可能是那些图晚到 / 换块的结果,
   * media-swapped 不一定是本张图换块——只记录、不改归类,复现时据此区分。
   */
  pendingLate: number;
}

/**
 * - no-editor:找不到编辑器实例;
 * - media-swapped:目标块不在,但多出了别的新 MEDIA 块——X 换块的特征;
 * - media-lost:目标块不在,也没有别的新 MEDIA 块——图被回退或删除;
 * - unknown:目标块还在(按现有流程不应走到归位失败),留作异常兜底。
 */
export type RelocateFailKind = 'no-editor' | 'media-swapped' | 'media-lost' | 'unknown';

export function classifyRelocateFailure(scene: RelocateFailScene): RelocateFailKind {
  if (!scene.editorFound) return 'no-editor';
  if (scene.targetPresent) return 'unknown';
  return scene.otherNewMedia > 0 ? 'media-swapped' : 'media-lost';
}

/** 报告失败明细用的简短诊断串(不含正文内容),如 `diag: media-swapped · via=pending-stable · marker=yes · newMedia=1 · late=0`。 */
export function relocateFailDetail(scene: RelocateFailScene): string {
  const kind = classifyRelocateFailure(scene);
  if (kind === 'no-editor') return `diag: ${kind} · via=${scene.via} · late=${scene.pendingLate}`;
  return `diag: ${kind} · via=${scene.via} · marker=${scene.markerPresent ? 'yes' : 'no'} · newMedia=${scene.otherNewMedia} · late=${scene.pendingLate}`;
}
