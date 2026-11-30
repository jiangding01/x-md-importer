/**
 * X 新建草稿的「残留标题」判定(纯函数,injector 只做轮询 / 输入事件接线)。
 *
 * 背景(真机确认 2026-11-30,关闭插件同样复现,属 X 自身行为):在文章 A 的编辑页里改过标题
 * (手动输入或插件设置标题)后不刷新、直接点「新建」,X 把 A 的最新标题原样带进新草稿 B 的
 * 标题框和页面状态,却不保存——草稿列表显示「(Needs title)」,切到别篇再切回 B 标题框变回空。
 * 刷新后未改标题就新建不会带出;同标签切到其他已有草稿,标题显示正确。
 * 插件此前把这个残留当成「编辑器已有标题」:ask 模式弹出覆盖询问,keep 模式直接跳过,新草稿
 * 始终没有标题。
 *
 * 判定(三条同时满足才算残留,按「没有标题」处理):
 * 1. 本次页面加载期间从另一篇文章切过来,且当前文章是**本次页面加载第一次进入**(残留只出现在
 *    新建草稿上,新建草稿必然是第一次进入;切回来过的文章显示的是它自己已加载的标题,不能比);
 * 2. 标题框非空,且与上一篇最后记录到的标题相同(去首尾空白比较);
 * 3. 切过来之后没有真实的用户输入改过标题框。
 * 不看正文是否为空:同标签切文章时 X 不重挂编辑器(A11),新建时正文未必为空。
 *
 * 已知误判:从 A 切到一篇已保存标题恰好与 A 相同的已有草稿、未改标题就导入,会按无标题直接
 * 写入(不询问)——需「同名 + 未改动 + 刚切换」三件事同时发生。
 * 漏判方向是安全的:上一篇标题没记录到(如进入 A 不到一个轮询周期就新建)时不算残留,退回原有
 * 的询问 / 保留行为。
 */
import { articleIdFromPathname, normalizePathname } from './articleGuard';

export interface TitleTrack {
  /** 当前所在文章编辑页的 pathname(归一化);null = 本页尚未进过文章编辑页。 */
  articlePath: string | null;
  /** 当前文章最近一次记录到的标题框值;null = 尚未读到。 */
  lastTitle: string | null;
  /**
   * 切到当前文章前,上一篇文章最后记录到的标题;null = 没有上一篇、没读到,或当前文章本次页面
   * 加载期间来过(切回已访问文章不参与残留判定)。
   */
  previousTitle: string | null;
  /** 切到当前文章后是否有真实的用户输入改过标题框。 */
  userEdited: boolean;
  /** 本次页面加载期间进入过的文章编辑页 pathname(归一化,含当前文章)。 */
  visited: readonly string[];
}

export const INITIAL_TITLE_TRACK: TitleTrack = {
  articlePath: null,
  lastTitle: null,
  previousTitle: null,
  userEdited: false,
  visited: [],
};

/** 是否为文章编辑页(带草稿 id);列表页等其它路由不改变「当前文章」。 */
const isEditPath = (pathname: string): boolean => articleIdFromPathname(pathname) !== null;

/**
 * 同步当前路由:切到另一篇文章时,把当前文章的最后标题转为 previousTitle,并清空新文章的记录。
 * 非编辑页(如文章列表)不改变状态——A → 列表 → 新建 B 时,上一篇仍是 A。
 * 切回本次页面加载来过的文章时 previousTitle 置 null:那里显示的是它自己的标题,与上一篇相同
 * 只可能是因为上一篇正是从它新建出来的(A → 新建 B → 切回 A),不能当残留。
 */
export function observePath(track: TitleTrack, pathname: string): TitleTrack {
  if (!isEditPath(pathname)) return track;
  const path = normalizePathname(pathname);
  if (path === track.articlePath) return track;
  const revisit = track.visited.includes(path);
  return {
    articlePath: path,
    lastTitle: null,
    previousTitle: revisit ? null : track.lastTitle,
    userEdited: false,
    visited: revisit ? track.visited : [...track.visited, path],
  };
}

/** 记录当前文章的标题框值(先同步路由,读数一律记到当前路由名下,不会误记给上一篇)。 */
export function observeTitle(track: TitleTrack, pathname: string, value: string): TitleTrack {
  const synced = observePath(track, pathname);
  if (!isEditPath(pathname)) return synced;
  if (synced.lastTitle === value) return synced;
  return { ...synced, lastTitle: value };
}

/** 记录一次真实的用户输入(isTrusted 的 input 事件):更新标题并标记已手动修改。 */
export function observeUserEdit(track: TitleTrack, pathname: string, value: string): TitleTrack {
  const synced = observeTitle(track, pathname, value);
  if (!isEditPath(pathname)) return synced;
  return synced.userEdited ? synced : { ...synced, userEdited: true };
}

/** 标题框现值是否为 X 从上一篇带来的残留(见文件头判定规则);调用前无需先同步路由。 */
export function isGhostTitle(track: TitleTrack, pathname: string, existing: string): boolean {
  if (!isEditPath(pathname)) return false;
  const synced = observePath(track, pathname);
  if (synced.userEdited) return false;
  const previous = synced.previousTitle?.trim() ?? '';
  return previous.length > 0 && existing.trim() === previous;
}
