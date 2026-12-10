/* ============================================================================
 * app.js —— 界面逻辑
 * ==========================================================================*/
(function () {
  "use strict";

  const E = VocabEngine;
  const STORAGE_KEY = "vocabtest.records.v1";
  const PREFS_KEY = "vocabtest.prefs.v1";

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  /*
   * HTML 转义：所有进入 innerHTML / 属性 的动态字符串必须过这里。
   * 词库与 localStorage 均视为「非可信数据源」—— 当前数据干净不代表
   * 未来数据管线（build.js、人工修正、导入导出）不引入引号或标签。
   */
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));

  const els = {
    screens: {
      home: $("#screen-home"),
      quiz: $("#screen-quiz"),
      result: $("#screen-result"),
      history: $("#screen-history")
    },
    // 设置
    countChips: $$(".count-chip"),
    startChips: $$(".start-chip"),
    btnStart: $("#btn-start"),
    timeEstimate: $("#time-estimate"),
    // 答题
    progressBar: $("#progress-bar"),
    progressText: $("#progress-text"),
    timerText: $("#timer-text"),
    levelTag: $("#level-tag"),
    levelHint: $("#level-hint"),
    discrimTag: $("#discrim-tag"),
    reverseTag: $("#reverse-tag"),
    optAutoJump: $("#opt-autojump"),
    strategyPanel: $("#strategy-panel"),
    resStrategy: $("#res-strategy"),
    wordText: $("#word-text"),
    wordPos: $("#word-pos"),
    optionsBox: $("#options-box"),
    dontknowWrap: $("#dontknow-wrap"),
    btnDontknowChoice: $("#btn-dontknow-choice"),
    recallBox: $("#recall-box"),
    btnKnow: $("#btn-know"),
    btnDontKnow: $("#btn-dont-know"),
    feedback: $("#feedback"),
    feedbackText: $("#feedback-text"),
    btnNext: $("#btn-next"),
    btnNextText: $("#btn-next-text"),
    btnQuit: $("#btn-quit"),
    // 100 题精测：阶段标识与粗略等级提示
    phaseTag: $("#phase-tag"),
    phaseNotice: $("#phase-notice"),
    // 结果
    resVocab: $("#res-vocab"),
    resCi: $("#res-ci"),
    resLevel: $("#res-level"),
    resLevelName: $("#res-level-name"),
    resAccuracy: $("#res-accuracy"),
    resTime: $("#res-time"),
    resTotal: $("#res-total"),
    resBenchmark: $("#res-benchmark"),
    resChart: $("#res-chart"),
    resTable: $("#res-table"),
    resAdvice: $("#res-advice"),
    knownList: $("#known-list"),
    unknownList: $("#unknown-list"),
    knownCount: $("#known-count"),
    unknownCount: $("#unknown-count"),
    btnSave: $("#btn-save"),
    btnRestart: $("#btn-restart"),
    btnHome: $("#btn-home"),
    btnHistory: $("#btn-history"),
    btnHistory2: $("#btn-history2"),
    // 历史
    historyList: $("#history-list"),
    btnHistoryBack: $("#btn-history-back"),
    btnClearHistory: $("#btn-clear-history")
  };

  /* ---------- 状态 ---------- */
  let S = null;

  function newState(mode, total, startLevel, drillWords) {
    const seed = (Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0;
    return {
      mode,               // 'recall' | 'choice'
      total,
      drillWords: drillWords || null,   // 生词专项：只测这些词（null=正常测试）
      startLevel,         // 起始层级（1=最低）
      rng: E.mulberry32(seed),
      usedWords: new Set(),
      usedDefs: new Set(),
      // 记忆清晰的词：默认不再出题
      excludeSet: (window.VocabProfile && window.VocabProfile.excludedWords()) || new Set(),
      respectProfile: true,   // 出题时是否套用 excludeSet（当前恒为 true，暂无开关）
      items: [],          // {difficulty, level, known, c}
      answers: [],        // {level,difficulty,word,pos,def,known,isDiscrim,chosen}
      index: 0,
      current: null,
      answered: false,
      theta: 8,
      answeredCount: 0,
      reverseCount: 0,      // 已出反选题数
      autoJump: true,       // 答完自动跳下一题
      autoJumpTimer: null,  // 自动跳转计时器
      startTime: 0,
      questionStart: 0,
      elapsed: 0,
      // 答题过程中累积的记忆标记，finish() 时一次性写入档案。
      // 避免每答一题就「读整个档案 → parse → 改 1 条 → stringify → 写回」，
      // 档案累积到几千词后这是 100 题精测里最大的重复开销。
      pendingProfile: {}
    };
  }

  /* ---------- 屏幕 ---------- */
  function show(name) {
    Object.keys(els.screens).forEach((k) => {
      els.screens[k].classList.toggle("active", k === name);
    });
    /*
     * 离开答题页时取消待触发的自动跳题。
     * 否则「提前结束」之后计时器仍会调用 nextQuestion()，
     * 在隐藏的答题页渲染下一题、甚至重复调用 finish() 覆盖结果。
     */
    if (name !== "quiz" && S) {
      clearTimeout(S.autoJumpTimer);
      S.autoJumpTimer = null;
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ---------- 计时 ---------- */
  let tickTimer = null;
  function startTimer() {
    stopTimer();
    tickTimer = setInterval(() => {
      if (!S) return;
      S.elapsed = Date.now() - S.startTime;
      els.timerText.textContent = fmtTime(S.elapsed);
    }, 250);
  }
  function stopTimer() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }
  function fmtTime(ms) {
    const s = Math.floor(ms / 1000);
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  }
  function fmtDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + " 秒";
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + " 分 " + (r ? r + " 秒" : "");
  }

  /* ---------- 设置项 ---------- */
  // 双选模式已取消：固定四选一释义（含反选题与「都不会」出口）
  function currentMode() { return "choice"; }
  function currentCount() {
    const on = els.countChips.find((c) => c.classList.contains("on"));
    return on ? parseInt(on.dataset.count, 10) : 30;
  }
  function currentStart() {
    const on = els.startChips.find((c) => c.classList.contains("on"));
    return on ? parseInt(on.dataset.start, 10) : 1;
  }

  function updateEstimate() {
    const n = currentCount();
    const perQ = 9;   // 固定四选一：每题约 9 秒
    const lo = Math.round(n * perQ * 0.75 / 60 * 10) / 10;
    const hi = Math.round(n * perQ * 1.5 / 60 * 10) / 10;
    const start = currentStart();
    const startNote = start > 1 ? "，从 Level " + start + " 起步" : "";
    els.timeEstimate.textContent = n + " 题 · 约 " + lo + "–" + hi + " 分钟" + startNote;
  }

  /* ---------- 出题 ---------- */
  function nextQuestion() {
    S.index++;
    if (S.index > S.total) { finish(); return; }

    S.answeredCount = S.items.length;
    const pick = E.nextLevel(S);
    // 100 题精测：记录阶段（1=粗测 / 2=精修）与第一阶段得出的粗略等级
    S.phase = pick.phase || 0;
    if (pick.coarseN !== undefined) S.coarseN = pick.coarseN;
    if (pick.roughLevel !== undefined) S.roughLevel = pick.roughLevel;
    // 反选题比例：约 18%，仅四选一模式适用（认识/不认识模式无选项可反选）
    const canReverse = S.mode === "choice";
    const reverse = canReverse && S.items.length >= 3 && (S.items.length + S.reverseCount) % 6 === 0;
    // 生词专项：按词表顺序出题，不做自适应；词表用完则结束
    let fixed = null;
    if (S.drillWords && S.drillWords.length) {
      const remain = S.drillWords.filter(w => !S.usedWords.has(w));
      if (!remain.length) { finish(); return; }
      fixed = E.INDEX.byWord.get(remain[0]) || null;
      if (!fixed) { S.usedWords.add(remain[0]); S.index--; nextQuestion(); return; }
    }
    S.current = E.buildQuestion(pick.level, S.usedWords, S.usedDefs, S.rng, S.mode, false, reverse,
      S.respectProfile ? S.excludeSet : null, fixed);
    if (reverse) S.reverseCount++;
    S.answered = false;
    S.questionStart = Date.now();
    renderQuestion();
  }

  function renderQuestion() {
    const q = S.current;
    const info = E.levelInfo(q.level);
    els.progressBar.style.width = (S.index / S.total * 100) + "%";
    els.progressText.textContent = S.isDrill
      ? ("生词专项 " + S.index + " / " + S.total)
      : ("第 " + S.index + " / " + S.total + " 题");
    els.levelTag.textContent = "Level " + q.level;
    els.levelHint.textContent = info.label + " · 词位 " + info.range[0].toLocaleString("en-US") + "–" + info.range[1].toLocaleString("en-US");
    els.discrimTag.style.display = q.isDiscrim ? "inline-block" : "none";
    els.reverseTag.style.display = q.reverse ? "inline-block" : "none";

    // 两段式策略：阶段标识 + 进入精修段时公布粗略等级
    if (S.phase && S.coarseN) {
      const refineN = S.total - S.coarseN;
      els.phaseTag.style.display = "inline-block";
      if (S.phase === 1) {
        els.phaseTag.classList.remove("refine");
        els.phaseTag.textContent = "阶段一 · 铺开 " + S.index + "/" + S.coarseN;
      } else {
        els.phaseTag.classList.add("refine");
        els.phaseTag.textContent = "阶段二 · 精修 " + (S.index - S.coarseN) + "/" + refineN;
      }
      if (S.index === S.coarseN + 1 && S.roughLevel !== undefined) {
        const rl = S.roughLevel;
        els.phaseNotice.style.display = "block";
        els.phaseNotice.innerHTML = "前 " + S.coarseN + " 题铺开完成，你的<b>粗略等级约 L" + rl +
          "</b>（约 " + (rl * 1000).toLocaleString("en-US") + " 词）。<br>接下来 " + refineN +
          " 题集中在 L" + rl + " 及其上下各一层反复出题，用于把等级测准。";
      } else {
        els.phaseNotice.style.display = "none";
      }
    } else {
      els.phaseTag.style.display = "none";
      els.phaseNotice.style.display = "none";
    }

    if (q.reverse) {
      // 反选题：题干显示中文释义，选项是英文单词
      els.wordText.textContent = q.def;
      els.wordText.classList.add("reverse-word");
      els.wordPos.textContent = "选出对应的英文单词";
    } else {
      els.wordText.textContent = q.word;
      els.wordText.classList.remove("reverse-word");
      els.wordPos.textContent = q.pos;
    }
    els.feedback.classList.remove("show", "ok", "bad");
    els.feedbackText.textContent = "";
    els.btnNext.classList.remove("show");
    els.btnNext.disabled = true;
    els.btnNextText.textContent = (S.index >= S.total) ? "查看结果" : "下一题";

    if (S.mode === "recall") {
      els.optionsBox.classList.remove("show");
      els.dontknowWrap.classList.remove("show");
      els.recallBox.classList.add("show");
      els.btnKnow.disabled = false;
      els.btnDontKnow.disabled = false;
    } else {
      els.recallBox.classList.remove("show");
      els.optionsBox.classList.add("show");
      els.dontknowWrap.classList.add("show");
      // 重置「不会」按钮（每道新题都要恢复可点）
      els.btnDontknowChoice.disabled = false;
      els.btnDontknowChoice.classList.remove("used");
      els.optionsBox.innerHTML = "";
      q.options.forEach((opt, i) => {
        const b = document.createElement("button");
        b.className = "option";
        b.type = "button";
        b.innerHTML = '<span class="opt-key">' + "ABCD"[i] + '</span><span class="opt-text"></span>';
        b.querySelector(".opt-text").textContent = opt.text;
        b.addEventListener("click", () => chooseOption(i));
        els.optionsBox.appendChild(b);
      });
    }
  }

  /* ---------- 作答 ---------- */
  /*
   * 记录一次作答
   *
   * 第三个参数 c 是**这道题专用的猜测下界**：
   *   · 用户从 4 个释义里选了某个 → c = 0.25（即使不会也有 1/4 概率蒙对）
   *   · 用户点「都不会」           → c = 0   （不可能是蒙对的）
   *
   * 【重要说明】c 在似然里只作用于**答对**的题：
   *   答错时 log(1-p) = log(1-c) + log(1-σ)，c 固定就只是个常数，
   *   不改变 θ 的最优点。所以「都不会」的统计价值不在改权重，
   *   而在于**改变用户行为**：没有这个出口时，不会的题会被迫瞎猜，
   *   有 25% 概率蒙对并抬高估计；有了它，用户可以诚实弃权，
   *   蒙对率直接降为 0。弃权率越高，估计越贴近真实水平。
   */
  function record(known, chosenText, cOverride) {
    if (S.answered) return;
    S.answered = true;
    const q = S.current;
    const c = cOverride !== undefined
      ? cOverride
      : (S.mode === "recall" ? E.C_RECALL : E.C_CHOICE);
    S.items.push({ difficulty: q.difficulty, level: q.level, known: known ? 1 : 0, c: c });

    /*
     * 答错默认标「完全没印象」
     *
     * 依据：答错（含点「都不会」）是相当强的"不会"证据。
     * 之前要求用户逐词手动标注，实际没人愿意点 —— 结果档案永远是空的，
     * 「记忆清晰的词不再考」这个机制就白做了。
     * 现在答错自动落 none，答对不标（避免把"蒙对"误记为掌握），
     * 用户只需在结果页纠正少数标错的，成本降到最低。
     */
    /*
     * 自动标记（耗时只用于内部判定，**前端不显示**）
     *   答错 → 完全没印象
     *   答对 → 按本题耗时把「记得多牢」映射为 清晰 / 粗略 / 模糊：
     *      ≤3s（秒答）→ 清晰   ≤8s → 粗略   更久 → 模糊
     * 只有快答才落「清晰」，避免把「想了很久才想起」误记为牢记而被后续跳过。
     */
    const elapsed = S.questionStart ? Math.max(0, Date.now() - S.questionStart) : 0;
    const autoMemory = !known
      ? "none"
      : (elapsed <= 3000 ? "clear" : (elapsed <= 8000 ? "rough" : "vague"));
    S.answers.push({
      level: q.level, difficulty: q.difficulty, word: q.word, pos: q.pos, def: q.def,
      known: known, isDiscrim: q.isDiscrim, reverse: !!q.reverse,
      declined: !!q.__declined, memory: autoMemory, auto: true, ms: elapsed,
      chosen: chosenText || "—"
    });
    if (window.VocabProfile) {
      // 先累积到 S.pendingProfile，finish() 统一批量写入（见 newState 注释）
      Object.assign(S.pendingProfile, { [q.word]: autoMemory });
    }

    const est = E.estimate(S.items, S.mode, false);
    if (est) S.theta = est.theta;
  }

  /*
   * 用户点「都不会」：诚实弃权
   *
   * 这不是"选错"，而是明确表示"这 4 个释义我都不认识"。
   * 记为 known = 0、c = 0。
   *
   * 之所以要提供这个出口：四选一不给弃权选项时，不会的题只能瞎猜，
   * 25% 的概率会蒙对，在似然里被当作"答对了"抬高能力值。
   * 允许弃权后，蒙对率降为 0，估计显著更准。
   */
  function answerDontKnow() {
    if (S.answered) return;
    const q = S.current;
    q.__declined = true;
    record(false, "都不会", 0);

    // 高亮正确项，并把其余标灰
    const nodes = els.optionsBox.querySelectorAll(".option");
    nodes.forEach((n, idx) => {
      n.disabled = true;
      if (q.options[idx].correct) n.classList.add("correct");
      else n.classList.add("dim");
    });
    els.btnDontknowChoice.disabled = true;
    els.btnDontknowChoice.classList.add("used");

    showFeedback(false, q.reverse
      ? "正确答案是：" + q.word + "（" + q.def + "）"
      : "正确释义是：" + q.def);
    lockUI();
    scheduleAutoJump();
  }

  function chooseOption(i) {
    if (S.answered) return;
    const q = S.current;
    const opt = q.options[i];
    const correct = !!opt.correct;
    record(correct, opt.text);

    const nodes = els.optionsBox.querySelectorAll(".option");
    nodes.forEach((n, idx) => {
      n.disabled = true;
      if (q.options[idx].correct) n.classList.add("correct");
      else if (idx === i) n.classList.add("wrong");
      else n.classList.add("dim");
    });

    showFeedback(correct, q.reverse
      ? (correct ? "回答正确 —— " + q.word : "正确答案是：" + q.word + "（" + q.def + "）")
      : (correct ? "回答正确 —— " + q.def : "正确释义是：" + q.def));
    lockUI();
    scheduleAutoJump();
  }

  function answerRecall(know) {
    if (S.answered) return;
    const q = S.current;
    record(know, know ? "认识" : "不认识");
    els.btnKnow.disabled = true;
    els.btnDontKnow.disabled = true;
    showFeedback(null, (know ? "你选择了「认识」。" : "你选择了「不认识」。") + "正确释义：" + q.def);
    lockUI();
    scheduleAutoJump();
  }

  function showFeedback(kind, text) {
    els.feedbackText.textContent = text;
    els.feedback.classList.add("show");
    if (kind === true) els.feedback.classList.add("ok");
    else if (kind === false) els.feedback.classList.add("bad");
    els.btnNext.classList.add("show");
    els.btnNext.disabled = false;
    els.btnNext.focus();
  }

  function lockUI() {
    els.btnKnow.disabled = true;
    els.btnDontKnow.disabled = true;
  }

  /*
   * 答完自动跳下一题（默认开启）
   * · 四选一：作答后 1.1 秒自动跳转（给用户看反馈的时间）
   * · 认识/不认识：作答后 0.7 秒自动跳转
   * · 用户手动点「下一题」则立即取消计时
   */
  function scheduleAutoJump() {
    if (!S || !S.autoJump) return;
    clearTimeout(S.autoJumpTimer);
    const delay = S.mode === "choice" ? 1100 : 700;
    S.autoJumpTimer = setTimeout(() => {
      if (S && S.answered) nextQuestion();
    }, delay);
  }

  /* ---------- 结果 ---------- */
  function finish() {
    stopTimer();
    // 取消待触发的自动跳题（见 show() 的说明）：提前结束时不得再推进题号
    if (S) { clearTimeout(S.autoJumpTimer); S.autoJumpTimer = null; }
    S.elapsed = Date.now() - S.startTime;
    const est = E.estimate(S.items, S.mode, true);
    if (!est) { show("home"); return; }

    const correct = S.items.filter((i) => i.known === 1).length;
    const accuracy = S.items.length ? Math.round(correct / S.items.length * 100) : 0;
    const discrim = S.answers.filter((a) => a.isDiscrim).length;
    // 生词专项：改写结果页顶部文案（词汇量估计对几道题的专项没有意义）
    const eyebrow = $("#res-eyebrow");
    if (eyebrow) eyebrow.textContent = S.isDrill ? "生词专项 · 本次掌握情况" : "你的估算词汇量";

    els.resVocab.textContent = est.vocab.toLocaleString("en-US");
    els.resCi.textContent = "95% 置信区间 " + est.ciLow.toLocaleString("en-US") + " – " + est.ciHigh.toLocaleString("en-US") + " 词" +
      (est.vocab <= 500 ? "（低于本测试的有效下限，实际词汇量可能更低）" : "");
    const lv = Math.max(1, Math.min(20, Math.round(est.theta)));
    els.resLevel.textContent = "Level " + lv;
    els.resLevelName.textContent = (window.LEVEL_LABELS || {})[lv] || "";
    els.resAccuracy.textContent = accuracy + "%";
    els.resTime.textContent = fmtDuration(S.elapsed);
    els.resTotal.textContent = S.items.length + " 题 · 平均每题 " +
      (S.items.length ? (S.elapsed / S.items.length / 1000).toFixed(1) : "0") + " 秒" +
      (discrim ? " · 含 " + discrim + " 道辨析题" : "");

    renderBenchmark(est);
    renderChart(S.items);
    renderStrategy(est);
    renderTable();
    renderAdvice(est, accuracy);
    renderWordLists();

    // 本次测试积累的记忆标记一次性并入长期档案
    if (window.VocabProfile && Object.keys(S.pendingProfile).length) {
      window.VocabProfile.setMany(S.pendingProfile);
      S.pendingProfile = {};
    }

    show("result");
  }

  function renderBenchmark(est) {
    const marks = window.BENCHMARKS;
    const maxScale = 20000;
    let cur = marks[0];
    for (const m of marks) if (est.vocab >= m.min) cur = m;

    els.resBenchmark.innerHTML = "";
    const track = document.createElement("div");
    track.className = "bench-track";
    const axis = document.createElement("div");
    axis.className = "bench-axis";
    marks.forEach((m) => {
      const tick = document.createElement("div");
      tick.className = "bench-tick" + (m === cur ? " current" : "");
      tick.style.left = Math.min(99, (m.min / maxScale) * 100) + "%";
      tick.innerHTML = '<span class="tick-dot"></span><span class="tick-label">' + m.label + "</span>";
      axis.appendChild(tick);
    });
    const marker = document.createElement("div");
    marker.className = "bench-marker";
    marker.style.left = Math.min(99.2, (est.vocab / maxScale) * 100) + "%";
    marker.innerHTML = '<span class="marker-pin"></span><span class="marker-val">' +
      est.vocab.toLocaleString("en-US") + "</span>";
    track.appendChild(axis);
    track.appendChild(marker);
    els.resBenchmark.appendChild(track);

    const note = document.createElement("div");
    note.className = "bench-note";
    note.innerHTML = "你的估算值落在 <b>" + cur.label + "</b> 区间（" + cur.note + "）。" +
      (est.ceiling
        ? (est.capped
          ? "已达词库上限（20,000 词），不对更高区间做任何推断。"
          : "置信区间上界已达词库上限（20,000 词），不对更高区间做任何推断。")
        : "");
    els.resBenchmark.appendChild(note);
  }

  /*
   * 词频 — 掌握率曲线
   *
   * x 轴 = 词频（每 1,000 词一档：1k / 2k / … / 20k）
   * y 轴 = 该频段的会认百分率
   *
   * 这条曲线是词汇量测试最有信息量的输出：
   *   · 曲线在某个频段开始明显下坠 = 你的真实词汇边界
   *   · 曲线形状平缓 vs 陡峭，反映掌握的是"广度"还是"深度"
   *   · 高频段若已达 100%，说明基础扎实；高频段若不足 70%，则低层题
   *     也在靠排除法蒙，前面的估计需要打折
   */
  function renderChart(items) {
    const byLevel = {};
    items.forEach((it) => {
      if (!byLevel[it.level]) byLevel[it.level] = { c: 0, n: 0 };
      byLevel[it.level].n++;
      if (it.known) byLevel[it.level].c++;
    });
    const levels = Object.keys(byLevel).map(Number).sort((a, b) => a - b);

    // 构造数据点：x = 该层词频上限（k），y = 会认率
    const pts = levels.map((lv) => {
      const d = byLevel[lv];
      return {
        lv: lv,
        x: lv,                                  // x 轴用「千词」刻度：Level 5 → 5k
        y: Math.round(d.c / d.n * 100),
        c: d.c, n: d.n
      };
    });

    els.resChart.innerHTML = "";

    if (pts.length < 2) {
      els.resChart.innerHTML = '<p class="empty">题目太少，无法绘制曲线</p>';
      return;
    }

    // ---- SVG 尺寸（viewBox 便于响应式缩放）----
    const W = 700, H = 300;
    const padL = 46, padR = 18, padT = 18, padB = 44;
    const iw = W - padL - padR, ih = H - padT - padB;
    const maxX = 20;                            // x 轴上限 20k
    const sx = (x) => padL + (x / maxX) * iw;
    const sy = (y) => padT + ih - (y / 100) * ih;

    const svg = [];
    svg.push('<svg viewBox="0 0 ' + W + ' ' + H + '" class="freqchart" preserveAspectRatio="xMidYMid meet" role="img" aria-label="词频与掌握率曲线">');

    // 网格 + y 轴刻度
    [0, 25, 50, 75, 100].forEach((g) => {
      svg.push('<line class="fc-grid" x1="' + padL + '" y1="' + sy(g) + '" x2="' + (W - padR) + '" y2="' + sy(g) + '"/>');
      svg.push('<text class="fc-axis" x="' + (padL - 9) + '" y="' + (sy(g) + 4) + '" text-anchor="end">' + g + '%</text>');
    });

    // x 轴刻度
    [1, 4, 8, 12, 16, 20].forEach((k) => {
      svg.push('<line class="fc-tick" x1="' + sx(k) + '" y1="' + (padT + ih) + '" x2="' + sx(k) + '" y2="' + (padT + ih + 4) + '"/>');
      svg.push('<text class="fc-axis" x="' + sx(k) + '" y="' + (padT + ih + 20) + '" text-anchor="middle">' + k + 'k</text>');
    });
    svg.push('<text class="fc-title" x="' + (padL + iw / 2) + '" y="' + (H - 6) + '" text-anchor="middle">词频（每千词一档）</text>');
    svg.push('<text class="fc-title" x="12" y="' + (padT + ih / 2) + '" text-anchor="middle" transform="rotate(-90 12 ' + (padT + ih / 2) + ')">会认百分率</text>');

    // 50% 参考线（掌握与未掌握的边界）
    svg.push('<line class="fc-ref" x1="' + padL + '" y1="' + sy(50) + '" x2="' + (W - padR) + '" y2="' + sy(50) + '"/>');
    svg.push('<text class="fc-reflabel" x="' + (W - padR - 4) + '" y="' + (sy(50) - 6) + '" text-anchor="end">50% 掌握线</text>');

    // 面积 + 折线
    const pathD = pts.map((p, k) => (k === 0 ? "M" : "L") + sx(p.x).toFixed(1) + " " + sy(p.y).toFixed(1)).join(" ");
    const areaD = pathD + " L" + sx(pts[pts.length - 1].x).toFixed(1) + " " + (padT + ih) +
      " L" + sx(pts[0].x).toFixed(1) + " " + (padT + ih) + " Z";
    svg.push('<path class="fc-area" d="' + areaD + '"/>');
    svg.push('<path class="fc-line" d="' + pathD + '"/>');

    // 数据点
    pts.forEach((p) => {
      const cls = p.y >= 80 ? "good" : p.y >= 45 ? "mid" : "poor";
      svg.push('<circle class="fc-dot ' + cls + '" cx="' + sx(p.x).toFixed(1) + '" cy="' + sy(p.y).toFixed(1) + '" r="4.5">' +
        '<title>L' + p.lv + "（" + ((p.lv - 1) * 1000 + 1) + "–" + (p.lv * 1000) + " 词位）：会认 " + p.y + "%（" + p.c + "/" + p.n + "）</title></circle>");
    });

    svg.push("</svg>");

    // 图例 + 说明
    const wrap = document.createElement("div");
    wrap.innerHTML = svg.join("");
    els.resChart.appendChild(wrap);

    // 解读
    /*
     * 边界推导要谨慎：只有当「会认率确实随词频单调下降」时，
     * 才能说「从某个层级起跌破 50%」。
     * 若数据是锯齿状（题目少、或作答随机），如实说明趋势不稳定，
     * 否则会得出「在 L20 保持 50% 以上、从 L1 起跌破 50%」这类荒谬结论。
     */
    const note = document.createElement("div");
    note.className = "chart-note";

    const strong = pts.filter((p) => p.y >= 50);
    const weak = pts.filter((p) => p.y < 50);

    // 计算「下降趋势」的可靠度：统计相邻点里下降的比例
    let downSteps = 0, totalSteps = 0;
    for (let i = 1; i < pts.length; i++) {
      totalSteps++;
      if (pts[i].y < pts[i - 1].y) downSteps++;
    }
    const trendRatio = totalSteps ? downSteps / totalSteps : 0;

    let txt;
    if (!strong.length) {
      txt = "所有频段的会认率都低于 50%，说明你的词汇量低于本次测试的最低档位（L1，约 1,000 词）。";
    } else if (!weak.length) {
      txt = "所有已测频段的会认率都在 50% 以上，已覆盖到词库上限（20,000 词）。";
    } else if (trendRatio >= 0.6) {
      // 趋势明确：能给出边界
      const lastStrong = strong[strong.length - 1];
      const firstWeakAfter = pts.find((p) => p.lv > lastStrong.lv && p.y < 50);
      if (firstWeakAfter) {
        txt = "掌握率在 <b>L" + lastStrong.lv + "</b>（约 " + (lastStrong.lv * 1000) +
          " 词）以内维持在 50% 以上，到 <b>L" + firstWeakAfter.lv + "</b>（约 " +
          (firstWeakAfter.lv * 1000) + " 词）跌破 50%——<b>这就是你当前的词汇边界</b>。";
      } else {
        txt = "掌握率在 <b>L" + lastStrong.lv + "</b>（约 " + (lastStrong.lv * 1000) +
          " 词）以内维持在 50% 以上。";
      }
    } else {
      // 趋势不稳定：不下边界结论
      const peak = pts.reduce((a, b) => (b.y > a.y ? b : a), pts[0]);
      txt = "本次曲线的<b>波动较大</b>（相邻层级有升有降），说明每个层级只测了很少的题，" +
        "单题的对错会明显影响该点。最高掌握率出现在 <b>L" + peak.lv + "</b>（" + peak.y + "%）。" +
        "若想要更平滑、更可靠的曲线，建议选 <b>50 题</b> 重测一次。";
    }
    note.innerHTML = txt;
    els.resChart.appendChild(note);
  }

  /*
   * 答题策略诊断 + 20k 上限提示
   *
   * 四选一存在排除法通道：认识 3 个选项即可 100% 答对，认识 2 个有 50%。
   * 这种习惯会让超纲题也蒙对，抬高词汇量估计。
   * 这里从已有作答数据里检测该倾向，并如实告知用户。
   */
  function renderStrategy(est) {
    const diag = E.diagnoseStrategy(S.items, est.theta, S.mode);
    const parts = [];

    /*
     * 弃权率先算出来，因为它决定了「排除法提示」是否该显示。
     * 逻辑：用户如果已经大量点「都不会」，说明在诚实作答，
     * 此时超纲题答对更可能是"碰巧认识"，而不是靠排除法蒙的 —— 不该再警告排除法。
     * 反之，从不弃权且超纲题命中率异常高，才是排除法的典型信号。
     */
    const declinedCount = S.mode === "choice" ? S.answers.filter((a) => a.declined).length : 0;
    const declineRate = S.items.length ? declinedCount / S.items.length : 0;
    const honestDecliner = declineRate >= 0.25;

    if (diag.level !== "none" && !honestDecliner) {
      parts.push('<div class="strategy-item ' + diag.level + '">' +
        '<b>' + (diag.level === "clear" ? "检出明显排除法倾向" : "疑似轻度排除法") + "</b>" +
        "<p>" + diag.detail + "</p></div>");
    }

    // 20,000 词上限提示（不做 2w 以上的推断）
    if (est.ceiling) {
      parts.push('<div class="strategy-item cap">' +
        "<b>" + (est.capped ? "已达测量上限" : "置信区间已达测量上限") + "</b>" +
        "<p>本次表现已触及词库覆盖范围的上界（20,000 词）。测试设计上界即为 Level 20，" +
        (est.capped
          ? "因此结果只报出「≥ 20,000 词」"
          : "因此置信区间上界报出「20,000 词」") +
        "，不对更高区间做任何推断。</p></div>");
    }

    // 反选题统计
    if (S.reverseCount) {
      const rev = S.answers.filter((a) => a.reverse);
      const revRight = rev.filter((a) => a.known).length;
      parts.push('<div class="strategy-item info">' +
        "<b>本次含 " + S.reverseCount + " 道反选题（中文选英文）</b>" +
        "<p>反选题要求你主动想起英文词，比正向选释义更难，" +
        "答对 " + revRight + "/" + rev.length + " 道。这类题考察的是产出能力，" +
        "更能反映真实阅读中的词形回忆水平。</p></div>");
    }

    /*
     * 弃权率 —— 这是「都不会」选项带来的可信度指标
     *
     * 原理：不弃权时，不会的题只能瞎猜，约 1/4 会蒙对并被当作"答对了"。
     * 弃权越多，虚假答对越少，估计越贴近真实水平。
     * 实测（test/dontknow.js）：弃权率从 0% 到 90%，MAE 降低 8–20%。
     */
    if (S.mode === "choice" && S.items.length) {
      const declined = declinedCount;
      const rate = declineRate;
      if (declined > 0) {
        parts.push('<div class="strategy-item good">' +
          "<b>弃权率 " + Math.round(rate * 100) + "%（" + declined + "/" + S.items.length + " 题）</b>" +
          "<p>你对不会的题选择了「都不会」而不是硬猜，这消除了蒙对带来的虚高。" +
          (rate >= 0.3
            ? "弃权比例较高，本次估计可信度<b>较好</b>。"
            : "若遇到不会的题都点「都不会」，估计会更准。") +
          "</p></div>");
      } else {
        parts.push('<div class="strategy-item mild">' +
          "<b>本次没有使用「都不会」</b>" +
          "<p>所有题都选了某个释义。如果其中有硬猜的部分，约 1/4 会蒙对并抬高估计值。" +
          "下次遇到确实不会的题，直接点「都不会」能让结果更准——" +
          "实测弃权率越高，估计误差可降低 8–20%。</p></div>");
      }
    }

    if (!parts.length) {
      els.strategyPanel.style.display = "none";
      return;
    }
    els.strategyPanel.style.display = "";
    els.resStrategy.innerHTML = parts.join("");
  }

  function renderTable() {
    const byLevel = {};
    S.answers.forEach((a) => {
      if (!byLevel[a.level]) byLevel[a.level] = { n: 0, c: 0, words: [] };
      byLevel[a.level].n++;
      if (a.known) byLevel[a.level].c++;
      byLevel[a.level].words.push(a);
    });
    const levels = Object.keys(byLevel).map(Number).sort((a, b) => a - b);
    els.resTable.innerHTML =
      "<table><thead><tr><th>层级</th><th>词位范围</th><th>答对</th><th>正确率</th><th>出现单词</th></tr></thead><tbody>" +
      levels.map((lv) => {
        const d = byLevel[lv];
        const pct = Math.round(d.c / d.n * 100);
        const cls = pct >= 80 ? "good" : pct >= 40 ? "mid" : "poor";
        return "<tr><td><b>L" + lv + "</b></td>" +
          "<td>" + ((lv - 1) * 1000 + 1).toLocaleString("en-US") + "–" + (lv * 1000).toLocaleString("en-US") + "</td>" +
          "<td>" + d.c + "/" + d.n + "</td>" +
          "<td><span class='tag " + cls + "'>" + pct + "%</span></td>" +
          "<td class='wordlist'>" + d.words.map((w) =>
            "<span class='wtag " + (w.known ? "ok" : "bad") +
            (w.isDiscrim ? " disc" : "") + (w.declined ? " declined" : "") +
            "' title='" + esc(w.def + (w.declined ? "（标记为都不会）" : "")) + "'>" + esc(w.word) + "</span>"
          ).join("") + "</td></tr>";
      }).join("") +
      "</tbody></table>";
  }

  function renderAdvice(est, accuracy) {
    const th = Math.round(est.theta);
    const wrong = S.answers.filter((a) => !a.known);
    let text;
    if (th <= 4) {
      text = "你目前的词汇底子偏薄，核心任务是把 L1–L4 的高频词彻底吃透。先别碰生僻词，把 <b>appear / achieve / consider / community</b> 这类词的拼写、词性和常见搭配一次性记住，收益远高于背单词书后面的部分。";
    } else if (th <= 7) {
      text = "基础已经成型，接下来是<b>学术书面语</b>的地盘。建议每次精读一段英文长文，把不懂的词按「动词 + 名词 / 形容词 + 名词」的搭配整块记下来，而不是孤立地背释义。";
    } else if (th <= 11) {
      text = "你已能读懂一般性的学术和新闻材料，属于多数四级、六级考生的水平。提升的关键不再是单词量，而是<b>词义精度</b>——注意 ambiguous、implicit、explicit 这类近义词的边界差异，它们的区分往往直接决定阅读理解的对错。";
    } else if (th <= 15) {
      text = "你处在<b>专业与高阶阅读</b>的区间。这时候词汇量的边际收益开始下降，更值得投入的是语域意识：同一个词在学术、法律、新闻中的译法往往不同。开始挑战原版书籍或期刊吧。";
    } else {
      text = "你的词汇量已进入<b>母语级储备</b>范围，普通的词汇量测试对你已无区分度。此时更值得做的是语感训练——修辞、双关、词源联想，这类在真实阅读中才会产生复利的能力。";
    }

    let extra = "";
    if (wrong.length) {
      const maxLv = Math.max.apply(null, wrong.map((w) => w.level));
      extra = "<br><br><b>本次答错 " + wrong.length + " 个词</b>，已在上表标记。" +
        "其中优先复习 L" + maxLv + " 区间的词——那正是你目前的真实边界所在。";
    }
    if (accuracy === 100 && S.items.length >= 20) {
      extra = "<br><br>本次全对，说明词库对你的能力已接近饱和，估算值应视为<b>下界</b>。";
    }
    els.resAdvice.innerHTML = text + extra;
  }

  /* ---------- 词表：会的 / 不会的 ---------- */
  function renderWordLists() {
    const known = S.answers.filter((a) => a.known);
    const unknown = S.answers.filter((a) => !a.known);
    els.knownCount.textContent = known.length;
    els.unknownCount.textContent = unknown.length;
    els.knownList.innerHTML = "";
    els.unknownList.innerHTML = "";
    known.forEach((a) => els.knownList.appendChild(wordChip(a)));
    unknown.forEach((a) => els.unknownList.appendChild(wordChip(a)));
    if (!known.length) els.knownList.innerHTML = '<p class="empty">本次没有答对的词</p>';
    if (!unknown.length) els.unknownList.innerHTML = '<p class="empty">本次全部答对 🎉</p>';
  }

  // 单词卡片：可标记记忆状态（四档）
  // 答错的词在 record() 阶段已经默认标为「完全没印象」，
  // 这里按 a.memory 预选对应按钮，让用户一眼看到自动标注的结果。
  function wordChip(a) {
    const wrap = document.createElement("div");
    wrap.className = "wordcard" + (a.isDiscrim ? " disc" : "");
    const states = window.MEMORY_STATES || [];
    wrap.innerHTML =
      '<div class="wc-top"><span class="wc-word">' + esc(a.word) + '</span>' +
      '<span class="wc-pos">' + esc(a.pos) + '</span>' +
      '<span class="wc-lv">L' + esc(a.level) + '</span>' +
      (a.isDiscrim ? '<span class="wc-disc" title="形近/近义辨析题">辨</span>' : "") +
      (a.auto ? '<span class="wc-auto" title="按作答情况自动标注，可点其他状态修改">自动</span>' : "") +
      '</div>' +
      '<div class="wc-def">' + esc(a.def) + '</div>' +
      '<div class="wc-states">' +
      states.map((s) => '<button type="button" class="mstate" data-key="' + esc(s.key) + '" title="' + esc(s.hint) + '">' + esc(s.label) + "</button>").join("") +
      '</div>';

    // 预选：把已有状态（含自动标注的 none）点亮
    if (a.memory) {
      wrap.dataset.state = a.memory;
      const pre = wrap.querySelector('.mstate[data-key="' + a.memory + '"]');
      if (pre) pre.classList.add("on");
    }

    wrap.querySelectorAll(".mstate").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.key;
        const already = wrap.dataset.state === key;
        wrap.querySelectorAll(".mstate").forEach((b) => b.classList.remove("on"));
        if (already) {
          wrap.dataset.state = "";
          a.memory = "";
          // 取消标记 → 回到「未测」，让这个词重新进入出题池
          if (window.VocabProfile) window.VocabProfile.setMany({ [a.word]: "untested" });
        } else {
          btn.classList.add("on");
          wrap.dataset.state = key;
          a.memory = key;
          // 立即写入长期档案：这样即使不点「保存记录」，
          // 标记也能生效，下次测试不会再考这些「记忆清晰」的词
          if (window.VocabProfile) window.VocabProfile.setMany({ [a.word]: key });
        }
        updateSaveHint();
      });
    });
    return wrap;
  }

  function updateSaveHint() {
    const marked = S.answers.filter((a) => a.memory).length;
    els.btnSave.textContent = marked
      ? "保存记录（已标记 " + marked + " 个词）"
      : "保存记录";
  }

  /* ---------- 持久化 ---------- */
  function loadRecords() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }
  function saveRecords(list) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return true;
    } catch (e) { return false; }
  }

  /*
   * 并发安全的记录保存
   *
   * 多个标签页/多个测试同时保存时，朴素的「读 → unshift → 写」会互相覆盖：
   * A 页读到 [a]，B 页也读到 [a]，A 写入 [a,newA]，B 写入 [newB,a] —— newA 丢了。
   *
   * 解法：写入前**重新读取**最新数据，按 id 合并去重，再写回。
   * 这样即使多个标签页交错写入，也不会丢记录。
   */
  function mergeAndSaveRecords(rec) {
    const current = loadRecords();               // 重新读，拿最新
    const byId = new Map();
    current.forEach((r) => byId.set(r.id, r));
    byId.set(rec.id, rec);                       // 同 id 覆盖（新测试在前）
    const merged = Array.from(byId.values())
      .sort((a, b) => String(b.id).localeCompare(String(a.id)))  // 新的在前
      .slice(0, 60);                             // 最多保留 60 条
    return saveRecords(merged);
  }
  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function savePrefs(p) {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (e) { /* ignore */ }
  }

  function saveCurrentRecord() {
    const est = E.estimate(S.items, S.mode, true);
    const rec = {
      // id 用字符串：Date.now()*1000 会超出安全整数范围导致精度丢失、id 碰撞
      id: Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6).toString(36),
      date: new Date().toISOString(),
      mode: S.mode,
      total: S.items.length,
      startLevel: S.startLevel,
      elapsed: S.elapsed,
      vocab: est.vocab,
      ciLow: est.ciLow,
      ciHigh: est.ciHigh,
      level: Math.max(1, Math.min(20, Math.round(est.theta))),
      answers: S.answers.map((a) => ({
        w: a.word, p: a.pos, d: a.def, lv: a.level, ok: a.known,
        disc: a.isDiscrim, rev: !!a.reverse, m: a.memory || ""
      }))
    };
    // 并发安全：合并写入而非覆盖
    const ok = mergeAndSaveRecords(rec);
    // 把本次的记忆标记并入长期词汇档案（跨测试累积）
    if (window.VocabProfile) {
      const merged = window.VocabProfile.mergeFromAnswers(rec.answers);
      if (merged) console.log("[profile] 写入 " + merged + " 个词的状态");
    }
    if (ok) {
      els.btnSave.textContent = "已保存 ✓";
      els.btnSave.disabled = true;
      setTimeout(() => { els.btnSave.disabled = false; updateSaveHint(); }, 1600);
    } else {
      els.btnSave.textContent = "保存失败（存储空间不足）";
    }
  }

  function renderHistory() {
    const list = loadRecords();
    els.historyList.innerHTML = "";
    if (!list.length) {
      els.historyList.innerHTML = '<p class="empty">还没有保存过测试记录。<br>完成一次测试后，在结果页点击「保存记录」即可留存。</p>';
      return;
    }
    list.forEach((rec) => {
      const card = document.createElement("div");
      card.className = "hcard";
      const d = new Date(rec.date);
      const dateStr = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" +
        String(d.getDate()).padStart(2, "0") + " " + String(d.getHours()).padStart(2, "0") + ":" +
        String(d.getMinutes()).padStart(2, "0");
      const known = rec.answers.filter((a) => a.ok);
      const unknown = rec.answers.filter((a) => !a.ok);
      const memCount = rec.answers.filter((a) => a.m).length;

      card.innerHTML =
        '<div class="hc-head">' +
        '<div class="hc-vocab">' + esc((rec.vocab || 0).toLocaleString("en-US")) + '<em>词</em></div>' +
        '<div class="hc-meta">' +
        '<div><b>' + esc(dateStr) + '</b></div>' +
        '<div>' + (rec.mode === "choice" ? "四选一释义" : "认识/不认识") + " · " + esc(rec.total) + " 题 · " +
        esc(fmtDuration(rec.elapsed || 0)) + " · Level " + esc(rec.level) + '</div>' +
        '<div>会 ' + known.length + " 词 / 不会 " + unknown.length + " 词" +
        (memCount ? " · 已标记 " + memCount + " 词" : "") + "</div>" +
        "</div></div>" +
        '<div class="hc-lists"></div>' +
        '<div class="hc-actions">' +
        '<button type="button" class="btn-mini" data-act="toggle">展开词表</button>' +
        '<button type="button" class="btn-mini danger" data-act="del">删除</button>' +
        "</div>";

      const lists = card.querySelector(".hc-lists");
      const mk = (title, arr) => {
        const box = document.createElement("div");
        box.className = "hc-list";
        box.innerHTML = "<h4>" + title + "（" + arr.length + "）</h4>";
        if (!arr.length) { box.innerHTML += '<p class="empty">—</p>'; return box; }
        const ul = document.createElement("div");
        ul.className = "hc-words";
        arr.forEach((a) => {
          const s = document.createElement("span");
          s.className = "hc-word" + (a.ok ? " ok" : " bad") + (a.m ? " m-" + a.m : "");
          s.textContent = a.w;
          s.title = a.d + (a.m ? " · 记忆状态：" + memLabel(a.m) : "");
          ul.appendChild(s);
        });
        box.appendChild(ul);
        return box;
      };
      lists.appendChild(mk("会的词", known));
      lists.appendChild(mk("不会的词", unknown));

      card.querySelector('[data-act="toggle"]').addEventListener("click", (e) => {
        lists.classList.toggle("show");
        e.target.textContent = lists.classList.contains("show") ? "收起词表" : "展开词表";
      });
      card.querySelector('[data-act="del"]').addEventListener("click", () => {
        const l = loadRecords().filter((r) => r.id !== rec.id);
        saveRecords(l);
        renderHistory();
      });
      els.historyList.appendChild(card);
    });
  }

  function memLabel(key) {
    const s = (window.MEMORY_STATES || []).find((x) => x.key === key);
    return s ? s.label : key;
  }

  // 档案卡刷新（词汇标记可能变了）
  function refreshProfileCard() {
    if (window.VocabProfileUI) window.VocabProfileUI.renderCard();
  }

  /* ---------- 事件 ---------- */
  els.countChips.forEach((chip) => chip.addEventListener("click", () => {
    els.countChips.forEach((c) => c.classList.remove("on"));
    chip.classList.add("on");
    updateEstimate();
  }));
  els.startChips.forEach((chip) => chip.addEventListener("click", () => {
    els.startChips.forEach((c) => c.classList.remove("on"));
    chip.classList.add("on");
    updateEstimate();
  }));

  /* 生词专项：直接进入测试，题数=词数，不套用偏好设置的题数 */
  function startDrill(words, skipped) {
    const autoJump = els.optAutoJump ? els.optAutoJump.checked : true;
    S = newState("choice", words.length, 1, words.slice());
    S.autoJump = autoJump;
    S.isDrill = true;
    S.skippedWords = skipped || 0;
    S.startTime = Date.now();
    startTimer();
    show("quiz");
    nextQuestion();
    if (S.skippedWords && els.progressText) {
      els.progressText.textContent += "（" + S.skippedWords + " 个词不在词库，已跳过）";
    }
  }

  els.btnStart.addEventListener("click", () => {
    const mode = currentMode(), total = currentCount(), start = currentStart();
    const autoJump = els.optAutoJump ? els.optAutoJump.checked : true;
    savePrefs({ mode, total, start, autoJump });
    S = newState(mode, total, start);
    S.autoJump = autoJump;
    S.startTime = Date.now();
    startTimer();
    show("quiz");
    nextQuestion();
  });

  els.btnKnow.addEventListener("click", () => answerRecall(true));
  els.btnDontKnow.addEventListener("click", () => answerRecall(false));
  els.btnDontknowChoice.addEventListener("click", () => answerDontKnow());
  els.btnNext.addEventListener("click", () => {
    if (S && S.autoJumpTimer) { clearTimeout(S.autoJumpTimer); S.autoJumpTimer = null; }
    nextQuestion();
  });
  els.btnQuit.addEventListener("click", () => { if (S && S.items.length) finish(); });
  els.btnRestart.addEventListener("click", () => { show("home"); updateEstimate(); refreshProfileCard(); });
  els.btnHome.addEventListener("click", () => { show("home"); updateEstimate(); refreshProfileCard(); });
  els.btnSave.addEventListener("click", () => { if (S) saveCurrentRecord(); });
  els.btnHistory.addEventListener("click", () => { renderHistory(); show("history"); });
  els.btnHistory2.addEventListener("click", () => { renderHistory(); show("history"); });
  els.btnHistoryBack.addEventListener("click", () => show("home"));
  els.btnClearHistory.addEventListener("click", () => {
    if (confirm("确定清空所有历史记录？此操作不可撤销。")) {
      saveRecords([]);
      renderHistory();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!els.screens.quiz.classList.contains("active")) return;
    if (S.mode === "choice" && !S.answered) {
      // E / 0 / 5 → 都不会（诚实弃权，不占选项位）
      if (e.key.toLowerCase() === "e" || e.key === "0") {
        answerDontKnow(); e.preventDefault(); return;
      }
      const i = "abcd".indexOf(e.key.toLowerCase());
      if (i >= 0 && S.current.options[i]) { chooseOption(i); e.preventDefault(); return; }
    }
    if (S.mode === "recall" && !S.answered) {
      if (e.key === "1" || e.key.toLowerCase() === "y") { answerRecall(true); e.preventDefault(); return; }
      if (e.key === "2" || e.key.toLowerCase() === "n") { answerRecall(false); e.preventDefault(); return; }
    }
    if (S.answered && (e.key === "Enter" || e.key === " ")) {
      // 与点击「下一题」按钮保持一致：手动推进时先取消待触发的自动跳题
      clearTimeout(S.autoJumpTimer);
      S.autoJumpTimer = null;
      nextQuestion();
      e.preventDefault();
    }
  });

  /* ---------- 初始化 ---------- */
  (function init() {
    // 题库词条数从实际词库读取，不在 HTML 里写死（词库 build 后会变）
    try {
      const totalEl = $("#stat-total");
      if (totalEl && E && E.INDEX && E.INDEX.byWord) {
        totalEl.textContent = E.INDEX.byWord.size.toLocaleString("en-US");
      }
    } catch (e) {}
    // 生词专项：?drill=word1,word2 —— 自动开始，只测这些词
    try {
      const drillRaw = new URLSearchParams(location.search).get("drill");
      if (drillRaw) {
        const words = drillRaw.split(",").map(w => decodeURIComponent(w).trim().toLowerCase()).filter(Boolean);
        const valid = words.filter(w => E.INDEX.byWord.has(w));
        if (valid.length) {
          const skipped = words.length - valid.length;
          startDrill(valid, skipped);
          return;
        }
      }
    } catch (e) {}
    const p = loadPrefs();
    if (p.total) {
      const c = els.countChips.find((x) => +x.dataset.count === p.total);
      if (c) { els.countChips.forEach((x) => x.classList.remove("on")); c.classList.add("on"); }
    }
    if (p.start) {
      const c = els.startChips.find((x) => +x.dataset.start === p.start);
      if (c) { els.startChips.forEach((x) => x.classList.remove("on")); c.classList.add("on"); }
    }
    if (p.autoJump === false && els.optAutoJump) els.optAutoJump.checked = false;
    updateEstimate();
  })();
})();
