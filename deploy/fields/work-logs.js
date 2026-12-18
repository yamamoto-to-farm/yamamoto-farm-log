// fields/work-logs.js
import { safeFieldName } from "/common/utils.js?v=1";
import { setupSmartBackButton } from "/common/navigation-back.js?v=1";
import { showInfoModal } from "/common/showInfoModal.js?v=1";

const CF_BASE = "https://d3sscxnlo0qnhe.cloudfront.net";
const VALID_TYPES = [
  "all",
  "pesticide",
  "fertilizer",
  "intertill",
  "bedmaking",
  "watering",
  "weeding",
  "tillage",
  "field-maintenance",
  "hand-weeding"
];

export async function initFieldWorkLogsPage() {
  const params = new URLSearchParams(location.search);
  const field = params.get("field") || "";
  const start = params.get("start") || "";
  const end = params.get("end") || "";
  const type = params.get("type") || "all";
  const returnPath = params.get("return") || "";

  if (!field) {
    alert("field パラメータが必要です");
    location.href = "/fields/index.html";
    return;
  }

  const fieldInput = document.getElementById("field");
  const startInput = document.getElementById("start");
  const endInput = document.getElementById("end");
  const typeInput = document.getElementById("type");

  if (fieldInput) fieldInput.value = field;
  if (startInput) startInput.value = start;
  if (endInput) endInput.value = end;
  if (typeInput) typeInput.value = VALID_TYPES.includes(type) ? type : "all";

  const title = document.getElementById("page-title");
  if (title) title.textContent = `${field} 作業記録一覧`;

  renderFieldDetailLinks(field);

  const backBtn = document.getElementById("back-field-btn");
  if (backBtn) {
    setupSmartBackButton({
      elementId: "back-field-btn",
      fallbackPath: `/fields/index.html?field=${encodeURIComponent(field)}`,
      defaultLabel: "元のページへ戻る"
    });
  }

  const applyBtn = document.getElementById("apply-btn");
  if (applyBtn) {
    applyBtn.onclick = () => {
      const q = new URLSearchParams({
        field,
        start: startInput?.value || "",
        end: endInput?.value || "",
        type: typeInput?.value || "all"
      });
      if (isSafeReturnPath(returnPath)) {
        q.set("return", returnPath);
      }
      location.href = `/fields/work-logs.html?${q.toString()}`;
    };
  }

  try {
    await renderRows({
      field,
      start: startInput?.value || "",
      end: endInput?.value || "",
      type: typeInput?.value || "all"
    });
  } catch (error) {
    console.error("[field-work-logs] 読み込みに失敗しました:", error);
    document.getElementById("kpi-line").textContent = `作業記録を取得できません: ${error.message}`;
    document.getElementById("rows").replaceChildren();
  }
}

function renderFieldDetailLinks(fieldValue) {
  const host = document.getElementById("field-detail-links");
  if (!host) return;

  const fields = splitFieldNames(fieldValue);
  if (!fields.length) {
    host.innerHTML = "";
    return;
  }

  host.innerHTML = fields.map(field => `
    <button class="secondary-btn" type="button" data-field-detail="${escapeHtml(field)}">${escapeHtml(field)} の圃場詳細</button>
  `).join("");

  host.querySelectorAll("[data-field-detail]").forEach(button => {
    button.addEventListener("click", () => {
      const field = String(button.getAttribute("data-field-detail") || "").trim();
      if (!field) return;
      location.href = `/fields/index.html?field=${encodeURIComponent(field)}&return=${encodeURIComponent(location.pathname + location.search)}`;
    });
  });
}

function splitFieldNames(value) {
  const text = String(value || "").trim();
  if (!text) return [];

  const list = text
    .split(/[、,\/／]/)
    .map(item => item.trim())
    .filter(Boolean);

  return [...new Set(list)];
}

function isSafeReturnPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//");
}

async function renderRows({ field, start, end, type }) {
  const rowsEl = document.getElementById("rows");
  const kpiEl = document.getElementById("kpi-line");
  if (!rowsEl || !kpiEl) return;

  const allRows = await getFieldWorkRows(field, start, end);
  const filtered = allRows
    .filter(r => type === "all" ? true : r.type === type)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));

  const countPesticide = filtered.filter(r => r.type === "pesticide").length;
  const countFertilizer = filtered.filter(r => r.type === "fertilizer").length;
  const countIntertill = filtered.filter(r => r.type === "intertill").length;
  const countBedmaking = filtered.filter(r => r.type === "bedmaking").length;
  const countWatering = filtered.filter(r => r.type === "watering").length;
  const countWeeding = filtered.filter(r => r.type === "weeding").length;
  const countTillage = filtered.filter(r => r.type === "tillage").length;
  const countFieldMaintenance = filtered.filter(r => r.type === "field-maintenance").length;
  const countHandWeeding = filtered.filter(r => r.type === "hand-weeding").length;

  kpiEl.innerHTML = `
    <span class="kpi-chip">表示件数: ${filtered.length}件</span>
    <span class="kpi-chip">防除: ${countPesticide}回</span>
    <span class="kpi-chip">施肥: ${countFertilizer}回</span>
    <span class="kpi-chip">中耕: ${countIntertill}回</span>
    <span class="kpi-chip">畝立て: ${countBedmaking}回</span>
    <span class="kpi-chip">潅水: ${countWatering}回</span>
    <span class="kpi-chip">除草: ${countWeeding}回</span>
    <span class="kpi-chip">耕起: ${countTillage}回</span>
    <span class="kpi-chip">圃場整備: ${countFieldMaintenance}回</span>
    <span class="kpi-chip">手作業除草: ${countHandWeeding}回</span>
  `;

  if (filtered.length === 0) {
    rowsEl.innerHTML = `
      <tr>
        <td colspan="6" style="text-align:center; color:#666; padding:18px;">該当する記録がありません。</td>
      </tr>
    `;
    return;
  }

  rowsEl.innerHTML = filtered.map((r, index) => `
    <tr>
      <td>${escapeHtml(r.date || "-")}</td>
      <td>${renderTypeBadge(r.type, r.subType)}</td>
      <td>
        <div>${escapeHtml(r.workLabel || "-")}</div>
        ${r.subLabel ? `<div class="sub-note">${escapeHtml(r.subLabel)}</div>` : ""}
        ${r.type === "fertilizer" || r.type === "pesticide"
          ? `<button class="secondary-btn usage-details-button" type="button" data-usage-index="${index}" aria-label="${r.type === "fertilizer" ? "施肥" : "防除"}の使用量を表示">使用量</button>`
          : ""}
      </td>
      <td>${escapeHtml(r.machine || "-")}</td>
      <td>${escapeHtml(r.workers || "-")}</td>
      <td>${escapeHtml(r.notes || "")}</td>
    </tr>
  `).join("");

  rowsEl.addEventListener("click", event => {
    const button = event.target.closest("[data-usage-index]");
    if (!button) return;
    const row = filtered[Number(button.dataset.usageIndex)];
    if (row) showUsageDetails(row, field);
  });
}

export async function getFieldWorkRows(field, start, end) {
  const safeField = safeFieldName(field);
  const [pesticide, fertilizer, intertill, bedmaking, watering, weeding, tillage, fieldMaintenance, handWeeding] = await Promise.all([
    loadFieldLog("pesticide", safeField),
    loadFieldLog("fertilizer", safeField),
    loadFieldLog("intertill", safeField),
    loadFieldLog("bedmaking", safeField),
    loadFieldLog("watering", safeField),
    loadFieldLog("weeding", safeField),
    loadFieldLog("tillage", safeField),
    loadFieldLog("field-maintenance", safeField),
    loadFieldLog("hand-weeding", safeField)
  ]);

  return [
    ...normalizePesticideRows(pesticide),
    ...normalizeFertilizerRows(fertilizer),
    ...normalizeIntertillRows(intertill),
    ...normalizeBedmakingRows(bedmaking),
    ...normalizeWateringRows(watering),
    ...normalizeWeedingRows(weeding),
    ...normalizeTillageRows(tillage),
    ...normalizeFieldMaintenanceRows(fieldMaintenance),
    ...normalizeHandWeedingRows(handWeeding)
  ].filter(row => inDateRange(row.date, start, end));
}

async function loadFieldLog(type, safeField) {
  const path = `${CF_BASE}/logs/${type}/${encodeURIComponent(safeField)}.json?ts=${Date.now()}`;

  const res = await fetch(path, { cache: "no-store" });
  if (res.status === 404) return { years: {} };
  if (!res.ok) throw new Error(`${type}（HTTP ${res.status}）`);
  const data = await res.json();
  if (!data || typeof data !== "object" || !data.years || typeof data.years !== "object") {
    throw new Error(`${type} の形式が不正です`);
  }
  return data;
}

function normalizePesticideRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "pesticide",
    date: normalizeDateText(pickDateText(e)),
    subType: "防除",
    workLabel: e.workType || "防除",
    subLabel: getNamesFromDistributed(e.distributed),
    distributed: Array.isArray(e.distributed) ? e.distributed : [],
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeFertilizerRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => {
    const isLinked = Boolean(e.sourceWork);
    const subType = isLinked ? "同時施肥" : "単独施肥";
    const source = e.sourceWorkType || e.sourceWork || "";

    return {
      type: "fertilizer",
      date: normalizeDateText(pickDateText(e)),
      subType,
      workLabel: isLinked ? `施肥（${source || "連携"}）` : "施肥（単独）",
      subLabel: getNamesFromDistributed(e.distributed),
      distributed: Array.isArray(e.distributed) ? e.distributed : [],
      machine: e.machine || "",
      workers: formatWorkers(e.workers),
      notes: e.notes || ""
    };
  });
}

function normalizeIntertillRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "intertill",
    date: normalizeDateText(pickDateText(e)),
    subType: "中耕",
    workLabel: e.attachment || e.workType || "中耕",
    subLabel: "",
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeBedmakingRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "bedmaking",
    date: normalizeDateText(pickDateText(e)),
    subType: "畝立て",
    workLabel: e.attachment || e.workType || "畝立て",
    subLabel: e.ridgeCount != null ? `畝数: ${e.ridgeCount}` : "",
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeWateringRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "watering",
    date: normalizeDateText(pickDateText(e)),
    subType: "潅水",
    workLabel: e.workType || "潅水",
    subLabel: e.irrigationMinutes != null ? `潅水時間: ${e.irrigationMinutes}分` : "",
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeWeedingRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "weeding",
    date: normalizeDateText(pickDateText(e)),
    subType: "除草・草刈り",
    workLabel: e.workType || "除草・草刈り",
    subLabel: getNamesFromDistributed(e.distributed),
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeTillageRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "tillage",
    date: normalizeDateText(pickDateText(e)),
    subType: "土づくり・耕起",
    workLabel: e.workType || "土づくり・耕起",
    subLabel: "",
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeFieldMaintenanceRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "field-maintenance",
    date: normalizeDateText(pickDateText(e)),
    subType: "圃場整備",
    workLabel: e.workType || "圃場整備",
    subLabel: "",
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function normalizeHandWeedingRows(logData) {
  const entries = flattenEntries(logData);

  return entries.map(e => ({
    type: "hand-weeding",
    date: normalizeDateText(pickDateText(e)),
    subType: "手作業除草",
    workLabel: e.workType || "手作業除草",
    subLabel: "",
    machine: e.machine || "",
    workers: formatWorkers(e.workers),
    notes: e.notes || ""
  }));
}

function flattenEntries(logData) {
  const years = logData?.years || {};
  const out = [];

  Object.keys(years).forEach(y => {
    const list = years[y]?.entries;
    if (!Array.isArray(list)) return;

    list.forEach(e => {
      if (!e || typeof e !== "object") return;
      out.push(e);
    });
  });

  return out;
}

function inDateRange(dateText, start, end) {
  const dateVal = toDateValue(dateText);
  if (!dateVal) return false;

  const startVal = toDateValue(start);
  const endVal = toDateValue(end);

  if (startVal && dateVal < startVal) return false;
  if (endVal && dateVal > endVal) return false;
  return true;
}

function pickDateText(entry) {
  if (!entry || typeof entry !== "object") return "";

  return (
    entry.date ||
    entry.workDate ||
    entry.timestamp ||
    entry.createdAt ||
    ""
  );
}

function normalizeDateText(value) {
  const src = String(value || "").trim();
  if (!src) return "";

  // ISO 先頭10桁（YYYY-MM-DD）
  const isoLike = src.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoLike) return `${isoLike[1]}-${isoLike[2]}-${isoLike[3]}`;

  // スラッシュ形式（YYYY/MM/DD）
  const slash = src.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (slash) {
    const mm = String(Number(slash[2])).padStart(2, "0");
    const dd = String(Number(slash[3])).padStart(2, "0");
    return `${slash[1]}-${mm}-${dd}`;
  }

  const d = new Date(src);
  if (Number.isNaN(d.getTime())) return "";

  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function toDateValue(value) {
  const n = normalizeDateText(value);
  if (!n) return 0;
  const d = new Date(`${n}T00:00:00`);
  if (Number.isNaN(d.getTime())) return 0;
  return d.getTime();
}

function getNamesFromDistributed(distributed) {
  if (!Array.isArray(distributed)) return "";

  const names = Array.from(
    new Set(
      distributed
        .map(d => String(d?.name || "").trim())
        .filter(Boolean)
    )
  );

  return names.join("、");
}

function showUsageDetails(row, field) {
  const isPesticide = row.type === "pesticide";
  const distributed = Array.isArray(row.distributed) ? row.distributed : [];
  const items = distributed.length
    ? distributed.map(item => {
      const name = escapeHtml(item?.name || "名称未記録");
      if (!isPesticide) {
        return `<li><strong>${name}</strong>：${formatUsageAmount(item?.amount_kg)} kg</li>`;
      }

      const sprayAmount = item?.water_amount ?? item?.spray_amount;
      const pesticideUnit = item?.pesticide_unit || "ml";
      const dilutionRate = formatUsageAmount(item?.dilution_rate);
      return `
        <li>
          <strong>${name}</strong>
          <ul>
            <li>薬剤量：${formatUsageAmount(getPesticideAmount(item))} ${escapeHtml(pesticideUnit)}</li>
            <li>散布液量：${formatUsageAmount(sprayAmount)} ${escapeHtml(item?.water_unit || item?.unit || "L")}</li>
            <li>希釈倍率：${dilutionRate === "未記録" ? dilutionRate : `${dilutionRate}倍`}</li>
          </ul>
        </li>
      `;
    }).join("")
    : "<li>使用量の記録はありません。</li>";

  showInfoModal(
    isPesticide ? "防除の使用量" : "施肥の使用量",
    `
      <p><strong>圃場：</strong>${escapeHtml(field)}</p>
      <p><strong>日付：</strong>${escapeHtml(row.date || "—")}</p>
      <ul>${items}</ul>
      ${row.notes ? `<p><strong>備考：</strong>${escapeHtml(row.notes)}</p>` : ""}
    `
  );
}

function getPesticideAmount(item) {
  if (item?.pesticide_amount !== null && item?.pesticide_amount !== undefined
      && String(item.pesticide_amount).trim() !== "") {
    return item.pesticide_amount;
  }

  const sprayAmount = Number(item?.water_amount ?? item?.spray_amount ?? 0);
  const dilutionRate = Number(item?.dilution_rate || 0);
  if (!(sprayAmount > 0) || !(dilutionRate > 0)) return null;

  const chemicalAmountL = sprayAmount / dilutionRate;
  const unit = String(item?.pesticide_unit || "ml").toLowerCase();
  if (unit === "ml" || unit === "cc") return chemicalAmountL * 1000;
  if (unit === "l") return chemicalAmountL;
  return null;
}

function formatUsageAmount(value) {
  if (value === null || value === undefined || String(value).trim() === "") return "未記録";
  const amount = Number(value);
  return Number.isFinite(amount)
    ? new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 3 }).format(amount)
    : "未記録";
}

function formatWorkers(workers) {
  if (Array.isArray(workers)) {
    return workers
      .map(v => String(v || "").trim())
      .filter(Boolean)
      .join("、");
  }

  if (workers && typeof workers === "object") {
    if (Array.isArray(workers.list)) {
      return workers.list
        .map(v => String(v || "").trim())
        .filter(Boolean)
        .join("、");
    }

    return Object.values(workers)
      .map(v => String(v || "").trim())
      .filter(Boolean)
      .join("、");
  }

  return String(workers || "").trim();
}

function renderTypeBadge(type, subType) {
  if (type === "pesticide") {
    return `<span class="badge badge-pesticide">防除</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "fertilizer") {
    return `<span class="badge badge-fertilizer">施肥</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "intertill") {
    return `<span class="badge badge-intertill">中耕</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "bedmaking") {
    return `<span class="badge badge-bedmaking">畝立て</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "watering") {
    return `<span class="badge badge-watering">潅水</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "weeding") {
    return `<span class="badge badge-weeding">除草</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "tillage") {
    return `<span class="badge badge-tillage">耕起</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "field-maintenance") {
    return `<span class="badge badge-tillage">圃場整備</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  if (type === "hand-weeding") {
    return `<span class="badge badge-hand-weeding">手作業除草</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
  }
  return `<span class="badge">${escapeHtml(type)}</span>${subType ? `<div class="sub-note">${escapeHtml(subType)}</div>` : ""}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
