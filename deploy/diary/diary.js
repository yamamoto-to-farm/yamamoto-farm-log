// =========================================================
// diary/diary.js — 閲覧／編集モード切り替え対応（権限は window.currentRole）
// =========================================================

import { verifyLocalAuth } from "/common/ui.js";
import { renderHeader } from "/common/header.js";
import { showWorkSummary, searchLogsByKeyword, clearWorkSummaryCache } from "./work-summary.js?v=20261223-1";
import { initEditPage } from "./editCard.js?v=20261223-1";
import { initViewPageWithOptions } from "./viewCard.js?v=20261223-1";
import { saveDiary } from "./saveDiary.js?v=20261108-saved-fold-1";
import { loadDiaryByDate } from "./loadDiary.js?v=20261103-status-2";
import { renderWeatherBox } from "./weather-box.js";
import { renderDayPhotos, initDayPhotosModal } from "./day-photos.js?v=20261029-3";
import { initCollapse } from "/common/collapse.js?v=20260716-1";
import { loadJSON } from "/common/json.js";
import { loadTimestampRows } from "/common/timestamp.js?v=1";
import { printCurrentPage } from "/common/utils.js?v=20260811-1";
import { todayLocalYmd } from "/common/date-utils.js?v=1";
import { setupSmartBackButton } from "/common/navigation-back.js?v=1";
import { loadDiaryStatus, diaryStateLabels, clearDiaryStatusCache } from "./status.js?v=20261223-1";
import { renderPlannedWork } from "./planned-work.js?v=20261201-task-memo-1";

const SEARCH_LIMIT = 80;
const DIARY_SEARCH_LIMIT = 40;
const DIARY_BLOCK_DAYS = 90;
const MAX_DIARY_SEARCH_DAYS = 720;

let diaryIndexDatesCache = null;
const diaryMonthSavedDatesCache = new Map();
let activeSearchState = null;
let isEditPageLoading = false;
let isDiarySaving = false;
let isDiaryPdfPrinting = false;
let diaryRenderSeq = 0;
let diaryCalendarSeq = 0;

function shiftDateByDays(dateStr, diffDays) {
  if (!dateStr) return "";
  const base = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(base.getTime())) return dateStr;
  base.setDate(base.getDate() + diffDays);
  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, "0");
  const d = String(base.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftDateByMonths(dateStr, diffMonths) {
  if (!dateStr) return "";
  const base = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(base.getTime())) return dateStr;

  const day = base.getDate();
  base.setDate(1);
  base.setMonth(base.getMonth() + diffMonths);
  const lastDay = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
  base.setDate(Math.min(day, lastDay));

  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, "0");
  const d = String(base.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getTodayJstDateString() {
  return todayLocalYmd();
}

function formatDiaryDisplayDate(ymd) {
  const text = String(ymd || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "日付を選択";
  const date = parseYmdToDate(text);
  if (!date) return "日付を選択";
  const weekdays = ["日", "月", "火", "水", "木", "金", "土"];
  return `${date.getMonth() + 1}/${date.getDate()}（${weekdays[date.getDay()]}）`;
}

function syncDiaryDateDisplay(value) {
  const display = document.getElementById("diaryDateDisplay");
  if (display) display.textContent = formatDiaryDisplayDate(value);
}

function syncDiaryDayNavigationLabels(value) {
  const previous = document.getElementById("prevDayBtn");
  const next = document.getElementById("nextDayBtn");
  if (previous) previous.textContent = `← ${formatDiaryDisplayDate(shiftDateByDays(value, -1))}`;
  if (next) next.textContent = `${formatDiaryDisplayDate(shiftDateByDays(value, 1))} →`;
}

function parseYmdToDate(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ""))) return null;
  const dt = new Date(`${ymd}T00:00:00`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function buildDateStringsInMonth(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return [];

  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7)) - 1;
  const lastDate = new Date(year, month + 1, 0).getDate();
  const dates = [];
  for (let d = 1; d <= lastDate; d += 1) {
    dates.push(`${ym}-${String(d).padStart(2, "0")}`);
  }
  return dates;
}

async function loadSavedDatesForMonth(selectedDate) {
  const ym = String(selectedDate || "").slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return [];

  if (diaryMonthSavedDatesCache.has(ym)) {
    return diaryMonthSavedDatesCache.get(ym) || [];
  }

  const indexDates = await loadDiaryIndexDates();
  const fromIndex = indexDates.filter(date => date.startsWith(`${ym}-`));
  if (fromIndex.length) {
    diaryMonthSavedDatesCache.set(ym, fromIndex);
    return fromIndex;
  }

  // index が空/未更新の環境向けに、当月ファイルの存在を直接確認する
  const targetDates = buildDateStringsInMonth(ym);
  const foundDates = [];
  await Promise.all(targetDates.map(async date => {
    const diary = await loadDiaryByDate(date);
    if (diary) foundDates.push(date);
  }));

  const resolved = foundDates.sort((a, b) => a.localeCompare(b));
  diaryMonthSavedDatesCache.set(ym, resolved);
  return resolved;
}

function renderMonthMiniCalendar(selectedDate, savedDatesSet) {
  const host = document.getElementById("diaryMonthMini");
  if (!host) return;

  const selected = parseYmdToDate(selectedDate);
  if (!selected) {
    host.innerHTML = "";
    return;
  }

  const year = selected.getFullYear();
  const month = selected.getMonth();
  const firstDay = new Date(year, month, 1);
  const firstWeekday = firstDay.getDay();
  const lastDate = new Date(year, month + 1, 0).getDate();
  const selectedDay = Number(selectedDate.slice(8, 10));
  const labels = ["日", "月", "火", "水", "木", "金", "土"];
  const ym = selectedDate.slice(0, 7);
  const savedDates = [...savedDatesSet]
    .filter(date => String(date || "").startsWith(`${ym}-`))
    .sort((a, b) => a.localeCompare(b));
  const prevMonthDate = shiftDateByMonths(selectedDate, -1);
  const nextMonthDate = shiftDateByMonths(selectedDate, 1);

  const cells = [];
  labels.forEach(label => {
    cells.push(`<div class="diary-month-mini-cell is-label">${label}</div>`);
  });

  for (let i = 0; i < firstWeekday; i += 1) {
    cells.push('<div class="diary-month-mini-cell is-empty"></div>');
  }

  for (let d = 1; d <= lastDate; d += 1) {
    const ymd = `${ym}-${String(d).padStart(2, "0")}`;
    const classes = ["diary-month-mini-cell", "is-day"];
    if (savedDatesSet.has(ymd)) classes.push("has-entry");
    if (d === selectedDay) classes.push("is-selected");
    cells.push(
      `<button type="button" class="${classes.join(" ")}" data-date="${ymd}" aria-label="${ymd}へ移動">${d}</button>`
    );
  }
  for (let i = firstWeekday + lastDate; i < 42; i += 1) {
    cells.push('<div class="diary-month-mini-cell is-empty"></div>');
  }

  host.innerHTML = `
    <div class="diary-month-mini-head">
      <span>${year}年${month + 1}月</span>
      <span class="diary-month-mini-nav">
        <button type="button" class="diary-month-mini-nav-btn" data-month-nav="prev" data-date="${prevMonthDate}" aria-label="前月へ移動">‹</button>
        <button type="button" class="diary-month-mini-nav-btn" data-month-nav="next" data-date="${nextMonthDate}" aria-label="翌月へ移動">›</button>
      </span>
      <span class="diary-month-mini-count">保存済み ${savedDates.length}日</span>
    </div>
    <div class="diary-month-mini-grid">${cells.join("")}</div>
    <div class="diary-month-mini-legend">青背景: 保存済み日 / 枠線: 選択中の日付</div>
  `;
}

async function refreshDiaryMonthMini(selectedDate) {
  const seq = ++diaryCalendarSeq;
  const host = document.getElementById("diaryMonthMini");
  if (!host) return;
  const notice = document.getElementById("diaryCalendarStatus");
  const draw = dates => {
    const direction = host.contains(document.activeElement)
      ? document.activeElement?.dataset.monthNav
      : "";
    renderMonthMiniCalendar(selectedDate, new Set(dates));
    if (direction === "prev" || direction === "next") {
      host.querySelector(`[data-month-nav="${direction}"]`)?.focus();
    }
  };
  draw(diaryMonthSavedDatesCache.get(selectedDate.slice(0, 7)) || []);
  host.setAttribute("aria-busy", "true");
  if (notice) notice.textContent = "保存済みの日付を確認中…";
  try {
    const dates = await loadSavedDatesForMonth(selectedDate);
    if (seq !== diaryCalendarSeq) return;
    draw(dates);
    if (notice) notice.textContent = "";
  } catch (error) {
    console.error("[diary] calendar failed", error);
    if (seq === diaryCalendarSeq && notice) notice.textContent = "保存済みの日付を取得できません。日付の選択はできます。";
  } finally {
    if (seq === diaryCalendarSeq) host.setAttribute("aria-busy", "false");
  }
}

function setDiaryMonthMiniOpen(open) {
  const host = document.getElementById("diaryMonthMini");
  const btn = document.getElementById("diaryMonthToggleBtn");
  const dateInput = document.getElementById("diaryDate");
  const dialog = document.getElementById("diaryDateDialog");
  const display = document.getElementById("diaryDateDisplay");
  if (host) host.hidden = !open;
  if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (dateInput) dateInput.setAttribute("aria-expanded", open ? "true" : "false");
  if (display) display.setAttribute("aria-expanded", open ? "true" : "false");
  if (dialog) {
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }
}

function bindDiaryMonthToggleButton() {
  const btn = document.getElementById("diaryMonthToggleBtn");
  const dateInput = document.getElementById("diaryDate");
  if (!btn && !dateInput) return;
  if (btn && btn.dataset.boundMiniToggle === "1") return;
  if (btn) btn.dataset.boundMiniToggle = "1";
  if (dateInput && dateInput.dataset.boundMiniToggle === "1") return;
  if (dateInput) dateInput.dataset.boundMiniToggle = "1";

  const toggleMiniCalendar = async () => {
    const host = document.getElementById("diaryMonthMini");
    const nextOpen = host ? host.hidden : true;
    setDiaryMonthMiniOpen(nextOpen);
    if (nextOpen) {
      const date = document.getElementById("diaryDate")?.value || getTodayJstDateString();
      await refreshDiaryMonthMini(date);
    }
  };

  if (btn) {
    btn.addEventListener("click", toggleMiniCalendar);
  }
  if (dateInput) {
    dateInput.addEventListener("click", toggleMiniCalendar);
    dateInput.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void toggleMiniCalendar();
      }
    });
  }
}

function bindMonthMiniDateJump({ mode }) {
  const host = document.getElementById("diaryMonthMini");
  if (!host) return;
  if (host.dataset.boundMiniJump === "1") return;
  host.dataset.boundMiniJump = "1";

  host.addEventListener("click", e => {
    const monthNav = e.target.closest(".diary-month-mini-nav-btn[data-date]");
    if (monthNav) {
      const targetDate = String(monthNav.dataset.date || "");
      if (!targetDate) return;
      void refreshDiaryMonthMini(targetDate);
      return;
    }

    const btn = e.target.closest(".diary-month-mini-cell.is-day[data-date]");
    if (!btn) return;

    const targetDate = String(btn.dataset.date || "");
    if (!targetDate) return;

    const currentSearch = document.getElementById("diarySearchInput")?.value?.trim() || "";
    location.href = buildDiaryUrl(mode, targetDate, currentSearch);
  });
}

// ---------------------------------------------------------
// モード切り替えボタン描画（★ 日付を URL に保持）
// ---------------------------------------------------------
function renderModeSwitch(mode, keyword = "") {
  const area = document.getElementById("modeSwitchArea");
  if (!area) return;
  const statusChip = document.getElementById("diaryDataStatus");

  const date = document.getElementById("diaryDate").value;
  const modeUrlView = buildDiaryUrl("view", date, keyword);
  const modeUrlEdit = buildDiaryUrl("edit", date, keyword);
  const monthUrl = buildMonthlyWorkUrl(date);
  const pdfButtonHtml = window.currentRole === "admin"
    ? `
      <button id="diaryPdfBtn" class="mode-btn" type="button">
        PDF保存(A4)
      </button>
    `
    : "";
  const backOriginButtonHtml = `
      <button id="diaryBackOriginBtn" class="mode-btn" type="button">
        元のページへ戻る
      </button>
    `;

  let rightButtons = `
    <button class="mode-btn ${mode === "view" ? "active" : ""}"
            onclick="location.href='${modeUrlView}'">
      閲覧モード
    </button>
  `;

  if (window.currentRole === "admin") {
    rightButtons += `
      <button class="mode-btn ${mode === "edit" ? "active" : ""}"
              onclick="location.href='${modeUrlEdit}'">
        編集モード
      </button>
    `;
  }

  area.innerHTML = `
    <div class="mode-switch-left">
      <button class="mode-btn" onclick="location.href='${monthUrl}'">
        作業日誌
      </button>
      ${pdfButtonHtml}
      ${backOriginButtonHtml}
    </div>
    <div class="mode-switch-right">
      ${rightButtons}
    </div>
  `;
  const right = area.querySelector(".mode-switch-right");
  if (statusChip) right.prepend(statusChip);
}

function bindDiaryBackOriginButton() {
  const btn = document.getElementById("diaryBackOriginBtn");
  if (!btn) return;

  const date = document.getElementById("diaryDate")?.value || "";
  const fallbackPath = buildMonthlyWorkUrl(date);

  setupSmartBackButton({
    elementId: "diaryBackOriginBtn",
    fallbackPath,
    defaultLabel: "元のページへ戻る"
  });
}

async function printDiaryAsA4Pdf() {
  if (window.currentRole !== "admin") {
    alert("この機能は管理者のみ利用できます。");
    return;
  }

  if (isDiaryPdfPrinting) return;

  const btn = document.getElementById("diaryPdfBtn");
  const originalText = btn?.textContent || "PDF保存(A4)";

  isDiaryPdfPrinting = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "PDF準備中…";
  }

  const originalBeforePrintHook = window.__beforePrintPrepare;
  window.__beforePrintPrepare = async () => {
    const formArea = document.getElementById("form-area");
    if (!formArea) return null;

    const dateValue = document.getElementById("diaryDate")?.value || "";
    let dateTitle = null;
    let dateCard = null;
    let dateLine = null;
    if (dateValue) {
      dateTitle = document.createElement("h2");
      dateTitle.className = "section-title diary-print-date-title";
      dateTitle.textContent = "日付";

      dateCard = document.createElement("div");
      dateCard.className = "diary-print-date-card";

      dateLine = document.createElement("p");
      dateLine.className = "diary-print-dateline";
      dateLine.textContent = formatDiaryDisplayDate(dateValue);
      dateCard.appendChild(dateLine);

      const pageTitle = formArea.querySelector(".page-title");
      if (pageTitle?.parentNode) {
        pageTitle.parentNode.insertBefore(dateTitle, pageTitle.nextSibling);
        pageTitle.parentNode.insertBefore(dateCard, dateTitle.nextSibling);
      } else {
        formArea.prepend(dateCard);
        formArea.prepend(dateTitle);
      }
    }

    formArea.classList.add("diary-print-onepage");

    return async () => {
      formArea.classList.remove("diary-print-onepage");
      dateTitle?.remove();
      dateCard?.remove();
    };
  };

  try {
    const dateLabel = document.getElementById("diaryDate")?.value || "";
    const title = dateLabel ? `作業日誌 ${dateLabel}` : "作業日誌";
    await printCurrentPage(title);
  } catch (e) {
    console.error("[diary] print pdf failed", e);
    alert("PDF保存の準備に失敗しました。もう一度お試しください。");
  } finally {
    window.__beforePrintPrepare = originalBeforePrintHook;
    isDiaryPdfPrinting = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }
}

async function loadDiaryScreenData(date) {
  const [status, timestampRows] = await Promise.all([
    loadDiaryStatus(date),
    loadTimestampRows(date)
  ]);

  return { ...status, timestampRows };
}

async function renderDiaryForDate({ mode, date, saveBtn, updateHistory = true, clearSearch = true }) {
  const renderSeq = ++diaryRenderSeq;
  const notice = document.getElementById("diaryDataStatus");
  const retry = document.getElementById("retryDiaryData");
  notice.textContent = "取得中…";
  document.getElementById("diaryDataError").hidden = true;
  retry.hidden = true;
  retry.disabled = false;
  isEditPageLoading = true;
  if (saveBtn) saveBtn.disabled = true;
  const workList = document.getElementById("workList");
  if (workList) workList.innerHTML = "<p>作業ログを読み込み中…</p>";

  const editWorkArea = document.getElementById("editWorkArea");
  if (editWorkArea) editWorkArea.innerHTML = "読み込み中…";

  if (document.getElementById("diaryDateDialog")?.open) void refreshDiaryMonthMini(date);
  void renderWeatherBox(date);
  void renderDayPhotos(date);

  let data;
  const screenData = loadDiaryScreenData(date);
  let finishReferences;
  const references = new Promise(resolve => { finishReferences = resolve; });
  void renderPlannedWork(date, screenData.then(result => result.logs, () => null), references,
    screenData.then(result => result.state === "saved", () => false));
  try {
    data = await screenData;
  } catch (error) {
    finishReferences([]);
    if (renderSeq !== diaryRenderSeq) return;
    console.error("[diary] status failed", date, error);
    notice.textContent = diaryStateLabels.error;
    document.getElementById("diaryDataErrorText").textContent =
      `${diaryStateLabels.error}。未登録かどうかは判定していません。再試行してください。`;
    document.getElementById("diaryDataError").hidden = false;
    if (workList) workList.textContent = "作業ログを表示できません。";
    if (editWorkArea) editWorkArea.textContent = "データを取得できないため、表示・編集を中止しました。";
    window.__currentDiaryWorkGroups = [];
    retry.hidden = false;
    retry.onclick = () => {
      clearDiaryStatusCache(date);
      return renderDiaryForDate({ mode, date, saveBtn: document.getElementById("saveDiaryBtn"), updateHistory, clearSearch });
    };
    return;
  }
  if (renderSeq !== diaryRenderSeq) { finishReferences([]); return; }
  notice.textContent = diaryStateLabels[data.state];

  if (mode === "edit") {
    finishReferences([]);
    await initEditPage({ date, ...data, isCurrent: () => renderSeq === diaryRenderSeq });
    if (renderSeq !== diaryRenderSeq) return;
  } else {
    const actualReferences = await initViewPageWithOptions({ date, ...data, isCurrent: () => renderSeq === diaryRenderSeq });
    finishReferences(actualReferences || []);
    if (renderSeq !== diaryRenderSeq) return;
  }
  isEditPageLoading = false;
  if (saveBtn) saveBtn.disabled = false;

  void (async () => {
    await showWorkSummary(date, data.logs);
    if (renderSeq !== diaryRenderSeq) return;
    initCollapse("workListTitle", "workList");
  })();

  const currentSearch = document.getElementById("diarySearchInput")?.value?.trim() || "";
  renderModeSwitch(mode, currentSearch);
  bindDiaryBackOriginButton();
  if (clearSearch) {
    activeSearchState = null;
    renderSearchState("", { total: 0, hits: [] });
    renderLoadMoreControl(null);
  }

  if (updateHistory) {
    history.replaceState({}, "", buildDiaryUrl(mode, date, currentSearch));
  }

  return data;
}

function bindDiaryPdfButton() {
  const area = document.getElementById("modeSwitchArea");
  if (!area) return;
  if (area.dataset.boundDiaryPdfBtn === "1") return;
  area.dataset.boundDiaryPdfBtn = "1";

  area.addEventListener("click", e => {
    const btn = e.target.closest("#diaryPdfBtn");
    if (!btn) return;
    e.preventDefault();
    void printDiaryAsA4Pdf();
  });
}

function buildEditLogUrl(date) {
  const params = new URLSearchParams();
  if (date) params.set("date", date);
  params.set("mode", "date");
  return `/admin/edit-log/index.html?${params.toString()}`;
}

function buildDiaryUrl(mode, date, keyword = "") {
  const params = new URLSearchParams();
  params.set("mode", mode);
  if (date) params.set("date", date);
  if (keyword) params.set("q", keyword);
  const origin = new URLSearchParams(location.search).get("return");
  if (origin && origin.startsWith("/") && !origin.startsWith("//")) params.set("return", origin);
  return `index.html?${params.toString()}`;
}

function buildMonthlyWorkUrl(date) {
  const ym = String(date || "").slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(ym)) {
    return `/schedule/monthly-work/index.html?mode=single&ym=${ym}&date=${encodeURIComponent(date)}`;
  }
  return "/schedule/monthly-work/index.html?mode=latest4";
}

function normalizeToken(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function formatDateYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function buildRangeStartDate(anchorDate, days) {
  const base = new Date(`${anchorDate}T00:00:00`);
  if (Number.isNaN(base.getTime())) return anchorDate;
  base.setDate(base.getDate() - (days - 1));
  return formatDateYmd(base);
}

async function loadDiaryIndexDates() {
  if (diaryIndexDatesCache) return diaryIndexDatesCache;

  try {
    const index = await loadJSON("/data/diary-index.json");
    const allDates = [];
    Object.values(index || {}).forEach(value => {
      if (Array.isArray(value)) {
        value.forEach(v => allDates.push(String(v || "").trim()));
      }
    });

    diaryIndexDatesCache = Array.from(new Set(allDates))
      .filter(v => /^\d{4}-\d{2}-\d{2}$/.test(v))
      .sort((a, b) => b.localeCompare(a));
  } catch {
    diaryIndexDatesCache = [];
  }

  return diaryIndexDatesCache;
}

async function canLoadMoreDiaryRange(anchorDate, searchedDays) {
  const indexDates = await loadDiaryIndexDates();
  if (indexDates.length) {
    const currentStart = buildRangeStartDate(anchorDate, searchedDays);
    return indexDates.some(date => date < currentStart);
  }

  return searchedDays < MAX_DIARY_SEARCH_DAYS;
}

function buildDiarySearchText(diary) {
  const parts = [String(diary?.memo || "")];
  const works = Array.isArray(diary?.work) ? diary.work : [];
  works.forEach(w => {
    parts.push(String(w?.type || w?.workType || ""));
    parts.push(Array.isArray(w?.field) ? w.field.join("/") : String(w?.field || ""));
    parts.push(Array.isArray(w?.workers) ? w.workers.join("/") : String(w?.workers || ""));
    parts.push(String(w?.machine || ""));
    parts.push(String(w?.start || ""));
    parts.push(String(w?.end || ""));
  });

  return normalizeToken(parts.join(" "));
}

function summarizeDiaryMeta(diary) {
  const works = Array.isArray(diary?.work) ? diary.work : [];
  const types = Array.from(new Set(works.map(w => String(w?.type || w?.workType || "").trim()).filter(Boolean)));
  const workers = [];
  const fields = [];

  works.forEach(w => {
    const ws = Array.isArray(w?.workers) ? w.workers : [w?.workers];
    ws.map(v => String(v || "").trim()).filter(Boolean).forEach(v => workers.push(v));

    const fs = Array.isArray(w?.field) ? w.field : [w?.field];
    fs.map(v => String(v || "").trim()).filter(Boolean).forEach(v => fields.push(v));
  });

  return {
    type: types[0] || "日誌",
    worker: Array.from(new Set(workers)).slice(0, 3).join("／"),
    field: Array.from(new Set(fields)).slice(0, 3).join("／")
  };
}

function buildDiarySnippet(diary) {
  const memo = String(diary?.memo || "").trim();
  if (memo) return memo.length > 80 ? `${memo.slice(0, 80)}...` : memo;

  const works = Array.isArray(diary?.work) ? diary.work : [];
  if (!works.length) return "";

  const first = works[0] || {};
  const firstType = String(first?.type || first?.workType || "").trim();
  const firstMachine = String(first?.machine || "").trim();
  const joined = [firstType, firstMachine].filter(Boolean).join(" / ");
  return joined;
}

async function searchDiaryJsonByKeywordRange(keyword, anchorDate, startOffsetDays, spanDays) {
  const query = normalizeToken(keyword);
  if (!query || !anchorDate) {
    return {
      total: 0,
      hits: [],
      rangeStart: "",
      rangeEnd: anchorDate || ""
    };
  }

  const rangeEnd = shiftDateByDays(anchorDate, -Math.max(0, startOffsetDays));
  const rangeStart = buildRangeStartDate(rangeEnd, spanDays);
  let candidates = await loadDiaryIndexDates();

  if (!candidates.length) {
    candidates = Array.from({ length: spanDays }, (_, i) => shiftDateByDays(rangeEnd, -i));
  }

  const targetDates = candidates
    .filter(date => date >= rangeStart && date <= anchorDate)
    .sort((a, b) => b.localeCompare(a));

  const hits = [];
  for (const date of targetDates) {
    const diary = await loadDiaryByDate(date);
    if (!diary) continue;

    const searchText = buildDiarySearchText(diary);
    if (!searchText.includes(query)) continue;

    const meta = summarizeDiaryMeta(diary);
    hits.push({
      source: "diary",
      date,
      displayName: `日誌: ${meta.type || "日誌"}`,
      field: meta.field,
      worker: meta.worker,
      snippet: buildDiarySnippet(diary)
    });

    if (hits.length >= DIARY_SEARCH_LIMIT) break;
  }

  return {
    total: hits.length,
    hits,
    rangeStart,
    rangeEnd
  };
}

async function searchAllSources(keyword, anchorDate, searchedDays) {
  const diaryStartOffset = Math.max(0, searchedDays - DIARY_BLOCK_DAYS);
  const [logResult, diaryResult] = await Promise.all([
    searchLogsByKeyword(keyword, { limit: SEARCH_LIMIT }),
    searchDiaryJsonByKeywordRange(keyword, anchorDate, diaryStartOffset, DIARY_BLOCK_DAYS)
  ]);

  const hasMoreDiaryRange = await canLoadMoreDiaryRange(anchorDate, searchedDays);

  const combinedHits = [...logResult.hits, ...diaryResult.hits]
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    .slice(0, SEARCH_LIMIT);

  return {
    total: logResult.total + diaryResult.total,
    logTotal: logResult.total,
    diaryTotal: diaryResult.total,
    hits: combinedHits,
    anchorDate,
    searchDays: searchedDays,
    rangeStart: buildRangeStartDate(anchorDate, searchedDays),
    rangeEnd: anchorDate,
    hasMoreDiaryRange
  };
}

function mergeByDateAndSource(baseHits, extraHits) {
  const map = new Map();
  [...baseHits, ...extraHits].forEach(hit => {
    const key = `${hit.source || "log"}#${hit.date || ""}#${hit.displayName || ""}#${hit.snippet || ""}`;
    if (!map.has(key)) map.set(key, hit);
  });

  return [...map.values()].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/\n/g, " ");
}

function renderSearchResult(result) {
  const date = escapeHtml(result.date || "-");
  const type = escapeHtml(result.displayName || "-");
  const field = escapeHtml(result.field || "-");
  const worker = escapeHtml(result.worker || "-");
  const snippet = escapeHtml(result.snippet || "");
  const sourceLabel = result.source === "diary" ? "日誌JSON" : "作業ログ";

  return `
    <li>
      <button type="button" class="diary-search-item" data-date="${date}">
        <div class="diary-search-item-head">
          <span class="diary-search-date">${date}</span>
          <span class="diary-search-source">${sourceLabel}</span>
          <span class="diary-search-type">${type}</span>
          <span class="diary-search-meta">圃場: ${field}</span>
          <span class="diary-search-meta">作業者: ${worker}</span>
        </div>
        ${snippet ? `<div class="diary-search-snippet">${snippet}</div>` : ""}
      </button>
    </li>
  `;
}

function renderSearchState(keyword, result) {
  const summary = document.getElementById("diarySearchSummary");
  const box = document.getElementById("diarySearchResults");
  if (!summary || !box) return;

  if (!keyword) {
    summary.style.display = "none";
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }

  summary.style.display = "block";
  summary.textContent = `「${keyword}」: 合計${result.total}件（作業ログ ${result.logTotal}件 / 日誌JSON ${result.diaryTotal}件） 起点 ${result.anchorDate} から前${result.searchDays}日 (${result.rangeStart}〜${result.rangeEnd})`;

  box.style.display = "block";
  if (!result.hits.length) {
    box.innerHTML = `<p class="diary-search-empty">該当する作業ログはありません。</p>`;
    return;
  }

  box.innerHTML = `<ul class="diary-search-list">${result.hits.map(renderSearchResult).join("")}</ul>`;
}

function renderSearchLoading(keyword, anchorDate, searchDays) {
  const summary = document.getElementById("diarySearchSummary");
  const box = document.getElementById("diarySearchResults");
  if (!summary || !box) return;

  summary.style.display = "block";
  summary.textContent = `「${keyword}」を検索中… 起点 ${anchorDate} から前${searchDays}日`;

  box.style.display = "block";
  box.innerHTML = `<p class="diary-search-empty">検索しています…</p>`;
}

function renderSearchFailure(error) {
  console.error("[diary] search failed", error);
  activeSearchState = null;
  document.getElementById("diarySearchSummary").textContent = "検索データを取得できません。「検索」で再試行してください。";
  document.getElementById("diarySearchResults").textContent = "検索結果は未確定です。";
  renderLoadMoreControl(null);
}

function renderLoadMoreControl(state) {
  const area = document.getElementById("diarySearchMoreArea");
  if (!area) return;

  if (!state?.keyword || !state?.hasMoreDiaryRange) {
    area.style.display = "none";
    area.innerHTML = "";
    return;
  }

  area.style.display = "block";
  area.innerHTML = `
    <button id="diarySearchMoreBtn" type="button" class="secondary-btn">さらに90日検索しますか？</button>
  `;
}

function bindSearchEvents({ mode, dateInput }) {
  const input = document.getElementById("diarySearchInput");
  const searchBtn = document.getElementById("diarySearchBtn");
  const clearBtn = document.getElementById("diarySearchClearBtn");
  const resultsBox = document.getElementById("diarySearchResults");
  const moreArea = document.getElementById("diarySearchMoreArea");
  if (!input || !searchBtn || !clearBtn || !resultsBox || !moreArea) return;

  if (input.dataset.boundSearchUi === "1") return;
  input.dataset.boundSearchUi = "1";

  let debounceTimer = null;
  let searchToken = 0;
  const DEBOUNCE_MS = 280;

  const performSearch = async () => {
    const token = ++searchToken;
    const keyword = input.value.trim();
    history.replaceState({}, "", buildDiaryUrl(mode, dateInput.value, keyword));

    if (!keyword) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      activeSearchState = null;
      renderSearchState("", { total: 0, hits: [] });
      renderLoadMoreControl(null);
      return;
    }

    renderSearchLoading(keyword, dateInput.value, DIARY_BLOCK_DAYS);
    let result;
    try {
      result = await searchAllSources(keyword, dateInput.value, DIARY_BLOCK_DAYS);
    } catch (error) {
      if (token === searchToken) renderSearchFailure(error);
      return;
    }
    if (token !== searchToken) return;

    activeSearchState = {
      keyword,
      anchorDate: dateInput.value,
      searchedDays: DIARY_BLOCK_DAYS,
      logTotal: result.logTotal,
      logHits: result.hits.filter(v => v.source !== "diary"),
      diaryTotal: result.diaryTotal,
      diaryHits: result.hits.filter(v => v.source === "diary"),
      hasMoreDiaryRange: result.hasMoreDiaryRange
    };
    renderSearchState(keyword, result);
    renderLoadMoreControl(activeSearchState);
  };

  const scheduleDebouncedSearch = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void performSearch();
    }, DEBOUNCE_MS);
  };

  searchBtn.addEventListener("click", () => {
    void performSearch();
  });

  clearBtn.addEventListener("click", () => {
    input.value = "";
    activeSearchState = null;
    history.replaceState({}, "", buildDiaryUrl(mode, dateInput.value, ""));
    renderSearchState("", { total: 0, hits: [] });
    renderLoadMoreControl(null);
  });

  input.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      void performSearch();
    }
  });

  input.addEventListener("input", () => {
    scheduleDebouncedSearch();
  });

  if (!resultsBox.dataset.boundSearchJump) {
    resultsBox.dataset.boundSearchJump = "1";
    resultsBox.addEventListener("click", e => {
      const btn = e.target.closest(".diary-search-item");
      if (!btn) return;

      const date = String(btn.dataset.date || "");
      if (!date) return;

      dateInput.value = date;
      dateInput.dispatchEvent(new Event("change"));
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  if (!moreArea.dataset.boundSearchMore) {
    moreArea.dataset.boundSearchMore = "1";
    moreArea.addEventListener("click", async e => {
      const btn = e.target.closest("#diarySearchMoreBtn");
      if (!btn) return;
      if (!activeSearchState?.keyword || !activeSearchState?.hasMoreDiaryRange) return;

      const ok = confirm("さらに90日分を追加で検索しますか？");
      if (!ok) return;

      const nextDays = activeSearchState.searchedDays + DIARY_BLOCK_DAYS;
      renderSearchLoading(activeSearchState.keyword, activeSearchState.anchorDate, nextDays);

      let nextDiary;
      try {
        nextDiary = await searchDiaryJsonByKeywordRange(
          activeSearchState.keyword,
          activeSearchState.anchorDate,
          activeSearchState.searchedDays,
          DIARY_BLOCK_DAYS
        );
      } catch (error) {
        renderSearchFailure(error);
        return;
      }

      activeSearchState.searchedDays = nextDays;
      activeSearchState.diaryTotal += nextDiary.total;
      activeSearchState.diaryHits = mergeByDateAndSource(activeSearchState.diaryHits, nextDiary.hits);
      activeSearchState.hasMoreDiaryRange = await canLoadMoreDiaryRange(
        activeSearchState.anchorDate,
        activeSearchState.searchedDays
      );

      const mergedHits = [...activeSearchState.logHits, ...activeSearchState.diaryHits]
        .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
        .slice(0, SEARCH_LIMIT);

      renderSearchState(activeSearchState.keyword, {
        total: activeSearchState.logTotal + activeSearchState.diaryTotal,
        logTotal: activeSearchState.logTotal,
        diaryTotal: activeSearchState.diaryTotal,
        hits: mergedHits,
        anchorDate: activeSearchState.anchorDate,
        searchDays: activeSearchState.searchedDays,
        rangeStart: buildRangeStartDate(activeSearchState.anchorDate, activeSearchState.searchedDays),
        rangeEnd: activeSearchState.anchorDate,
        hasMoreDiaryRange: activeSearchState.hasMoreDiaryRange
      });
      renderLoadMoreControl(activeSearchState);
    });
  }
}

// ---------------------------------------------------------
// メイン処理
// ---------------------------------------------------------
window.addEventListener("DOMContentLoaded", async () => {

  // 認証（true/false）
  const ok = await verifyLocalAuth();
  if (!ok) return;

  // URL パラメータ
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "view";
  const urlDate = params.get("date");
  const urlQuery = (params.get("q") || "").trim();

  // ★ admin 以外は編集モード禁止
  if (mode === "edit" && window.currentRole !== "admin") {
    location.href = "index.html?mode=view";
    return;
  }

  // ヘッダー描画
  renderHeader();

  // ページ表示
  document.getElementById("form-area").style.display = "block";

  // ★ 日付セット（URL の date を優先）
  const today = getTodayJstDateString();
  const initialDate = urlDate || today;

  const dateInput = document.getElementById("diaryDate");
  const prevDayBtn = document.getElementById("prevDayBtn");
  const lastYearBtn = document.getElementById("lastYearBtn");
  const todayBtn = document.getElementById("todayBtn");
  const nextDayBtn = document.getElementById("nextDayBtn");
  dateInput.value = initialDate;
  syncDiaryDateDisplay(initialDate);
  syncDiaryDayNavigationLabels(initialDate);
  dateInput.readOnly = true;
  const dateDisplay = document.getElementById("diaryDateDisplay");
  if (dateDisplay) {
    dateDisplay.addEventListener("click", () => dateInput.click());
  }
  document.getElementById("closeDiaryDateDialog").addEventListener("click", () => setDiaryMonthMiniOpen(false));
  document.getElementById("diaryDateDialog").addEventListener("close", () => setDiaryMonthMiniOpen(false));
  initDayPhotosModal();

  if (prevDayBtn) {
    prevDayBtn.addEventListener("click", () => {
      dateInput.value = shiftDateByDays(dateInput.value, -1);
      dateInput.dispatchEvent(new Event("change"));
    });
  }

  if (lastYearBtn) {
    lastYearBtn.addEventListener("click", () => {
      dateInput.value = shiftDateByMonths(dateInput.value, -12);
      dateInput.dispatchEvent(new Event("change"));
    });
  }

  if (nextDayBtn) {
    nextDayBtn.addEventListener("click", () => {
      dateInput.value = shiftDateByDays(dateInput.value, 1);
      dateInput.dispatchEvent(new Event("change"));
    });
  }

  if (todayBtn) {
    todayBtn.addEventListener("click", () => {
      const today = getTodayJstDateString();
      dateInput.value = today;
      dateInput.dispatchEvent(new Event("change"));
    });
  }

  // モード切り替えボタン描画（★ initialDate を反映）
  renderModeSwitch(mode, urlQuery);
  bindDiaryPdfButton();
  const searchInput = document.getElementById("diarySearchInput");
  if (searchInput) searchInput.value = urlQuery;
  bindSearchEvents({ mode, dateInput });
  bindMonthMiniDateJump({ mode });
  bindDiaryMonthToggleButton();
  setDiaryMonthMiniOpen(false);

  renderLoadMoreControl(null);
  initCollapse("diarySearchTitle", "diarySearchPanel");

  // ▼ 折りたたみ（作業ログ一覧）
  initCollapse("workListTitle", "workList");

  await renderDiaryForDate({ mode, date: initialDate, saveBtn: null, updateHistory: false, clearSearch: false });

  // ---------------------------------------------------------
  // 保存イベント（編集モードのみ）
  // ---------------------------------------------------------
  const saveBar = document.querySelector(".diary-save-bar");
  const saveBtn = document.getElementById("saveDiaryBtn");

  if (mode === "edit") {
    if (saveBar) saveBar.style.display = "flex";
    saveBtn.style.display = "block";
    saveBtn.disabled = isEditPageLoading;

    saveBtn.addEventListener("click", async () => {
      if (isEditPageLoading) {
        alert("作業カードを読み込み中です。少し待ってから保存してください。");
        return;
      }
      if (isDiarySaving) return;

      const date = dateInput.value;
      if (!date) {
        alert("日付を選択してください。");
        return;
      }

      isDiarySaving = true;
      saveBtn.disabled = true;
      const originalText = saveBtn.textContent;
      saveBtn.textContent = "保存中…";
      let saveSucceeded = false;

      try {
        const saved = await saveDiary(date, window.__currentDiaryWorkGroups || []);
        if (!saved) return;
        saveSucceeded = true;

        const currentSearch = document.getElementById("diarySearchInput")?.value?.trim() || "";
        location.href = buildDiaryUrl("view", date, currentSearch);
        return;
      } finally {
        if (saveSucceeded) return;
        isDiarySaving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = originalText;
      }
    });

  } else {
    if (saveBar) saveBar.style.display = "none";
    saveBtn.style.display = "none";
  }

  // ---------------------------------------------------------
  // 日付変更イベント
  // ---------------------------------------------------------
  dateInput.addEventListener("change", async e => {
    const d = e.target.value;
    syncDiaryDateDisplay(d);
    syncDiaryDayNavigationLabels(d);
    await renderDiaryForDate({ mode, date: d, saveBtn });
  });

  // 編集画面から戻る時（BFCache復帰）に古い CSV キャッシュを破棄して再読込する
  window.addEventListener("pageshow", async (ev) => {
    if (!ev.persisted) return;

    const d = dateInput.value || getTodayJstDateString();

    clearWorkSummaryCache();
    await renderDiaryForDate({ mode, date: d, saveBtn, updateHistory: false });
  });
  // (印刷時の一時処理は削除されました)
});
