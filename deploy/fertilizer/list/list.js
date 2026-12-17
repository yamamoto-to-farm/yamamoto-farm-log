// fertilizer/list/list.js

import {
  loadFertilizerMaster,
  loadAllFertilizerLogs,
  collectYears
} from "./list-utils.js?v=20261217-1";
import { openFertilizerModal } from "/common/filter/filter-fertilizer.js?v=1";
import { setFilterData, filterState } from "/common/filter/filter-core.js?v=1";
import { initActiveFilterUI } from "/common/filter/filter-active.js?v=1";
import { setupSmartBackButton } from "/common/navigation-back.js?v=1";

const viewState = {
  master: [],
  usage: {},
  years: []
};

/* ============================================================
   初期化
============================================================ */
export async function initFertilizerList() {
  const [master, logs] = await Promise.all([
    loadFertilizerMaster(),
    loadAllFertilizerLogs()
  ]);
  const years = collectYears(logs);

  // ★ 高速化の核心：全ログを一括集計
  const usage = buildUsageIndex(logs);

  viewState.master = master;
  viewState.usage = usage;
  viewState.years = years;

  setupFilterUi(master, years);
  setupBackButton();
  renderList();
}

function setupBackButton() {
  setupSmartBackButton({
    elementId: "fertilizer-back-btn",
    fallbackPath: "/fertilizer/index.html",
    logInputPath: "/fertilizer/index.html",
    logInputLabel: "施肥ログへ戻る"
  });
}

function setupFilterUi(master, years) {
  const yearSelect = document.getElementById("year-select");
  const openBtn = document.getElementById("open-fertilizer-modal");

  if (yearSelect) {
    yearSelect.innerHTML = years
      .map(y => `<option value="${y}">${y}年</option>`)
      .join("");
  }

  const categories = groupByCategory(master);
  setFilterData({
    fertilizers: {
      parents: Object.keys(categories),
      children: Object.fromEntries(
        Object.entries(categories).map(([cat, list]) => [cat, list.map(v => v.name)])
      )
    }
  });

  filterState.fertilizers = [];
  initActiveFilterUI();

  if (openBtn) {
    openBtn.onclick = () => openFertilizerModal({ mode: "filter" });
  }

  if (yearSelect) {
    yearSelect.onchange = () => renderList();
  }

  window.addEventListener("filter:apply", () => renderList());
  window.addEventListener("filter:reset", () => renderList());
}

function renderList() {
  const yearSelect = document.getElementById("year-select");
  const selectedYear = Number(yearSelect?.value || viewState.years[0] || 0);
  const master = viewState.master;
  const usage = viewState.usage;

  const selectedNames = new Set(filterState.fertilizers || []);
  const hasFilter = selectedNames.size > 0;

  const container = document.getElementById("fertilizer-container");
  if (!container) return;

  const categories = groupByCategory(master);
  let html = `<div class="year-block"><h2 class="year-title">${selectedYear}年</h2>`;

  Object.keys(categories).forEach(cat => {
    const list = hasFilter
      ? categories[cat].filter(f => selectedNames.has(f.name))
      : categories[cat];

    const tableHTML = createCategoryTableHTML(selectedYear, list, usage);
    if (!tableHTML) return;

    html += `
      <details class="cat-block" open>
        <summary>${cat}</summary>
        ${tableHTML}
      </details>
    `;
  });

  html += `</div>`;
  container.innerHTML = html;
}

/* ============================================================
   ★ 全ログを一括集計（高速化の核心）
============================================================ */
function buildUsageIndex(logs) {
  const usage = {}; // usage[year][fertName][month] = kg

  logs.forEach(field => {
    const year = field.year;
    if (!usage[year]) usage[year] = {};

    field.entries.forEach(e => {
      if (!e.distributed) return;

      const month = Number(e.date.slice(5, 7));

      e.distributed.forEach(f => {
        const name = f.name;
        const amount = Number(f.amount_kg || 0);

        if (!usage[year][name]) usage[year][name] = Array(13).fill(0);
        usage[year][name][month] += amount;
      });
    });
  });

  return usage;
}

/* ============================================================
   テーブル HTML を直接生成（DOM操作を最小化）
============================================================ */
function createCategoryTableHTML(year, fertList, usage) {
  let rows = "";

  fertList.forEach(fert => {
    const monthly = usage[year]?.[fert.name] || Array(13).fill(0);

    const total = monthly.reduce((a, b) => a + b, 0);
    if (total === 0) return;

    rows += `
      <tr>
        <td class="sticky-col">${fert.name}</td>
        ${monthly.slice(1).map((v, i) => `
          <td class="${v === 0 ? "zero" : "value"} clickable"
              onclick="location.href='month.html?year=${year}&month=${i+1}&fert=${encodeURIComponent(fert.name)}'">
            ${formatAmount(v)}
          </td>
        `).join("")}
        <td class="total">${formatAmount(total)}</td>
      </tr>
    `;
  });

  if (!rows) return null;

  return `
    <div class="table-scroll"><table class="fert-table">
      <thead>
        <tr>
          <th class="sticky-col">肥料名</th>
          ${[...Array(12).keys()].map(m => `<th>${m + 1}月</th>`).join("")}
          <th>合計</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table></div>
  `;
}

/* ============================================================
   カテゴリごとにまとめる
============================================================ */
function groupByCategory(master) {
  const map = {};
  master.forEach(f => {
    if (!map[f.category]) map[f.category] = [];
    map[f.category].push(f);
  });
  return map;
}

function formatAmount(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("ja-JP");
}
