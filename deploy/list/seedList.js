// ===============================
// seedList.js（播種ベース一覧）
// ===============================

import { loadCSV, normalizeKeys } from "/common/csv.js?v=20260821-quote-fix";
import { loadJSON } from "/common/json.js";
import { calcAreaM2, calcAreaTan } from "/fields/analysis-utils.js";

import {
  openYearModal,
  openFieldModal,
  openVarietyModal,
  setFilterData,
  getFilterState,
  setFilterState
} from "/common/filter.js";

import { showInfoModal } from "/common/showInfoModal.js";
import { buildSeedRemainingMap, calcSeedDiscardQuantity, splitSeedRefs } from "/common/seed-remaining.js?v=1";
import { showPlantingDetailModal } from "/common/planting-detail.js?v=20261218-history-1";

let seedRows = [];
let plantingRows = [];
let nurseryRows = [];
let discardSeedRows = [];
let varietyData = [];
let fieldData = [];
let canDiscard = false;

let filterData = {};
let initialized = false;
let seedDateSortOrder = null; // null | asc | desc
let seedDebugInfo = {
  loadedAt: "",
  files: []
};

const DEBUG_THRESHOLD_DATE = "2026-07-16";
const DEBUG_CF_BASE = "https://d3sscxnlo0qnhe.cloudfront.net";
const DEBUG_S3_BASE = "https://yamamoto-farm-log.s3.ap-northeast-1.amazonaws.com";

function buildDebugUrl(path) {
  const normalized = String(path || "").trim();
  if (!normalized) return "";
  if (/^https?:\/\//.test(normalized)) return normalized;
  const base = normalized.startsWith("/logs/") ? DEBUG_S3_BASE : DEBUG_CF_BASE;
  return `${base}${normalized.startsWith("/") ? normalized : `/${normalized}`}`;
}

function logSeedDebug(event, detail = {}) {
  if (!isSeedDebugEnabled()) return;
  console.info(`[seedList-debug] ${event}`, detail);
}

function isSeedDebugEnabled() {
  return new URLSearchParams(location.search).get("debugSeed") === "1" ||
    localStorage.getItem("debugSeedList") === "1";
}

/* ============================================================
   外部から呼ばれるエントリポイント
============================================================ */
export async function renderSeedList() {
  try {
    if (!initialized) {
      await initSeedListPage();
      initialized = true;
    }
  } catch (e) {
    console.error("[seedList] 初期化失敗:", e);
    const tableArea = document.getElementById("table-area");
    if (tableArea) {
      tableArea.innerHTML = `<div class="card"><p>播種ログを読み込めませんでした。</p><p>${String(e?.message || e)}</p></div>`;
    }
    return;
  }

  const refs = splitSeedRefs(new URLSearchParams(location.search).get("seedRef")).map(normalizeRef);
  const state = window.currentFilterState || {};
  const filtered = refs.length
    ? seedRows.filter(row => refs.includes(normalizeRef(row.seedRef)))
    : applyAllFilters(seedRows, state);
  const refStatus = document.getElementById("seed-ref-status");
  if (refStatus) {
    refStatus.hidden = !refs.length;
    if (refs.length) {
      const missing = refs.filter(ref => !seedRows.some(row => normalizeRef(row.seedRef) === ref));
      refStatus.textContent = missing.length
        ? `播種IDが見つかりません：${missing.join("、")}。`
        : `指定された播種記録：${refs.join("、")}。播種日を押すと詳細を表示します。`;
      const link = document.createElement("a");
      link.href = `${location.pathname}?mode=seed`;
      link.textContent = "播種一覧へ";
      refStatus.append(" ", link);
    }
  }
  renderTable(filtered);
}

/* ============================================================
   初期化
============================================================ */
async function initSeedListPage() {

  if (window.currentRole === "admin") canDiscard = true;

  seedDebugInfo = {
    loadedAt: new Date().toLocaleString("ja-JP"),
    files: []
  };

  seedRows = await loadSeedCsvDebug("播種CSV", "/logs/seed/all.csv", ["seedDate"]);
  plantingRows = await loadSeedCsvDebug("定植CSV", "/logs/planting/all.csv", ["plantDate"]);
  nurseryRows = await loadSeedCsvDebug("育苗CSV", "/logs/nursery/all.csv", ["date", "nurseryDate"], { optional: true });
  discardSeedRows = await loadSeedCsvDebug("播種破棄CSV", "/logs/discard-seed/all.csv", ["discardDate"], { optional: true });
  fieldData = await loadSeedJsonDebug("圃場JSON", "/data/fields.json");
  varietyData = await loadSeedJsonDebug("品種JSON", "/data/varieties.json");

  /* ▼ 年 → 月マップ生成 */
  const ymMap = {};
  seedRows.forEach(r => {
    if (!r.seedDate) return;
    const y = r.seedDate.slice(0, 4);
    const m = r.seedDate.slice(5, 7);
    if (!ymMap[y]) ymMap[y] = [];
    if (!ymMap[y].includes(m)) ymMap[y].push(m);
  });
  Object.keys(ymMap).forEach(y => ymMap[y].sort());

  /* ▼ 品種 type → name */
  const typeMap = {};
  const typeOrder = [];
  varietyData.forEach(v => {
    if (!typeMap[v.type]) {
      typeMap[v.type] = [];
      typeOrder.push(v.type);
    }
    typeMap[v.type].push(v.name);
  });

  const areaMap = {};
  const areaOrder = [];
  (Array.isArray(fieldData) ? fieldData : []).forEach(f => {
    const area = String(f?.area || "").trim() || "未分類";
    const name = String(f?.name || "").trim();
    if (!name) return;
    if (!areaMap[area]) {
      areaMap[area] = [];
      areaOrder.push(area);
    }
    areaMap[area].push(name);
  });

  filterData = {
    years: Object.keys(ymMap).sort(),
    months: ymMap,
    fields: { parents: areaOrder, children: areaMap },
    varieties: { parents: typeOrder, children: typeMap }
  };

  // ▼ フィルタ UI 初期化
  setFilterData(filterData);

  // ▼ list.js がモード切替時に再適用できるよう保存
  window.seedFilterData = filterData;

  document.querySelector('[data-type="year"]').addEventListener("click", openYearModal);
  document.querySelector('[data-type="field"]').addEventListener("click", openFieldModal);
  document.querySelector('[data-type="variety"]').addEventListener("click", openVarietyModal);

  /* ============================================================
     ★ フィルタ適用時：seed モードのときだけ動く
  ============================================================ */
  window.addEventListener("filter:apply", (e) => {
    if (window.currentListMode !== "seed") return;  // ← これが重要
    clearSeedRefSelection();
    window.currentFilterState = e.detail;
    renderTable(applyAllFilters(seedRows, e.detail));
  });

  window.addEventListener("filter:reset", () => {
    if (window.currentListMode !== "seed") return;  // ← これが重要
    clearSeedRefSelection();
    window.currentFilterState = {};
    renderTable(seedRows);
  });

  applyDefaultSeasonFilterIfNeeded(ymMap);
}

function clearSeedRefSelection() {
  const params = new URLSearchParams(location.search);
  if (!params.has("seedRef")) return;
  params.delete("seedRef");
  history.replaceState(null, "", `${location.pathname}?${params}`);
  const status = document.getElementById("seed-ref-status");
  if (status) status.hidden = true;
}

async function loadSeedCsvDebug(label, path, dateFields = [], options = {}) {
  const startedAt = performance.now();
  const url = buildDebugUrl(path);
  logSeedDebug("loadCSV:start", { label, path, url });
  try {
    const rows = normalizeKeys(await loadCSV(path));
    const info = {
      label,
      path,
      url,
      status: "OK",
      rows: rows.length,
      ms: Math.round(performance.now() - startedAt),
      ...getDateRangeInfo(rows, dateFields)
    };
    seedDebugInfo.files.push(info);
    logSeedDebug("loadCSV:success", info);
    return rows;
  } catch (e) {
    const info = {
      label,
      path,
      url,
      status: options.optional ? "SKIP" : "ERROR",
      rows: 0,
      ms: Math.round(performance.now() - startedAt),
      error: String(e?.message || e)
    };
    seedDebugInfo.files.push(info);
    logSeedDebug("loadCSV:error", info);
    if (options.optional) return [];
    throw e;
  }
}

async function loadSeedJsonDebug(label, path) {
  const startedAt = performance.now();
  const url = buildDebugUrl(path);
  logSeedDebug("loadJSON:start", { label, path, url });
  const data = await loadJSON(path);
  const rows = Array.isArray(data) ? data.length : Object.keys(data || {}).length;
  const info = {
    label,
    path,
    url,
    status: "OK",
    rows,
    ms: Math.round(performance.now() - startedAt)
  };
  seedDebugInfo.files.push(info);
  logSeedDebug("loadJSON:success", info);
  return data;
}

function getDateRangeInfo(rows, dateFields = []) {
  const dates = [];
  (Array.isArray(rows) ? rows : []).forEach(row => {
    for (const field of dateFields) {
      const value = String(row?.[field] || "").trim();
      if (value) {
        dates.push(value);
        break;
      }
    }
  });
  dates.sort();
  return {
    minDate: dates[0] || "",
    maxDate: dates[dates.length - 1] || ""
  };
}

function applyDefaultSeasonFilterIfNeeded(ymMap) {
  if (new URLSearchParams(location.search).has("seedRef")) return;
  const current = getFilterState();
  const alreadySelected =
    current.yearMonths.length > 0 ||
    current.fields.length > 0 ||
    current.varieties.length > 0;
  if (alreadySelected) return;

  const now = new Date();
  const baseYear = now.getFullYear();

  const targets = [];
  for (let m = 7; m <= 12; m += 1) {
    targets.push(`${baseYear}-${String(m).padStart(2, "0")}`);
  }
  for (let m = 1; m <= 3; m += 1) {
    targets.push(`${baseYear + 1}-${String(m).padStart(2, "0")}`);
  }

  const available = new Set(
    Object.entries(ymMap || {}).flatMap(([year, months]) =>
      (months || []).map(month => `${year}-${month}`)
    )
  );

  const matched = targets.filter(ym => available.has(ym));
  if (!matched.length) return;

  window.currentFilterState = {
    ...(window.currentFilterState || {}),
    yearMonths: [...matched],
    fields: [],
    varieties: []
  };

  setFilterState({ yearMonths: matched, fields: [], varieties: [] }, { apply: true });
}

/* ============================================================
   フィルタ適用
============================================================ */
function applyAllFilters(rows, state) {

  let result = rows;

  if (state.yearMonths?.length) {
    result = result.filter(r => {
      const y = r.seedDate?.slice(0, 4);
      const m = r.seedDate?.slice(5, 7);
      return state.yearMonths.includes(`${y}-${m}`);
    });
  }

  if (state.varieties?.length) {
    result = result.filter(r => state.varieties.includes(r.varietyName));
  }

  return result;
}

/* ============================================================
   定植ID（seedRef → plantingRef[]）
============================================================ */
function getPlantingRefs(seedRef, allocationsByRef) {
  const ref = normalizeRef(seedRef);
  if (!ref) return [];

  // 複数 seedRef を同時に併記した定植記録も、このロットに按分された分だけを抽出
  const allocations = allocationsByRef.get(ref) || [];

  return allocations.map(({ plantingRef, allocated }) => ({
    plantingRef,
    quantity: allocated
  }));
}

function normalizeRef(value) {
  return String(value ?? "").replace(/\s+/g, "").trim();
}

// 播種ロットの残数計算は /common/seed-remaining.js に統一（定植・破棄ページと共通化）

function formatCount(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return "0";
  const rounded = Math.round(num * 10) / 10;
  if (Math.abs(rounded - Math.round(rounded)) < 1e-9) {
    return Math.round(rounded).toLocaleString();
  }
  return rounded.toLocaleString();
}

function formatTrayCount(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return "-";

  const rounded = Math.round(num * 10) / 10;
  if (Math.abs(rounded - Math.round(rounded)) < 1e-9) {
    return `${Math.round(rounded).toLocaleString()}枚`;
  }
  return `${rounded.toLocaleString()}枚`;
}

function formatTrayWithType(trayCount, trayType) {
  const trayText = formatTrayCount(trayCount);
  const typeNum = Number(trayType || 0);
  if (Number.isFinite(typeNum) && typeNum > 0) {
    return `${trayText}（${Math.round(typeNum)}穴）`;
  }
  return trayText;
}

function resolveTrayUnit(seedRow) {
  const trayType = Number(seedRow?.trayType || 0);
  if (Number.isFinite(trayType) && trayType > 0) return trayType;

  const seedCount = Number(seedRow?.seedCount || 0);
  const trayCount = Number(seedRow?.trayCount || 0);
  if (Number.isFinite(seedCount) && Number.isFinite(trayCount) && seedCount > 0 && trayCount > 0) {
    return seedCount / trayCount;
  }

  return null;
}

function renderRemainingStockCell(seedRow, remainingByRef) {
  const info = getRemainingSeedInfo(seedRow, remainingByRef);

  if (!info.trayUnit) {
    if (info.discarded > 0) {
      return `${formatCount(info.remaining)}<div style="font-size:12px;color:#6b7280;">破棄:${formatCount(info.discarded)}株</div>`;
    }
    return `${formatCount(info.remaining)}株`;
  }

  if (info.discarded > 0) {
    return `${formatTrayWithType(info.remainingTrays, info.trayType)}<div style="font-size:12px;color:#6b7280;">破棄:${formatTrayWithType(info.discardedTrays, info.trayType)}</div>`;
  }
  return formatTrayWithType(info.remainingTrays, info.trayType);
}

function getRemainingSeedInfo(seedRow, remainingByRef) {
  const ref = normalizeRef(seedRow?.seedRef);
  const remaining = Math.max(0, Number(remainingByRef.get(ref) || 0));
  const discarded = calcSeedDiscardQuantity(ref, discardSeedRows, nurseryRows);

  const trayUnit = resolveTrayUnit(seedRow);
  const trayType = Number(seedRow?.trayType || 0);

  return {
    remaining,
    discarded,
    trayUnit,
    trayType,
    remainingTrays: trayUnit ? remaining / trayUnit : 0,
    discardedTrays: trayUnit ? discarded / trayUnit : 0
  };
}

/* ============================================================
   モーダル用データ
============================================================ */
function getSeedDetail(row) {
  return {
    title: `播種情報：${row.seedRef}`,
    html: `
      <p><b>播種ID：</b>${row.seedRef}</p>
      <p><b>株数：</b>${row.seedCount}</p>
      <p><b>トレイ種別：</b>${row.trayType}</p>
      <p><b>メモ：</b><br>${row.memo ?? ""}</p>
      <p><b>種子の種類：</b>${row.source ?? ""}</p>
    `
  };
}

/* ============================================================
   予定面積(反)
============================================================ */
function calcSeedAreaTan(seedCount) {
  const spacingRow = 34;
  const spacingBed = 60;
  const areaM2 = calcAreaM2(seedCount, spacingRow, spacingBed);
  return calcAreaTan(areaM2);
}

/* ============================================================
   テーブル描画
============================================================ */
function renderTable(rows) {

  const tableArea = document.getElementById("table-area");
  const sortedRows = sortRowsByDate(rows, "seedDate", seedDateSortOrder);
  const state = window.currentFilterState || {};

  let html = `
    <table>
      <thead>
        <tr>
          <th id="th-seed-date">${buildSeedDateHeaderLabel()}</th>
          <th>品種</th>
          <th>枚数</th>
          <th id="th-area">予定面積(反)</th>
          <th>残トレイ枚数</th>
          <th>定植ID</th>
        </tr>
      </thead>
      <tbody>
  `;

  let totalTray128 = 0;
  let totalTray200 = 0;
  let totalSeed = 0;
  let totalAreaTan = 0;
  let discardedTray128 = 0;
  let discardedTray200 = 0;
  let discardedSeed = 0;
  let discardedAreaTan = 0;
  let remainingTray128 = 0;
  let remainingTray200 = 0;
  let remainingSeed = 0;
  let remainingAreaTan = 0;
  const { remainingByRef, allocationsByRef } = buildSeedRemainingMap(seedRows, plantingRows, discardSeedRows, nurseryRows);

  sortedRows.forEach(r => {

    const tray = Number(r.trayCount || 0);
    const seedCount = Number(r.seedCount || 0);
    const trayType = Number(r.trayType || 0);
    const areaTan = calcSeedAreaTan(seedCount);

    if (trayType === 128) totalTray128 += tray;
    if (trayType === 200) totalTray200 += tray;
    totalSeed += seedCount;
    totalAreaTan += areaTan;

    const remainingInfo = getRemainingSeedInfo(r, remainingByRef);
    if (trayType === 128) discardedTray128 += remainingInfo.discardedTrays;
    if (trayType === 200) discardedTray200 += remainingInfo.discardedTrays;
    discardedSeed += remainingInfo.discarded;
    discardedAreaTan += calcSeedAreaTan(remainingInfo.discarded);
    if (trayType === 128) remainingTray128 += remainingInfo.remainingTrays;
    if (trayType === 200) remainingTray200 += remainingInfo.remainingTrays;
    remainingSeed += remainingInfo.remaining;
    remainingAreaTan += calcSeedAreaTan(remainingInfo.remaining);

    const plantingRefs = getPlantingRefs(r.seedRef, allocationsByRef);
    const totalQuantity = plantingRefs.reduce((sum, { quantity }) => sum + Number(quantity || 0), 0);
    const plantingHtml = plantingRefs.length
      ? plantingRefs.map(({ plantingRef, quantity }) => {
          // このロット自体の trayType で換算（定植記録側の trayTypeは他ロットと混在することがあり信頼できない）
          const trayText = trayType > 0
            ? `（${formatTrayCount(quantity / trayType)}）`
            : "";
          return `<a href="#" class="planting-ref-link" data-ref="${escapeHtml(plantingRef)}">${escapeHtml(plantingRef)}</a>${trayText}`;
        }).join("<br>")
      : "-";

    html += `<tr>
      <td class="seed-date-cell" data-id="${r.seedRef}">${r.seedDate ?? ""}</td>

      <td>
        <a href="/varieties/index.html?variety=${encodeURIComponent(r.varietyName)}">
          ${r.varietyName ?? ""}
        </a>
      </td>

      <td>${formatTrayWithType(tray, trayType)}</td>
      <td>${areaTan.toFixed(2)}</td>
      <td>${renderRemainingStockCell(r, remainingByRef)}</td>
      <td class="planting-refs-cell"${plantingRefs.length >= 2 ? ` data-seed-ref="${escapeHtml(r.seedRef)}" data-total-quantity="${totalQuantity}" data-tray-type="${trayType}"` : ""}>${plantingHtml}</td>
    </tr>`;
  });

  html += `
      </tbody>
    </table>
  `;

  document.getElementById("countArea").textContent = `${rows.length} 件`;
  const discardRate = totalSeed > 0 ? (discardedSeed / totalSeed) * 100 : 0;
  document.getElementById("summaryArea").innerHTML =
    `<div class="seed-summary">
      <section class="seed-summary-group">
        <h3>播種実績</h3>
        <div class="seed-summary-rows">
          <div class="seed-summary-row seed-summary-tray-row"><span>総枚数</span><strong class="seed-summary-tray-values"><span>${formatTrayCount(totalTray128)}（128穴）</span><span>${formatTrayCount(totalTray200)}（200穴）</span></strong></div>
          <div class="seed-summary-row"><span>総株数</span><strong>${totalSeed.toLocaleString()} 株</strong></div>
          <div class="seed-summary-row"><span>予定面積</span><strong>${totalAreaTan.toFixed(2)} 反</strong></div>
        </div>
      </section>
      <section class="seed-summary-group seed-summary-group--discard">
        <h3>破棄</h3>
        <div class="seed-summary-rows">
          <div class="seed-summary-row seed-summary-tray-row"><span>破棄枚数</span><strong class="seed-summary-tray-values"><span>${formatTrayCount(discardedTray128)}（128穴）</span><span>${formatTrayCount(discardedTray200)}（200穴）</span></strong></div>
          <div class="seed-summary-row"><span>破棄株数</span><strong>${formatCount(discardedSeed)} 株</strong></div>
          <div class="seed-summary-row"><span>破棄相当面積</span><strong>${discardedAreaTan.toFixed(2)} 反</strong></div>
          <div class="seed-summary-row"><span>破棄率</span><strong>${discardRate.toFixed(1)}%</strong></div>
        </div>
      </section>
      <section class="seed-summary-group seed-summary-group--remaining">
        <h3>残り</h3>
        <div class="seed-summary-rows">
          <div class="seed-summary-row seed-summary-tray-row"><span>残り枚数</span><strong class="seed-summary-tray-values"><span>${formatTrayCount(remainingTray128)}（128穴）</span><span>${formatTrayCount(remainingTray200)}（200穴）</span></strong></div>
          <div class="seed-summary-row"><span>残り株数</span><strong>${formatCount(remainingSeed)} 株</strong></div>
          <div class="seed-summary-row"><span>残り面積</span><strong>${remainingAreaTan.toFixed(2)} 反</strong></div>
        </div>
      </section>
    </div>`;

  window.dispatchEvent(new CustomEvent("list:summary-updated"));

  tableArea.innerHTML = `${isSeedDebugEnabled() ? buildSeedDebugPanel(rows, state) : ""}${html}`;

  const dateHeader = document.getElementById("th-seed-date");
  if (dateHeader) {
    dateHeader.style.cursor = "pointer";
    dateHeader.title = "クリックで昇順/降順を切り替え";
    dateHeader.addEventListener("click", () => {
      seedDateSortOrder = seedDateSortOrder === "asc" ? "desc" : "asc";
      renderTable(rows);
    });
  }  /* ▲ 定植 ID セルの余白クリックで合計枚数をモーダル表示 */
  document.querySelectorAll(".planting-refs-cell[data-seed-ref]").forEach(cell => {
    cell.classList.add("is-clickable");
    cell.addEventListener("click", (event) => {
      if (event.target.closest(".planting-ref-link")) return;
      const totalQuantity = Number(cell.dataset.totalQuantity || 0);
      const cellTrayType = Number(cell.dataset.trayType || 0);
      const totalText = cellTrayType > 0 ? formatTrayCount(totalQuantity / cellTrayType) : `${formatCount(totalQuantity)}株`;
      showInfoModal(
        `定植記録 合計（${cell.dataset.seedRef}）`,
        `<p><b>合計：</b>${totalText}（${formatCount(totalQuantity)}株）</p>`
      );
    });
  });
  /* ▲ 定植 ID クリックで定植一覧と同じモーダルを表示 */
  document.querySelectorAll(".planting-ref-link").forEach(link => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      showPlantingDetailModal(link.dataset.ref, { canDiscard });
    });
  });
  /* ▼ 播種日クリックでモーダル */
  document.querySelectorAll(".seed-date-cell").forEach(cell => {
    cell.addEventListener("click", () => {
      const ref = cell.dataset.id;
      const row = seedRows.find(s => s.seedRef === ref);
      const data = getSeedDetail(row);

      const discardActionHtml = canDiscard && ref
        ? `<div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:12px;"><button class="secondary-btn" id="seed-modal-discard-btn" type="button">破棄ページへ</button><a class="secondary-btn" href="/admin/edit-csv/index.html?type=seed&amp;file=all.csv&amp;search=${encodeURIComponent(ref)}">CSVを編集</a></div>`
        : "";

      showInfoModal(data.title, `${data.html}${discardActionHtml}`);

      if (canDiscard && ref) {
        const discardBtn = document.getElementById("seed-modal-discard-btn");
        if (discardBtn) {
          discardBtn.addEventListener("click", () => {
            location.href = `/seed/discard-seed.html?ref=${encodeURIComponent(ref)}`;
          });
        }
      }
    });
  });

  /* ▼ 予定面積(反) ヘッダークリックで説明モーダル */
  document.getElementById("th-area").addEventListener("click", () => {
    showInfoModal(
      "予定面積の計算基準",
      `
        <p><b>予定面積は以下の基準で計算しています：</b></p>
        <p>株間：34cm / 畝間：60cm</p>
        <p>※播種一覧では実績面積ではなく、播種株数から算出した予定面積を表示します。</p>
      `
    );
  });

}

function buildSeedDebugPanel(filteredRows, state) {
  const rawAfterThreshold = seedRows.filter(r => String(r.seedDate || "") > DEBUG_THRESHOLD_DATE);
  const filteredAfterThreshold = (Array.isArray(filteredRows) ? filteredRows : [])
    .filter(r => String(r.seedDate || "") > DEBUG_THRESHOLD_DATE);
  const latestRows = seedRows
    .slice()
    .sort((a, b) => String(b.seedDate || "").localeCompare(String(a.seedDate || "")))
    .slice(0, 8);
  const selectedYearMonths = Array.isArray(state.yearMonths) ? state.yearMonths : [];
  const hasHiddenLaterRows = rawAfterThreshold.length > 0 && filteredAfterThreshold.length === 0;

  return `
    <details class="card" style="margin:0 0 12px; font-size:13px;" open>
      <summary style="cursor:pointer; font-weight:bold; color:#064e3b;">播種一覧デバッグ</summary>
      <div style="margin-top:8px; line-height:1.7;">
        <div>読込時刻: ${escapeHtml(seedDebugInfo.loadedAt || "-")}</div>
        <div>現在フィルタ: 年月=${escapeHtml(selectedYearMonths.join(" / ") || "なし")} / 圃場=${escapeHtml((state.fields || []).join(" / ") || "なし")} / 品種=${escapeHtml((state.varieties || []).join(" / ") || "なし")}</div>
        <div>播種CSV: 全${seedRows.length}件 / 表示${filteredRows.length}件 / ${DEBUG_THRESHOLD_DATE}より後: 全${rawAfterThreshold.length}件・表示${filteredAfterThreshold.length}件</div>
        ${hasHiddenLaterRows ? `<div style="color:#b45309; font-weight:bold;">${DEBUG_THRESHOLD_DATE}より後の播種は読み込めていますが、現在のフィルタで除外されています。</div>` : ""}
        <table style="margin-top:8px; width:100%; font-size:12px;">
          <thead><tr><th>種別</th><th>読込パス</th><th>状態</th><th>件数</th><th>日付範囲</th><th>ms</th></tr></thead>
          <tbody>
            ${seedDebugInfo.files.map(file => `
              <tr>
                <td>${escapeHtml(file.label)}</td>
                <td>${escapeHtml(file.path)}</td>
                <td>${escapeHtml(file.status)}${file.error ? `<br>${escapeHtml(file.error)}` : ""}</td>
                <td>${escapeHtml(file.rows)}</td>
                <td>${escapeHtml([file.minDate, file.maxDate].filter(Boolean).join(" - ") || "-")}</td>
                <td>${escapeHtml(file.ms)}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
        <div style="margin-top:8px;">最新日付側サンプル: ${latestRows.map(r => `${escapeHtml(r.seedDate)} ${escapeHtml(r.varietyName)} ${escapeHtml(r.seedRef)}`).join(" / ") || "-"}</div>
      </div>
    </details>
  `;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildSeedDateHeaderLabel() {
  if (seedDateSortOrder === "asc") return "播種日 ▲";
  if (seedDateSortOrder === "desc") return "播種日 ▼";
  return "播種日";
}

function sortRowsByDate(rows, key, order) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  if (!order) return list;

  const factor = order === "asc" ? 1 : -1;
  return list.sort((a, b) => {
    const av = dateToSortableNumber(a?.[key]);
    const bv = dateToSortableNumber(b?.[key]);
    return (av - bv) * factor;
  });
}

function dateToSortableNumber(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return -1;
  return Number(text.replace(/-/g, ""));
}
