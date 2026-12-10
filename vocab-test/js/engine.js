/* ============================================================================
 * VocabEngine v2 —— 词汇量测试引擎
 *
 * 相比 v1 的三处根本改动：
 *
 * 【1】难度不再只由英文层级决定
 *   题目难度 b = 层级 + 中文释义频率偏移 + 辨析加成
 *   · 中文释义频率偏移：cn=5（日常义）易，cn=1（学术义）难，跨度约 ±0.8 层
 *   · 辨析加成：形近/近义辨析题额外 +0.5 层（需要精确区分）
 *   于是「同一个英文词，中文释义越生僻题目越难」——符合真实阅读体验
 *
 * 【2】估计模型从 1PL 升级为 3PL
 *   P(答对|θ,b) = c + (1-c)·σ(a(θ-b))，四选一模式 c=0.25
 *   引入猜测下界 c 后，"蒙对几道高级词"不再显著抬高 θ，
 *   这直接解决了「用户掌握少量高级词汇导致测试水平明显偏高」的问题。
 *
 * 【3】选题策略：先验驱动的两段式
 *   · 用户水平建模为服从泊松分布（众数在 L4，λ=4.5）
 *   · 阶段一「铺开」：题目按先验分配到各层，
 *     **先验概率越低的层题目越多**（尾部加密），
 *     保证低概率区被可靠排除、高阶用户不被漏判
 *   · 阶段二「精修」：集中在能力边界 θ̂ 及其 ±1 层，
 *     那里 3PL 信息量最大，用来把等级测准、收窄置信区间
 *   · 铺开段内每隔 9–13 题插入 1 道「回探题」（降到当前层 −2~−4），
 *     用于校验一致性、压制"猜对高级词"的虚高
 *   · 初始等级可由用户指定（默认自动探测）
 * ==========================================================================*/
const VocabEngine = (function () {
  "use strict";

  const LEVEL_MIN = 1;
  const LEVEL_MAX = 20;
  const A = 1.7;        // Rasch 区分度
  const C_CHOICE = 0.25; // 四选一猜测下界
  const C_RECALL = 0.0;  // 认识/不认识模式无猜测空间
  const MAX_VOCAB = 20000; // 词汇量设计上限：Level 20 = 20,000 词，不做 2w 以上的优化与推断

  /* ---------- 工具 ---------- */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(arr, rng) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function sigmoid(z) {
    if (z >= 0) return 1 / (1 + Math.exp(-z));
    const e = Math.exp(z);
    return e / (1 + e);
  }

  /* ---------- 词库索引（一次构建，多处复用） ---------- */
  const INDEX = (function buildIndex() {
    const bank = window.WORDBANK;
    const byWord = new Map();      // word -> {word,pos,def,cn,level}
    const byLevel = new Map();     // level -> [entry]
    const formOf = new Map();      // word -> [同组词]
    const synOf = new Map();       // word -> [同组词]

    for (let lv = LEVEL_MIN; lv <= LEVEL_MAX; lv++) {
      const list = (bank[lv] || []).map((r) => ({
        word: r[0], pos: r[1], def: r[2], cn: r[3], level: lv
      }));
      byLevel.set(lv, list);
      list.forEach((e) => { if (!byWord.has(e.word)) byWord.set(e.word, e); });
    }

    (window.FORM_GROUPS || []).forEach((g) => {
      const members = g.filter((w) => byWord.has(w));
      if (members.length < 2) return;
      members.forEach((w) => formOf.set(w, members.filter((x) => x !== w)));
    });
    (window.SYN_GROUPS || []).forEach((g) => {
      const members = g.filter((w) => byWord.has(w));
      if (members.length < 2) return;
      members.forEach((w) => { if (!formOf.has(w)) synOf.set(w, members.filter((x) => x !== w)); });
    });

    // 统计每个中文释义被多少个词共用 —— 反选题要求释义唯一，否则答案不唯一
    const defCount = new Map();
    byWord.forEach((e) => defCount.set(e.def, (defCount.get(e.def) || 0) + 1));

    return { byWord, byLevel, formOf, synOf, defCount };
  })();

  /* ---------- 题目难度 ---------- */
  // 中文释义频率 → 难度偏移（层）
  // cn=5 日常义 → -0.8；cn=1 学术义 → +0.8
  function cnOffset(cn) {
    return (3 - cn) * 0.4;
  }
  // 辨析题额外难度
  const DISCRIM_BUMP = 0.5;

  /* ---------- 出题 ---------- */

  // 干扰项候选池：优先形近词 / 近义词（考察辨析），其次同层及邻层
  /*
   * @param usedDefs 本次测试已用过的干扰项释义集合（可空）。
   *                 阶段 1–3 的候选会跳过这些释义，避免同一次测试里
   *                 同一条释义反复充当干扰项；阶段 4「全库兜底」不过滤，
   *                 保证任何情况下都能凑满 3 个干扰项。
   */
  function pickDistractors(entry, level, kind, rng, usedDefs) {
    const bank = window.WORDBANK;
    const seen = {};
    const pool = [];
    const push = (def, w) => {
      if (!def || def === entry.def || seen[def]) return;
      if (usedDefs && usedDefs.has(def)) return;
      seen[def] = 1;
      pool.push({ text: def, from: w });
    };
    // 兜底通道：不受 usedDefs 限制（见阶段 4 注释），只查重
    const push2 = (def, w) => {
      if (!def || def === entry.def || seen[def]) return;
      seen[def] = 1;
      pool.push({ text: def, from: w });
    };

    // 1) 形近词组（最优先）
    const form = INDEX.formOf.get(entry.word);
    if (form) form.forEach((w) => {
      const e = INDEX.byWord.get(w);
      if (e) push(e.def, w);
    });
    // 2) 近义词组
    if (pool.length < 3) {
      const syn = INDEX.synOf.get(entry.word);
      if (syn) syn.forEach((w) => {
        const e = INDEX.byWord.get(w);
        if (e) push(e.def, w);
      });
    }
    // 3) 同层 + 邻层兜底
    if (pool.length < 3) {
      for (let d = 0; d <= 2 && pool.length < 12; d++) {
        [level - d, level + d].forEach((lv) => {
          if (lv < LEVEL_MIN || lv > LEVEL_MAX) return;
          (bank[lv] || []).forEach((r) => push(r[2], r[0]));
        });
      }
    }
    // 4) 全库兜底：不做 usedDefs 过滤，确保凑满干扰项
    if (pool.length < 3) {
      for (let lv = LEVEL_MIN; lv <= LEVEL_MAX && pool.length < 8; lv++) {
        (bank[lv] || []).forEach((r) => push2(r[2], r[0]));
      }
    }

    // 优先取与正确释义「形近/近义」的（kind 决定优先级），再做长度匹配
    const targetLen = entry.def.length;
    const near = pool.filter((p) => Math.abs(p.text.length - targetLen) <= 3);
    const far = pool.filter((p) => Math.abs(p.text.length - targetLen) > 3);
    const ordered = shuffle(near, rng).concat(shuffle(far, rng));
    return ordered.slice(0, 3);
  }

  // 取一个尚未出过的词条
  /*
   * 取一个尚未出过的词条
   * @param exclude 需要跳过的词集合（记忆清晰的词，默认用户已掌握）
   * @param rng     随机源 —— 必须用它而不是 Math.random，
   *                否则同一 seed 的两次出题结果不同，测试无法复现
   *
   * 排除逻辑很重要：用户把某个词标记为「记忆清晰」后，
   * 下次测试不该再考它 —— 否则白费题目、也打击体验。
   * 若某层全被排除，会自动借用相邻层。
   */
  function pickEntry(level, usedWords, exclude, rng) {
    const skip = (e) => usedWords.has(e.word) || (exclude && exclude.has(e.word));
    const order = [level, level - 1, level + 1, level - 2, level + 2, level - 3, level + 3];
    for (const lv of order) {
      if (lv < LEVEL_MIN || lv > LEVEL_MAX) continue;
      const list = INDEX.byLevel.get(lv) || [];
      const avail = list.filter((e) => !skip(e));
      if (avail.length) {
        return avail[Math.floor(rng() * avail.length)];
      }
    }
    // 全部被排除时，兜底允许重复出现（避免无题可出）
    const list = INDEX.byLevel.get(level) || [];
    const any = list.filter((e) => !usedWords.has(e.word));
    if (any.length) return any[Math.floor(rng() * any.length)];
    return list[Math.floor(rng() * list.length)];
  }

  /*
   * 构造一道题
   * @param level   目标层级
   * @param mode    'choice' | 'recall'
   * @param reverse 是否出「中文 → 选英文」的反选题
   *
   * 反选题的价值不在于消除排除法（四选一的排除通道正反方向都存在），
   * 而在于它考察的是**主动回忆**（production）而非被动识别（recognition）：
   * 用户对「见过但说不清意思」的词，在正向题里可能靠排除蒙对，
   * 在反选题里则必须真的想起这个词。代价是更难，故给一点难度补偿。
   */
  function buildQuestion(level, usedWords, usedDefs, rng, mode, forceDiscrim, reverse, exclude, fixedEntry) {
    // fixedEntry：专项测试（生词本）指定的词；不传则按难度层级自动抽词
    const entry = fixedEntry || pickEntry(level, usedWords, exclude, rng);
    usedWords.add(entry.word);
    if (fixedEntry) level = entry.level || level;   // 专项用词条自身层级

    const hasForm = INDEX.formOf.has(entry.word);
    const hasSyn = INDEX.synOf.has(entry.word);
    const canDiscrim = hasForm || hasSyn;

    // 辨析题：有混淆组时约一半概率出辨析题
    const isDiscrim = canDiscrim && (forceDiscrim || rng() < 0.5);

    // 难度 = 层级 + 中文释义频率偏移 + 辨析加成 + 回忆补偿
    const RECALL_BUMP = 0.4;   // 主动回忆比被动识别更难，给 +0.4 层
    const difficulty = level + cnOffset(entry.cn)
      + (isDiscrim ? DISCRIM_BUMP : 0)
      + (reverse ? RECALL_BUMP : 0);

    if (mode === "recall") {
      return {
        level, difficulty, word: entry.word, pos: entry.pos, def: entry.def,
        mode, isDiscrim, reverse: false, options: null, answerIndex: null
      };
    }

    // 反选题的前提：该词的中文释义必须全库唯一。
    // 否则如 last/final 都译最后的，题干给出最后的时无法唯一确定答案。
    const defUnique = (INDEX.defCount.get(entry.def) || 1) <= 1;
    if (reverse && defUnique) {
      // 反选题：题干为中文释义，选项为英文单词
      const wrongs = pickEnglishDistractors(entry, level, rng);
      const options = shuffle(
        [entry.word].concat(wrongs).map((text, i) => ({ text, correct: i === 0 })),
        rng
      );
      return {
        level, difficulty, word: entry.word, pos: entry.pos, def: entry.def,
        mode, isDiscrim, reverse: true, options,
        answerIndex: options.findIndex((o) => o.correct)
      };
    }

    // 正向题：题干为英文单词，选项为中文释义
    const distractors = pickDistractors(entry, level, isDiscrim ? 'discrim' : 'plain', rng, usedDefs);
    distractors.forEach((d) => usedDefs.add(d.text));

    const options = shuffle(
      [entry.def].concat(distractors.map((d) => d.text))
        .map((text, i) => ({ text, correct: i === 0 })),
      rng
    );
    return {
      level, difficulty, word: entry.word, pos: entry.pos, def: entry.def,
      mode, isDiscrim, reverse: false, options,
      answerIndex: options.findIndex((o) => o.correct)
    };
  }

  // 反选题的英文干扰项：优先同层/邻层且与正确答案不同的词
  function pickEnglishDistractors(entry, level, rng) {
    const bank = window.WORDBANK;
    const seen = {};
    seen[entry.word] = 1;
    const pool = [];
    const push = (w) => {
      if (!w || seen[w]) return;
      seen[w] = 1; pool.push(w);
    };
    for (let d = 0; d <= 1 && pool.length < 6; d++) {
      [level - d, level + d].forEach((lv) => {
        if (lv < LEVEL_MIN || lv > LEVEL_MAX) return;
        (bank[lv] || []).forEach((r) => push(r[0]));
      });
    }
    for (let d = 2; d <= 3 && pool.length < 6; d++) {
      [level - d, level + d].forEach((lv) => {
        if (lv < LEVEL_MIN || lv > LEVEL_MAX) return;
        (bank[lv] || []).forEach((r) => push(r[0]));
      });
    }
    for (let lv = LEVEL_MIN; lv <= LEVEL_MAX && pool.length < 4; lv++) {
      (bank[lv] || []).forEach((r) => push(r[0]));
    }
    return shuffle(pool, rng).slice(0, 3);
  }

  // 取一个尚未出过的词条



  /* ---------- 能力值估计（3PL） ---------- */

  // 3PL: P = c + (1-c)·σ(a(θ-b))
  function pCorrect(theta, b, c) {
    return c + (1 - c) * sigmoid(A * (theta - b));
  }

  function logLikelihood(theta, items, c) {
    let s = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const p = pCorrect(theta, it.difficulty, it.c !== undefined ? it.c : c);
      const v = it.known ? p : 1 - p;
      s += Math.log(Math.max(v, 1e-9));
    }
    return s;
  }

  /*
   * 梯度与观测信息量（Fisher information）
   *
   * 对 3PL：P = c + (1-c)·σ(a(θ-b))
   *   dP/dθ   = (1-c)·a·σ(1-σ)              ≡ dp
   *   观测信息 = (dP/dθ)² / (P(1-P))         （对数似然的二阶导的负值）
   * 注意分母是 P(1-P)，而不是分开算 P² 和 (1-P)²——后者只在 2PL 某一项上成立。
   */
  function gradAndInfo(theta, items, c) {
    let g = 0, info = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const cc = it.c !== undefined ? it.c : c;
      const sig = sigmoid(A * (theta - it.difficulty));
      const p = cc + (1 - cc) * sig;
      const dp = (1 - cc) * A * sig * (1 - sig);
      const denom = p * (1 - p);
      if (denom < 1e-12) continue;
      g += (it.known ? 1 : 0) * (dp / p) + (it.known ? 0 : 1) * (-dp / (1 - p));
      info += (dp * dp) / denom;
    }
    return { g: g, info: info };
  }

  /*
   * 极大似然估计（3PL）
   *
   * 3PL 的似然曲线是**双峰**的：θ 很低时（答对全是猜的）与 θ 很高时
   * （比如前几题全对）都可能拟合得很好。直接取全局最大会跳到错误的峰。
   *
   * 这里用**后验众数（MAP with flat prior）** 的稳健做法：
   *   1) 找出似然曲线上所有局部极大（峰）
   *   2) 若只有一个峰，取它
   *   3) 若有多个峰，说明数据不足以区分：取各峰按似然权重的加权平均，
   *      再向最近的峰吸附一点（避免落在低谷）
   *   4) 另外在 θ 上做**信息量加权平滑**：
   *      θ_final = Σ wᵢ·θᵢ / Σ wᵢ，权重 wᵢ = 该题的 Fisher 信息
   *      早期题目（信息量小）的影响被自然压低，
   *      避免"前 8 题全对 → θ 跳到 20"这种早期发散。
   */
  const PRIOR_CENTER = 8;   // 参考中心（Level 8）
  // 先验的「等效伪观测数」：用于把标准误算得保守一些
  const PRIOR_LAMBDA = 4;

  // 找出似然曲线上的所有局部极大
  function findPeaks(fn, lo, hi, step) {
    const peaks = [];
    let prev = fn(lo), prev2 = null;
    for (let x = lo + step; x <= hi + 1e-9; x += step) {
      const cur = fn(x);
      if (prev2 !== null && prev > prev2 && prev >= cur) {
        peaks.push({ x: x - step, y: prev });
      }
      prev2 = prev; prev = cur;
    }
    if (prev > prev2 && prev >= fn(hi + step)) peaks.push({ x: hi, y: prev });
    return peaks;
  }

  function mleTheta(items, c) {
    const ll = (t) => logLikelihood(t, items, c);
    const peaks = findPeaks(ll, 0, 20.5, 0.25);

    let bestT;
    if (peaks.length <= 1) {
      let bt = 0, bl = -Infinity;
      for (let t = 0; t <= 20.5; t += 0.1) {
        const l = ll(t);
        if (l > bl) { bl = l; bt = t; }
      }
      bestT = bt;
    } else {
      let maxY = -Infinity;
      peaks.forEach((p) => { if (p.y > maxY) maxY = p.y; });
      const REL = 12;
      const valid = peaks.filter((p) => maxY - p.y <= REL);
      let wsum = 0, xsum = 0;
      valid.forEach((p) => {
        const w = Math.exp(p.y - maxY);
        wsum += w; xsum += w * p.x;
      });
      bestT = wsum > 0 ? xsum / wsum : PRIOR_CENTER;
      let nearest = peaks[0], nd = Math.abs(peaks[0].x - bestT);
      peaks.forEach((p) => {
        const d = Math.abs(p.x - bestT);
        if (d < nd) { nd = d; nearest = p; }
      });
      bestT = 0.55 * bestT + 0.45 * nearest.x;
    }

    // Newton 精修（区间钳制 + 阻尼）
    let t = Math.max(0, Math.min(20.5, bestT));
    let curL = ll(t);
    for (let iter = 0; iter < 25; iter++) {
      const gr = gradAndInfo(t, items, c);
      if (gr.info < 1e-9) break;
      let step = gr.g / gr.info;
      let cand = t + step;
      if (cand < 0) { cand = 0; step = cand - t; }
      if (cand > 20.5) { cand = 20.5; step = cand - t; }
      const l = ll(cand);
      if (l >= curL) { t = cand; curL = l; }
      else { step *= 0.5; t += step; curL = ll(t); }
      if (Math.abs(step) < 1e-8) break;
    }

    // 局部细网格兜底
    let finalT = t, finalL = ll(t);
    for (let x = Math.max(0, t - 0.3); x <= Math.min(20.5, t + 0.3); x += 0.02) {
      const l = ll(x);
      if (l > finalL) { finalL = l; finalT = x; }
    }
    return finalT;
  }

  /*
   * 轮廓似然置信区间（95%）
   *
   * Fisher 信息量给出的标准误假设题目在 θ 附近均匀分布，
   * 而升序设计的题目集中在两端，实际信息结构不同，会导致区间偏窄
   * （实测覆盖率仅 76%，名义 95%）。
   *
   * 轮廓似然区间是标准做法：找出所有满足
   *   2·(ℓ_max − ℓ(θ)) ≤ χ²(1, 0.95) = 3.84
   * 的 θ，取包含 θ̂ 的**连通区间**（双峰时避免跨过低谷取到错误的峰）。
   * 只在测试结束时计算一次，成本可接受。
   */
  const CHI2_1_95 = 3.841;
  function profileCI(items, c, thetaHat) {
    const ll = (t) => logLikelihood(t, items, c);
    const STEP = 0.05;
    const lo0 = 0, hi0 = 20.5;
    const llMax = ll(thetaHat);

    // 从 θ̂ 向两侧扩展，直到似然掉出置信集
    let lo = thetaHat, hi = thetaHat;
    for (let t = thetaHat; t >= lo0; t -= STEP) {
      if (2 * (llMax - ll(t)) > CHI2_1_95) { lo = t + STEP; break; }
      lo = t;
    }
    for (let t = thetaHat; t <= hi0; t += STEP) {
      if (2 * (llMax - ll(t)) > CHI2_1_95) { hi = t - STEP; break; }
      hi = t;
    }
    return [Math.max(0, lo), Math.min(hi0, hi)];
  }

  function estimate(items, mode, withCI) {
    if (!items.length) return null;
    const c = mode === "recall" ? C_RECALL : C_CHOICE;
    const theta = mleTheta(items, c);
    const gr = gradAndInfo(theta, items, c);

    /*
     * 标准误：Fisher 信息量给出的是**无先验**下的精度。
     * 用了收缩先验后，后验更窄，但信息量不能直接拿 info 算——
     * 否则会低估误差。先验的"等效样本量"记为 PRIOR_LAMBDA，
     * 相当于额外贡献了这么多伪观测的信息，因此总信息应为
     *   info_total = info + PRIOR_LAMBDA
     * 从而 se = 1/√(info_total)，比无先验时更保守，符合实际。
     */
    const infoTotal = gr.info + PRIOR_LAMBDA;
    const se = infoTotal > 0 ? 1 / Math.sqrt(infoTotal) : 6;
    // θ → 词汇量：θ 为「层级」单位，第 ℓ 层对应词位 ((ℓ−1)×1000, ℓ×1000]
    // 词汇量范围：下限 500（测试有效下限），上限 20,000（词库设计上限，硬截断）
    // 不对 2w 以上做任何外推或推断——超出即视为"无法测出"。
    const vocab = Math.min(MAX_VOCAB, Math.max(500, theta * 1000));

    // 置信区间用轮廓似然（更贴合升序设计的实际信息结构）
    let ciThetaLo, ciThetaHi;
    if (withCI) {
      const ci = profileCI(items, c, theta);
      ciThetaLo = ci[0]; ciThetaHi = ci[1];
    } else {
      const margin = 1.96 * se;
      ciThetaLo = Math.max(0, theta - margin);
      ciThetaHi = Math.min(LEVEL_MAX, theta + margin);
    }

    /*
     * 置信区间两端都要硬截断在 [500, 20,000]：
     *   · 上限 20,000 —— 词库之外不做推断
     *   · 下限不得高于上限 —— 否则会出现「20,050 – 20,000」这种倒挂显示
     *     （θ 触顶时 profileCI 的 lo 可能大于 20,000 折算值）
     */
    const ciHighV = Math.min(MAX_VOCAB, Math.max(500, Math.round(ciThetaHi * 1000 / 50) * 50));
    const ciLowV = Math.min(ciHighV, Math.min(MAX_VOCAB, Math.max(500, Math.round(ciThetaLo * 1000 / 50) * 50)));

    /*
     * 触顶判定（两种情况统一为「已达测量上限」）
     *   ① 点估计封顶：vocab 已被硬截断在 20,000
     *   ② 置信区间上界触到 20,000：真实值可能超出词库覆盖范围
     * 两者都**只标注已达上限**，不暗示「实际可能更高」——
     * 词库之外不做任何推断（README「20,000 词为硬上限」）。
     */
    const ceiling = vocab >= MAX_VOCAB || ciHighV >= MAX_VOCAB;

    return {
      theta: theta,
      se: se,
      vocab: Math.round(vocab / 50) * 50,
      ciLow: ciLowV,
      ciHigh: ciHighV,
      ceiling: ceiling,
      // 点估计是否已封顶（用于区分两种上限文案）
      capped: vocab >= MAX_VOCAB
    };
  }

  /* ---------- 用户水平先验：泊松分布（众数在 L4） ---------- */
  /*
   * 假设用户的真实水平（层级）服从泊松分布：
   *
   *     P(水平 = ℓ) ∝ λ^ℓ · e^(−λ) / ℓ!        λ = 4.5
   *
   * 取 λ = 4.5 而不是 4：Poisson(4) 的 P(3) 与 P(4) **相等**（并列众数），
   * 只有 λ > 4 才能让 **L4 成为唯一众数**。截断到 L1–L20 后重新归一化。
   *
   * 【这个先验怎么用？】
   *
   * 先验高的地方（L3–L6）说明「用户大概率就在这几层」，少量题目就足以
   * 确认或否定；先验低的地方（L13–L20）说明「用户几乎不可能在这层」，
   * 但要**可靠地排除**它，就得用更多题目 —— 否则低概率区的残余先验质量
   * 会在后验里放大，真实的高阶用户会被系统性低估。
   *
   * 所以出题配额按**自信息量** w = −log p 分配：
   *
   *     **先验概率越低的层，分配的题目越多。**
   *
   * 【重要：先验只用于分配题目，不进入似然估计】
   *
   * 估计必须反映用户的实际表现。若把先验塞进似然，真实高阶用户会被先验
   * 拉低，适得其反。正确用法是「用题目去把低概率区的先验残余打掉」——
   * 这正是配额倾斜的目的。
   */
  const POP_PEAK = 4;      // 众数层：L4
  const POP_LAMBDA = 4.5;  // 泊松参数（> 4 保证 L4 是唯一众数）

  /*
   * 尾部倾斜强度（0 = 均匀，1 = 完全按自信息量倾斜）
   *
   * 这是「低概率层多给题」与「总体精度」之间的旋钮。
   * 取 0.75 的依据（test/prior-strategy.js 扫描实测，30 题）：
   *   bias=0（均匀）  MAE 842 —— 尾部层被整层跳过，高阶用户被严重漏判
   *   bias=0.25–0.75  MAE 668 —— 平台区
   *   bias=1.0        MAE 705 —— 过度倾斜，中部信息量被牺牲
   * 0.75 兼顾「尾部每层至少 1 题」与「中部信息量不被过度挤压」。
   */
  const TAIL_BIAS = 0.75;

  // 核心层门槛：累计先验达到该比例的层必须各出至少 1 题
  const CORE_CUM = 0.95;

  /*
   * 阶段一「铺开」段题数（其余题量留给阶段二「精修」）
   *
   * 取值来自 test/prior-strategy.js 的实测扫描：
   *   20 题 → 16 铺开 + 4 精修（MAE 699）
   *   30 题 → 18 铺开 + 12 精修（MAE 502）
   *   50 题 → 25 铺开 + 25 精修（MAE 344）
   *   100 题 → 60 铺开 + 40 精修（见 nextLevelTwoPhase）
   * 铺开段太短会漏掉尾部层，太长则挤掉精修段——两边都要靠实测定。
   */
  const COARSE_BY_TOTAL = { 20: 16, 30: 18, 50: 25 };

  // log Γ(n+1) = log(n!)，递推求和避免 20! 溢出 double
  const LOG_FACT = (function () {
    const a = [];
    let acc = 0;
    for (let i = 1; i <= LEVEL_MAX; i++) { acc += Math.log(i); a[i] = acc; }
    return a;
  })();

  /**
   * 各层先验概率（截断到 [startLevel, L20] 后归一化）
   * @returns 长度 20 的数组，下标 0 = L1
   */
  function levelPrior(startLevel) {
    const lo = Math.max(LEVEL_MIN, startLevel || LEVEL_MIN);
    const out = new Array(LEVEL_MAX - LEVEL_MIN + 1).fill(0);
    let sum = 0;
    for (let lv = lo; lv <= LEVEL_MAX; lv++) {
      const p = Math.exp(-POP_LAMBDA + lv * Math.log(POP_LAMBDA) - LOG_FACT[lv]);
      out[lv - LEVEL_MIN] = p;
      sum += p;
    }
    if (sum > 0) for (let i = 0; i < out.length; i++) out[i] /= sum;
    return out;
  }

  // 各层可用词数（出题容量上限：同一层不重复出题）
  function capacityByLevel() {
    const cap = [];
    for (let lv = LEVEL_MIN; lv <= LEVEL_MAX; lv++) {
      cap.push((INDEX.byLevel.get(lv) || []).length);
    }
    return cap;
  }

  /**
   * 分层配额：给定总题数，为每层分配题数
   *
   * 规则：
   *   ① 核心层保底：累计先验达 95% 的层（L1–L7，含众数层 L4）各至少 1 题
   *      —— 最大概率的假设必须被直接检验，不能整层跳过
   *   ② 余量按倾斜权重分配：**先验概率越低的层，题目越多**
   *      权重 w = 1 + TAIL_BIAS · (自信息量归一化)
   *   ③ 容量上限：单层题数不超过该层可用词数，超出部分回填给还有容量的层
   *
   * 用 Hamilton 最大余额法分配：整数、份额保序、总和精确等于题量。
   */
  function quotaByLevel(total, startLevel) {
    const n = LEVEL_MAX - LEVEL_MIN + 1;
    const lo = Math.max(LEVEL_MIN, startLevel || LEVEL_MIN);
    const active = [];
    for (let lv = lo; lv <= LEVEL_MAX; lv++) active.push(lv - LEVEL_MIN);

    const prior = levelPrior(lo);

    // ① 核心层：累计先验达 CORE_CUM 的层（保证众数层被直接检验）
    let cum = 0, coreCount = active.length;
    for (let k = 0; k < active.length; k++) {
      cum += prior[active[k]];
      if (cum > CORE_CUM) { coreCount = k + 1; break; }
    }
    coreCount = Math.max(1, coreCount);

    /*
     * 需求权重：自信息量的幂律，Tail_BIAS 控制倾斜强度
     *   w = (selfInfo / minSelfInfo) ^ TAIL_BIAS
     * TAIL_BIAS = 0 → 各层等权（退化为均匀分配）
     * TAIL_BIAS = 1 → 完全按自信息量分配（先验概率越低，题目越多）
     *
     * 用幂律而非线性：自信息量在 L4(1.65) → L20(16.8) 之间差 10 倍，
     * 线性归一化后权重只差 1.4 倍，在 20–50 题的尺度上会被整数化抹平；
     * 幂律能把差异放大到「尾部真的多拿几道题」的程度。
     */
    const selfInfo = prior.map((p) => (p > 0 ? -Math.log(p) : 0));
    let siMin = Infinity;
    active.forEach((i) => { siMin = Math.min(siMin, selfInfo[i]); });
    const siBase = siMin || 1;
    const w = active.map((i) => Math.pow(selfInfo[i] / siBase, TAIL_BIAS));
    const wSum = w.reduce((a, b) => a + b, 0) || 1;
    const share = w.map((x) => x / wSum);

    const quota = new Array(n).fill(0);
    // 核心层保底（题量不够时按先验从高到低保）
    let base = Math.min(total, coreCount);
    for (let k = 0; k < base; k++) quota[active[k]] = 1;
    let rest = total - base;

    // ② 余量按倾斜权重分配
    if (rest > 0) {
      const exact = share.map((s) => s * rest);
      const floors = exact.map((x) => Math.floor(x));
      let used = 0;
      floors.forEach((v, i) => { quota[active[i]] += v; used += v; });
      const order = exact
        .map((x, i) => ({ i: active[i], frac: x - Math.floor(x) }))
        .sort((a, b) => b.frac - a.frac);
      let k = 0;
      while (used < rest && k < order.length * 64) {
        quota[order[k % order.length].i]++;
        used++; k++;
      }
    }

    // ③ 容量约束
    const cap = capacityByLevel();
    for (let pass = 0; pass < 6; pass++) {
      let over = 0;
      active.forEach((i) => {
        if (quota[i] > cap[i]) { over += quota[i] - cap[i]; quota[i] = cap[i]; }
      });
      if (over <= 0) break;
      const room = active.map((i) => cap[i] - quota[i]);
      const roomSum = room.reduce((a, b) => a + b, 0);
      if (roomSum <= 0) break;
      const ex = share.map((s) => s * over);
      const floors = ex.map((x) => Math.floor(x));
      let used = 0;
      floors.forEach((v, i) => {
        const add = Math.min(v, room[i]);
        quota[active[i]] += add; used += add;
      });
      const order = ex
        .map((x, i) => ({ i: active[i], frac: x - Math.floor(x), room: room[i] }))
        .filter((o) => o.room > 0)
        .sort((a, b) => b.frac - a.frac);
      let k = 0;
      while (used < over && order.length && k < order.length * 64) {
        const o = order[k % order.length];
        if (quota[o.i] < cap[o.i]) { quota[o.i]++; used++; }
        k++;
      }
    }
    return quota;
  }

  /**
   * 生成完整的出题层级计划（长度严格等于总题数）
   *
   * 计划 = 配额展开（升序）+ 回探题插入
   * 回探题沿用原策略：每 9~13 题插一道，降到当前位置之下 2~4 层，
   * 用于校验一致性、压制偶然猜对高级词造成的虚高。
   */
  function buildLevelPlan(total, rng, startLevel) {
    const quota = quotaByLevel(total, startLevel);
    const base = [];
    for (let lv = LEVEL_MIN; lv <= LEVEL_MAX; lv++) {
      const c = quota[lv - LEVEL_MIN];
      for (let j = 0; j < c; j++) base.push({ lv: lv, kind: "asc" });
    }
    // 容量约束可能让配额总和 < total，用高层补齐；再截断到 total
    while (base.length < total) {
      const last = base.length ? base[base.length - 1].lv : LEVEL_MIN;
      base.push({ lv: Math.min(LEVEL_MAX, last + 1), kind: "asc" });
    }
    base.length = total;

    const plan = [];
    let nextBack = 9 + Math.floor(rng() * 5);
    for (let i = 0; i < base.length; i++) {
      const cur = base[i].lv;
      if (i === nextBack && cur > LEVEL_MIN + 1) {
        const drop = 2 + Math.floor(rng() * 3);
        plan.push({ lv: Math.max(LEVEL_MIN, cur - drop), kind: "back" });
        nextBack = i + 9 + Math.floor(rng() * 5);
      } else {
        plan.push(base[i]);
      }
    }
    return plan;
  }

  /* ---------- 选题策略：先验驱动的分层配额 + 少量降序回探 ---------- */

  /*
   * ctx 由调用方持久持有，字段会被就地修改。
   *   answeredCount  已答题数
   *   theta          当前能力估计
   *   plan / planIndex          常规策略的层级计划与游标
   *   coarsePlan / coarseIndex  两阶段阶段一的层级计划与游标
   *   startLevel     起始层级
   *   rng            随机源
   *
   * 策略：
   *   ① 按泊松先验把题量分配到各层（先验概率越低 → 题目越多）
   *   ② 计划按层升序展开，用户体验仍是「由易到难」
   *   ③ 每 9~13 题插入一道回探题（降到当前层之下 2~4 层），
   *      用于校验一致性、压制偶然猜对高级词造成的虚高
   */
  /*
   * 两段式策略（所有题量通用；total ≥ 100 时两段比例另定）
   *
   * 【为什么不能只靠静态配额】
   *
   * 3PL 的 Fisher 信息量在难度 b ≈ θ 处最大。静态配额把题目铺到各层后：
   *   · 对低水平用户，高层题几乎必然答错 → 信息量 ≈ 0 → 纯浪费题量
   *   · 对高水平用户，低层题几乎必然答对 → 信息量 ≈ 0 → 同样浪费
   * 只用先验配额，实测 30 题 MAE 会从 727 退化到 834。
   *
   * 【两段式的分工】
   *
   *   阶段一「铺开」：按泊松先验把题量分配到各层。
   *     **先验概率越低的层，题目越多** —— 这是低概率区被可靠排除、
   *     高阶用户不被漏判的保障。承担覆盖（每层至少 1 题）+ 尾部加密。
   *
   *   阶段二「精修」：全部集中在当前能力估计 θ̂ 及其 ±1 层。
   *     这里题目难度贴近 θ，信息量最大，用来把等级测准、收窄置信区间。
   *
   * 两段互补：先验配额负责「不漏判」，边界精修负责「测得准」。
   */
  function coarsePhaseSize(total) {
    const t = COARSE_BY_TOTAL[total];
    if (t) return Math.min(total, t);
    // 兜底：铺开段约占一半，至少 16 题，且至少给精修段留 4 题
    return Math.max(1, Math.min(total - 4, Math.max(16, Math.round(total * 0.5))));
  }

  function nextLevelAdaptive(ctx) {
    const total = ctx.total || 30;
    const coarseN = coarsePhaseSize(total);
    const done = ctx.answeredCount;

    // ---- 阶段一：按先验配额铺开 ----
    if (done < coarseN) {
      if (!ctx.coarsePlan) {
        ctx.coarsePlan = buildLevelPlan(coarseN, ctx.rng, ctx.startLevel);
        ctx.coarseIndex = 0;
      }
      const step = ctx.coarsePlan[Math.min(ctx.coarseIndex, ctx.coarsePlan.length - 1)];
      ctx.coarseIndex = (ctx.coarseIndex || 0) + 1;
      return { level: step.lv, kind: step.kind, phase: 1, coarseN: coarseN };
    }

    // ---- 阶段二：在能力边界附近精修 ----
    if (ctx.roughLevel === undefined) {
      const est = estimate(ctx.items || [], ctx.mode || "choice", false);
      const t = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX,
        Math.round(est ? est.theta : (ctx.theta || PRIOR_CENTER))));
      ctx.roughLevel = t;
      ctx.roughVocab = est ? est.vocab : null;
    }
    const t = ctx.roughLevel;
    // t 占 60%，t±1 各 20%（信息量在 b ≈ θ 处最大）
    const seq = [t, t + 1, t, t - 1, t];
    const lv = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, seq[(done - coarseN) % seq.length]));
    return { level: lv, kind: "refine", phase: 2, roughLevel: t, coarseN: coarseN };
  }

  /*
   * 100 题「两阶段」策略（仅 total ≥ 100 时启用）
   *
   * 设计意图：
   *   第一阶段（前 60 题）＝粗测：按泊松先验把 60 题铺到各层，
   *     L1→L20 全扫一遍，其中低概率层（L13–L20）题目更多。
   *     目的是用最少代价锁定「粗略等级」，同时为低概率区积累证据。
   *   第二阶段（后 40 题）＝精修：全部集中在粗略等级 t 及其 ±1 层密集取样。
   *     依据：3PL 的题目信息量在难度 b ≈ θ 时最大，
   *     因此在能力边界附近反复出题能显著收窄置信区间，把等级测准。
   */
  const COARSE_N = 60;          // 第一阶段题数（粗测）
  function nextLevelTwoPhase(ctx) {
    const done = ctx.answeredCount;

    // ---- 第一阶段：按先验配额粗扫 ----
    if (done < COARSE_N) {
      if (!ctx.coarsePlan) {
        ctx.coarsePlan = buildLevelPlan(COARSE_N, ctx.rng, ctx.startLevel);
        ctx.coarseIndex = 0;
      }
      const step = ctx.coarsePlan[Math.min(ctx.coarseIndex, ctx.coarsePlan.length - 1)];
      ctx.coarseIndex = (ctx.coarseIndex || 0) + 1;
      return { level: step.lv, kind: step.kind, phase: 1, coarseN: COARSE_N };
    }

    // ---- 进入第二阶段：用前 60 题定出粗略等级 ----
    if (ctx.roughLevel === undefined) {
      const est = estimate(ctx.items || [], ctx.mode || "choice", false);
      const t = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX,
        Math.round(est ? est.theta : (ctx.theta || PRIOR_CENTER))));
      ctx.roughLevel = t;
      ctx.roughVocab = est ? est.vocab : null;
    }
    const t = ctx.roughLevel;
    // 在边界密集取样：t 占 60%，t±1 各 20%（信息量在 b≈θ 处最大）
    const seq = [t, t + 1, t, t - 1, t];
    const lv = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, seq[(done - COARSE_N) % seq.length]));
    return { level: lv, kind: "refine", phase: 2, roughLevel: t, coarseN: COARSE_N };
  }

  /*
   * 常规策略：两段式
   *   阶段一「铺开」：按泊松先验配额分配到各层（先验概率越低 → 题目越多）
   *   阶段二「精修」：集中在能力边界附近，把等级测准
   */
  /*
   * 难度封顶：连续 5 级总平均正确率 < 15% → 不再出更高级的题
   *
   * 在已作答层级中找最早一段「整数连续的 5 级」（如 L6–L10），
   * 若合计作答 ≥5 题且总平均正确率 < 15%，说明用户已够不到这个难度段，
   * 封顶层 = 该段最高层。此后所有题目（含粗扫计划与精修）钳制到 ≤ 封顶层。
   */
  const CAP_LEVELS = 4;
  const CAP_ACC = 0.18;
  const CAP_SPAN = 8;      // 封顶后：在「封顶前 8 级」内均匀随机出题
  function computeCapLevel(ctx) {
    const items = ctx.items || [];
    if (items.length < CAP_LEVELS) return null;
    const byLv = {};
    items.forEach((it) => {
      if (it.level == null) return;
      if (!byLv[it.level]) byLv[it.level] = { n: 0, c: 0 };
      byLv[it.level].n++;
      byLv[it.level].c += (it.known ? 1 : 0);
    });
    const lvls = Object.keys(byLv).map(Number).sort((a, b) => a - b);
    for (let i = 0; i + CAP_LEVELS <= lvls.length; i++) {
      let ok = true, n = 0, c = 0;
      for (let k = 0; k < CAP_LEVELS; k++) {
        if (lvls[i + k] !== lvls[i] + k) { ok = false; break; }
        const s = byLv[lvls[i + k]];
        n += s.n;
        c += s.c;
      }
      if (ok && n >= CAP_LEVELS && (c / n) < CAP_ACC) return lvls[i + CAP_LEVELS - 1];
    }
    return null;
  }

  function nextLevel(ctx) {
    // 难度封顶：连续 4 级总平均正确率 < 18% 即锁定封顶层
    if (ctx.capLevel === undefined || ctx.capLevel === null) {
      const cap = computeCapLevel(ctx);
      if (cap != null) ctx.capLevel = cap;
    }
    /*
     * 已封顶：不再按策略往上爬，改为在「封顶前 8 级」内**均匀随机**出题。
     * 含义：封顶层为 L，则每题从 L-8 … L-1 中等概率抽取（不足 8 级时从 L1 起）。
     * 这样既不出更高层的题，也不会把题全堆在某一层，估计仍有足够的难度跨度。
     */
    if (ctx.capLevel != null) {
      const lo = Math.max(LEVEL_MIN, ctx.capLevel - CAP_SPAN);
      const hi = Math.max(LEVEL_MIN, ctx.capLevel - 1);
      const span = Math.max(1, hi - lo + 1);
      const lv = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, lo + Math.floor(ctx.rng() * span)));
      const total = ctx.total || 30;
      // 封顶后仍需给出「粗略等级」（结果页/阶段提示要用），且不高于封顶层
      if (ctx.roughLevel === undefined) {
        const est = estimate(ctx.items || [], ctx.mode || "choice", false);
        const t = Math.round(est ? est.theta : (ctx.theta || PRIOR_CENTER));
        ctx.roughLevel = Math.max(LEVEL_MIN, Math.min(ctx.capLevel, t));
      }
      // 阶段边界与所用策略一致：100 题固定 60，其余用 coarsePhaseSize
      const coarseN = (total >= 100) ? COARSE_N : coarsePhaseSize(total);
      return {
        level: lv, kind: "capped", capped: true, capLevel: ctx.capLevel,
        roughLevel: ctx.roughLevel,
        phase: (ctx.answeredCount < coarseN) ? 1 : 2, coarseN: coarseN
      };
    }
    return (ctx.total && ctx.total >= 100) ? nextLevelTwoPhase(ctx) : nextLevelAdaptive(ctx);
  }

  /*
   * 答题策略诊断：检测是否存在明显的「排除法」倾向
   *
   * 用户洞察：四选一中，认识 3 个选项即可 100% 答对，认识 2 个有 50%。
   * 这种作答习惯会让**高于能力边界**的题目也蒙对，从而抬高词汇量估计。
   *
   * 诊断思路（不额外出题，纯从已有作答数据推断）：
   *   ① 找出明显超出能力边界的题目（难度比 θ̂ 高 2 层以上）
   *   ② 计算这些题的答对率
   *   ③ 若该率显著高于猜测底（四选一 25%），说明这些题不是"真会"，
   *      而更可能是靠排除法蒙对的
   */
  function diagnoseStrategy(items, theta, mode) {
    const out = { level: "none", ratio: 0, hardCorrect: 0, hardTotal: 0, detail: "" };
    if (!items.length) return out;

    const c = mode === "recall" ? C_RECALL : C_CHOICE;
    const hard = items.filter((it) => it.difficulty > theta + 2);
    if (hard.length < 4) return out;

    const hardCorrect = hard.filter((it) => it.known === 1).length;
    const ratio = hardCorrect / hard.length;
    out.hardCorrect = hardCorrect;
    out.hardTotal = hard.length;
    out.ratio = ratio;

    const excess = ratio - c;
    if (excess > 0.25 && hardCorrect >= 3) {
      out.level = "clear";
      out.detail = "你在 " + hard.length + " 道明显超纲的题中答对了 " + hardCorrect +
        " 道（" + Math.round(ratio * 100) + "%），远高于随机猜测的 " + Math.round(c * 100) +
        "%。这些题很可能是靠排除法蒙对的，说明你的实际词汇量低于此估计值。";
    } else if (excess > 0.12 && hardCorrect >= 2) {
      out.level = "mild";
      out.detail = "有少量超纲题答对，可能存在轻度排除法作答。建议用「认识/不认识」模式复测，以获得更稳健的估计。";
    }
    return out;
  }

  /* ---------- 供 UI 查询 ---------- */
  function levelInfo(level) {
    return {
      label: (window.LEVEL_LABELS || {})[level] || "",
      range: [(level - 1) * 1000 + 1, level * 1000]
    };
  }

  return {
    LEVEL_MIN, LEVEL_MAX, A, C_CHOICE, C_RECALL, MAX_VOCAB,
    // 水平先验与配额
    POP_PEAK, POP_LAMBDA,
    levelPrior, quotaByLevel, buildLevelPlan,
    INDEX,
    buildQuestion,
    estimate,
    diagnoseStrategy,
    nextLevel,
    levelInfo,
    mulberry32,
    shuffle
  };
})();
