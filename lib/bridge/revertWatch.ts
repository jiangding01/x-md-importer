import { truncateForReport } from '@/lib/bridge/protocol';

/**
 * 编辑器回退监视(纯函数工厂,injector 只做接线)。
 *
 * 背景(真机取证 2026-12):X 自动保存返回后约 1s 内,偶尔把编辑器整体换回一个更早的 EditorState 对象
 * (不经 EditorState.push),刚归位的图片因此丢失。换回的是**同一个内容对象**,所以按对象身份就能认出:
 * 内容对象以前出现过、又不是用户撤销 / 重做 → 回退,应把最近一次正常状态(可信状态)写回去。
 * 旧状态自己也可能带着撤销标记(当初由撤销产生),所以只有**没见过的**状态对象才算用户撤销 / 重做。
 *
 * 本模块不依赖 Draft 类型、不取时间(now 由参数传入),也不写编辑器:只回答「现在是不是回退、能不能写回、
 * 该不该放弃」。识别不到的情况:X 用服务器数据重建内容(新对象)→ 判为正常推进,交现有逐图核对处理。
 */

/** 一次提交(插件写入 / 写回)交出后,最多等这么久让它渲染;期间不写回,免得盖掉尚未渲染的写入。 */
export const COMMIT_PENDING_MS = 500;
/** 同一回退对象写回失败(又被换回,或没生效)累计到此次数即停止监视。 */
export const MAX_HEAL_FAILURES = 3;
/** compositionend 之后再等这么久才写回(Draft 延迟约 20ms 才提交输入法文字)。 */
export const COMPOSITION_SETTLE_MS = 50;

/** 监视所需的 EditorState 最小形状。 */
export interface WatchableState<C> {
  getCurrentContent(): C;
  getLastChangeType?(): string | null;
}

/**
 * stopped=已停止监视;same=内容没变(选区可能变了);user-history=用户撤销 / 重做;
 * reverted=被换回以前出现过的内容;advanced=正常推进到新内容。
 */
export type RevertVerdict = 'stopped' | 'same' | 'user-history' | 'reverted' | 'advanced';

export interface RevertStats {
  /** 检测到的回退次数(一直停在同一旧内容上只算一次)。 */
  reverts: number;
  /** 发出的写回次数。 */
  heals: number;
  /** 写回后真实内容确已离开旧对象的次数。 */
  healed: number;
  /** 监视期间用户是否撤销 / 重做过。 */
  userHistory: boolean;
}

export interface RevertWatch<C extends object, S extends WatchableState<C>> {
  /** 用当前真实状态推进监视并给出判定;写回失败达上限时在此转为 stopped。 */
  observe(state: S, now: number): RevertVerdict;
  /** 最近一次正常状态;停止后为 null。 */
  trusted(): S | null;
  /** 任何经统一出口的提交都要登记:contentBefore 是提交前的真实内容。 */
  noteCommit(contentBefore: C, now: number): void;
  /** 最近一次 observe 为 reverted,且没有等待渲染的提交 / 写回。 */
  canHeal(): boolean;
  /** 登记一次写回(目标是最近一次 observe 到的回退对象)。 */
  noteHeal(now: number): void;
  /** 永久停止:清空可信状态,之后 observe 只返回 stopped,不能恢复。 */
  stop(): void;
  stats(): RevertStats;
}

/**
 * initial 必须是已确认落盘的状态(故可信状态从不为空);seenContents 预置导入前的内容对象——
 * X 直接换回导入前的内容也要认得出来。seenStates 预置导入前的状态对象:它们可能带着撤销标记。
 */
export function createRevertWatch<C extends object, S extends WatchableState<C>>(
  initial: S,
  seenContents: Iterable<C>,
  seenStates: Iterable<S> = [],
): RevertWatch<C, S> {
  const seen = new WeakSet<C>([...seenContents, initial.getCurrentContent()]);
  /** 见过的状态对象:每次 observe 判定之后登记。 */
  const knownStates = new WeakSet<S>([...seenStates, initial]);
  const failures = new WeakMap<C, number>();
  /** 写回已生效的旧对象:再被换回同一对象时才算那次写回失败(有结果后才计数)。 */
  const landed = new WeakSet<C>();
  let trusted: S | null = initial;
  let pending: { content: C; at: number } | null = null;
  let heal: { target: C; at: number } | null = null;
  /** 当前正停在哪个旧对象上(非回退时为 null)。 */
  let revertedTo: C | null = null;
  const stats: RevertStats = { reverts: 0, heals: 0, healed: 0, userHistory: false };

  const stop = (): void => {
    trusted = null;
    pending = null;
    heal = null;
    revertedTo = null;
  };

  /** 记一次写回失败;达到上限则停止监视(不把旧内容当成新基准),返回是否已停止。 */
  const failed = (target: C): boolean => {
    const n = (failures.get(target) ?? 0) + 1;
    failures.set(target, n);
    if (n < MAX_HEAL_FAILURES) return false;
    stop();
    return true;
  };

  const classify = (state: S, content: C, base: S): Exclude<RevertVerdict, 'stopped'> => {
    if (content === base.getCurrentContent()) return 'same';
    // 先于「出现过」判断:撤销回到的内容必然出现过,但那是用户的意图。Draft 每次撤销 / 重做都产生新的状态
    // 对象,见过的对象带着撤销标记再出现,只能是被换回来的。
    const change = state.getLastChangeType?.() ?? null;
    if ((change === 'undo' || change === 'redo') && !knownStates.has(state)) return 'user-history';
    return seen.has(content) ? 'reverted' : 'advanced';
  };

  return {
    observe(state, now) {
      if (!trusted) return 'stopped';
      const content = state.getCurrentContent();
      if (pending && (content !== pending.content || now - pending.at >= COMMIT_PENDING_MS)) pending = null;

      const verdict = classify(state, content, trusted);
      knownStates.add(state);
      if (verdict !== 'reverted') {
        if (heal) {
          landed.add(heal.target);
          heal = null;
          stats.healed += 1;
        }
        if (verdict === 'user-history') stats.userHistory = true;
        revertedTo = null;
        seen.add(content);
        trusted = state;
        return verdict;
      }

      if (revertedTo !== content) stats.reverts += 1;
      revertedTo = content;
      if (heal && heal.target !== content) {
        // 写回后没看到恢复,却停在了另一个旧对象上:按「生效后又被换走」留底,否则两个旧对象来回换会无限写回。
        landed.add(heal.target);
        heal = null;
      }
      if (landed.has(content)) {
        landed.delete(content);
        if (failed(content)) return 'stopped';
      } else if (heal && now - heal.at >= COMMIT_PENDING_MS) {
        heal = null;
        if (failed(content)) return 'stopped';
      }
      return 'reverted';
    },
    trusted: () => trusted,
    noteCommit(contentBefore, now) {
      if (trusted) pending = { content: contentBefore, at: now };
    },
    canHeal: () => trusted !== null && revertedTo !== null && pending === null && heal === null,
    noteHeal(now) {
      if (!trusted || !revertedTo) return;
      heal = { target: revertedTo, at: now };
      stats.heals += 1;
    },
    stop,
    stats: () => ({ ...stats }),
  };
}

/** 写回时要覆盖的 EditorState 字段(交给页面的 EditorState.set)。 */
export interface HealPatch {
  /** 不清掉的话,Draft 见它等于当前内容就认为浏览器已画好,不重绘正文。 */
  nativelyRenderedContent: null;
  /** 可信状态里的组合标记可能已过期,留着会让 Draft 误以为仍在组合输入。 */
  inCompositionMode: false;
  /** 焦点在正文时让光标跟上;不在时不动 DOM 选区,以免抢走标题框焦点。 */
  forceSelection: boolean;
}

export function healPatch(bodyFocused: boolean): HealPatch {
  return { nativelyRenderedContent: null, inCompositionMode: false, forceSelection: bodyFocused };
}

export interface CompositionGate {
  start(): void;
  end(now: number): void;
  /** 编辑器失焦:组合输入必然已结束(有的浏览器不补发 compositionend)。 */
  blur(now: number): void;
  /** 是否仍应搁置写回(组合中,或刚结束、文字可能还没进状态)。 */
  active(now: number): boolean;
}

/** 是否在用输入法组合输入:只由真实事件推进,不看状态里的标记(过期标记会让写回永久停住)。 */
export function createCompositionGate(initial: boolean): CompositionGate {
  let composing = initial;
  let endedAt = Number.NEGATIVE_INFINITY;
  const end = (now: number): void => {
    composing = false;
    endedAt = now;
  };
  return {
    start() {
      composing = true;
    },
    end,
    blur(now) {
      if (composing) end(now);
    },
    active: (now) => composing || now - endedAt < COMPOSITION_SETTLE_MS,
  };
}

/** 累计等待预算:hold 累加「连续两次 hold 之间」的时间,release 断开连续但不清零。 */
export interface HoldBudget {
  /** 仍在搁置;返回累计是否已达上限。 */
  hold(now: number): boolean;
  release(): void;
}

export function createHoldBudget(limitMs: number): HoldBudget {
  let total = 0;
  let last: number | null = null;
  return {
    hold(now) {
      if (last !== null) total += now - last;
      last = now;
      return total >= limitMs;
    },
    release() {
      last = null;
    },
  };
}

/**
 * 上传前的媒体快照(据此识别「新增」的块):并入其他已登记图片的 key——它们此刻可能因回退不在正文,写回后
 * 重现时不能被认成本次上传的新图。本图自己的原 key(补传时)不并入,否则「补传期间原图回来」就认不出了。
 */
export function uploadBaseline(
  present: Iterable<string>,
  claimed: Iterable<string>,
  ownKey: string | null,
): Set<string> {
  const set = new Set<string>(present);
  for (const k of claimed) if (k !== ownKey) set.add(k);
  return set;
}

/** 失败明细追加回退统计;先截断原文再追加,保证统计不被截掉。 */
export function appendRevertStats(detail: string | undefined, stats: RevertStats, max = 200): string {
  const tail = `reverts=${stats.reverts} healed=${stats.healed}`;
  return detail ? `${truncateForReport(detail, max - tail.length - 2)}; ${tail}` : tail;
}
