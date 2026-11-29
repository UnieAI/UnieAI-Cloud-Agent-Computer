/**
 * symlink-walk.mjs — 分類器說「界內」的那幾個路徑，在**這台電腦的檔案系統上**也在界內嗎？
 *
 * 分級規則（classifyCommand）只看字串。`cat link/x` 的每個字都是界內的相對路徑，於是判成
 * read_only、不問就跑 —— 但 `link -> /etc` 或 `link -> ~/.ssh` 時，作業系統開的是界外的檔案。
 * 這裡拿分類器切好的候選（literalPathCandidates）用 realpath 實際走一遍。
 *
 * **這支檔案有兩份，逐位元組相同**（測試比對）：
 *   · runtime/packages/ava-local-protocol/src/symlink-walk.mjs —— daemon 的 exec（tool-host）用
 *   · runtime/apps/ava-engine/src/plugins/symlink-walk.mjs —— 本機代理（Rabi Local）的
 *     native-guard 外掛在使用者的電腦上用（DSH 自己的 bash 不經過 daemon 的 exec）
 * 所以這裡**只能 import node: 內建模組**：外掛目錄裡沒有別的套件。
 *
 * 規則：
 *   · 一段一段走（不是先 `path.resolve` 再 realpath）：`link/../passwd` 在字串上收斂成
 *     `passwd`，但作業系統走的是 `link` 的**目標**的上一層。
 *   · 相對路徑從指令的 cwd（realpath 過的；cwd 本身出界 → 證明不了）開始；絕對路徑從檔案系統的根開始。
 *   · 走到不存在的那一段，剩下的照字面接上（`nonexist/..` 對作業系統是 ENOENT，
 *     照字面算只會更保守）。
 *   · glob（`cat link/*`、`cat *`）：那一段列目錄、對**符號連結**（含 Windows 的 junction，
 *     以及檔案系統報不出型別的項目）做 realpath。比對是線性時間的萬用字元比對（不是 RegExp：
 *     `*a*a*a*b` 在回溯式 RegExp 上是指數時間，會卡住整個事件迴圈），而且**不分大小寫**
 *     —— 使用者的 shell 設了 nocaseglob 時匹配得更多，寧可多查。
 *   · 整段是 `**`（bash 的 globstar）會往下走好幾層 → 證明不了。
 *   · 有上限：候選字數、檔案系統查詢次數、目錄項目數、總時間（每一個目錄項目都檢查一次）。
 *     超過任何一個、或查詢出錯（EACCES、ELOOP、逾時……）＝ **證明不了** → 呼叫端要核准（fail closed）。
 *
 * 只降級不升級：這裡永遠不會讓一條原本要問的指令變成不問。
 *
 * 沒有涵蓋：指令自己在遞迴時跟隨的連結（`grep -R`、`find -L`、`rg --follow`）——
 * 那由分類器的 linkFollowingFlags 直接判成要問。
 */

import nodeFs from "node:fs";
import nodePath from "node:path";

export const SYMLINK_CHECK_LIMITS = Object.freeze({
  /** 一條指令最多檢查幾個候選字。 */
  maxCandidates: 64,
  /** realpath / readdir 的總次數。 */
  maxLookups: 256,
  /** glob 展開時一個目錄最多看幾個項目。 */
  maxDirEntries: 2000,
  /** 整條指令的檢查最多花多久（毫秒）。 */
  timeoutMs: 1500,
});

const GLOB_SEGMENT = /[*?[]/;
const WIN_DRIVE_ABS = /^[A-Za-z]:[\\/]/;

/** 預設的檔案系統。測試注入自己的。 */
export const nodeSymlinkFs = {
  realpath: (p) => nodeFs.promises.realpath(p),
  /**
   * 回 `{ name, link }[]`：`link` ＝ 符號連結或 junction（libuv 報 DT_LNK）。
   * 檔案系統報 DT_UNKNOWN 時（部分網路／FUSE 檔案系統；bun 是否替它補 lstat 沒有驗證過）
   * 三個 is*() 都是 false —— 那種項目**當成連結**去 realpath，不要當成一般檔案放過。
   */
  readdir: async (p) => (await nodeFs.promises.readdir(p, { withFileTypes: true }))
    .map((d) => ({ name: d.name, link: d.isSymbolicLink() || !(d.isFile() || d.isDirectory()) })),
};

class Unverifiable extends Error {}

/** `\\?\C:\x` → `C:\x`、`\\?\UNC\srv\share` → `\\srv\share`（Windows realpath 偶爾帶這個前綴）。 */
function stripWinPrefix(p) {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

/**
 * 把一段 glob 編成 token：`{ star }`、`{ any }`、`{ lit }`、`{ set, neg }`。
 * `[` 沒有收尾就當字面的 `[`（bash 也是）。看不懂的括號內容（`[[:alpha:]]` 這類）
 * 編成「任何一個字元」—— 匹配得多只會多查，不會少擋。
 */
function compileGlob(seg) {
  const toks = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "*") { if (toks.at(-1)?.star !== true) toks.push({ star: true }); continue; }
    if (c === "?") { toks.push({ any: true }); continue; }
    if (c === "[") {
      let j = i + 1;
      let neg = false;
      if (seg[j] === "!" || seg[j] === "^") { neg = true; j++; }
      // `]` 緊接在開頭是字面的 `]`。
      const bodyStart = j;
      if (seg[j] === "]") j++;
      while (j < seg.length && seg[j] !== "]") j++;
      if (j < seg.length) {
        const body = seg.slice(bodyStart, j);
        // `[[:alpha:]]` 這類：括號的邊界不好說準 → 從這裡起整段當 `*`（匹配得多只會多查）。
        if (body.includes("[:") || body.includes("[=") || body.includes("[.")) {
          if (toks.at(-1)?.star !== true) toks.push({ star: true });
          break;
        } else {
          const ranges = [];
          for (let k = 0; k < body.length; k++) {
            if (body[k + 1] === "-" && k + 2 < body.length) { ranges.push([body[k], body[k + 2]]); k += 2; }
            else ranges.push([body[k], body[k]]);
          }
          // 否定的集合在不分大小寫時很難說準 → 當成任何字元（多查）。
          toks.push(neg ? { any: true } : { set: ranges });
        }
        i = j;
        continue;
      }
    }
    toks.push({ lit: c.toLowerCase() });
  }
  return toks;
}

function tokMatches(t, ch) {
  if (t.any) return true;
  if (t.lit !== undefined) return t.lit === ch.toLowerCase();
  const lo = ch.toLowerCase();
  const up = ch.toUpperCase();
  return t.set.some(([a, b]) => (ch >= a && ch <= b) || (lo >= a && lo <= b) || (up >= a && up <= b));
}

/**
 * 線性時間（O(名字長度 × 樣式長度)，沒有回溯爆炸）的萬用字元比對：經典的雙指標＋
 * 「最後一顆星」回退。不分大小寫。點檔也算匹配：寧可多查。
 */
export function globMatch(seg, name) {
  const toks = typeof seg === "string" ? compileGlob(seg) : seg;
  const s = [...name];
  let ti = 0, si = 0, starT = -1, starS = 0;
  while (si < s.length) {
    const t = toks[ti];
    if (t && t.star) { starT = ti++; starS = si; continue; }
    if (t && tokMatches(t, s[si])) { ti++; si++; continue; }
    if (starT >= 0) { ti = starT + 1; si = ++starS; continue; }
    return false;
  }
  while (ti < toks.length && toks[ti].star) ti++;
  return ti === toks.length;
}

/**
 * 檢查 `candidates`（分類器的 literalPathCandidates 切出來的）在這台電腦上會不會經由
 * 符號連結落到授權資料夾外面。
 *
 * @param {{ text: string, glob: boolean }[] | null} candidates  `null` ＝ 指令拆不開
 * @param {{
 *   root: string,
 *   aliases?: string[],
 *   cwd?: string,
 *   windows?: boolean,
 *   fs?: { realpath: (p: string) => Promise<string> | string, readdir: (p: string) => Promise<{name: string, link: boolean}[]> | {name: string, link: boolean}[] },
 *   limits?: Partial<typeof SYMLINK_CHECK_LIMITS>,
 *   now?: () => number,
 * }} opts
 * @returns {Promise<
 *   | { ok: true }
 *   | { ok: false, reason: "symlink_escape", escapes: { word: string, target: string }[] }
 *   | { ok: false, reason: "unverifiable", detail: string }
 * >}
 */
export async function checkPathCandidates(candidates, opts) {
  const windows = opts.windows ?? process.platform === "win32";
  const paths = windows ? nodePath.win32 : nodePath.posix;
  const fs = opts.fs ?? nodeSymlinkFs;
  const limits = { ...SYMLINK_CHECK_LIMITS, ...(opts.limits ?? {}) };
  const now = opts.now ?? Date.now;
  const deadline = now() + limits.timeoutMs;
  let lookups = 0;
  let timer = null;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Unverifiable(`檢查超過 ${limits.timeoutMs} ms`)), limits.timeoutMs);
  });
  timedOut.catch(() => {});
  /** 同步的那幾段（比對目錄項目）也要看時間：setTimeout 在同步迴圈裡發不出來。 */
  const checkDeadline = () => {
    if (now() > deadline) throw new Unverifiable(`檢查超過 ${limits.timeoutMs} ms`);
  };

  /** 每一次檔案系統查詢都過這裡：計數、逾時。ENOENT/ENOTDIR 回 null，其他錯誤 → 證明不了。 */
  async function query(fn, p) {
    if (++lookups > limits.maxLookups) throw new Unverifiable(`檔案系統查詢超過 ${limits.maxLookups} 次`);
    checkDeadline();
    try {
      return await Promise.race([Promise.resolve().then(() => fn(p)), timedOut]);
    } catch (e) {
      if (e instanceof Unverifiable) throw e;
      const code = e && typeof e === "object" ? e.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw new Unverifiable(`${p}: ${code ?? (e && e.message) ?? "查詢失敗"}`);
    }
  }
  const realpath = async (p) => {
    const r = await query((x) => fs.realpath(x), p);
    return r === null ? null : windows ? stripWinPrefix(String(r)) : String(r);
  };

  const fold = (p) => (windows ? p.toLowerCase() : p);
  const trimSep = (p) => {
    const root = paths.parse(p).root;
    let out = p;
    while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1);
    return out;
  };

  try {
    if (candidates === null || !Array.isArray(candidates)) throw new Unverifiable("指令拆不開（引號沒收尾）");
    if (candidates.length > limits.maxCandidates) throw new Unverifiable(`路徑候選超過 ${limits.maxCandidates} 個`);
    const rootReal = await realpath(paths.resolve(opts.root));
    if (!rootReal) throw new Unverifiable(`授權資料夾不存在：${opts.root}`);
    const realRoots = [rootReal];
    for (const a of opts.aliases ?? []) {
      if (!a) continue;
      const r = await realpath(paths.resolve(a));
      if (r) realRoots.push(r);
    }
    const bases = realRoots.map((r) => fold(trimSep(paths.normalize(r))));
    const inside = (p) => {
      const n = fold(trimSep(paths.normalize(p)));
      return bases.some((b) => n === b || n.startsWith(b.endsWith(paths.sep) ? b : b + paths.sep));
    };

    const cwdReal = await realpath(paths.resolve(rootReal, opts.cwd ?? rootReal));
    if (!cwdReal) throw new Unverifiable(`工作目錄不存在：${opts.cwd}`);
    // 相對路徑從 cwd 起算；cwd 自己在界外的話，「界內的相對路徑」這個前提就不成立。
    if (!inside(cwdReal)) throw new Unverifiable(`工作目錄在授權資料夾外面：${cwdReal}`);

    const escapes = [];
    for (const cand of candidates) {
      const text = String(cand?.text ?? "");
      const glob = cand?.glob === true;
      if (!text) continue;
      checkDeadline();
      const isAbs = windows ? WIN_DRIVE_ABS.test(text) : text.startsWith("/");
      // Windows 的 `\x`、`C:x`、UNC 等形狀分類器已經判成界外；走到這裡的只有磁碟機絕對路徑與相對路徑。
      let start;
      let rest;
      if (isAbs) {
        start = windows ? `${text.slice(0, 2).toUpperCase()}\\` : "/";
        rest = windows ? text.slice(3) : text.slice(1);
      } else {
        start = cwdReal;
        rest = text;
      }
      const segs = rest.split(windows ? /[\\/]/ : /\//);
      const hit = await walk(start, segs, glob);
      if (hit) {
        escapes.push({ word: text, target: hit });
        if (escapes.length >= 8) break;
      }
    }
    // 走完了也要再看一次：超時的那一次不能變成 ok:true。
    checkDeadline();
    if (escapes.length) return { ok: false, reason: "symlink_escape", escapes };
    return { ok: true };

    /** 從 `start`（已是真路徑或檔案系統根）照 `segs` 走；回傳第一個落在界外的真路徑，沒有就 null。 */
    async function walk(start, segs, glob) {
      const stack = [{ cur: start, i: 0 }];
      while (stack.length) {
        checkDeadline();
        const { cur, i } = stack.pop();
        if (i >= segs.length) {
          if (!inside(cur)) return cur;
          continue;
        }
        const seg = segs[i];
        if (seg === "" || seg === ".") { stack.push({ cur, i: i + 1 }); continue; }
        if (seg === "..") { stack.push({ cur: paths.dirname(cur), i: i + 1 }); continue; }
        if (glob && GLOB_SEGMENT.test(seg)) {
          // globstar 的 `**`（整段就是 `**` 才算）會往下走任意多層 —— 有上限的查詢證明不了。
          if (seg === "**") throw new Unverifiable(`${seg} 會往下走好幾層`);
          const entries = await query((p) => fs.readdir(p), cur);
          if (entries === null) continue; // 目錄不在 → 沒有東西匹配，shell 把字面值交出去：照字面也不存在。
          if (entries.length > limits.maxDirEntries) throw new Unverifiable(`${cur} 有 ${entries.length} 個項目，超過 ${limits.maxDirEntries}`);
          const toks = compileGlob(seg);
          for (const e of entries) {
            checkDeadline();
            if (!globMatch(toks, String(e.name))) continue;
            const next = paths.join(cur, e.name);
            if (!e.link) {
              // 不是連結：它的真路徑就是 cur/name（cur 本身已經是真路徑），不必再查。
              stack.push({ cur: next, i: i + 1 });
              continue;
            }
            const real = await realpath(next);
            if (real === null) continue; // 斷掉的連結：讀不到東西。
            stack.push({ cur: real, i: i + 1 });
          }
          continue;
        }
        const real = await realpath(paths.join(cur, seg));
        if (real === null) {
          // 從這一段起不存在：剩下的照字面接上（不會再碰到連結）。
          const lexical = paths.resolve(cur, ...segs.slice(i).filter(Boolean));
          if (!inside(lexical)) return lexical;
          continue;
        }
        stack.push({ cur: real, i: i + 1 });
      }
      return null;
    }
  } catch (e) {
    if (e instanceof Unverifiable) return { ok: false, reason: "unverifiable", detail: e.message };
    return { ok: false, reason: "unverifiable", detail: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** 給核准卡片／錯誤訊息的一句話。 */
export function describeSymlinkCheck(result) {
  if (!result || result.ok) return null;
  if (result.reason === "symlink_escape") {
    const list = result.escapes.slice(0, 3).map((e) => `${e.word} → ${e.target}`).join("、");
    return `這個指令經由符號連結讀到授權資料夾外面：${list}`;
  }
  return `無法確認這個指令只讀授權資料夾裡的東西（${result.detail}）`;
}
