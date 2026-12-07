/* ============================================================================
 * 词汇档案（Vocabulary Profile）
 *
 * 解决的问题：之前每次测试都是孤立的，用户对某个词标记"记忆清晰"后，
 * 下次测试它还会再出现，白费题目。
 *
 * 这里维护一份**跨测试累积**的词汇状态表：
 *   localStorage["vocabtest.profile.v1"] = {
 *     "<word>": { s: "clear"|"rough"|"vague"|"none"|"untested", t: 更新时间戳, n: 出现次数 },
 *     ...
 *   }
 *
 * 设计要点：
 *   · 与测试记录（records）分离：删记录不会丢档案，这是两件事
 *   · s = "untested" 表示用户主动要求"重新测试"，出题时不再排除
 *   · 只有 clear 会被排除出题池（默认认为已掌握）
 *   · 写入采用「重读 → 合并 → 写回」，多标签页并发安全
 * ==========================================================================*/
const VocabProfile = (function () {
  "use strict";

  const KEY = "vocabtest.profile.v1";

  // 五类状态（含"未测"）
  const STATES = [
    { key: "clear", label: "记忆清晰", short: "清晰", color: "#10b981" },
    { key: "rough", label: "粗略记得", short: "粗略", color: "#3b82f6" },
    { key: "vague", label: "模糊", short: "模糊", color: "#f59e0b" },
    { key: "none", label: "完全没印象", short: "没印象", color: "#ef4444" },
    { key: "untested", label: "未测", short: "未测", color: "#c7cbe4" }
  ];
  const VALID = new Set(STATES.map((s) => s.key));

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      const obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) { return {}; }
  }

  function save(map) {
    try {
      localStorage.setItem(KEY, JSON.stringify(map));
      return true;
    } catch (e) {
      // 常见于 localStorage 写满（配额上限）——档案写入会静默失败，
      // 这里至少留一条日志，避免用户以为标记已保存。
      console.warn("[vocab-profile] 档案写入失败：", e && e.message);
      return false;
    }
  }

  /*
   * 批量写入状态（并发安全）
   * @param updates  { word: stateKey } 或 [{ word, state }]
   * 写入前重新读取，避免覆盖其他标签页的更新
   */
  function setMany(updates) {
    const map = load();               // 重读最新
    const now = Date.now();
    const entries = Array.isArray(updates)
      ? updates.map((u) => [u.word, u.state])
      : Object.keys(updates).map((w) => [w, updates[w]]);
    let changed = 0;
    entries.forEach(([word, state]) => {
      if (!word || !VALID.has(state)) return;
      const prev = map[word];
      map[word] = {
        s: state,
        t: now,
        n: (prev && prev.n ? prev.n : 0) + 1
      };
      changed++;
    });
    if (changed) save(map);
    return changed;
  }

  function get(word) {
    const map = load();
    const e = map[word];
    return e && VALID.has(e.s) ? e.s : "untested";
  }

  // 某状态下的所有词
  function wordsByState(state) {
    const map = load();
    return Object.keys(map).filter((w) => map[w].s === state).sort();
  }

  // 排除集合：记忆清晰的词（默认用户已掌握）
  function excludedWords() {
    const map = load();
    const set = new Set();
    Object.keys(map).forEach((w) => {
      if (map[w].s === "clear") set.add(w);
    });
    return set;
  }

  /*
   * 统计
   * @param totalWords 词库总词数（用于算"未测"）
   */
  function stats(totalWords) {
    const map = load();
    const count = { clear: 0, rough: 0, vague: 0, none: 0 };
    Object.keys(map).forEach((w) => {
      const s = map[w].s;
      if (s in count) count[s]++;
    });
    const tested = count.clear + count.rough + count.vague + count.none;
    const untested = Math.max(0, (totalWords || 0) - tested);
    return {
      total: totalWords || 0,
      tested,
      untested,
      clear: count.clear,
      rough: count.rough,
      vague: count.vague,
      none: count.none,
      excluded: count.clear          // 被排除出题池的数量
    };
  }

  // 清空档案
  function clearAll() {
    try { localStorage.removeItem(KEY); return true; }
    catch (e) { return false; }
  }

  // 把一条测试记录里的记忆标记合并进档案
  function mergeFromAnswers(answers) {
    const updates = {};
    (answers || []).forEach((a) => {
      const word = a.w || a.word;
      const state = a.m || a.memory;
      if (word && state && VALID.has(state)) updates[word] = state;
    });
    return setMany(updates);
  }

  function stateMeta(key) {
    return STATES.find((s) => s.key === key) || STATES[4];
  }

  return {
    KEY, STATES, VALID,
    load, save, get, setMany, wordsByState,
    excludedWords, stats, clearAll, mergeFromAnswers, stateMeta
  };
})();

// 挂到 window：别的脚本要能拿到
window.VocabProfile = VocabProfile;
