/* Let AI Read Video! Web UI 前端逻辑（原生 JS，零框架）。
 * 模块：tabs / 环境能力 / 选集 / 设置联动 / 任务提交与通道锁 / 轮询退避 /
 *       任务列表（排队/取消/重试）/ 历史恢复 / 结果归组 / PDF 导出 /
 *       帧图查看器（网格/大图/恢复）/ 文字稿阅读区。
 */
(function () {
  "use strict";

  // ================= 基础工具 =================
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function toast(msg, isErr) {
    var t = el("div", "toast" + (isErr ? " err" : ""), msg);
    $("toast-box").appendChild(t);
    setTimeout(function () { t.remove(); }, 2200);
  }
  function fieldErr(id, msg) { $(id).textContent = msg || ""; }
  function debounce(fn, ms) {
    var t = null;
    return function () {
      var args = arguments;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(null, args); }, ms);
    };
  }
  function cleanPath(v) {   // U05：Windows 引号清理
    return v.trim().replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");
  }
  function apiPost(path, payload) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); });
  }
  function fmtT(seconds) {
    var ms = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
    var total = Math.floor(ms / 1000);
    var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    return (h ? h + ":" : "") + pad(m) + ":" + pad(s) +
      (ms % 1000 ? "." + String(ms % 1000).padStart(3, "0") : "");
  }
  function fmtDur(sec) {
    var t = Math.round(sec);
    var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h ? h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0")
             : m + ":" + String(s).padStart(2, "0");
  }

  // ================= 状态 =================
  var currentSource = "url";       // url | file | cache（U05）
  var currentTab = "single";       // single | multi | batch（url 来源下）
  var pollTimer = null;
  var pollDelay = 1000;            // U10 指数退避
  var laneJobs = { transcript: null, frames: null };
  var laneByJob = {};
  var jobCache = {};               // jobId → 最近快照
  var jobOrder = [];
  var renderedJobs = {};
  var resultsFeed = [];            // T03：{jobId, mediaKey, results}，按媒体键归组
  var taskRows = {};               // jobId → 最近任务快照（任务列表渲染）
  var probeInfo = null;            // U06 多P解析结果

  // ================= 标签页（U11 tablist 语义 + 方向键） =================
  function setupTabs(tablistSel, onSwitch) {
    var tabs = Array.from(document.querySelectorAll(tablistSel + " [role=tab]"));
    tabs.forEach(function (tab, i) {
      tab.addEventListener("click", function () { onSwitch(tab, tabs); });
      tab.addEventListener("keydown", function (e) {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        var next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        next.focus();
        onSwitch(next, tabs);
      });
    });
  }
  function markSelected(tab, tabs) {
    tabs.forEach(function (t) { t.setAttribute("aria-selected", t === tab ? "true" : "false"); });
  }
  setupTabs(".tabs[aria-label='来源类型']", function (tab, tabs) {
    markSelected(tab, tabs);
    currentSource = tab.dataset.source;
    ["url", "file", "cache"].forEach(function (s) { $("source-" + s).hidden = s !== currentSource; });
    updateSummary();
    savePrefs();
  });
  setupTabs(".tabs[aria-label='链接处理方式']", function (tab, tabs) {
    markSelected(tab, tabs);
    currentTab = tab.dataset.tab;
    ["single", "multi", "batch"].forEach(function (name) {
      $("panel-" + name).hidden = name !== currentTab;
    });
    updateSummary();
    savePrefs();
  });

  // ================= U09 环境能力视图 =================
  function capRow(name, value, state) {
    var tr = el("tr");
    tr.appendChild(el("td", "cap-name", name));
    var td = el("td");
    td.appendChild(el("span", "dot " + (state || "skip")));
    td.appendChild(document.createTextNode(value));
    tr.appendChild(td);
    return tr;
  }
  function renderHealth(h) {
    var box = $("env-content");
    box.innerHTML = "";
    var table = el("table");
    var t = h.tools || {}, caps = h.capabilities || {};
    function toolOk(name) { return t[name] ? "就绪" : "缺失"; }
    table.appendChild(capRow("ffmpeg / ffprobe / yt-dlp",
      ["ffmpeg", "ffprobe", "yt-dlp"].map(toolOk).join(" / "),
      t.ffmpeg && t.ffprobe ? "ok" : "err"));
    table.appendChild(capRow("抽帧能力",
      caps.frames_ready ? "可用" : "不可用（缺 ffmpeg/ffprobe，请先安装）",
      caps.frames_ready ? "ok" : "err"));
    table.appendChild(capRow("转写能力（faster-whisper）",
      caps.transcribe_ready ? "已安装" : "缺失（仅影响文字稿，纯抽帧不受影响）",
      caps.transcribe_ready ? "ok" : "warn"));
    table.appendChild(capRow("显卡检测",
      caps.gpu_detected ? "检测到：" + (caps.gpu_devices || []).join("、")
                        : (h.gpu && h.gpu.hint) || "未检测到",
      caps.gpu_detected ? "ok" : "skip"));
    table.appendChild(capRow("CUDA 运行库",
      caps.cuda_devices === null || caps.cuda_devices === undefined
        ? "未知（未安装运行库或检测失败）"
        : "可用，可见设备 " + caps.cuda_devices + " 个",
      caps.cuda_devices ? "ok" : "skip"));
    table.appendChild(capRow("模型缓存",
      caps.models_cached === null || caps.models_cached === undefined
        ? "未知"
        : (caps.models_cached.length
            ? "已缓存 " + caps.models_cached.join("、")
            : "未缓存（首次转写自动下载，约 75MB–1.5GB）"),
      caps.models_cached && caps.models_cached.length ? "ok" : "skip"));
    if (caps.models_incomplete && caps.models_incomplete.length) {
      box.appendChild(el("div", "hint", "模型文件不完整，请补齐或重新下载 " + caps.models_incomplete.join("、")));
    }
    box.appendChild(table);
    var missingCritical = !(t.ffmpeg && t.ffprobe);
    $("env-dot").className = "dot " + (missingCritical ? "err" : ((h.missing || []).length ? "warn" : "ok"));
    var strip = $("env-warn");
    if (missingCritical) {
      strip.textContent = "缺少 ffmpeg/ffprobe，抽帧不可用；点右上角「环境状态」查看安装方法。";
      strip.classList.add("show");
    } else if ((h.missing || []).length) {
      strip.textContent = "可选组件缺失：" + h.missing.join("、") + "（详见右上角「环境状态」）。";
      strip.classList.add("show");
    } else {
      strip.classList.remove("show");
    }
  }
  function fetchHealth(open) {
    fetch("/api/health").then(function (r) { return r.json(); }).then(function (h) {
      renderHealth(h);
      if (open) { $("env-panel").hidden = false; $("env-toggle").setAttribute("aria-expanded", "true"); }
    }).catch(function () {
      $("env-content").textContent = "检测失败：未知（可点「重新检测」重试）";
      $("env-dot").className = "dot warn";
    });
  }
  $("env-toggle").addEventListener("click", function () {
    var panel = $("env-panel");
    panel.hidden = !panel.hidden;
    $("env-toggle").setAttribute("aria-expanded", panel.hidden ? "false" : "true");
    if (!panel.hidden) fetchHealth(false);
  });
  $("env-recheck").addEventListener("click", function () { fetchHealth(true); });
  $("copy-install").addEventListener("click", function () {
    copyText($("install-cmd").textContent);
  });
  fetchHealth(false);

  // ================= U06 多P解析与勾选 =================
  var plChecks = [];
  $("multi-url").addEventListener("input", function () {
    probeInfo = null;
    plChecks = [];
    $("playlist-area").hidden = true;
    $("probe-status").textContent = "";
    updateSummary();
  });
  $("probe-btn").addEventListener("click", function () {
    var url = $("multi-url").value.trim();
    fieldErr("err-multi", "");
    if (!url) { fieldErr("err-multi", "请先填写视频链接"); return; }
    $("probe-btn").disabled = true;
    $("probe-status").textContent = "解析中（只探测不下载）…";
    apiPost("/api/probe", { input: url }).then(function (data) {
      $("probe-btn").disabled = false;
      if ($("multi-url").value.trim() !== url) return;
      if (!data.ok) {
        $("probe-status").textContent = "";
        fieldErr("err-multi", "解析失败：" + (data.error || "未知错误"));
        return;
      }
      probeInfo = data;
      probeInfo.sourceUrl = url;
      var pl = data.playlist;
      if (!pl || !pl.items || !pl.items.length) {
        plChecks = [];
        probeInfo.playlist = null;
        updateSummary();
        $("probe-status").textContent = "单视频：" + (data.title || "") +
          (data.duration ? "（" + Math.round(data.duration) + "s）" : "") + "，无需选集";
        $("playlist-area").hidden = true;
        return;
      }
      $("probe-status").textContent = "共 " + pl.count + " 集：" + (data.title || "");
      renderPlaylist(pl.items);
    }).catch(function (e) {
      $("probe-btn").disabled = false;
      $("probe-status").textContent = "";
      fieldErr("err-multi", "解析请求失败: " + e);
    });
  });
  function renderPlaylist(items) {
    var list = $("pl-list");
    list.innerHTML = "";
    plChecks = items.map(function (it) {
      var row = el("label", "pl-item");
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.index = it.index;
      row.appendChild(cb);
      row.appendChild(el("span", null, "第 " + it.index + " 集 " + (it.title || "")));
      row.appendChild(el("span", "pl-dur",
        typeof it.duration === "number" ? fmtDur(it.duration) : "时长未知"));
      list.appendChild(row);
      return cb;
    });
    $("playlist-area").hidden = false;   // U06：默认不全选
    updatePlSummary();
  }
  function selectedIndexes() {
    return plChecks.filter(function (c) { return c.checked; })
      .map(function (c) { return parseInt(c.dataset.index, 10); })
      .sort(function (a, b) { return a - b; });
  }
  function updatePlSummary() {
    var sel = selectedIndexes();
    $("pl-summary").textContent = sel.length
      ? "已选 " + sel.length + " 集 → " + segmentsToText(sel)
      : "未选择（勾选后才生成，不会默认全跑）";
    updateSummary();
  }
  $("pl-all").addEventListener("click", function () {
    plChecks.forEach(function (c) { c.checked = true; });
    updatePlSummary();
  });
  $("pl-none").addEventListener("click", function () {
    plChecks.forEach(function (c) { c.checked = false; });
    updatePlSummary();
  });
  $("pl-list").addEventListener("change", updatePlSummary);
  function toSegments(indexes) {
    var segs = [];
    indexes.forEach(function (i) {
      var last = segs[segs.length - 1];
      if (last && i === last[1] + 1) last[1] = i;
      else segs.push([i, i]);
    });
    return segs;
  }
  function segToExpr(seg) { return seg[0] === seg[1] ? String(seg[0]) : seg[0] + "-" + seg[1]; }
  function segmentsToText(indexes) {
    return toSegments(indexes).map(segToExpr).join(", ");
  }

  // ================= U06 批量行检查 =================
  var URLISH = /^https?:\/\/\S+$/i;
  function checkBatch() {
    var lines = $("batch-urls").value.split(/\r?\n/).map(function (s) { return s.trim(); })
      .filter(function (s) { return s; });
    var seen = {}, dup = 0, invalid = 0;
    lines.forEach(function (s) {
      if (seen[s]) dup++; else seen[s] = 1;
      if (!URLISH.test(s)) invalid++;
    });
    var parts = ["有效 " + (lines.length - invalid) + " 行"];
    if (dup) parts.push("重复 " + dup + " 行（会提醒，不强制拦截）");
    if (invalid) parts.push("无效 " + invalid + " 行");
    $("batch-check").textContent = lines.length ? parts.join(" · ") : "";
  }
  $("batch-urls").addEventListener("input", debounce(checkBatch, 300));

  // ================= U05 本地路径存在性提示 =================
  function bindPathCheck(inputId, hintId, expectKind) {
    $(inputId).addEventListener("input", debounce(function () {
      var p = cleanPath($(inputId).value);
      if (!p) { $(hintId).textContent = ""; return; }
      apiPost("/api/check_path", { path: p }).then(function (d) {
        if (cleanPath($(inputId).value) !== p) return;
        if (!d.ok || !d.exists) { $(hintId).textContent = "⚠ 路径不存在"; return; }
        if (expectKind && d.kind !== expectKind) {
          $(hintId).textContent = "⚠ 应为" + (expectKind === "dir" ? "目录" : "文件") +
            "，当前是" + (d.kind === "dir" ? "目录" : "文件");
          return;
        }
        $(hintId).textContent = "✓ 存在（" + (d.kind === "dir" ? "目录" : "文件") + "）";
        if (inputId === "file-path") probeDuration("file", p);
      }).catch(function () { $(hintId).textContent = ""; });
    }, 400));
  }
  bindPathCheck("file-path", "file-check", "file");
  bindPathCheck("cache-path", "cache-check", "dir");

  // ================= U04 设置联动 + localStorage 偏好（T01：仅存偏好） =================
  var kwEnabled = $("kw-enabled"), kwInput = $("kw-input");
  var dedupEnabled = $("dedup-enabled"), dedupSlider = $("dedup-threshold");
  var autoPdf = $("auto-pdf");
  var frameLimit = Number($("frame-count").max);
  var durationInfo = { file: null, url: null };
  function probeDuration(source, input) {
    var info = { pending: true };
    durationInfo[source] = info;
    updateSummary();
    apiPost("/api/probe", { input: input }).then(function (data) {
      if (data.ok && (data.video_duration || data.duration) > 0) info.duration = data.video_duration || data.duration;
    }).catch(function () {
      // 时长只用于估算，任务仍会用实际媒体复核。
    }).then(function () {
      info.pending = false;
      if (durationInfo[source] === info) updateSummary();
    });
  }
  $("probe-duration").addEventListener("click", function () {
    var url = $("single-url").value.trim();
    if (url) probeDuration("url", url);
  });
  ["single-url", "file-path"].forEach(function (id) {
    $(id).addEventListener("input", function () {
      durationInfo[id === "file-path" ? "file" : "url"] = null;
      updateSummary();
    });
  });
  function knownDuration() {
    if (currentSource === "url" && currentTab === "multi" && probeInfo) {
      var sel = selectedIndexes();
      if (sel.length === 1 && probeInfo.playlist) {
        var it = probeInfo.playlist.items.find(function (item) { return Number(item.index) === sel[0]; });
        return it && it.duration;
      }
      return !probeInfo.playlist ? probeInfo.duration : null;
    }
    if (currentSource === "url" && currentTab !== "single") return null;
    return (durationInfo[currentSource] || {}).duration;
  }
  function planFrames(rule, value, duration, limit) {
    var count = null, note = "", error = "";
    if (rule === "count") {
      if (!Number.isInteger(value) || value < 1 || value > limit) {
        error = "目标帧数需为 1–" + limit + " 的整数";
      } else {
        count = duration > 0 ? Math.min(value, Math.max(1, Math.floor(duration * 2 + 1e-9))) : value;
        if (count < value) note = "已按每秒最多 2 帧估算，短视频可能达不到目标帧数。";
      }
    } else if (rule === "interval") {
      if (!(value >= 0.5 && value <= 600)) error = "自定义间隔需为 0.5–600 秒";
      else if (duration > 0) {
        count = Math.ceil((duration - 0.001) / value);
        if (count > limit) {
          var suggested = Math.ceil(duration / limit * 2) / 2;
          error = "预计 " + count + " 帧，超过单集 " + limit + " 帧上限";
          note = "请" + (suggested <= 600 ? "将间隔调至 " + suggested + " 秒或" : "") + "改用目标帧数。";
        }
      }
    }
    return { count: count, note: note, error: error };
  }
  function showFrameEstimate(rule) {
    var duration = knownDuration();
    var box = $("frame-estimate"), probe = $("probe-duration");
    var single = currentSource === "url" && currentTab === "single";
    var info = (single || currentSource === "file") && durationInfo[currentSource];
    box.hidden = rule === "default";
    if (box.hidden) return;
    probe.hidden = !single || !!duration || !$("single-url").value.trim();
    probe.disabled = !!(info && info.pending);
    probe.textContent = probe.disabled ? "读取中…" : "读取时长";
    var plan = planFrames(rule, Number($("frame-" + rule).value), duration, frameLimit);
    var count = plan.count;
    var heading = duration ? "时长 " + fmtDur(duration) + " · " : "";
    var notes = plan.note ? [plan.note] : [];
    if (plan.error) heading += plan.error;
    else {
      heading += count === null ? "获取时长后逐集核算帧数" :
        (duration ? "预计 " : "每集目标 ") + count + " 帧";
      if (count && autoPdf.checked) heading += " · PDF 约 " + Math.ceil(count / 6) + " 页";
      if (info && !info.pending && !duration) notes.push("未读到时长，将在处理时核算。");
      if (count === null) notes.push("单集超过 " + frameLimit + " 帧会提示调整间隔。");
      if (count >= 500) notes.push("帧数较多，处理时间和磁盘占用会增加。");
      if (count && (keywordRequested() || dedupEnabled.checked)) notes.push("估算未计入关键字补帧和去重。");
    }
    box.classList.toggle("warn", !!(plan.error || plan.note || count >= 500));
    $("estimate-total").textContent = heading;
    $("estimate-note").textContent = notes.join(" ");
  }
  function keywordRequested() { return kwEnabled.checked && !!kwInput.value.trim(); }
  function currentRule() { return document.querySelector('input[name="frame-rule"]:checked').value; }
  function currentModel() { return document.querySelector('input[name="model"]:checked').value; }
  kwEnabled.addEventListener("change", function () {
    kwInput.disabled = !kwEnabled.checked;
    fieldErr("err-kw", "");
    updateButtons();
    updateSummary();
    savePrefs();
  });
  kwInput.addEventListener("input", function () { updateButtons(); updateSummary(); savePrefs(); });
  dedupEnabled.addEventListener("change", function () {
    dedupSlider.disabled = !dedupEnabled.checked;
    updateSummary();
    savePrefs();
  });
  document.querySelectorAll('input[name="frame-rule"]').forEach(function (r) {
    r.addEventListener("change", function () {
      var sel = currentRule();
      $("frame-count").disabled = sel !== "count";
      $("frame-interval").disabled = sel !== "interval";
      updateSummary();
      savePrefs();
    });
  });
  document.querySelectorAll('input[name="model"]').forEach(function (r) {
    r.addEventListener("change", function () { savePrefs(); });
  });
  autoPdf.addEventListener("change", function () { updateSummary(); savePrefs(); });
  ["frame-count", "frame-interval"].forEach(function (id) {
    $(id).addEventListener("input", function () { updateSummary(); savePrefs(); });
  });
  dedupSlider.addEventListener("input", function () {
    $("dedup-val").textContent = dedupSlider.value + "%";
    updateSummary();
    savePrefs();
  });
  function sourceLabel() {
    if (currentSource === "file") return "本地文件";
    if (currentSource === "cache") return "B站缓存";
    return { single: "单个视频", multi: "多P", batch: "批量" }[currentTab];
  }
  function updateSummary() {
    var parts = [sourceLabel()];
    var rule = currentRule();
    if (rule === "count") parts.push("目标 " + ($("frame-count").value || "?") + " 帧");
    else if (rule === "interval") parts.push("每 " + ($("frame-interval").value || "?") + "s 一帧");
    else parts.push("正常截取");
    parts.push($("frame-width").value + " px");
    if (dedupEnabled.checked) parts.push("去重 " + dedupSlider.value + "%");
    if (kwEnabled.checked) {
      var kw = kwInput.value.trim();
      parts.push(kw ? "关键字：" + kw.split(/[\s,，、]+/).slice(0, 3).join("/")
        : "关键字（未填写）");
    }
    $("settings-summary").textContent = "当前设置：" + parts.join(" · ");
    fieldErr("err-frame-rule", "");
    showFrameEstimate(rule);
  }
  function savePrefs() {
    // T01：localStorage 只存表单偏好，不作任务记录
    try {
      localStorage.setItem("vw-prefs", JSON.stringify({
        source: currentSource, tab: currentTab, rule: currentRule(),
        frame_count: $("frame-count").value, frame_interval: $("frame-interval").value,
        frame_width: $("frame-width").value,
        model: currentModel(), auto_pdf: autoPdf.checked,
        kw_on: kwEnabled.checked, kw: kwInput.value,
        dedup_on: dedupEnabled.checked, dedup_t: dedupSlider.value
      }));
    } catch (e) { /* 隐私模式等场景忽略 */ }
  }
  function loadPrefs() {
    var p;
    try { p = JSON.parse(localStorage.getItem("vw-prefs") || "null"); } catch (e) { p = null; }
    if (!p) return;
    if (p.source && document.querySelector('[data-source="' + p.source + '"]')) {
      document.querySelector('[data-source="' + p.source + '"]').click();
    }
    if (p.tab && document.querySelector('[data-tab="' + p.tab + '"]')) {
      document.querySelector('[data-tab="' + p.tab + '"]').click();
    }
    if (p.rule && document.querySelector('input[name="frame-rule"][value="' + p.rule + '"]')) {
      document.querySelector('input[name="frame-rule"][value="' + p.rule + '"]').click();
    }
    if (p.frame_count) $("frame-count").value = p.frame_count;
    if (p.frame_interval) $("frame-interval").value = p.frame_interval;
    if (["512", "768", "1024"].indexOf(String(p.frame_width)) >= 0) $("frame-width").value = p.frame_width;
    // 直接置 checked，不用 click()：避免恢复中途触发 change 事件覆盖存储值
    if (["tiny", "small", "medium"].indexOf(String(p.model)) >= 0) {
      document.querySelector('input[name="model"][value="' + p.model + '"]').checked = true;
    }
    if (typeof p.auto_pdf === "boolean") autoPdf.checked = p.auto_pdf;
    if (typeof p.kw === "string") kwInput.value = p.kw;
    if (p.kw_on) { kwEnabled.checked = true; kwInput.disabled = false; }
    if (p.dedup_on) { dedupEnabled.checked = true; dedupSlider.disabled = false; }
    if (p.dedup_t) { dedupSlider.value = p.dedup_t; $("dedup-val").textContent = p.dedup_t + "%"; }
    updateSummary();
    updateButtons();
    // 上面的 tab/radio 点击会触发 savePrefs；恢复完后重写完整偏好，避免第二次刷新回默认。
    savePrefs();
  }

  // ================= 进度条 =================
  $("frame-width").addEventListener("change", function () { updateSummary(); savePrefs(); });
  var LANES = {
    transcript: { name: "文字稿", fill: $("fill-transcript"), pct: $("pct-transcript"),
      stage: $("stage-transcript"), bar: $("bar-transcript") },
    frames: { name: "关键帧", fill: $("fill-frames"), pct: $("pct-frames"),
      stage: $("stage-frames"), bar: $("bar-frames") }
  };
  function renderLane(lane, ch) {
    var L = LANES[lane];
    var state = ch ? ch.state : "idle";
    var pct = ch && typeof ch.percent === "number" ? ch.percent : null;
    if (state === "running" && pct === null) {
      L.fill.className = "fill indeterminate";
      L.fill.style.width = "30%";
    } else {
      L.fill.className = "fill " + state;
      L.fill.style.width = (pct || 0) + "%";
    }
    L.pct.textContent = (pct === null || state === "idle" || state === "skipped")
      ? "" : Math.round(pct) + "%";
    L.stage.textContent = ch ? (ch.stage || "") : "空闲";
    L.stage.className = "lane-stage " + state;
    L.bar.setAttribute("aria-valuenow", pct === null ? 0 : Math.round(pct));
    L.bar.setAttribute("aria-valuetext", L.stage.textContent);
  }

  // ================= 按钮通道锁（C08） =================
  var actionButtons = document.querySelectorAll("[data-action]");
  var submittingAction = null;
  function requiredChannels(action) {
    if (action === "transcript") return ["transcript"];
    if (action === "frames") return keywordRequested() ? ["transcript", "frames"] : ["frames"];
    return ["transcript", "frames"];
  }
  function updateButtons() {
    actionButtons.forEach(function (btn) {
      var action = btn.dataset.action;
      var lanes = requiredChannels(action);
      var busyLane = null;
      lanes.forEach(function (l) { if (laneJobs[l] && !busyLane) busyLane = l; });
      btn.disabled = !!submittingAction || !!busyLane;
      if (submittingAction) btn.title = "提交中…";
      else if (busyLane) {
        btn.title = (busyLane === "transcript" && action !== "transcript")
          ? "等待文字稿完成（关键字定位依赖文字稿）"
          : LANES[busyLane].name + "通道在跑";
      } else btn.title = "";
    });
  }

  // ================= 任务提交 =================
  var logEl = $("log"), resultsEl = $("results");

  function buildPayload(action) {
    var payload = {
      want_transcript: action !== "frames",
      want_frames: action !== "transcript"
    };
    if (currentSource === "file") {
      payload.mode = "single";
      payload.url = cleanPath($("file-path").value);
    } else if (currentSource === "cache") {
      payload.mode = "single";
      payload.url = cleanPath($("cache-path").value);
    } else if (currentTab === "single") {
      payload.mode = "single";
      payload.url = $("single-url").value.trim();
    } else if (currentTab === "multi") {
      var sel = selectedIndexes();
      if (sel.length) {
        var segs = toSegments(sel);
        if (segs.length === 1) {
          payload.mode = "multi";
          payload.url = $("multi-url").value.trim();
          payload.item = segToExpr(segs[0]);
        } else {
          payload.mode = "batch";
          var url = $("multi-url").value.trim();
          payload.urls = segs.map(function (s) { return { url: url, item: segToExpr(s) }; });
        }
      } else {
        payload.mode = "multi";
        payload.url = $("multi-url").value.trim();
        payload.item = $("multi-item").value.trim();
        if (!payload.item && probeInfo && probeInfo.sourceUrl === payload.url && !probeInfo.playlist) {
          payload.mode = "single";
          delete payload.item;
        }
      }
    } else {
      payload.mode = "batch";
      payload.urls = $("batch-urls").value.split(/\r?\n/)
        .map(function (s) { return s.trim(); }).filter(function (s) { return s; });
    }
    // 转写模型只影响文字稿：纯关键帧任务不带 model（对称于纯文字稿不带帧参数）
    if (!payload.want_frames) {
      if (payload.want_transcript) payload.model = currentModel();
      return payload;
    }
    var rule = currentRule();
    payload.frame_rule = { type: rule };
    payload.frame_width = Number($("frame-width").value);
    if (rule === "count") payload.frame_rule.value = $("frame-count").value.trim();
    else if (rule === "interval") payload.frame_rule.value = $("frame-interval").value.trim();
    if (kwEnabled.checked) {
      payload.keyword = kwInput.value.trim();
      if (payload.keyword && !payload.want_transcript) payload.want_transcript = true;
    }
    // 关键字定位会自动补选文字稿，model 的判断必须放在补选之后
    if (payload.want_transcript) payload.model = currentModel();
    payload.dedup = { enabled: dedupEnabled.checked,
                      threshold: parseInt(dedupSlider.value, 10) / 100 };
    payload.auto_pdf = autoPdf.checked;
    return payload;
  }

  function clientValidate(payload, action) {
    if (currentSource === "file") {
      if (!payload.url) { fieldErr("err-file", "请填写本地文件路径"); return false; }
    } else if (currentSource === "cache") {
      if (!payload.url) { fieldErr("err-cache", "请填写缓存目录路径"); return false; }
    } else if (payload.mode === "batch") {
      if (!payload.urls.length) { fieldErr("err-batch", "请粘贴至少一个视频链接（每行一个）"); return false; }
    } else if (payload.mode === "multi") {
      if (!payload.url) { fieldErr("err-multi", "请填写视频链接"); return false; }
      if (!payload.item) {
        fieldErr("err-multi", "请先「解析分P」勾选，或手填集数范围（不会默认全部处理）");
        return false;
      }
    } else if (!payload.url) {
      fieldErr("err-single", "请填写视频链接");
      return false;
    }
    // U04：只生成文字稿且不做关键字帧时，不校验无关抽帧设置
    var needFramesCheck = payload.want_frames;
    if (needFramesCheck) {
      if (payload.frame_rule.type !== "default") {
        var value = Number(payload.frame_rule.value);
        var plan = planFrames(payload.frame_rule.type, value, knownDuration(), frameLimit);
        if (plan.error) {
          fieldErr("err-frame-rule", plan.error + " " + plan.note);
          return false;
        }
        payload.frame_rule.value = value;
      }
      if (kwEnabled.checked && !payload.keyword) {
        fieldErr("err-kw", "已启用关键字定位，请填写关键字");
        return false;
      }
    }
    ["err-single", "err-multi", "err-batch", "err-file", "err-cache",
     "err-frame-rule", "err-kw", "err-actions"].forEach(function (id) { fieldErr(id, ""); });
    return true;
  }

  actionButtons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      var action = btn.dataset.action;
      if (submittingAction) return;
      var payload = buildPayload(action);
      if (!clientValidate(payload, action)) return;
      submitPayload(payload, action);
    });
  });

  function submitPayload(payload, action) {
    var lanes = [];
    if (payload.want_transcript || (payload.want_frames && payload.keyword)) lanes.push("transcript");
    if (payload.want_frames) lanes.push("frames");
    for (var i = 0; i < lanes.length; i++) {
      if (laneJobs[lanes[i]]) { updateButtons(); return; }   // C08 覆盖保护
    }
    submittingAction = action || "both";
    updateButtons();
    apiPost("/api/jobs", payload).then(function (data) {
      if (!data.ok) { fieldErr("err-actions", data.error || "任务创建失败"); return; }
      attachJob(data.job_id, payload, lanes);
      startPolling();
    }).catch(function (e) { fieldErr("err-actions", "请求失败: " + e); })
      .finally(function () {
        submittingAction = null;
        updateButtons();
      });
  }

  function attachJob(jobId, payload, lanes) {
    var wasIdle = !activeJobIds().length;
    lanes.forEach(function (l) { laneJobs[l] = jobId; });
    laneByJob[jobId] = lanes;
    if (wasIdle) { jobOrder = []; jobCache = {}; }
    if (jobOrder.indexOf(jobId) < 0) jobOrder.push(jobId);
    updateButtons();
  }

  // ================= 轮询（U10：退避 + 404 终结） =================
  function activeJobIds() {
    return Object.keys(laneByJob);
  }
  function renderLogs() {
    // 多通道可以归属同一个 job，按 jobOrder 每个任务只渲染一次。
    var atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    var lines = [];
    jobOrder.forEach(function (id) {
      var job = jobCache[id];
      if (!job) return;
      if (jobOrder.length > 1) lines.push("—— 任务 " + id + " ——");
      Array.prototype.push.apply(lines, job.log || []);
    });
    logEl.textContent = lines.length ? lines.join("\n") : "等待任务日志…";
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
  }
  function startPolling() {
    if (!pollTimer) { pollTimer = true; pollTick(); }
  }
  function pollTick() {
    var ids = activeJobIds();
    if (!ids.length) { pollTimer = null; renderTaskList(); return; }
    var pending = ids.length;
    ids.forEach(function (id) {
      fetch("/api/jobs/" + id).then(function (r) {
        if (r.status === 404) {
          jobCache[id] = jobCache[id] || { log: [] };
          finishJob(id, { ok: false, status: "error", results: [],
                          error: "任务不存在（服务可能已重启）" });
          renderLogs();
          return null;
        }
        return r.json();
      }).then(function (job) {
        if (!job || !job.ok) return;
        $("conn-lost").hidden = true;
        pollDelay = 1000;
        jobCache[id] = job;
        taskRows[id] = job;
        (laneByJob[id] || []).forEach(function (lane) {
          if (laneJobs[lane] === id && job.progress && job.progress[lane]) renderLane(lane, job.progress[lane]);
        });
        renderLogs();
        renderTaskList();
        if (job.status !== "running" && job.status !== "queued" && job.status !== "cancelling") {
          finishJob(id, job);
        }
      }).catch(function (err) {
        console.error("任务更新失败", err);
        $("conn-lost").hidden = false;
        pollDelay = Math.min(pollDelay * 2, 10000);   // U10 指数退避
      }).finally(function () {
        if (--pending === 0) pollTimer = setTimeout(pollTick, pollDelay);
      });
    });
  }

  var STATUS_TEXT = {
    queued: "排队中", running: "运行中", cancelling: "取消中", cancelled: "已取消",
    done: "完成", partial: "部分完成", error: "失败", interrupted: "已中断（服务重启）"
  };
  var STATUS_DOT = { done: "ok", error: "err", partial: "warn", cancelled: "skip",
                     interrupted: "warn" };

  function finishJob(id, job) {
    taskRows[id] = job;
    if (!renderedJobs[id]) {
      renderedJobs[id] = true;
      feedResults(id, job);
      if (job.status === "partial") toast(job.error || "部分完成", true);
      if (job.status === "error" && job.error) toast(job.error, true);
      if (job.status === "cancelled") toast("任务已取消");
      if (job.status === "interrupted") toast("任务已中断（服务重启）", true);
    }
    var released = laneByJob[id] || [];
    delete laneByJob[id];
    released.forEach(function (lane) {
      if (laneJobs[lane] === id) {
        laneJobs[lane] = activeJobIds().find(function (other) {
          return laneByJob[other].indexOf(lane) >= 0;
        }) || null;
      }
    });
    updateButtons();
    renderTaskList();
  }

  // ================= 任务列表（T01/T02：排队位置 + 取消 + 重试） =================
  function renderTaskList() {
    var box = $("task-list");
    box.innerHTML = "";
    var ids = Object.keys(taskRows);
    if (!ids.length) return;
    // 活动任务在前（按 jobOrder），其余按创建时间倒序
    ids.sort(function (a, b) {
      var sa = taskRows[a].status, sb = taskRows[b].status;
      var aActive = (sa === "running" || sa === "queued" || sa === "cancelling") ? 0 : 1;
      var bActive = (sb === "running" || sb === "queued" || sb === "cancelling") ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return String(taskRows[b].created_at || "").localeCompare(String(taskRows[a].created_at || ""));
    });
    ids.forEach(function (id) {
      var job = taskRows[id];
      var row = el("div", "task-row");
      row.appendChild(el("span", "dot " + (STATUS_DOT[job.status] || "skip")));
      var firstTitle = null;
      (job.results || []).forEach(function (r) { if (!firstTitle && r.title) firstTitle = r.title; });
      var params = job.params || {};
      var name = firstTitle || (params.urls && params.urls[0]
        ? (typeof params.urls[0] === "string" ? params.urls[0] : params.urls[0].url)
        : id);
      row.appendChild(el("span", "task-title", String(name))).title = String(name);
      var st = STATUS_TEXT[job.status] || job.status;
      if (job.status === "queued" && job.queue_position) st += " #" + job.queue_position;
      row.appendChild(el("span", "task-status", st));
      if (job.status === "running" || job.status === "queued") {
        var cancelBtn = el("button", "btn small danger", "取消");
        cancelBtn.addEventListener("click", function () { cancelJob(id); });
        row.appendChild(cancelBtn);
      }
      if (job.status === "error" || job.status === "cancelled" || job.status === "interrupted") {
        var retryBtn = el("button", "btn small", "重试");
        retryBtn.addEventListener("click", function () { retryJob(id); });
        row.appendChild(retryBtn);
      }
      box.appendChild(row);
    });
  }

  function cancelJob(id) {
    apiPost("/api/jobs/" + id + "/cancel", {}).then(function (d) {
      if (!d.ok) toast(d.error || "取消失败", true);
    }).catch(function (e) { toast("取消请求失败: " + e, true); });
  }

  function retryJob(id) {
    // T04：以相同参数新建任务
    var job = taskRows[id];
    if (!job || !job.params) { toast("缺少任务参数，无法重试", true); return; }
    var p = Object.assign({}, job.params);
    if (p.requires_url) {
      toast("历史记录已隐藏链接参数，请重新粘贴完整链接后提交。", true);
      return;
    }
    if (p.mode !== "batch" && !p.url && p.urls && p.urls.length) {
      p.url = typeof p.urls[0] === "string" ? p.urls[0] : p.urls[0].url;
    }
    var action = p.want_transcript && p.want_frames ? "both"
      : (p.want_transcript ? "transcript" : "frames");
    submitPayload(p, action);
  }

  // ================= T01 历史恢复 =================
  var historyOffset = 0;
  $("history-more").addEventListener("click", loadHistory);
  function loadHistory() {
    var more = $("history-more");
    if (more.disabled) return;
    more.disabled = true;
    fetch("/api/jobs?limit=10&offset=" + historyOffset).then(function (r) { return r.json(); }).then(function (data) {
      if (!data.ok) throw new Error(data.error || "读取历史失败");
      var page = data.jobs || [];
      historyOffset += page.length;
      more.hidden = !data.has_more;
      var changed = false;
      var seen = new Set();
      (data.active || []).concat(page).forEach(function (job) {
        if (seen.has(job.job_id) || renderedJobs[job.job_id]) return;
        seen.add(job.job_id);
        taskRows[job.job_id] = job;
        if (job.status === "running" || job.status === "queued" || job.status === "cancelling") {
          // 同一会话刷新：恢复通道与轮询
          var lanes = [];
          if (job.params && job.params.want_transcript) lanes.push("transcript");
          if (job.params && job.params.want_frames) lanes.push("frames");
          laneByJob[job.job_id] = lanes;
          lanes.forEach(function (l) { laneJobs[l] = job.job_id; });
          if (jobOrder.indexOf(job.job_id) < 0) jobOrder.push(job.job_id);
          jobCache[job.job_id] = job;
          lanes.forEach(function (l) {
            if (job.progress && job.progress[l]) renderLane(l, job.progress[l]);
          });
        } else {
          // 完成/部分完成/中断：结果区恢复（产物还在磁盘）
          renderedJobs[job.job_id] = true;
          feedResults(job.job_id, job, true);
          changed = true;
        }
      });
      if (changed) renderResults();
      renderTaskList();
      updateButtons();
      if (activeJobIds().length) startPolling();
    }).catch(function () {
      more.hidden = false;
      toast("历史记录加载失败，可点击加载更多重试。", true);
    }).finally(function () { more.disabled = false; });
  }

  // ================= T03 结果归组 =================
  function feedResults(jobId, job, deferRender) {
    var results = job.results || [];
    if (!results.length && !job.error) return;
    resultsFeed.push({
      jobId: jobId,
      mediaKey: job.media_key || ("job:" + jobId),
      error: (job.status === "error" || job.status === "interrupted") ? job.error : null,
      status: job.status,
      createdAt: job.created_at || "",
      results: results
    });
    resultsFeed.sort(function (a, b) { return b.createdAt.localeCompare(a.createdAt); });
    if (!deferRender) renderResults();
  }

  function renderResults() {
    resultsEl.innerHTML = "";
    var groups = [], seen = {};
    resultsFeed.forEach(function (feed) {
      var k = feed.mediaKey;
      if (!seen[k]) { seen[k] = { key: k, feeds: [] }; groups.push(seen[k]); }
      seen[k].feeds.push(feed);
    });
    groups.forEach(function (g) { resultsEl.appendChild(renderGroup(g)); });
  }

  function renderGroup(g) {
    var card = el("div", "group-card");
    var title = el("div", "group-title");
    var firstOk = null, firstTitle = null;
    g.feeds.forEach(function (f) {
      (f.results || []).forEach(function (r) {
        if (!firstOk && r.ok) firstOk = r;
        if (!firstTitle && r.title) firstTitle = r.title;
      });
    });
    title.appendChild(el("span", "dot " + (firstOk ? "ok" : "err")));
    title.appendChild(document.createTextNode(firstTitle || "未命名来源"));
    card.appendChild(title);
    g.feeds.forEach(function (feed) {
      if (feed.error) {
        card.appendChild(el("div", "row status-err",
          (STATUS_TEXT[feed.status] || "失败") + "：" + feed.error));
      }
      (feed.results || []).forEach(function (r) {
        card.appendChild(renderResultRow(r, feed.jobId));
      });
    });
    return card;
  }

  function renderResultRow(r, jobId) {
    var box = el("div", "result-row");
    var title = el("div", "title");
    title.appendChild(el("span", "dot " + (r.ok ? "ok" : "err")));
    title.appendChild(document.createTextNode(r.title || r.url || "未命名"));
    box.appendChild(title);
    if (!r.ok && r.error) {
      var errRow = el("div", "row status-err", "错误：" + r.error);
      box.appendChild(errRow);
      if (r.download_error && r.download_error.hint) {
        box.appendChild(el("div", "row hint", "建议：" + r.download_error.hint));
      }
      var retryBtn = el("button", "btn small", "重试");
      retryBtn.addEventListener("click", function () { retryJob(jobId); });
      box.appendChild(el("div", "row")).appendChild(retryBtn);
    }
    if (r.reused_from) {
      box.appendChild(el("div", "row hint", "复用同源媒体（免重复下载）"));
    }
    if (r.frame_notice) box.appendChild(el("div", "row frame-notice", r.frame_notice));
    if (r.run_dir) {
      var row = el("div", "row");
      row.appendChild(el("span", null, "产物目录："));
      var pathSpan = el("span", "path", r.run_dir);
      pathSpan.title = r.run_dir;
      row.appendChild(pathSpan);
      var copyBtn = el("button", "link-btn", "复制路径");
      copyBtn.addEventListener("click", function () { copyText(r.run_dir); });
      row.appendChild(copyBtn);
      box.appendChild(row);
    }
    var links = el("div", "row");
    var friendly = r.friendly || {};
    var available = r.availability || {};
    var transcriptPath = available.transcript_path || friendly.transcript_txt || r.transcript_txt;
    var framesPath = available.frames_path || friendly.frames_dir || r.frames_dir;
    var arts = r.artifacts || {};
    var tOk = arts.transcript ? arts.transcript.status === "succeeded" : !!transcriptPath;
    var fOk = arts.frames ? arts.frames.status === "succeeded" : !!framesPath;
    if (transcriptPath && tOk) {
      if (available.transcript !== false) {
        var a = el("a", null, "预览文字稿");
        a.href = "/api/files?path=" + encodeURIComponent(transcriptPath);
        a.target = "_blank";
        links.appendChild(a);
      } else links.appendChild(el("span", "hint", "文字稿：文件已移动或不存在"));
      // U07：阅读区入口（结构化 segments + 搜索/联动帧图）
      var readerBtn = el("button", "link-btn", "阅读文字稿");
      readerBtn.disabled = available.transcript === false;
      if (readerBtn.disabled) readerBtn.title = available.reason;
      readerBtn.addEventListener("click", function () { openReader(r, readerBtn); });
      links.appendChild(readerBtn);
    }
    if (framesPath && fOk) {
      var fbText, fbNote = null;
      if (r.dedup) {
        fbText = "浏览关键帧（" + r.dedup.kept_count + " 张）";
        if (r.dedup.dropped_count > 0) {
          fbNote = "原始 " + r.dedup.total_count + "，隐藏 " + r.dedup.dropped_count;
        }
      } else {
        var frameCount = (friendly.frame_count !== undefined) ? friendly.frame_count : r.frame_count;
        fbText = "浏览关键帧" + (typeof frameCount === "number" ? "（" + frameCount + " 帧）" : "");
      }
      var fb = el("button", "link-btn", fbText);
      fb.disabled = available.frames === false;
      if (fb.disabled) {
        fb.title = available.reason;
        links.appendChild(el("span", "hint", "关键帧：文件已移动或不存在"));
      }
      fb.addEventListener("click", function () {
        openFrames(framesPath, r.frames_json, r.run_dir, fb);
      });
      links.appendChild(fb);
      if (fbNote) links.appendChild(el("span", "hint", fbNote));
    }
    if (r.ok && r.run_dir && framesPath && fOk) {
      links.appendChild(makeExportPdfButton(r.run_dir, available.pdf !== false));
    }
    if (links.childNodes.length) box.appendChild(links);
    if (r.ok && ((arts.transcript || {}).status === "failed" || (arts.frames || {}).status === "failed"
                || (tOk && available.transcript === false) || (fOk && available.frames === false))) {
      var retry = el("button", "btn small", "重新生成");
      retry.addEventListener("click", function () { retryJob(jobId); });
      box.appendChild(el("div", "row")).appendChild(retry);
    }
    ["transcript", "frames"].forEach(function (k) {
      var art = arts[k];
      if (!art || art.status === "succeeded") return;
      var name = k === "transcript" ? "文字稿" : "关键帧";
      var label = { skipped: "已跳过", empty: "空结果", failed: "失败" }[art.status] || art.status;
      var row = el("div", "row");
      row.appendChild(el("span", "dot " + (art.status === "failed" ? "err" : "skip")));
      row.appendChild(document.createTextNode(
        name + "：" + label + (art.reason ? "（" + art.reason + "）" : "")));
      box.appendChild(row);
    });
    [r.keyword_warning, r.pdf_notice].forEach(function (notice) {
      if (notice) box.appendChild(el("div", "row", notice));
    });
    if (r.keyword) {
      box.appendChild(el("div", "row",
        "关键字命中 " + (r.keyword.total_matched === undefined ? r.keyword.matched : r.keyword.total_matched) +
        " 句，取样 " + r.keyword.matched + " 处，新增 " + r.keyword.added + " 帧"));
      if (r.keyword_report) box.appendChild(makeKeywordDetails(r));
    }
    if (r.dedup) {
      var dd = el("div", "row", "去重：保留 " + r.dedup.kept_count + " / 剔除 " + r.dedup.dropped_count);
      dd.dataset.dedupFor = r.run_dir || "";
      box.appendChild(dd);
    }
    return box;
  }

  // ================= 导出 PDF =================
  function makeExportPdfButton(runDir, available) {
    var group = el("span", "pdf-actions");
    var layout = el("select", "pdf-layout");
    layout.setAttribute("aria-label", "PDF 每页帧数");
    [6, 2, 1].forEach(function (n) {
      var option = el("option", null, "每页 " + n + " 帧");
      option.value = n;
      layout.appendChild(option);
    });
    var btn = el("button", "link-btn", "导出PDF");
    if (available === false) {
      btn.disabled = true;
      layout.disabled = true;
      btn.title = "文件已移动或不存在";
    }
    group.appendChild(layout);
    group.appendChild(btn);
    var pdfLink = null, errSpan = null;
    btn.addEventListener("click", function () {
      btn.disabled = true;
      layout.disabled = true;
      btn.textContent = "导出中…";
      apiPost("/api/export_pdf", { run_dir: runDir, per_page: Number(layout.value) }).then(function (data) {
        btn.disabled = false;
        layout.disabled = false;
        btn.textContent = "导出PDF";
        if (!data.ok) {
          if (!errSpan) {
            errSpan = el("span", "field-err");
            btn.parentNode.appendChild(errSpan);
          }
          errSpan.textContent = "导出失败：" + (data.error || "未知错误");
          return;
        }
        if (errSpan) errSpan.textContent = "";
        if (!pdfLink) {
          pdfLink = el("a", null, "关键帧.pdf");
          pdfLink.target = "_blank";
          btn.parentNode.insertBefore(pdfLink, btn.nextSibling);
        }
        pdfLink.href = "/api/files?path=" + encodeURIComponent(data.pdf) + "&v=" + Date.now();
        pdfLink.textContent = "查看 PDF（" + data.pages + " 页）";
        toast("PDF 已生成，每页 " + data.per_page + " 帧" +
          (data.unreadable ? "，跳过 " + data.unreadable + " 张缺失或无法读取的图片" : ""), !!data.unreadable);
      }).catch(function (e) {
        btn.disabled = false;
        layout.disabled = false;
        btn.textContent = "导出PDF";
        toast("导出失败: " + e, true);
      });
    });
    return group;
  }

  function makeKeywordDetails(r) {
    var details = el("details", "keyword-details");
    details.appendChild(el("summary", null, "查看关键字命中明细"));
    var content = el("div", "keyword-content");
    details.appendChild(content);
    var loaded = false;
    details.addEventListener("toggle", function () {
      if (!details.open || loaded) return;
      loaded = true;
      content.textContent = "读取明细…";
      fetch("/api/files?path=" + encodeURIComponent(r.keyword_report)).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      }).then(function (report) {
        content.textContent = "";
        content.appendChild(el("p", "hint", report.total_matched + " 句命中，取样 " + report.sampled_count +
          " 处。定位采用句子中点；同句重复词和多词不重复取帧。"));
        var reasons = { too_close: "与上一命中相距不足 1 秒", sample_limit: "超过 60 处，均匀取样未选中",
          out_of_range: "超出画面时长", invalid_time: "句子时间无效", no_video: "无可用视频", extraction_failed: "补帧失败",
          added: "新增帧", reused: "复用已有帧", frame_unavailable: "未取到可用帧" };
        if (!report.hits.length) content.appendChild(el("p", "hint", "文字稿中没有匹配句子，请检查关键字拼写或转写内容。"));
        var shown = 0;
        var list = el("div"); content.appendChild(list);
        var more = el("button", "link-btn", "继续显示 60 条");
        function appendPage() {
          report.hits.slice(shown, shown + 60).forEach(function (hit) {
            var row = el("div", "keyword-hit");
            row.appendChild(el("span", "hint", (hit.t === null ? "时间未知" : fmtT(hit.t)) +
              " · " + hit.keywords.join(" / ") + " · " + (reasons[hit.reason] || hit.reason)));
            row.appendChild(el("p", null, hit.sentence));
            if (hit.context_before || hit.context_after) row.appendChild(el("p", "hint",
              "前后文：" + [hit.context_before, hit.context_after].filter(Boolean).join(" / ")));
            if (hit.frame) {
              var image = el("a", null, "查看对应帧");
              image.href = "/api/files?path=" + encodeURIComponent(r.run_dir + "/frames/" + hit.frame);
              image.target = "_blank"; row.appendChild(image);
            }
            list.appendChild(row);
          });
          shown += 60; more.hidden = shown >= report.hits.length;
        }
        more.addEventListener("click", appendPage); content.appendChild(more); appendPage();
      }).catch(function (err) { loaded = false; content.textContent = "读取失败，收起后可重试：" + err.message; });
    });
    return details;
  }

  // ================= 复制 =================
  function copyText(text) {
    function ok() { toast("已复制"); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(ok, function () { fallbackCopy(text); ok(); });
    } else { fallbackCopy(text); ok(); }
  }
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) { /* 忽略 */ }
    document.body.removeChild(ta);
  }

  // ================= 通用浮层（U11：Escape/焦点约束/焦点还原） =================
  var openDialogs = [];
  function makeDialog(overlayId, dialogId, closeId, escapeHook) {
    var overlay = $(overlayId), dialog = $(dialogId);
    var lastTrigger = null;
    function onKeys(e) {
      if (openDialogs[openDialogs.length - 1] !== overlay) return;
      if (e.key === "Escape") {
        e.preventDefault();
        // U08：Escape 逐级退出（如先看图大图 → 网格 → 关闭）
        if (escapeHook && escapeHook() === "handled") return;
        api.close();
        return;
      }
      if (e.key !== "Tab") return;
      var focusables = dialog.querySelectorAll("button, a[href], input, [tabindex='-1']");
      var list = Array.prototype.filter.call(focusables, function (n) {
        return !n.disabled && n.offsetParent !== null;
      });
      if (!list.length) return;
      var first = list[0], last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    var api = {
      open: function (trigger) {
        if (openDialogs.includes(overlay)) return;
        lastTrigger = trigger || document.activeElement;
        if (openDialogs.length) openDialogs[openDialogs.length - 1].classList.remove("show");
        openDialogs.push(overlay);
        overlay.classList.add("show");
        document.addEventListener("keydown", onKeys, true);
        dialog.focus();
      },
      close: function () {
        if (openDialogs[openDialogs.length - 1] !== overlay) return;
        openDialogs.pop();
        overlay.classList.remove("show");
        if (openDialogs.length) openDialogs[openDialogs.length - 1].classList.add("show");
        document.removeEventListener("keydown", onKeys, true);
        if (lastTrigger) { lastTrigger.focus(); lastTrigger = null; }
      },
      isOpen: function () { return overlay.classList.contains("show"); }
    };
    $(closeId).addEventListener("click", api.close);
    overlay.addEventListener("click", function (e) { if (e.target === overlay) api.close(); });
    return api;
  }

  var framesDialog = makeDialog("frames-overlay", "frames-dialog", "frames-close",
    function () {
      // Escape 逐级：大图 → 网格；网格 → 关闭（返回 undefined 让默认 close 接管）
      if (!bigBox.hidden) { backToGrid(); return "handled"; }
      return undefined;
    });
  var readerDialog = makeDialog("reader-overlay", "reader-dialog", "reader-close");

  // ================= U08 帧图查看器（网格/大图/筛选/恢复） =================
  var pageSize = 60;
  var viewer = { entries: null, dir: null, runDir: null, showHidden: false, bigIdx: -1, page: 0 };
  var grid = $("frames-grid"), bigBox = $("frames-big"), bigImg = $("big-img");

  function visibleEntries() {
    if (!viewer.entries) return [];
    return viewer.entries.filter(function (e) { return viewer.showHidden || !e.dropped; });
  }
  function renderViewerGrid() {
    grid.innerHTML = "";
    bigBox.hidden = true;
    grid.hidden = false;
    var entries = viewer.entries || [];
    var kept = entries.filter(function (e) { return !e.dropped; }).length;
    $("frames-title").textContent = "浏览关键帧（" + kept + " 张保留" +
      (viewer.showHidden ? "，含已隐藏 " + (entries.length - kept) + " 张）" : "）");
    $("frames-filter").textContent = viewer.showHidden ? "仅看保留" : "查看已隐藏";
    $("frames-filter").style.display =
      kept === entries.length ? "none" : "";
    var visible = visibleEntries(), pages = Math.ceil(visible.length / pageSize);
    viewer.page = Math.max(0, Math.min(viewer.page, pages - 1));
    $("frames-pages").hidden = pages <= 1;
    $("frames-dialog").scrollTop = 0;
    var menu = $("page-select");
    menu.innerHTML = "";
    for (var i = 0; i < pages; i++) {
      var option = el("option", null, "第 " + (i + 1) + " / " + pages + " 页");
      option.value = String(i);
      menu.appendChild(option);
    }
    menu.value = String(viewer.page);
    $("page-prev").disabled = viewer.page === 0;
    $("page-next").disabled = viewer.page >= pages - 1;
    var first = viewer.page * pageSize;
    visible.slice(first, first + pageSize).forEach(function (entry) {
      var t = (typeof entry.actual_t === "number") ? entry.actual_t : entry.t;
      var cell = el("button", "thumb" + (entry.dropped ? " dropped" : ""));
      var ph = el("div", "ph");
      var img = document.createElement("img");
      img.loading = "lazy";
      img.src = "/api/files?path=" + encodeURIComponent(viewer.dir + "/" + entry.file);
      img.alt = "";
      ph.appendChild(img);
      cell.appendChild(ph);
      var cap = entry.file + (typeof t === "number" ? "  t=" + fmtT(t) : "");
      cell.appendChild(el("div", "fname", cap));
      cell.addEventListener("click", function () { openBig(entry); });
      grid.appendChild(cell);
    });
    if (!visible.length) grid.appendChild(el("div", "empty", "没有可展示的帧（可能全部被去重剔除）"));
  }
  $("page-prev").addEventListener("click", function () { viewer.page--; renderViewerGrid(); });
  $("page-next").addEventListener("click", function () { viewer.page++; renderViewerGrid(); });
  $("page-select").addEventListener("change", function () {
    viewer.page = Number(this.value);
    renderViewerGrid();
  });
  function openBig(entry) {
    $("frames-pages").hidden = true;
    $("frames-dialog").scrollTop = 0;
    grid.hidden = true;
    bigBox.hidden = false;
    viewer.bigIdx = visibleEntries().indexOf(entry);
    showBig();
    $("big-back").focus();
  }
  function showBig() {
    var list = visibleEntries();
    if (viewer.bigIdx < 0) viewer.bigIdx = 0;
    if (viewer.bigIdx >= list.length) viewer.bigIdx = list.length - 1;
    if (!list.length) { backToGrid(); return; }
    var entry = list[viewer.bigIdx];
    var t = (typeof entry.actual_t === "number") ? entry.actual_t : entry.t;
    bigImg.src = "/api/files?path=" + encodeURIComponent(viewer.dir + "/" + entry.file);
    $("big-cap").textContent = entry.file +
      (typeof t === "number" ? "  t=" + fmtT(t) : "") +
      (entry.requested_t > t + 0.001 ? "（从 " + fmtT(entry.requested_t) + " 回退）" : "") +
      "（" + (viewer.bigIdx + 1) + "/" + list.length + "）" +
      (entry.dropped ? "（已隐藏）" : "");
    $("big-prev").disabled = viewer.bigIdx <= 0;
    $("big-next").disabled = viewer.bigIdx >= list.length - 1;
    $("big-restore").hidden = !entry.dropped;
    $("big-copy").onclick = function () {
      copyText("t=" + fmtT(t));
    };
    $("big-restore").onclick = function () { restoreFrame(entry); };
  }
  function backToGrid() {
    var idx = viewer.bigIdx;
    viewer.page = Math.max(0, Math.floor(idx / pageSize));
    viewer.bigIdx = -1;
    bigBox.hidden = true;
    grid.hidden = false;
    renderViewerGrid();
    var cell = grid.children[idx % pageSize];
    if (cell) cell.focus();
  }
  $("big-prev").addEventListener("click", function () { viewer.bigIdx--; showBig(); });
  $("big-next").addEventListener("click", function () { viewer.bigIdx++; showBig(); });
  $("big-back").addEventListener("click", backToGrid);
  $("frames-filter").addEventListener("click", function () {
    viewer.page = 0;
    var active = visibleEntries()[viewer.bigIdx];
    viewer.showHidden = !viewer.showHidden;
    if (active) viewer.bigIdx = visibleEntries().indexOf(active);
    if (bigBox.hidden) renderViewerGrid(); else showBig();
  });
  // 大图方向键导航 + Escape 逐级退出（网格态 Escape 由 dialog 处理关闭）
  document.addEventListener("keydown", function (e) {
    if (!framesDialog.isOpen() || bigBox.hidden) return;
    if (e.key === "ArrowLeft") { viewer.bigIdx--; showBig(); }
    else if (e.key === "ArrowRight") { viewer.bigIdx++; showBig(); }
  });
  function restoreFrame(entry) {
    var runDir = viewer.runDir;
    apiPost("/api/dedup_restore", { run_dir: runDir, file: entry.file })
      .then(function (d) {
        if (!d.ok) { toast(d.error || "恢复失败", true); return; }
        delete entry.dropped;
        delete entry.dedup_similarity;
        toast("已恢复此帧。如需更新 PDF，请重新导出。");
        if (viewer.runDir === runDir && framesDialog.isOpen()) showBig();
        syncDedupCounts(runDir, d);
      })
      .catch(function (e) { toast("恢复请求失败: " + e, true); });
  }
  function syncDedupCounts(runDir, d) {
    // 卡片/索引/PDF 口径一致更新
    resultsFeed.forEach(function (feed) {
      (feed.results || []).forEach(function (r) {
        if (r.run_dir === runDir && r.dedup) {
          r.dedup.kept_count = d.kept_count;
          r.dedup.dropped_count = d.dropped_count;
          r.dedup.total_count = d.total_count;
          if (r.friendly) r.friendly.frame_count = d.kept_count;
        }
      });
    });
    renderResults();
  }
  function openFrames(dir, framesJsonPath, runDir, triggerBtn, targetFile) {
    var request = viewer.request = {};
    viewer.runDir = runDir || null;
    viewer.entries = null;   // 清空旧会话，跳转定位等异步加载完成后再设置
    viewer.dir = null;
    viewer.showHidden = false;
    viewer.page = 0;
    $("frames-pages").hidden = true;
    viewer.bigIdx = -1;
    grid.innerHTML = "";
    grid.hidden = false;
    bigBox.hidden = true;
    framesDialog.open(triggerBtn);
    grid.appendChild(el("div", "empty", "加载中…"));
    var jsonPath = framesJsonPath || (dir.replace(/[\\/]+$/, "") + "/frames.json");
    fetch("/api/files?path=" + encodeURIComponent(jsonPath))
      .then(function (r) {
        if (!r.ok) return { __missing: true };   // 404 → 允许回退目录清单
        return r.json();
      })
      .then(function (data) {
        if (viewer.request !== request || !framesDialog.isOpen()) return;
        if (data && data.__missing) { listFramesDir(dir, request); return; }
        if (!Array.isArray(data)) {
          // U08：索引损坏不无提示回退（防止已隐藏帧莫名重现）
          grid.innerHTML = "";
          grid.appendChild(el("div", "empty",
            "frames.json 内容损坏，无法按索引展示（未回退全量目录，避免已隐藏帧重现）"));
          return;
        }
        viewer.entries = data;
        viewer.dir = jsonPath.replace(/[\\/][^\\/]*$/, "");
        renderViewerGrid();
        if (targetFile) {
          var target = visibleEntries().find(function (e) { return e.file === targetFile; });
          if (target) openBig(target);
        }
      })
      .catch(function () {
        if (viewer.request !== request) return;
        grid.innerHTML = "";
        grid.appendChild(el("div", "empty",
          "frames.json 读取失败（可能已损坏）；未回退全量目录"));
      });
  }
  function listFramesDir(dir, request) {
    fetch("/api/files?path=" + encodeURIComponent(dir))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (viewer.request !== request) return;
        grid.innerHTML = "";
        if (!data.ok) { grid.appendChild(el("div", "empty", data.error || "加载失败")); return; }
        viewer.entries = (data.files || []).filter(function (f) {
          return /\.(jpe?g|png)$/i.test(f.name);
        }).map(function (f) { return { file: f.name }; });
        viewer.dir = data.dir.replace(/[\\/]+$/, "");
        if (!viewer.entries.length) {
          grid.appendChild(el("div", "empty", "该目录下没有帧图"));
          return;
        }
        renderViewerGrid();
      })
      .catch(function (e) {
        grid.innerHTML = "";
        grid.appendChild(el("div", "empty", "加载失败: " + e));
      });
  }

  // ================= U07 文字稿阅读区 =================
  var reader = { segs: [], shown: 0, query: "", matches: [], matchIdx: -1,
                 result: null, frames: null };
  var READER_PAGE = 100;
  $("reader-search").addEventListener("input", debounce(function () {
    reader.query = $("reader-search").value.trim();
    renderSegments(true);
  }, 250));
  $("reader-more").addEventListener("click", function () { renderSegments(false); });
  $("reader-prev").addEventListener("click", function () { jumpMatch(-1); });
  $("reader-next").addEventListener("click", function () { jumpMatch(1); });
  $("reader-copy-ts").addEventListener("click", function () {
    copyText(reader.segs.map(function (s) {
      return "[" + fmtT(s.start) + "] " + s.text;
    }).join("\n"));
  });
  $("reader-copy").addEventListener("click", function () {
    copyText(reader.segs.map(function (s) { return s.text; }).join("\n"));
  });

  function openReader(r, triggerBtn) {
    reader.result = r;
    reader.frames = null;
    reader.matches = [];
    $("reader-count").textContent = "";
    $("reader-more").hidden = true;
    reader.segs = [];
    reader.shown = 0;
    reader.query = "";
    $("reader-search").value = "";
    $("reader-title").textContent = "阅读文字稿：" + (r.title || "未命名");
    var runDir = r.run_dir;
    var txtPath = (r.availability && r.availability.transcript_path) ||
      (r.friendly && r.friendly.transcript_txt) || r.transcript_txt;
    var base = txtPath.replace(/[\\/][^\\/]*$/, "");
    $("reader-dl-txt").href = "/api/files?path=" + encodeURIComponent(txtPath);
    var srt = txtPath.replace(/\.txt$/i, ".srt");
    $("reader-dl-srt").href = "/api/files?path=" + encodeURIComponent(srt);
    readerDialog.open(triggerBtn);
    var segsBox = $("reader-segs");
    segsBox.innerHTML = "";
    $("reader-empty").hidden = true;
    segsBox.appendChild(el("div", "empty", "加载中…"));
    fetch("/api/files?path=" + encodeURIComponent(base + "/transcript.json"))
      .then(function (resp) {
        if (!resp.ok) throw new Error("no transcript.json");
        return resp.json();
      })
      .then(function (data) {
        if (reader.result !== r) return;
        if (!Array.isArray(data)) throw new Error("bad transcript.json");
        reader.segs = data.filter(function (s) {
          return s && typeof s.start === "number" && s.text;
        });
        if (!reader.segs.length) throw new Error("empty");
        segsBox.innerHTML = "";
        renderSegments(true);
      })
      .catch(function () {
        if (reader.result !== r) return;
        // U07：无结构化文字稿时解释原因（产物状态 reason）
        segsBox.innerHTML = "";
        var art = (r.artifacts || {}).transcript || {};
        $("reader-empty").hidden = false;
        $("reader-empty").textContent = "无法加载结构化文字稿" +
          (art.reason ? "（" + art.reason + "）" : "（transcript.json 缺失或已移动）");
      });
    // 预取帧索引，供时间戳联动
    if (r.frames_json) {
      fetch("/api/files?path=" + encodeURIComponent(r.frames_json))
        .then(function (resp) { return resp.json(); })
        .then(function (data) { if (reader.result === r && Array.isArray(data)) reader.frames = data; })
        .catch(function () { if (reader.result === r) reader.frames = null; });
    } else {
      reader.frames = null;
    }
  }

  function searchIndexes(segs, query) {
    var q = query.toLowerCase(), indexes = [];
    segs.forEach(function (seg, idx) {
      if (!q || seg.text.toLowerCase().includes(q)) indexes.push(idx);
    });
    return indexes;
  }
  function renderSegments(reset) {
    var segsBox = $("reader-segs");
    if (reset) {
      reader.matches = searchIndexes(reader.segs, reader.query);
      reader.shown = 0;
      reader.matchIdx = -1;
      segsBox.innerHTML = "";
      segsBox.scrollTop = 0;
      $("reader-count").textContent = reader.query ? "匹配 " + reader.matches.length + " 段" : "";
    }
    var end = Math.min(reader.shown + READER_PAGE, reader.matches.length);
    for (var i = reader.shown; i < end; i++) {
      var idx = reader.matches[i];
      segsBox.appendChild(renderSeg(reader.segs[idx], idx));
    }
    reader.shown = end;
    $("reader-more").hidden = end >= reader.matches.length;
  }
  function renderSeg(seg, idx) {
    var row = el("div", "seg");
    row.dataset.idx = idx;
    var t = el("button", "link-btn seg-t", fmtT(seg.start));
    t.title = "点击定位到最近关键帧";
    t.addEventListener("click", function () { jumpToFrame(seg.start, t); });
    row.appendChild(t);
    var text = el("span", "seg-text");
    var q = reader.query.toLowerCase(), lower = seg.text.toLowerCase(), pos = 0, at;
    while (q && (at = lower.indexOf(q, pos)) >= 0) {
      text.appendChild(document.createTextNode(seg.text.slice(pos, at)));
      text.appendChild(el("mark", null, seg.text.slice(at, at + q.length)));
      pos = at + q.length;
    }
    text.appendChild(document.createTextNode(seg.text.slice(pos)));
    row.appendChild(text);
    return row;
  }
  function jumpMatch(step) {
    var n = reader.matches.length;
    if (!reader.query || !n) return;
    if (reader.matchIdx < 0) reader.matchIdx = step > 0 ? 0 : n - 1;
    else reader.matchIdx = (reader.matchIdx + step + n) % n;
    while (reader.shown <= reader.matchIdx) renderSegments(false);
    $("reader-count").textContent = (reader.matchIdx + 1) + " / " + n + " 段";
    $("reader-segs").children[reader.matchIdx].scrollIntoView({ block: "center" });
  }
  function jumpToFrame(t, trigger) {
    if (!reader.frames || !reader.frames.length || !reader.result) {
      toast("该任务没有可用关键帧", true);
      return;
    }
    // 最近帧（actual_t 回退 t）
    var best = null, bestDist = Infinity;
    reader.frames.forEach(function (f) {
      if (f.dropped) return;
      var ft = (typeof f.actual_t === "number") ? f.actual_t : f.t;
      if (typeof ft !== "number") return;
      var d = Math.abs(ft - t);
      if (d < bestDist) { bestDist = d; best = f; }
    });
    if (!best) { toast("没有可定位的关键帧", true); return; }
    var framesJsonPath = reader.result.frames_json;
    openFrames((reader.result.friendly && reader.result.friendly.frames_dir)
               || reader.result.frames_dir, framesJsonPath, reader.result.run_dir, trigger, best.file);
  }

  // ================= 设置栏折叠（U01 <1100px） =================
  $("settings-toggle").addEventListener("click", function () {
    var body = $("settings-body");
    body.classList.toggle("open");
    $("settings-toggle").setAttribute("aria-expanded",
      body.classList.contains("open") ? "true" : "false");
  });

  // ================= 启动 =================
  loadPrefs();
  updateSummary();
  updateButtons();
  loadHistory();
})();
