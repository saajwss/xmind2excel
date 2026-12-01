(function (global) {
  "use strict";

  const IGNORE_CHARS = new Set(["#", "!", "！"]);
  const TITLE_LINE_RE = /^\s*(?:用例)?标题\s*[：:]\s*(.*)$/;
  const PRECOND_LINE_RE = /^\s*前置(?:条件)?\s*[：:]\s*(.*)$/;
  const LEADING_PAREN_RE = /^\s*[（(]([^）)]+)[）)]\s*/;
  const LABEL_PRIORITY_RE = /^[pP]?\s*([1-9])$/;

  function shouldIgnore(title) {
    if (title == null) return true;
    const s = String(title).trim();
    return s === "" || IGNORE_CHARS.has(s[0]);
  }

  function normalizeZenTopic(topic) {
    if (!topic || typeof topic !== "object") {
      return { title: "", note: "", markers: [], labels: [], topics: [] };
    }
    const markers = [];
    for (const m of topic.markers || []) {
      if (typeof m === "string") markers.push(m);
      else if (m && m.markerId) markers.push(String(m.markerId));
    }

    let note = "";
    if (topic.notes && typeof topic.notes === "object") {
      const plain = topic.notes.plain;
      if (typeof plain === "string") note = plain;
      else if (plain && typeof plain.content === "string") note = plain.content;
    }

    const labels = Array.isArray(topic.labels)
      ? topic.labels.map((x) => String(x))
      : topic.labels
      ? [String(topic.labels)]
      : [];

    const attached =
      topic.children && Array.isArray(topic.children.attached)
        ? topic.children.attached
        : [];

    return {
      title: topic.title != null ? String(topic.title) : "",
      note: note.trim(),
      markers,
      labels,
      topics: attached.map(normalizeZenTopic),
    };
  }

  function parseXmlTopic(node) {
    let title = "";
    let note = "";
    const markers = [];
    const labels = [];
    const topics = [];

    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType !== 1) continue;
      const tag = child.localName || child.nodeName;
      if (tag === "title") {
        title = (child.textContent || "").trim();
      } else if (tag === "notes") {
        note = (child.textContent || "").trim();
      } else if (tag === "marker-refs") {
        for (const mr of Array.from(child.childNodes || [])) {
          if (mr.nodeType === 1 && mr.getAttribute("marker-id")) {
            markers.push(mr.getAttribute("marker-id"));
          }
        }
      } else if (tag === "labels") {
        for (const lb of Array.from(child.childNodes || [])) {
          if (lb.nodeType === 1 && lb.textContent) {
            labels.push(lb.textContent.trim());
          }
        }
      } else if (tag === "children") {
        for (const topicsEl of Array.from(child.childNodes || [])) {
          if (topicsEl.nodeType !== 1) continue;
          const tTag = topicsEl.localName || topicsEl.nodeName;
          if (tTag === "topics" && topicsEl.getAttribute("type") === "attached") {
            for (const sub of Array.from(topicsEl.childNodes || [])) {
              if (sub.nodeType === 1 && (sub.localName || sub.nodeName) === "topic") {
                topics.push(parseXmlTopic(sub));
              }
            }
          }
        }
      }
    }

    return { title, note, markers, labels, topics };
  }

  function parseLegacyXml(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");
    const sheetEls = Array.from(doc.getElementsByTagName("sheet"));
    return sheetEls.map((sheetEl, idx) => {
      let sheetTitle = `Sheet ${idx + 1}`;
      let rootTopic = { title: "", note: "", markers: [], labels: [], topics: [] };
      for (const child of Array.from(sheetEl.childNodes || [])) {
        if (child.nodeType !== 1) continue;
        const tag = child.localName || child.nodeName;
        if (tag === "title" && child.textContent) {
          sheetTitle = child.textContent.trim();
        } else if (tag === "topic") {
          rootTopic = parseXmlTopic(child);
        }
      }
      return { title: sheetTitle, topic: rootTopic };
    });
  }

  function filterTopics(topics) {
    return (topics || [])
      .filter((t) => !shouldIgnore(t.title))
      .map((t) => ({
        ...t,
        topics: filterTopics(t.topics),
      }));
  }

  function extractPreconditionsAndStep(rawText) {
    const text = (rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!text) return { customTitle: "", preconditions: [], step: "" };

    const lines = text.split("\n");
    let customTitle = "";
    const preconditions = [];
    const stepLines = [];
    let matchedPrecondPrefix = false;

    for (const line of lines) {
      const tm = TITLE_LINE_RE.exec(line);
      if (tm) {
        const content = tm[1].trim();
        if (content) customTitle = content;
        continue;
      }
      const pm = PRECOND_LINE_RE.exec(line);
      if (pm) {
        matchedPrecondPrefix = true;
        const content = pm[1].trim();
        if (content) preconditions.push(content);
        continue;
      }
      stepLines.push(line);
    }

    let remaining = stepLines.join("\n").trim();

    if (!matchedPrecondPrefix && remaining) {
      // 兜底兼容：开头括号格式（如 （前置条件）测试步骤）
      while (true) {
        const m = LEADING_PAREN_RE.exec(remaining);
        if (!m) break;
        const content = m[1].trim();
        if (content) preconditions.push(content);
        remaining = remaining.slice(m[0].length).trim();
      }
    }

    return { customTitle, preconditions, step: remaining };
  }

  function getPriority(topic) {
    if (!topic) return null;
    for (const marker of topic.markers || []) {
      if (typeof marker === "string" && marker.startsWith("priority")) {
        const m = /(\d+)$/.exec(marker);
        if (m) return parseInt(m[1], 10);
      }
    }
    for (const rawLabel of topic.labels || []) {
      for (const token of String(rawLabel).trim().split(/[,，\s]+/)) {
        if (token === "高" || token === "紧急") return 1;
        if (token === "中" || token === "普通") return 2;
        if (token === "低") return 3;
        const m = LABEL_PRIORITY_RE.exec(token);
        if (m) return parseInt(m[1], 10);
      }
    }
    return null;
  }

  function getExecutionType(topics) {
    const allLabels = [];
    for (const t of topics) {
      if (t && Array.isArray(t.labels)) allLabels.push(...t.labels);
    }
    for (let i = allLabels.length - 1; i >= 0; i--) {
      for (const token of String(allLabels[i]).trim().split(/[,，\s]+/)) {
        const low = token.toLowerCase();
        if (["自动", "auto", "automate", "automation"].includes(low)) return "自动";
        if (["手动", "手工", "manual"].includes(low)) return "手动";
      }
    }
    return "手动";
  }

  function priorityText(p) {
    const map = { 1: "P1 (高)", 2: "P2 (中)", 3: "P3 (低)", 4: "P4" };
    return map[p] || (p ? `P${p}` : "P2 (中)");
  }

  function collectExpectedText(topic) {
    const lines = [];
    const title = (topic.title || "").trim();
    if (title) lines.push(title);
    for (const child of topic.topics || []) {
      const sub = collectExpectedText(child);
      if (sub) lines.push(sub);
    }
    return lines.join("\n");
  }

  function parseSheetsToTestCases(sheets) {
    const cases = [];
    let moduleCount = 0;

    for (const sheet of sheets || []) {
      const root = sheet.topic;
      if (!root) continue;
      const product = (root.title || "").trim();
      const modules = filterTopics(root.topics);

      for (const mod of modules) {
        moduleCount += 1;
        const moduleName = (mod.title || "").trim() || "/";
        const caseTitles = mod.topics || [];

        for (const l2 of caseTitles) {
          const title = (l2.title || "").trim();
          const l3List = l2.topics || [];

          const targets = l3List.length > 0 ? l3List : [null];
          for (const l3 of targets) {
            const p = (l3 ? getPriority(l3) : null) ?? getPriority(l2) ?? 2;
            const preconditions = [];

            for (const src of [l2, l3]) {
              if (src && src.note && !shouldIgnore(src.note)) {
                preconditions.push(src.note.trim());
              }
            }

            let finalTitle = title;
            let stepText = "";
            let expectedText = "";

            if (l3) {
              const split = extractPreconditionsAndStep(l3.title);
              if (split.customTitle) {
                finalTitle = split.customTitle;
              }
              for (const pre of split.preconditions) {
                if (!preconditions.includes(pre)) preconditions.push(pre);
              }
              stepText = split.step;

              const expectedLines = [];
              for (const exp of l3.topics || []) {
                const txt = collectExpectedText(exp);
                if (txt) expectedLines.push(txt);
              }
              expectedText = expectedLines.join("\n");
            }

            cases.push({
              index: cases.length + 1,
              product,
              module: moduleName,
              title: finalTitle,
              priorityNum: p,
              priority: priorityText(p),
              preconditions: preconditions.length > 0 ? preconditions.join("\n") : "无",
              steps: stepText,
              expected: expectedText,
              executionType: getExecutionType([l2, l3]),
            });
          }
        }
      }
    }

    return { cases, moduleCount };
  }

  function parseSheetsToTreeTables(sheets) {
    const result = [];
    for (let i = 0; i < (sheets || []).length; i++) {
      const sheet = sheets[i];
      const rows = [];
      function walk(topic, path) {
        const nextPath = path.concat([(topic.title || "").trim()]);
        const children = topic.topics || [];
        if (children.length === 0) {
          rows.push({ path: nextPath, note: (topic.note || "").trim() });
          return;
        }
        for (const child of children) walk(child, nextPath);
      }
      if (sheet.topic) walk(sheet.topic, []);
      const maxDepth = rows.reduce((m, r) => Math.max(m, r.path.length), 1);
      const headers = ["中心主题"];
      for (let d = 1; d < maxDepth; d++) headers.push(`层级 ${d}`);
      headers.push("备注");
      const matrix = rows.map((r) => {
        const padded = r.path.slice();
        while (padded.length < maxDepth) padded.push("");
        padded.push(r.note);
        return padded;
      });
      result.push({
        sheetName: (sheet.title || `Sheet${i + 1}`).replace(/[\[\]:*?/\\]/g, "_").slice(0, 31),
        headers,
        rows: matrix,
      });
    }
    return result;
  }

  async function parseXmindArrayBuffer(arrayBuffer) {
    if (!global.JSZip) {
      throw new Error("JSZip 库加载失败，请检查网络连接后刷新页面。");
    }
    const zip = await global.JSZip.loadAsync(arrayBuffer);
    if (zip.file("content.json")) {
      const text = await zip.file("content.json").async("string");
      const rawSheets = JSON.parse(text);
      if (!Array.isArray(rawSheets) || rawSheets.length === 0) {
        throw new Error("content.json 内容为空，无法解析。");
      }
      return rawSheets.map((s, idx) => ({
        title: s.title || `Sheet ${idx + 1}`,
        topic: normalizeZenTopic(s.rootTopic || {}),
      }));
    }
    if (zip.file("content.xml")) {
      const xmlText = await zip.file("content.xml").async("string");
      return parseLegacyXml(xmlText);
    }
    throw new Error("未在 .xmind 压缩包中找到 content.json 或 content.xml，请确认文件是否有效。");
  }

  // Expose core functions for Node.js unit testing
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      normalizeZenTopic,
      extractPreconditionsAndStep,
      parseSheetsToTestCases,
      parseSheetsToTreeTables,
    };
    return;
  }

  // ===== Browser UI Logic =====
  const state = {
    filename: "",
    sheets: [],
    testcases: [],
    moduleCount: 0,
    treeTables: [],
    mode: "testcase",
    keyword: "",
  };

  const els = {
    dropzone: document.getElementById("dropzone"),
    fileInput: document.getElementById("fileInput"),
    dropTitle: document.getElementById("dropTitle"),
    errorBox: document.getElementById("errorBox"),
    toolbar: document.getElementById("toolbar"),
    statsText: document.getElementById("statsText"),
    searchInput: document.getElementById("searchInput"),
    tableWrap: document.getElementById("tableWrap"),
    tableHead: document.getElementById("tableHead"),
    tableBody: document.getElementById("tableBody"),
    btnExportXlsx: document.getElementById("btnExportXlsx"),
    btnExportCsv: document.getElementById("btnExportCsv"),
    btnDemo: document.getElementById("btnDemo"),
  };

  function showError(msg) {
    els.errorBox.textContent = msg;
    els.errorBox.classList.add("visible");
  }

  function clearError() {
    els.errorBox.textContent = "";
    els.errorBox.classList.remove("visible");
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getFilteredCases() {
    const kw = state.keyword.trim().toLowerCase();
    if (!kw) return state.testcases;
    return state.testcases.filter((c) =>
      [c.product, c.module, c.title, c.preconditions, c.steps, c.expected, c.priority]
        .join(" ")
        .toLowerCase()
        .includes(kw)
    );
  }

  function render() {
    if (!state.sheets.length) return;
    els.toolbar.classList.add("visible");
    els.tableWrap.classList.add("visible");

    if (state.mode === "testcase") {
      const list = getFilteredCases();
      els.statsText.innerHTML = `文件：<strong>${escapeHtml(state.filename)}</strong> · 模块 <strong>${state.moduleCount}</strong> · 用例 <strong>${list.length}</strong>${state.keyword ? ` / ${state.testcases.length}` : ""}`;
      els.tableHead.innerHTML = `<tr>
        <th>序号</th>
        <th>所属产品</th>
        <th>所属模块</th>
        <th>用例标题</th>
        <th>优先级</th>
        <th>前置条件</th>
        <th>测试步骤</th>
        <th>预期结果</th>
        <th>用例类型</th>
      </tr>`;
      els.tableBody.innerHTML = list
        .map((c, idx) => {
          const prioCls = [1, 2, 3].includes(c.priorityNum) ? `prio-${c.priorityNum}` : "prio-other";
          return `<tr>
            <td>${idx + 1}</td>
            <td>${escapeHtml(c.product)}</td>
            <td>${escapeHtml(c.module)}</td>
            <td>${escapeHtml(c.title)}</td>
            <td><span class="prio ${prioCls}">${escapeHtml(c.priority)}</span></td>
            <td>${escapeHtml(c.preconditions)}</td>
            <td>${escapeHtml(c.steps)}</td>
            <td>${escapeHtml(c.expected)}</td>
            <td>${escapeHtml(c.executionType)}</td>
          </tr>`;
        })
        .join("");
    } else {
      const first = state.treeTables[0] || { headers: ["中心主题"], rows: [] };
      const kw = state.keyword.trim().toLowerCase();
      const rows = kw
        ? first.rows.filter((r) => r.join(" ").toLowerCase().includes(kw))
        : first.rows;
      els.statsText.innerHTML = `文件：<strong>${escapeHtml(state.filename)}</strong> · 画布 <strong>${state.treeTables.length}</strong> · 分支行数 <strong>${rows.length}</strong>`;
      els.tableHead.innerHTML = `<tr>${first.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr>`;
      els.tableBody.innerHTML = rows
        .map((r) => `<tr>${r.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
        .join("");
    }
  }

  function loadParsedSheets(filename, sheets) {
    state.filename = filename;
    state.sheets = sheets;
    const parsed = parseSheetsToTestCases(sheets);
    state.testcases = parsed.cases;
    state.moduleCount = parsed.moduleCount;
    state.treeTables = parseSheetsToTreeTables(sheets);
    els.dropTitle.textContent = `已加载：${filename}（点击或拖拽可替换）`;
    render();
  }

  async function handleFile(file) {
    clearError();
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".xmind")) {
      showError("请选择后缀为 .xmind 的文件。");
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const sheets = await parseXmindArrayBuffer(buf);
      loadParsedSheets(file.name, sheets);
    } catch (err) {
      showError(`解析失败：${err.message || err}`);
    }
  }

  function exportXlsx() {
    if (!global.XLSX) {
      showError("SheetJS 库加载失败，请检查网络连接后刷新页面。");
      return;
    }
    const baseName = state.filename.replace(/\.xmind$/i, "") || "xmind_export";
    const wb = global.XLSX.utils.book_new();

    if (state.mode === "testcase") {
      const list = getFilteredCases();
      const aoa = [
        ["序号", "所属产品", "所属模块", "用例标题", "前置条件", "测试步骤", "预期结果", "优先级", "用例类型"],
        ...list.map((c, idx) => [
          idx + 1,
          c.product,
          c.module,
          c.title,
          c.preconditions,
          c.steps,
          c.expected,
          c.priority,
          c.executionType,
        ]),
      ];
      const ws = global.XLSX.utils.aoa_to_sheet(aoa);
      ws["!cols"] = [
        { wch: 7 }, { wch: 18 }, { wch: 18 }, { wch: 28 },
        { wch: 24 }, { wch: 38 }, { wch: 38 }, { wch: 12 }, { wch: 10 },
      ];
      global.XLSX.utils.book_append_sheet(wb, ws, "测试用例");
      global.XLSX.writeFile(wb, `${baseName}_测试用例.xlsx`);
    } else {
      for (const tbl of state.treeTables) {
        const ws = global.XLSX.utils.aoa_to_sheet([tbl.headers, ...tbl.rows]);
        ws["!cols"] = tbl.headers.map(() => ({ wch: 24 }));
        global.XLSX.utils.book_append_sheet(wb, ws, tbl.sheetName);
      }
      global.XLSX.writeFile(wb, `${baseName}_思维导图.xlsx`);
    }
  }

  function exportCsv() {
    const baseName = state.filename.replace(/\.xmind$/i, "") || "xmind_export";
    const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    let aoa;
    if (state.mode === "testcase") {
      const list = getFilteredCases();
      aoa = [
        ["序号", "所属产品", "所属模块", "用例标题", "前置条件", "测试步骤", "预期结果", "优先级", "用例类型"],
        ...list.map((c, idx) => [
          idx + 1, c.product, c.module, c.title, c.preconditions, c.steps, c.expected, c.priority, c.executionType,
        ]),
      ];
    } else {
      const first = state.treeTables[0] || { headers: [], rows: [] };
      aoa = [first.headers, ...first.rows];
    }
    const content = "\uFEFF" + aoa.map((row) => row.map(csvEscape).join(",")).join("\r\n");
    const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${baseName}_${state.mode === "testcase" ? "测试用例" : "思维导图"}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function loadDemo() {
    clearError();
    const demoSheets = [
      {
        title: "示例画布",
        topic: normalizeZenTopic({
          title: "智能商城系统",
          children: {
            attached: [
              {
                title: "用户登录",
                children: {
                  attached: [
                    {
                      title: "账号登录校验",
                      children: {
                        attached: [
                          {
                            title: "标题：手机号验证码正常登录\n前置：用户已注册且账号正常\n1.输入正确手机号与验证码点击登录",
                            markers: [{ markerId: "priority-1" }],
                            children: {
                              attached: [{ title: "1.登录成功并跳转到首页" }],
                            },
                          },
                          {
                            title: "前置：已进入登录页\n1.输入错误密码点击登录",
                            markers: [{ markerId: "priority-2" }],
                            children: {
                              attached: [{ title: "1.提示“账号或密码错误”" }],
                            },
                          },
                          {
                            title: "前置：账号已冻结\n1.输入被冻结账号点击登录",
                            markers: [{ markerId: "priority-3" }],
                            children: {
                              attached: [{ title: "1.禁止登录并提示账号已冻结" }],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                title: "订单管理",
                children: {
                  attached: [
                    {
                      title: "取消未支付订单",
                      children: {
                        attached: [
                          {
                            title: "前置：存在一笔待支付订单\n1.进入订单详情点击取消订单并确认",
                            labels: ["P2"],
                            children: {
                              attached: [
                                { title: "1.订单状态变更为已关闭" },
                                { title: "2.商品库存自动释放" },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        }),
      },
    ];
    loadParsedSheets("示例_测试用例.xmind", demoSheets);
  }

  els.fileInput.addEventListener("change", (e) => handleFile(e.target.files[0]));
  els.dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.dropzone.classList.add("dragover");
  });
  els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragover"));
  els.dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.dropzone.classList.remove("dragover");
    handleFile(e.dataTransfer.files[0]);
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.mode = btn.dataset.mode;
      render();
    });
  });

  els.searchInput.addEventListener("input", (e) => {
    state.keyword = e.target.value;
    render();
  });

  els.btnExportXlsx.addEventListener("click", exportXlsx);
  els.btnExportCsv.addEventListener("click", exportCsv);
  els.btnDemo.addEventListener("click", loadDemo);
})(typeof window !== "undefined" ? window : globalThis);
