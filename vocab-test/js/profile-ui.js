/* ============================================================================
 * 词汇档案界面（统计面板 + 档案页）
 *   依赖 vocab-profile.js 与 wordbank.js
 * ==========================================================================*/
(function () {
  "use strict";

  const P = window.VocabProfile;
  if (!P || !window.WORDBANK) return;

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  // HTML 转义：与 app.js 保持同一策略，动态内容进 innerHTML/属性前必须过这里
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));

  // 词库总词数
  const TOTAL_WORDS = Object.keys(window.WORDBANK)
    .reduce((sum, lv) => sum + window.WORDBANK[lv].length, 0);

  // 词 -> 释义/层级（用于档案页展示）
  const WORD_INFO = (function () {
    const m = new Map();
    Object.keys(window.WORDBANK).forEach((lv) => {
      window.WORDBANK[lv].forEach(([w, pos, def]) => {
        if (!m.has(w)) m.set(w, { pos, def, level: +lv });
      });
    });
    return m;
  })();

  /* ========================= 首页统计面板 ========================= */
  function renderProfileCard() {
    const card = $("#profile-card");
    if (!card) return;
    const st = P.stats(TOTAL_WORDS);

    $("#pc-total").textContent = "已测 " + st.tested + " / " + TOTAL_WORDS + " 词";

    // 堆叠条：五段比例
    const bar = $("#pc-bar");
    bar.innerHTML = "";
    const segs = [
      { key: "clear", n: st.clear, color: "#10b981" },
      { key: "rough", n: st.rough, color: "#3b82f6" },
      { key: "vague", n: st.vague, color: "#f59e0b" },
      { key: "none", n: st.none, color: "#ef4444" },
      { key: "untested", n: st.untested, color: "#e4e8f2" }
    ];
    segs.forEach((sg) => {
      if (!sg.n) return;
      const d = document.createElement("span");
      d.className = "pc-seg";
      d.style.background = sg.color;
      d.style.width = (sg.n / Math.max(1, TOTAL_WORDS) * 100) + "%";
      d.title = P.stateMeta(sg.key).label + "：" + sg.n + " 词";
      bar.appendChild(d);
    });

    // 图例
    const legend = $("#pc-legend");
    legend.innerHTML = "";
    [
      { key: "clear", n: st.clear },
      { key: "rough", n: st.rough },
      { key: "vague", n: st.vague },
      { key: "none", n: st.none },
      { key: "untested", n: st.untested }
    ].forEach((it) => {
      const meta = P.stateMeta(it.key);
      const el = document.createElement("div");
      el.className = "pc-item" + (it.key === "untested" ? " muted" : "");
      el.innerHTML =
        '<span class="pc-dot" style="background:' + meta.color + '"></span>' +
        '<span class="pc-label">' + meta.label + '</span>' +
        '<b class="pc-num">' + it.n + "</b>";
      legend.appendChild(el);
    });

    // 说明
    const note = $("#pc-note");
    if (!st.tested) {
      note.innerHTML = "还没标记过任何词。测完之后给词打记忆状态，这里就会累积起来。";
    } else if (st.clear) {
      note.innerHTML = "其中 <b>" + st.clear + "</b> 个「记忆清晰」的词已从出题池排除，后续测试不会再考它们。";
    } else {
      note.innerHTML = '把已掌握的词标为「记忆清晰」，它们就不会再出现在后续测试里。';
    }
  }

  /* ========================= 档案页 ========================= */
  let pfState = "clear";   // 当前查看的分组
  let pfKeyword = "";

  function renderProfilePage() {
    const st = P.stats(TOTAL_WORDS);

    /*
     * 一次性读出档案表。
     * 原实现在渲染循环里逐词调用 P.get(w)，而 P.get() 每次都会
     * load() → JSON.parse 整个 localStorage，档案大时是 O(n²) 的重复解析，
     * 几百个词就能卡出可感知延迟。这里改成读一次、循环内查表。
     */
    const profMap = P.load();

    // 分组标签
    const tabs = $("#pf-tabs");
    tabs.innerHTML = "";
    [
      { key: "clear", n: st.clear },
      { key: "rough", n: st.rough },
      { key: "vague", n: st.vague },
      { key: "none", n: st.none },
      { key: "untested", n: st.untested }
    ].forEach((it) => {
      const meta = P.stateMeta(it.key);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pf-tab" + (pfState === it.key ? " on" : "");
      b.innerHTML = '<span class="pf-dot" style="background:' + meta.color + '"></span>' +
        meta.label + ' <b>' + it.n + "</b>";
      b.addEventListener("click", () => {
        pfState = it.key;
        renderProfilePage();
      });
      tabs.appendChild(b);
    });

    // 列表
    const list = $("#pf-list");
    const empty = $("#pf-empty");
    list.innerHTML = "";

    let words;
    if (pfState === "untested") {
      // 未测：词库里没被标记过的词（数量大，最多显示 300 个并提示）
      words = [];
      WORD_INFO.forEach((_, w) => { if (!profMap[w]) words.push(w); });
      words.sort();
    } else {
      words = P.wordsByState(pfState);
    }

    if (pfKeyword) {
      const k = pfKeyword.toLowerCase();
      words = words.filter((w) => w.toLowerCase().includes(k) ||
        (WORD_INFO.get(w) && WORD_INFO.get(w).def.includes(pfKeyword)));
    }

    if (!words.length) {
      empty.style.display = "";
      empty.textContent = pfKeyword
        ? "没有匹配「" + pfKeyword + "」的词。"
        : "这个分组还没有词。";
      return;
    }
    empty.style.display = "none";

    const LIMIT = 300;
    const shown = words.slice(0, LIMIT);

    shown.forEach((w) => {
      const info = WORD_INFO.get(w) || { pos: "", def: "（不在当前词库）", level: 0 };
      const pe = profMap[w];
      const cur = pe && P.VALID.has(pe.s) ? pe.s : "untested";
      const row = document.createElement("div");
      row.className = "pf-row";
      row.innerHTML =
        '<div class="pf-word">' + esc(w) + '<span class="pf-pos">' + esc(info.pos) + "</span></div>" +
        '<div class="pf-def">' + esc(info.def) + "</div>" +
        '<div class="pf-chips"></div>';

      const chips = row.querySelector(".pf-chips");
      // 五档：四档状态 + 重新测试
      P.STATES.forEach((meta) => {
        const c = document.createElement("button");
        c.type = "button";
        c.className = "pf-chip" + (cur === meta.key ? " on" : "");
        c.textContent = meta.short;
        c.style.setProperty("--chip", meta.color);
        c.addEventListener("click", () => {
          P.setMany({ [w]: meta.key });
          renderProfilePage();
          renderProfileCard();
        });
        chips.appendChild(c);
      });

      list.appendChild(row);
    });

    if (words.length > LIMIT) {
      const more = document.createElement("p");
      more.className = "pf-more";
      more.textContent = "还有 " + (words.length - LIMIT) + " 个词未显示（共 " +
        words.length + " 个），可用搜索框缩小范围。";
      list.appendChild(more);
    }
  }

  /* ========================= 事件绑定 ========================= */
  function bind() {
    const btnOpen = $("#btn-profile");
    const btnBack = $("#btn-profile-back");
    const btnClear = $("#btn-clear-profile");
    const btnBulk = $("#pf-bulk-retest");
    const search = $("#pf-search");

    if (btnOpen) {
      btnOpen.addEventListener("click", () => {
        pfState = "clear";
        pfKeyword = "";
        if (search) search.value = "";
        renderProfilePage();
        showScreen("profile");
      });
    }
    if (btnBack) btnBack.addEventListener("click", () => {
      renderProfileCard();
      showScreen("home");
    });

    if (btnClear) {
      btnClear.addEventListener("click", () => {
        if (!confirm("确定清空词汇档案？所有记忆状态标记都会丢失，但测试记录仍保留。")) return;
        P.clearAll();
        renderProfilePage();
        renderProfileCard();
      });
    }

    if (btnBulk) {
      btnBulk.addEventListener("click", () => {
        if (pfState === "untested") return;
        const words = P.wordsByState(pfState);
        if (!words.length) return;
        if (!confirm("把「" + P.stateMeta(pfState).label + "」的 " + words.length +
          " 个词全部改为「重新测试」？")) return;
        const upd = {};
        words.forEach((w) => { upd[w] = "untested"; });
        P.setMany(upd);
        pfState = "untested";
        renderProfilePage();
        renderProfileCard();
      });
    }

    if (search) {
      let timer = null;
      search.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          pfKeyword = search.value.trim();
          renderProfilePage();
        }, 180);
      });
    }
  }

  // 复用 app.js 的屏幕切换（它用 .active 控制）
  function showScreen(name) {
    const map = {
      home: "#screen-home", quiz: "#screen-quiz",
      result: "#screen-result", history: "#screen-history",
      profile: "#screen-profile"
    };
    Object.keys(map).forEach((k) => {
      const el = document.querySelector(map[k]);
      if (el) el.classList.toggle("active", k === name);
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ========================= 初始化 ========================= */
  function init() {
    bind();
    renderProfileCard();
    // 题库词条数由实际词库算出，避免手写数字过期
    const statTotal = document.querySelector("#stat-total");
    if (statTotal) statTotal.textContent = TOTAL_WORDS.toLocaleString("en-US");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // 供 app.js 调用
  window.VocabProfileUI = { renderCard: renderProfileCard, renderPage: renderProfilePage, totalWords: TOTAL_WORDS };
})();
