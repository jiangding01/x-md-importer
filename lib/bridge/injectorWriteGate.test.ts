// A11 结构回归:injector.ts 依赖页面 Draft.js fiber 环境,无诚实单测缝隙(见 vitest.config.ts),
// 故读源码文本做结构断言——锁死「编辑器写入只走统一出口 commitEditorState(内含切文章闸门)」、
// 「其返回值必被消费」「上传/封面写入前查闸门」「runImport 挂闸门、finally 复位」,防止日后新增
// 写入点绕过闸门、把旧编辑器状态存进切换后的新文章。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const RAW = readFileSync(new URL('../../entrypoints/injector.ts', import.meta.url), 'utf8');

/**
 * 去掉注释、保留代码与字符串原文:逐字符扫描,识别 '…' / "…" / `…`(含转义)字符串,
 * 字符串内的 `//`、`/*` 不当注释;字符串外的 `//…` 行注释与 `/* … *\/` 块注释删除(换行保留)。
 * 已知限制:不识别正则字面量——若正则里含引号或 `//`、`/*`,扫描可能错位。injector 现有正则都不含
 * 这些字符;一旦误判,下方断言会以莫名失败暴露,而不会静默放过。模板字符串的 `${}` 内若再嵌套反引号
 * 同样不支持(现有代码无此写法)。
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ''); // 只保留换行,行结构不变
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') j += 1;
        else if (ch !== '`' && src[j] === '\n') break; // 普通字符串不跨行:防御性截断
        j += 1;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 找出所有「直接触达 onChange」的位置(返回在 code 中的下标):
 * `.onChange` / `?.onChange` 属性访问,排除 `typeof xxx.onChange` 这类只读探测
 * (findDraftStateNode 用它判定是否为 Draft 实例);另把 `['onChange']` 方括号访问与
 * `{ onChange }` / `{ onChange: … }` 解构/对象字面量也算作触达,防绕过。
 */
function findOnChangeAccesses(code: string): number[] {
  const hits: number[] = [];
  for (const m of code.matchAll(/\.onChange\b/g)) {
    const idx = m.index ?? 0;
    const lineStart = code.lastIndexOf('\n', idx) + 1;
    const before = code.slice(lineStart, idx);
    if (/typeof\s+[\w.?!]*$/.test(before)) continue; // typeof 探测,不是调用
    hits.push(idx);
  }
  for (const m of code.matchAll(/\[\s*['"`]onChange['"`]\s*\]/g)) hits.push(m.index ?? 0);
  for (const m of code.matchAll(/[{,]\s*onChange\s*[,}:]/g)) hits.push(m.index ?? 0);
  return hits.sort((a, b) => a - b);
}

/** 取 `const <name> =` 起到其所在缩进层(2 空格)的 `};` 为止的函数体文本与区间。 */
function functionSpan(code: string, name: string): { start: number; end: number; body: string } | null {
  const start = code.indexOf(`const ${name} =`);
  if (start < 0) return null;
  const endMark = code.indexOf('\n  };', start);
  if (endMark < 0) return null;
  const end = endMark + '\n  };'.length;
  return { start, end, body: code.slice(start, end) };
}

/** 某下标所在行(去首尾空白),用于失败信息可读。 */
function lineAt(code: string, i: number): string {
  const nl = code.indexOf('\n', i);
  return code.slice(code.lastIndexOf('\n', i) + 1, nl < 0 ? code.length : nl).trim();
}

/** 每个 `pattern` 命中点之前 `window` 字符内(已去注释)都须出现 `writeBlocked()`;返回不满足者所在行。 */
function ungatedCalls(code: string, pattern: RegExp, window = 160): string[] {
  const bad: string[] = [];
  for (const m of code.matchAll(pattern)) {
    const at = m.index ?? 0;
    if (!code.slice(Math.max(0, at - window), at).includes('writeBlocked()')) bad.push(lineAt(code, at));
  }
  return bad;
}

const CODE = stripComments(RAW);

/** 取目标语句的位置;找不到即断言失败——否则 indexOf 的 -1 会让「先后」「区间内没有」类断言误通过。 */
function mustFind(body: string, target: string, from = 0): number {
  const at = body.indexOf(target, from);
  expect(at, `找不到 ${target}`).toBeGreaterThanOrEqual(0);
  return at;
}
/** [from, to) 之间的代码;两端都必须存在且顺序正确。 */
function between(body: string, from: string, to: string): string {
  const start = mustFind(body, from);
  return body.slice(start, mustFind(body, to, start));
}

describe('injector 写入闸门(A11 结构回归)', () => {
  it('扫描器自检:能命中直接调用,且不把 typeof 探测与注释算进去', () => {
    const sample = [
      "if (typeof node.props.onChange === 'function') {}",
      '(node.props?.onChange as (s: unknown) => void)(a);',
      '// (node.props?.onChange as F)(b);',
      '/* node.props.onChange(c) */',
      'node.props.onChange(d);',
    ].join('\n');
    expect(findOnChangeAccesses(stripComments(sample))).toHaveLength(2);
  });

  it('stripComments 自检:字符串里的 // 与 /* 不被当注释吃掉,尾随注释里的字样不算代码', () => {
    const sample = [
      "const u = 'https://x.com/a'; node.props.onChange(1);",
      'const s = " // not comment "; node.props.onChange(2);',
      'const t = `/* tpl ${a} */`; node.props.onChange(3);',
      'doWrite(); // writeBlocked() 只在注释里',
    ].join('\n');
    const code = stripComments(sample);
    expect(findOnChangeAccesses(code)).toHaveLength(3);
    expect(code).toContain("'https://x.com/a'");
    expect(code).toContain('" // not comment "');
    expect(code).not.toContain('writeBlocked()'); // 尾随注释已去掉,不能让注释冒充闸门检查
  });

  it('统一出口 commitEditorState 存在,且其中恰有一处 onChange 被扫到(正向断言)', () => {
    const span = functionSpan(CODE, 'commitEditorState');
    expect(span).not.toBeNull();
    const inside = findOnChangeAccesses(CODE).filter((i) => i >= span!.start && i < span!.end);
    expect(inside).toHaveLength(1);
    // 出口内先查闸门再调 onChange
    expect(span!.body.indexOf('writeBlocked()')).toBeGreaterThanOrEqual(0);
    expect(span!.body.indexOf('writeBlocked()')).toBeLessThan(span!.body.indexOf('.onChange'));
  });

  it('全文件直接触达 onChange 的位置只有统一出口这一处', () => {
    const span = functionSpan(CODE, 'commitEditorState');
    const all = findOnChangeAccesses(CODE);
    const outside = all.filter((i) => !span || i < span.start || i >= span.end);
    expect(outside.map((i) => lineAt(CODE, i))).toEqual([]);
    expect(all).toHaveLength(1);
  });

  it('commitEditorState 的每个调用点都消费返回值(不得作为语句单独调用)', () => {
    const calls = [...CODE.matchAll(/(?<![\w.])commitEditorState\(/g)].map((m) => m.index ?? 0);
    // 正向:6 处写入(钉光标 / 晚到归位 / 归位 / 写回原文 / 清扫 / 主提交)都已改走统一出口
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const unconsumed = calls.filter((at) => {
      const before = CODE.slice(CODE.lastIndexOf('\n', at) + 1, at);
      // 允许 `!commitEditorState(` / `= commitEditorState(` / `(commitEditorState(` / `return commitEditorState(` 等
      return !/(?:[!=(&|?:]|\breturn)\s*$/.test(before);
    });
    expect(unconsumed.map((i) => lineAt(CODE, i))).toEqual([]);
  });

  it('onFilesAdded 调用前就近检查闸门(它会让 X 自己插 MEDIA 并保存)', () => {
    const pattern = /(?<![\w.])onFilesAdded\(/g;
    expect([...CODE.matchAll(pattern)].length).toBeGreaterThan(0);
    expect(ungatedCalls(CODE, pattern)).toEqual([]);
  });

  it('setCoverImage:塞 File 之前、每次点 Apply 之前都检查闸门', () => {
    const span = functionSpan(CODE, 'setCoverImage');
    expect(span).not.toBeNull();
    const body = span!.body;
    const firstGate = body.indexOf('writeBlocked()');
    const fileAssign = body.indexOf('.files =');
    expect(fileAssign).toBeGreaterThan(0);
    expect(firstGate).toBeGreaterThanOrEqual(0);
    expect(firstGate).toBeLessThan(fileAssign);
    expect([...body.matchAll(/realClick\(/g)].length).toBeGreaterThan(0);
    expect(ungatedCalls(body, /realClick\(/g)).toEqual([]);
  });

  it('导入后守护:每轮同步换成切文章闸门,其后 finally 块内复位为一律禁止', () => {
    const span = functionSpan(CODE, 'startMarkerGuard');
    expect(span).not.toBeNull();
    const body = span!.body;
    // 截取正确性自检:守护体内应含 tick 与 stop,且不越界到下一个顶层函数
    expect(body).toContain('const tick =');
    expect(body).not.toContain('const uploadOneImage =');
    const swapAt = body.search(/\bwriteBlocked\s*=\s*isSwitched\s*;/);
    expect(swapAt).toBeGreaterThanOrEqual(0);
    const finallyAt = body.indexOf('finally {', swapAt);
    expect(finallyAt).toBeGreaterThan(swapAt);
    const finallyBody = body.slice(finallyAt, body.indexOf('}', finallyAt + 'finally {'.length));
    expect(finallyBody).toMatch(/\bwriteBlocked\s*=\s*\(\)\s*=>\s*true\s*;/);
    // 守护的写入(单轮核对)必须发生在换闸门之后、finally 复位之前——挪到区间外就会在「一律禁止」
    // 或未复位的闸门下写编辑器。
    const reconcileAt = body.indexOf('guardReconcileOnce(', swapAt);
    expect(reconcileAt).toBeGreaterThan(swapAt);
    expect(reconcileAt).toBeLessThan(finallyAt);
    expect(body.indexOf('guardReconcileOnce(')).toBe(reconcileAt); // 区间之前不得另有调用
  });

  it('守护单轮核对全程同步:只用归位 / 写回的同步内核,不出现 await 或异步版本', () => {
    const span = functionSpan(CODE, 'guardReconcileOnce');
    expect(span).not.toBeNull();
    const body = span!.body;
    expect(body).toContain('relocateMediaToMarkerOnce(');
    expect(body).toContain('replaceMarkerWithTextOnce(');
    expect(body).not.toMatch(/\bawait\b/);
    expect(body).not.toMatch(/\brelocateMediaToMarker\(/);
    expect(body).not.toMatch(/\breplaceMarkerWithText\(/);
  });

  it('回退写回:healRevert 只经 commitEditorState 写入、全程同步,且是唯一的写回点', () => {
    const body = functionSpan(CODE, 'healRevert')!.body;
    expect(body).toMatch(/\bcommitEditorState\(/);
    expect(body).not.toMatch(/\b(?:await|async)\b/);
    expect(functionSpan(CODE, 'guardConsistent')!.body).not.toMatch(/\b(?:await|async)\b/);
    // noteHeal 只在写回点登记:别处出现即意味着另有写回路径
    expect([...CODE.matchAll(/\.noteHeal\(/g)]).toHaveLength(1);
    expect(body).toContain('.noteHeal(');
  });

  it('写入函数的读-改-写一律用 readForWrite,不直接读真实状态', () => {
    for (const name of [
      'placeSelectionAtMarker',
      'relocateLateMedia',
      'relocateMediaToMarkerOnce',
      'replaceMarkerWithTextOnce',
      'sweepMarkersOnce',
      'guardReconcileOnce',
    ]) {
      const body = functionSpan(CODE, name)!.body;
      expect([...body.matchAll(/\breadForWrite\(/g)], name).toHaveLength(1); // 判断、找块、构造基于同一次读取
      expect(body, name).not.toMatch(/\breadEditorState\(/);
    }
    expect(functionSpan(CODE, 'settle')!.body).not.toContain('readForWrite(');
  });

  it('回退监视的定时器:停止时清除;守护停止、导入 finally、切文章闩锁都会停止监视', () => {
    expect(functionSpan(CODE, 'stopRevertWatch')!.body).toContain('clearInterval(');
    const guard = functionSpan(CODE, 'startMarkerGuard')!.body;
    expect(between(guard, 'const stop =', 'const tick =')).toContain('stopRevertWatch(');
    const run = functionSpan(CODE, 'runImport')!.body;
    const finallyAt = run.lastIndexOf('} finally {');
    expect(finallyAt).toBeGreaterThan(0);
    expect(run.slice(finallyAt)).toContain('stopRevertWatch(');
    const latch = between(run, 'const articleSwitched =', 'writeBlocked = articleSwitched');
    expect(latch).toMatch(/switchedAway\s*=\s*true/);
    expect(latch).toContain('stopRevertWatch(');
    expect(latch).toContain('return switchedAway');
    expect([...CODE.matchAll(/switchedAway\s*=\s*false\s*;/g)]).toHaveLength(1); // 只初始化一次,不复位
  });

  it('输入法监听只在两处摘:守护停止时、导入 finally 且守护未接手时;停止监视不摘', () => {
    expect([...CODE.matchAll(/omposition\??\.detach\(/g)]).toHaveLength(2);
    const guard = functionSpan(CODE, 'startMarkerGuard')!.body;
    expect(between(guard, 'const stop =', 'const tick =')).toContain('guard.composition?.detach()');
    const run = functionSpan(CODE, 'runImport')!.body;
    const finallyAt = run.lastIndexOf('} finally {');
    expect(finallyAt).toBeGreaterThan(0);
    const notHandedOver = run.slice(mustFind(run, 'if (!guardStarted) {', finallyAt));
    expect(notHandedOver.slice(0, mustFind(notHandedOver, '}'))).toContain('composition?.detach()');
  });

  it('主提交后重数命中块数之前先等编辑器一致', () => {
    // 目前监视只在确认新块全部落盘后启动,重数分支走到时尚无监视;此断言防日后调整启动时机时漏掉等待。
    const run = functionSpan(CODE, 'runImport')!.body;
    const recount = run.slice(mustFind(run, 'let hit = countHits()'));
    expect(recount).toMatch(/while \(isReverted\(\)\) await ensureConsistent\(\);\s*hit = countHits\(\)/);
  });

  it('回退监视的守护期写回:换入闸门后必有 finally 复位', () => {
    const body = functionSpan(CODE, 'startRevertWatch')!.body;
    const swapAt = body.search(/\bwriteBlocked\s*=\s*s\.isSwitched\s*;/);
    expect(swapAt).toBeGreaterThan(0);
    const finallyAt = body.indexOf('finally {', swapAt);
    expect(finallyAt).toBeGreaterThan(swapAt);
    expect(body.slice(swapAt, finallyAt)).toContain('healRevert(');
    expect(body.slice(finallyAt)).toMatch(/^finally \{\s*writeBlocked\s*=\s*\(\)\s*=>\s*true\s*;/);
  });

  it('守护每轮先查一致性再核对(写回成功或被搁置则本轮不核对)', () => {
    const body = functionSpan(CODE, 'startMarkerGuard')!.body;
    expect(body).toMatch(/if \(guardConsistent\(\)\) outcome = guardReconcileOnce\(/);
  });

  it('上传前先等编辑器一致,其后到 onFilesAdded 之间没有 await', () => {
    const body = functionSpan(CODE, 'uploadOneImage')!.body;
    const checkAt = body.lastIndexOf('while (isReverted()) await ensureConsistent()');
    const callAt = body.search(/(?<![\w.])onFilesAdded\(/);
    expect(checkAt).toBeGreaterThan(0);
    expect(callAt).toBeGreaterThan(checkAt);
    const gap = body.slice(checkAt + 'while (isReverted()) await ensureConsistent()'.length, callAt);
    expect(gap).not.toMatch(/\bawait\b/);
    mustFind(gap, 'snapshotMediaKeys(');
  });

  it('逐图决策之前都等编辑器一致(核对 / 丢图复查 / 补传失败复查)', () => {
    const wait = 'while (isReverted()) await ensureConsistent()';
    for (const [name, decision] of [
      ['reconcileImages', 'observeTrack('],
      ['reviveLostTracks', 'observeImage('],
      ['reuploadTrack', 'observeImage('],
    ] as const) {
      const body = functionSpan(CODE, name)!.body;
      const at = mustFind(body, decision);
      const waitAt = body.lastIndexOf(wait, at);
      expect(waitAt, name).toBeGreaterThan(name === 'reuploadTrack' ? 0 : mustFind(body, 'for (const t of'));
      expect(body.slice(waitAt + wait.length, at), name).not.toMatch(/\bawait\b/);
    }
  });

  it('撤销收拢:只经 commitEditorState 写入;只在成功路径调用一次,位于审计之后、启动守护之前', () => {
    const body = functionSpan(CODE, 'compactHistory')!.body;
    expect([...body.matchAll(/\bcommitEditorState\(/g)]).toHaveLength(1);
    expect(body).toMatch(/\breadForWrite\(/);
    // 等到一致 → 读取、构造、提交之间没有 await:不基于旧内容收拢
    const wait = 'while (isReverted()) await ensureConsistent()';
    expect(between(body, wait, 'commitEditorState(').slice(wait.length)).not.toMatch(/\bawait\b/);
    expect(mustFind(body, 'compactSkipReason(')).toBeLessThan(mustFind(body, 'compactImportHistory('));

    expect([...CODE.matchAll(/(?<![\w.])compactHistory\(/g)]).toHaveLength(1);
    expect([...CODE.matchAll(/(?<![\w.])compactImportHistory\(/g)]).toHaveLength(1);
    const run = functionSpan(CODE, 'runImport')!.body;
    const callAt = mustFind(run, 'await compactHistory(');
    for (const audit of ["'marker-residue'", "'orphan-media'", "'media-order-uncertain'"]) {
      expect(callAt, audit).toBeGreaterThan(mustFind(run, audit));
    }
    const guardAt = mustFind(run, 'startMarkerGuard(');
    expect(callAt).toBeLessThan(guardAt);
    expect(run.slice(callAt, guardAt)).toMatch(/if \(articleSwitched\(\)\) return/); // 收拢期间切走过不报成功
    expect(callAt).toBeLessThan(run.lastIndexOf('} catch (err) {'));
  });

  it('runImport 入口挂上切文章闸门,finally 复位为一律禁止', () => {
    const span = functionSpan(CODE, 'runImport');
    expect(span).not.toBeNull();
    const body = span!.body;
    expect(body).toMatch(/\bwriteBlocked\s*=\s*articleSwitched\s*;/);
    const finallyAt = body.lastIndexOf('} finally {');
    expect(finallyAt).toBeGreaterThan(0);
    expect(body.slice(finallyAt)).toMatch(/\bwriteBlocked\s*=\s*\(\)\s*=>\s*true\s*;/);
  });
});
