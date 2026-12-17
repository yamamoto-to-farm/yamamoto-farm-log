// card-summary.js（style.css の h2.section-title に完全対応版）
import { safeFieldName, safeFileName } from "/common/utils.js";
import { todayLocalYmd } from "/common/date-utils.js?v=1";
import { loadCSV } from "/common/csv.js";
import { loadNotesForPlantingRef } from "./notes.js";
import { renderCultivationOverviewCard } from "./card-cultivation-overview.js?v=20260921-1";
import { seedRecordLinks } from "/common/summary-display.js?v=20261217-1";
import { loadWeighingSummaries, weighingForRef, formatWeighingBins } from "/common/weighing-summary.js?v=20261217-1";

import {
  calcAreaM2,
  calcAreaTan,
  calcYieldPerTan,
  calcUnitsPerTan,
  calcAvgWeight,
  calcDaysToHarvest,
  getSeedlingSummary
} from "./analysis-utils.js";

const CF_BASE = "https://d3sscxnlo0qnhe.cloudfront.net";

/* ===============================
   メインエントリ：カード生成
=============================== */
export async function renderSummaryCards(rawFieldName) {
  const fieldName = safeFieldName(rawFieldName);

  const index = await fetch(`${CF_BASE}/data/summary-index.json?ts=${Date.now()}`)
    .then(r => r.json())
    .catch(() => ({}));

  const summarySources = await resolveSummarySources({ index, rawFieldName, fieldName });

  if (!summarySources.length) {
    return `<p>サマリーがありません</p>`;
  }

  const harvestBase = await fetch(`${CF_BASE}/data/harvestBase.json?ts=${Date.now()}`)
    .then(r => r.json())
    .catch(() => ({ monthly: {} }));

  const tillageDates = await loadTillageDates(fieldName);
  let weighingSummaries = null;
  try {
    weighingSummaries = await loadWeighingSummaries();
  } catch (error) {
    console.error("計量状況を取得できません:", error);
  }

  const allItems = (
    await Promise.all(
      summarySources.map(async (source) => {
        const { fieldKey, year, file } = source;
        try {
          const url = `${CF_BASE}/logs/summary/${fieldKey}/${year}/${file}?ts=${Date.now()}`;
          const summary = await fetch(url).then(r => r.json());
          return { year: String(year), summary };
        } catch {
          return null;
        }
      })
    )
  ).filter(Boolean);

  allItems.sort((a, b) => {
    const da = String(a?.summary?.planting?.plantDate || "");
    const db = String(b?.summary?.planting?.plantDate || "");
    return da.localeCompare(db);
  });

  let prevHarvestLastDate = "";
  allItems.forEach((item, idx) => {
    const cur = item.summary;
    const next = allItems[idx + 1]?.summary;

    cur.__prevHarvestLastDate = prevHarvestLastDate;
    cur.__nextPlantDate = normalizeDate(next?.planting?.plantDate || "");
    cur.__nextPrepStartDate = findNextPrepStartDate(
      tillageDates,
      normalizeDate(cur?.planting?.plantDate || ""),
      normalizeDate(next?.planting?.plantDate || "")
    );

    if (cur?.harvest?.lastDate) {
      prevHarvestLastDate = String(cur.harvest.lastDate);
    }
  });

  const grouped = {};
  allItems.forEach(item => {
    if (!grouped[item.year]) grouped[item.year] = [];
    grouped[item.year].push(item.summary);
  });

  let html = "";

  for (const year of Object.keys(grouped).sort()) {
    const cardsHtml = await Promise.all(
      grouped[year].map(summary => renderSummaryCard(summary, harvestBase, fieldName, rawFieldName, weighingSummaries))
    );

    html += `
      <details>
        <summary>${year} 年</summary>
        <div class="year-block">
    `;

    html += cardsHtml.join("");

    html += `</div></details>`;
  }

  return html;
}

async function resolveSummarySources({ index, rawFieldName, fieldName }) {
  const direct = buildSummarySourcesForField(index, fieldName);
  if (direct.length) return direct;

  const plantingRows = await loadCSV("/logs/planting/all.csv").catch(() => []);
  const targetFiles = new Set(
    plantingRows
      .filter(row => normalizeText(row?.field) === normalizeText(rawFieldName))
      .map(row => `${safeFileName(row?.plantingRef || "")}.json`)
      .filter(v => v !== ".json")
  );

  if (targetFiles.size === 0) return [];

  const fallback = [];
  Object.keys(index || {}).forEach(fieldKey => {
    const byYear = index?.[fieldKey] || {};
    Object.keys(byYear).forEach(year => {
      const files = Array.isArray(byYear[year]) ? byYear[year] : [];
      files.forEach(file => {
        if (targetFiles.has(String(file || ""))) {
          fallback.push({ fieldKey, year: String(year), file: String(file) });
        }
      });
    });
  });

  return fallback;
}

function buildSummarySourcesForField(index, fieldKey) {
  const byYear = index?.[fieldKey] || {};
  const sources = [];

  Object.keys(byYear)
    .sort()
    .forEach(year => {
      const files = Array.isArray(byYear[year]) ? byYear[year] : [];
      files.forEach(file => {
        sources.push({ fieldKey, year: String(year), file: String(file) });
      });
    });

  return sources;
}

function normalizeText(value) {
  return String(value || "")
    .replace(/\s+/g, "")
    .trim();
}

/* ===============================
   達成率の色クラス判定
=============================== */
function getRateClass(rate) {
  if (rate === "—") return "";
  const r = Number(rate);
  if (r >= 100) return "rate-good";
  if (r >= 80) return "rate-ok";
  return "rate-bad";
}

/* ===============================
   summary.json → カードHTML
=============================== */
async function renderSummaryCard(s, harvestBase, fieldName, rawFieldName, weighingSummaries) {

  const seedRef = s.planting.seedRef;
  const seedlingSummary = getSeedlingSummary(seedRef, s.planting.plantDate);
  const lifecyclePhase = s.lifecycle?.phase || "in-cultivation";
  const hasHarvest = !!s.lifecycle?.hasHarvest || (
    !!s.harvest.firstDate &&
    !!s.harvest.lastDate &&
    s.harvest.count > 0
  );

  const daysToHarvest = hasHarvest
    ? calcDaysToHarvest(s.planting.plantDate, s.harvest.firstDate)
    : "—";

  const areaM2 = calcAreaM2(
    s.planting.quantity,
    s.planting.spacing.row,
    s.planting.spacing.bed
  );

  const areaTan = calcAreaTan(areaM2);
  const spacingText = `${s.planting.spacing.row}cm × ${s.planting.spacing.bed}cm`;

  const updatedJST = new Date(s.lastUpdated).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo"
  });

  const weighing = weighingForRef(weighingSummaries, s.plantingRef);
  const totalAmount = weighing.error ? s.harvest.totalAmount : weighing.harvested;
  const totalWeight = weighing.weight;
  const hasWeight = !weighing.error && weighing.weightCount > 0;
  const summaryOutdated = !weighing.error && Math.abs(Number(s.harvest.totalAmount) - totalAmount) > 0.000001;

  const yieldPerTan = hasWeight
    ? calcYieldPerTan(totalWeight, areaTan)
    : "—";

  const unitsPerTan = hasHarvest
    ? calcUnitsPerTan(totalAmount, areaTan)
    : "—";

  const avgPerUnit = hasWeight
    ? calcAvgWeight(totalWeight, weighing.weighed)
    : "—";

  const ym = s.planting.harvestPlanYM;
  const month = ym?.slice(5);

  const targetPerTan =
    month && harvestBase.monthly[month]
      ? harvestBase.monthly[month].yieldPerTan
      : null;

  const achieveRate =
    hasWeight && areaTan > 0 && Number.isFinite(Number(targetPerTan)) && Number(targetPerTan) > 0
      ? ((totalWeight / areaTan / Number(targetPerTan)) * 100).toFixed(1)
      : "—";

  const rateClass = getRateClass(achieveRate);

  let harvestPeriod = "収穫前";

  if (hasHarvest) {
    const firstMD = s.harvest.firstDate.slice(5).replace("-", "/");
    const lastMD = s.harvest.lastDate.slice(5).replace("-", "/");

    const harvestDays =
      Math.floor(
        (new Date(s.harvest.lastDate) - new Date(s.harvest.firstDate))
        / (1000 * 60 * 60 * 24)
      ) + 1;

    harvestPeriod =
      firstMD === lastMD
        ? `${firstMD}（1日）`
        : `${firstMD} ～ ${lastMD}（${harvestDays}日）`;
  }

  const cultivationStart = getCultivationStartDate(
    s.planting.plantDate,
    s.__prevHarvestLastDate
  );
  const plantDate = normalizeDate(s.planting.plantDate || "");

  const today = todayLocalYmd();
  let cultivationEnd = hasHarvest
    ? s.harvest.lastDate
    : today;

  // 未収穫でも次作準備の最初の耕うんがある場合は、その前日で打ち切る
  if (!hasHarvest && s.__nextPrepStartDate) {
    const beforePrep = addDays(s.__nextPrepStartDate, -1);
    if (beforePrep && (!plantDate || beforePrep >= plantDate)) {
      cultivationEnd = beforePrep < today ? beforePrep : today;
    }
  }

  // 未収穫でも次作定植日がある場合は、次作開始の前日で打ち切る
  if (!hasHarvest && s.__nextPlantDate) {
    const beforeNextPlant = addDays(s.__nextPlantDate, -1);
    if (beforeNextPlant && (!plantDate || beforeNextPlant >= plantDate)) {
      cultivationEnd = beforeNextPlant < today ? beforeNextPlant : today;
    }
  }

  // 期間逆転を防ぐ（未収穫で候補日が誤検出された場合の保険）
  if (!hasHarvest && plantDate && cultivationEnd < plantDate) {
    cultivationEnd = today;
  }

  const [notes, cultivationOverviewHTML] = await Promise.all([
    loadNotesForPlantingRef(s.plantingRef),
    renderCultivationOverviewCard({
      fieldName,
      startDate: cultivationStart,
      endDate: cultivationEnd,
      phase: lifecyclePhase
    })
  ]);

  const weatherPageHref = buildFieldWeatherPageUrl({
    field: rawFieldName || fieldName,
    fieldKey: fieldName,
    plantDate: s?.planting?.plantDate || "",
    harvestStart: s?.harvest?.firstDate || "",
    plantingRef: s?.plantingRef || ""
  });

  // 収穫記録があれば破棄不要（一部収穫→残り破棄はメモ・収穫情報側で管理）。既に全量破棄済みの場合も不要
  const canDiscardPlanting = window.currentRole === "admin" && !hasHarvest && !s.lifecycle?.discardedFully && !!s.plantingRef;
  const discardPlantingHTML = canDiscardPlanting
    ? `
        <div class="info-line link">
          ↳ <a href="/planting/discard-planting.html?ref=${encodeURIComponent(s.plantingRef)}&return=${encodeURIComponent(location.pathname + location.search)}">破棄ページへ</a>
        </div>
      `
    : "";

  const notesHTML =
    notes.length > 0
      ? `
      <details class="notes-toggle">
        <summary>【現場メモ】（${notes.length}件）</summary>
        <ul class="notes-list">
          ${notes.map(n => `<li>${n}</li>`).join("")}
        </ul>
      </details>
      `
      : "";

  return `
    <div class="card year-summary-card">
      <div class="year-summary-grid">
        <section class="year-summary-section year-summary-section--plant">
          <h2 class="section-title year-summary-title">定植情報</h2>
          <div class="info-block year-summary-block">
        <div class="info-line">
          品種：<a href="/varieties/index.html?variety=${encodeURIComponent(s.planting.variety)}">
          ${s.planting.variety}
          </a>
        </div>
        <div class="info-line">定植日：${s.planting.plantDate}</div>
        <div class="info-line">定植株数：${s.planting.quantity} 株（セルトレイ：${s.planting.trayType || "-"}穴）</div>
        <div class="info-line">株間 × 条間：${spacingText}</div>
        <div class="info-line">作付け面積：${areaTan.toFixed(2)} 反（${areaM2.toFixed(1)} ㎡）</div>
        ${discardPlantingHTML}
        <div class="info-line">
          <button type="button" class="secondary-btn planting-photos-btn" hidden
            data-planting-ref="${String(s.plantingRef || "").replace(/"/g, "&quot;")}"
            data-variety="${String(s.planting.variety || "").replace(/"/g, "&quot;")}">🌱 生育写真を見る</button>
        </div>
          </div>
        </section>

        <section class="year-summary-section year-summary-section--harvest">
          <h2 class="section-title year-summary-title">収穫情報</h2>
          <div class="info-block year-summary-block">
        <div class="info-line">収穫期間：${harvestPeriod}</div>
        <div class="info-line">収穫回数：${s.harvest.count} 回</div>
        <div class="info-line">収穫合計${weighing.error ? "（サマリー）" : ""}：${weighing.error ? totalAmount : formatWeighingBins(totalAmount)} 基</div>
        <div class="info-line">計量済み：${weighing.error ? "確認できません" : `${formatWeighingBins(weighing.weighed)} 基`}</div>
        <div class="info-line">未計量：${weighing.error ? "確認できません" : weighing.unweighed === null ? "要確認（計量済み基数が収穫基数を超過）" : `${formatWeighingBins(weighing.unweighed)} 基`}</div>
        <div class="info-line">出荷重量：${weighing.error ? "確認できません" : hasWeight ? `${totalWeight.toFixed(1)} kg` : "記録なし"}</div>
        ${!weighing.error ? '<div class="info-line">未計量は同じ定植IDの収穫基数と計量済み基数の差です。</div>' : ""}
        ${weighing.error ? `<div class="info-line">${weighing.error}</div>` : ""}
        ${weighing.unassigned ? '<div class="info-line">定植IDのない収穫・出荷記録は集計対象外です。</div>' : ""}
        ${summaryOutdated ? '<div class="info-line">サマリーと最新の収穫記録が異なります。収穫期間・回数はサマリー更新後に反映されます。</div>' : ""}
        <div class="info-line">定植 → 初回収穫：${daysToHarvest} 日</div>
        <div class="info-line link">
          ↳ <a href="${weatherPageHref}">気象データを見る</a>
        </div>
          </div>
        </section>

        <section class="year-summary-section year-summary-section--seedling">
          <h2 class="section-title year-summary-title">育苗概要</h2>
          <div class="info-block year-summary-block">
        <div class="info-line">
          播種：${seedlingSummary.sowDate || "—"}　
          育苗期間：${seedlingSummary.days || "—"}日
        </div>
        <div class="info-line link">
          ↳ ${seedRecordLinks(seedRef)}
        </div>
          </div>
        </section>

        <section class="year-summary-section year-summary-section--cultivation">
          ${cultivationOverviewHTML}
        </section>

        <section class="year-summary-section year-summary-section--analysis">
          <h2 class="section-title year-summary-title">分析指標</h2>
          <div class="info-block year-summary-block">
        <div class="info-line">
          反当たり収量（計量済み分）：${yieldPerTan} kg/反　
          ${unitsPerTan} 基/反
        </div>
        <div class="info-line">1基あたり平均重量（計量済み分）：${avgPerUnit} kg/基</div>
        ${hasWeight ? '<div class="info-line">反収・達成率は現在の計量済み分に基づく値です。</div>' : ""}
          </div>
        </section>

        <section class="year-summary-section year-summary-section--target">
          <h2 class="section-title year-summary-title">目標比較</h2>
          <div class="info-block year-summary-block">
        <div class="info-line">目標反収：${targetPerTan ? targetPerTan + " kg/反" : "—"}</div>
        <div class="info-line">
          達成率（計量済み分）：
          <span class="${rateClass}">
            ${achieveRate !== "—" ? achieveRate + "%" : "—"}
          </span>
        </div>
          </div>
        </section>
      </div>

      ${notesHTML}

      <div class="info-line year-summary-updated">
        最終更新：${updatedJST}
      </div>

    </div>
  `;
}

function buildFieldWeatherPageUrl({ field, fieldKey, plantDate, harvestStart, plantingRef }) {
  const params = new URLSearchParams({
    field: String(field || "").trim(),
    fieldKey: String(fieldKey || "").trim(),
    plantDate: String(plantDate || "").trim(),
    harvestStart: String(harvestStart || "").trim(),
    plantingRef: String(plantingRef || "").trim(),
    return: `${location.pathname}${location.search}`
  });

  return `/fields/weather.html?${params.toString()}`;
}

function getCultivationStartDate(plantDate, prevHarvestLastDate) {
  const plant = normalizeDate(plantDate);
  const prev = normalizeDate(prevHarvestLastDate);

  if (!plant) return "";
  // 前作が無い場合は、今作準備として過去分をすべて含める
  if (!prev) return "";

  const nextDay = addDays(prev, 1);
  if (!nextDay) return plant;

  // 前作収穫翌日が定植日を超える場合は、従来どおり定植日開始にする
  return nextDay <= plant ? nextDay : plant;
}

function normalizeDate(value) {
  const text = String(value || "").trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return "";
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function addDays(dateText, days) {
  const d = new Date(`${dateText}T00:00:00`);
  if (Number.isNaN(d.getTime())) return "";
  d.setDate(d.getDate() + days);

  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

async function loadTillageDates(fieldName) {
  const path = `${CF_BASE}/logs/tillage/${encodeURIComponent(fieldName)}.json?ts=${Date.now()}`;

  try {
    const res = await fetch(path, { cache: "no-store" });
    if (!res.ok) return [];

    const data = await res.json();
    const years = data?.years || {};
    const out = [];

    Object.keys(years).forEach(y => {
      const entries = years[y]?.entries;
      if (!Array.isArray(entries)) return;

      entries.forEach(e => {
        const d = normalizeDate(e?.date || "");
        if (d) out.push(d);
      });
    });

    return Array.from(new Set(out)).sort();
  } catch {
    return [];
  }
}

function findNextPrepStartDate(tillageDates, plantDate, nextPlantDate) {
  if (!Array.isArray(tillageDates) || tillageDates.length === 0) return "";
  if (!plantDate) return "";

  // 現作定植日より後で、次作定植日が分かる場合はその前までを候補にする
  for (const d of tillageDates) {
    if (d <= plantDate) continue;
    if (nextPlantDate && d >= nextPlantDate) continue;
    return d;
  }

  return "";
}
