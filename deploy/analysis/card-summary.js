// card-summary.js（style.css の h2.section-title に完全対応版）
import { safeFieldName, safeFileName } from "/common/utils.js";
import { loadCSV } from "/common/csv.js";
import { loadNotesForPlantingRef } from "./notes.js";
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
  let weighingSummaries = null;
  try {
    weighingSummaries = await loadWeighingSummaries();
  } catch (error) {
    console.error("計量状況を取得できません:", error);
  }

  let html = "";

  const groupedSources = {};
  summarySources.forEach(source => {
    if (!groupedSources[source.year]) groupedSources[source.year] = [];
    groupedSources[source.year].push(source);
  });

  for (const year of Object.keys(groupedSources).sort()) {
    html += `
      <details>
        <summary>${year} 年</summary>
        <div class="year-block">
    `;

    for (const source of groupedSources[year]) {
      const { fieldKey, file } = source;
      try {
        const url = `${CF_BASE}/logs/summary/${fieldKey}/${year}/${file}?ts=${Date.now()}`;
        const summary = await fetch(url).then(r => r.json());
        html += await renderSummaryCard(summary, harvestBase, weighingSummaries);
      } catch {
        // skip unreadable summary file
      }
    }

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
async function renderSummaryCard(s, harvestBase, weighingSummaries) {

  const seedRef = s.planting.seedRef;
  const seedlingSummary = getSeedlingSummary(seedRef, s.planting.plantDate);

  const hasHarvest =
    !!s.harvest.firstDate &&
    !!s.harvest.lastDate &&
    s.harvest.count > 0;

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

  let harvestPeriod = "未収穫";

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

  const notes = await loadNotesForPlantingRef(s.plantingRef);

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
    <div class="card">

      <!-- ★ style.css の h2.section-title に完全対応 -->
      <h2 class="section-title">定植情報</h2>
      <div class="info-block">
        <div class="info-line">品種：${s.planting.variety}</div>
        <div class="info-line">定植日：${s.planting.plantDate}</div>
        <div class="info-line">定植株数：${s.planting.quantity} 株（セルトレイ：${s.planting.trayType || "-"}穴）</div>
        <div class="info-line">株間 × 条間：${spacingText}</div>
        <div class="info-line">作付け面積：${areaTan.toFixed(2)} 反（${areaM2.toFixed(1)} ㎡）</div>
      </div>

      <h2 class="section-title">収穫情報</h2>
      <div class="info-block">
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
      </div>

      <h2 class="section-title">育苗概要</h2>
      <div class="info-block">
        <div class="info-line">
          播種：${seedlingSummary.sowDate || "—"}　
          育苗期間：${seedlingSummary.days || "—"}日
        </div>
        <div class="info-line link">
          ↳ ${seedRecordLinks(seedRef)}
        </div>
      </div>

      <h2 class="section-title">分析指標</h2>
      <div class="info-block">
        <div class="info-line">
          反当たり収量（計量済み分）：${yieldPerTan} kg/反　
          ${unitsPerTan} 基/反
        </div>
        <div class="info-line">1基あたり平均重量（計量済み分）：${avgPerUnit} kg/基</div>
        ${hasWeight ? '<div class="info-line">反収・達成率は現在の計量済み分に基づく値です。</div>' : ""}
      </div>

      <h2 class="section-title">目標比較</h2>
      <div class="info-block">
        <div class="info-line">目標反収：${targetPerTan ? targetPerTan + " kg/反" : "—"}</div>
        <div class="info-line">
          達成率（計量済み分）：
          <span class="${rateClass}">
            ${achieveRate !== "—" ? achieveRate + "%" : "—"}
          </span>
        </div>
      </div>

      ${notesHTML}

      <div class="info-line" style="font-size:12px; color:#666;">
        最終更新：${updatedJST}
      </div>

    </div>
  `;
}
