import { verifyLocalAuth } from "/common/ui.js?v=1";
import { showSaveResult } from "/common/save-modal.js?v=20261105-result-1";
import { renderHeader } from "/common/header.js?v=1.1";
import { loadCSV, normalizeKeys } from "/common/csv.js?v=20260821-quote-fix";
import { loadJSON } from "/common/json.js";
import { openPlanTaskModal } from "/common/work-plan-form.js?v=20261105-task-2";
import { saveApiRequest } from "/common/save/api.js";
import { loadPlantingOutlooks, monthlyOutlookTotal } from "/common/planting-outlook.js?v=20261210-3";
import { showMonthlyPlantingModal } from "/common/planting-plan-modal.js?v=20261218-history-1";


// 作業種別（monthly-work の分類に合わせる。廃棄系は計画対象外）
export const WORK_TYPES = [
  ["seed", "播種", "tone-start"], ["nursery", "育苗", "tone-start"],
  ["tillage", "耕起", "tone-field"], ["weeding", "除草・草刈り", "tone-care"],
  ["field-maintenance", "圃場整備", "tone-field"], ["pesticide", "防除", "tone-care"],
  ["fertilizer", "施肥", "tone-care"], ["watering", "潅水", "tone-care"],
  ["hand-weeding", "手作業除草", "tone-care"], ["intertill", "中耕", "tone-field"],
  ["bedmaking", "畝立て", "tone-field"], ["planting", "定植", "tone-start"],
  ["harvest", "収穫", "tone-harvest"], ["shipping-work", "出荷", "tone-harvest"],
  ["herbicide", "除草剤散布", "tone-care"], ["cleanup", "片付け", ""], ["other", "その他", ""],
];
const TYPE_LABEL = Object.fromEntries(WORK_TYPES.map(([key, label]) => [key, label]));
const TYPE_TONE = Object.fromEntries(WORK_TYPES.map(([key, , tone]) => [key, tone]));
const WEEKDAYS = "日月火水木金土";

const element = (id) => document.getElementById(id);
let ym = "";
let data = { month: "", days: {}, memo: "" };
let dirty = false;
let canEdit = false;
let editingDate = null;
let loadReady = false;
let loadGeneration = 0;
let comparisonGeneration = 0;
let planLoadError = false;
let contractInputError = "";
let comparison = { annual: { state: "loading" }, actual: { state: "loading" }, outlook: { state: "loading" } };
const escape = value => String(value ?? "").replace(/[&<>"']/g,
  char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const TASK_TYPES = { ...Object.fromEntries(WORK_TYPES.map(([key, label]) => [label, key])),
  "草刈り": "weeding", "草とり": "hand-weeding" };
const taskLabel = entry => (entry.task === "出荷調整" ? "出荷" : entry.task) || TYPE_LABEL[entry.type] || entry.type;

function countValue(value, label) {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) return null;
  const count = Number(value);
  if (!["string", "number"].includes(typeof value) || !Number.isFinite(count) || count < 0 || count > Number.MAX_SAFE_INTEGER) {
    throw new Error(`${label}の基数が不正です。`);
  }
  return count;
}

function sumCounts(values, label) {
  const counts = values.map(value => countValue(value, label));
  if (!counts.length || counts.includes(null)) return null;
  return countValue(counts.reduce((sum, count) => sum + count, 0), label);
}

export function monthlyPlanTotals(annual, month) {
  if (!annual || typeof annual !== "object" || Array.isArray(annual)) throw new Error("年間計画の保存形式が不正です。");
  const year = Number(month.slice(0, 4));
  let target = null, planned = null;
  for (const planYear of [year - 1, year]) {
    const plan = annual[String(planYear)];
    if (!plan) continue;
    if (plan.step1?.months !== undefined && !Array.isArray(plan.step1.months)
        || plan.step2?.rows !== undefined && !Array.isArray(plan.step2.rows)) {
      throw new Error("年間計画の月別データが不正です。");
    }
    const step1 = plan.step1?.months?.find(row => row?.month === month);
    if (step1) target = {
      units: countValue(step1.targetUnits, "STEP1"),
      note: `${planYear}年度のSTEP1に保存された当初目標`,
    };
    const rows = plan.step2?.rows?.filter(row => row?.month === month) || [];
    if (rows.length) planned = {
      units: sumCounts(rows.map(row => row.targetUnits), "STEP2"),
      note: `${planYear}年度のSTEP2・${rows.length}行の目標基数合計`,
      empty: "一部未入力",
    };
  }
  return {
    target: target || { units: null, note: "この月のSTEP1は未設定です。" },
    planned: planned || { units: null, note: "この月のSTEP2は未設定です。" },
  };
}

export function monthlyShippingTotal(rows, month) {
  const matching = rows.filter(row => String(row.shippingDate || "").startsWith(`${month}-`));
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
  for (const row of matching) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.shippingDate)
        || Number(row.shippingDate.slice(8)) < 1 || Number(row.shippingDate.slice(8)) > last) {
      throw new Error("出荷実績の日付が不正です。");
    }
  }
  const units = sumCounts(matching.map(row => row.bins), "出荷実績");
  return {
    units,
    empty: matching.length ? "基数未入力あり" : "記録なし",
    note: matching.length ? `出荷日がこの月の${matching.length}件を集計（記録済み分）` : "この月の出荷記録はありません。",
  };
}

function renderComparison() {
  if (!canEdit) return;
  const formatUnits = count => `${count.toLocaleString("ja-JP", { maximumFractionDigits: 2 })}基`;
  const fromSource = (source, key) => source.state === "ready" ? (key ? source.value[key] : source.value) : {
    units: null, empty: { loading: "読込中", missing: "未作成", error: "取得エラー" }[source.state],
    note: source.state === "missing" ? "参照元のファイルは未作成です。" : "",
  };
  const target = fromSource(comparison.annual, "target");
  const planned = fromSource(comparison.annual, "planned");
  const contract = { units: loadReady && !contractInputError ? (data.contractUnits ?? null) : null };
  const shipments = Object.values(data.shipments || {});
  let registered = { units: null, empty: planLoadError ? "取得エラー" : "読込中", note: "" };
  if (loadReady) {
    try {
      registered = {
        units: sumCounts(shipments, "登録済み出荷予定"),
        empty: "未登録",
        note: `${shipments.length}日分の合計${dirty ? "・編集中（未保存の変更あり）" : "・保存済み"}`,
      };
    } catch (error) {
      console.warn("[work-plan] shipment comparison failed", error);
      registered = { units: null, empty: "集計エラー", note: error.message };
    }
  }
  const actual = fromSource(comparison.actual);
  for (const [id, metric] of Object.entries({ target, planned, registered, actual })) {
    element(`comparison-${id}`).textContent = metric.units === null ? metric.empty || "未設定" : formatUnits(metric.units);
    element(`comparison-${id}-note`).textContent = metric.units === null && metric.empty === "一部未入力"
      ? `${metric.note}。基数未入力の行があるため合計は表示していません。` : metric.note;
  }
  const difference = (label, a, b) => a.units === null || b.units === null
    ? `${label}：比較する数量が揃っていません。`
    : `${label}：${a.units - b.units > 0 ? "+" : ""}${formatUnits(a.units - b.units)}`;
  element("comparison-plan-gap").textContent = difference("作付計画 − 当初目標", planned, target);
  element("comparison-contract-gap").textContent = difference("登録済み出荷予定 − 出荷契約数", registered, contract);
  element("comparison-shipping-gap").textContent = difference("登録済み出荷予定 − 出荷実績", registered, actual);
  element("comparison-errors").textContent = Object.values(comparison)
    .filter(source => source.state === "error").map(source => source.message).join("\n");
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  element("comparison-period").textContent = `${Number(ym.slice(0, 4))}年${Number(ym.slice(5))}月・出荷月で比較${ym === currentMonth ? "（月途中）" : ""}`;
  const last = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0)).getUTCDate();
  element("comparison-kpi-link").href = `/performance/kpi-month.html?from=${ym}-01&to=${ym}-${last}`;
  const outlook = comparison.outlook;
  for (const id of ["remaining", "landing", "forecast-gap"]) {
    element(`comparison-${id}`).textContent = outlook.state === "loading" ? "読込中" : outlook.state === "ready" ? "未確定" : "取得エラー";
    element(`comparison-${id}-note`).textContent = "";
  }
  if (outlook.state !== "ready") return;
  const totals = outlook.value.totals;
  element("comparison-remaining").textContent = !totals.count ? "対象なし" : totals.unknown === totals.count ? "未確認"
    : `${formatUnits(totals.units)}${totals.unknown ? "（確認済み分）" : ""}`;
  element("comparison-remaining-note").textContent = `対象作付け${totals.count}件・未確認${totals.unknown}件${totals.overrun ? `・見込み超過${totals.overrun}件（要再確認）` : ""}。確認日後の出荷を差し引いた残りです。`;
  const noActualRecords = comparison.actual.state === "ready" && actual.empty === "記録なし";
  if (!totals.count || totals.unknown || totals.overrun || (actual.units === null && !noActualRecords)) {
    element("comparison-landing-note").textContent = "対象の作況・見込みと出荷実績が揃い、超過分を再確認するまで着地・予定との差は確定しません。";
    return;
  }
  const landing = (noActualRecords ? 0 : actual.units) + totals.units;
  element("comparison-landing").textContent = formatUnits(landing);
  element("comparison-landing-note").textContent = noActualRecords ? "出荷実績は未記録のため、残り見込みのみの値です。" : "記録済み出荷実績＋残り見込み。確約数量ではありません。";
  if (registered.units !== null) {
    const gap = landing - registered.units;
    element("comparison-forecast-gap").textContent = `${gap > 0 ? "+" : ""}${formatUnits(gap)}`;
    element("comparison-forecast-gap-note").textContent = gap < 0 ? "登録済み出荷予定に対する不足見込み" : "着地見込み − 登録済み出荷予定";
  } else element("comparison-forecast-gap-note").textContent = "登録済み出荷予定がないため比較できません。";
}

async function refreshComparison(savedOutlook = null) {
  if (!canEdit) return;
  const generation = ++comparisonGeneration, month = ym;
  comparison = { annual: { state: "loading" }, actual: { state: "loading" }, outlook: { state: "loading" } };
  element("refresh-comparison").disabled = true;
  renderComparison();
  const weightsPromise = loadCSV("/logs/weight/all.csv").then(normalizeKeys);
  await Promise.all([
    ["annual", "年間計画", async () => monthlyPlanTotals(await loadJSON("/logs/schedule/annual/annual.json"), month)],
    ["actual", "出荷実績", async () => {
      const rows = await weightsPromise;
      return { ...monthlyShippingTotal(rows, month), rows };
    }],
    ["outlook", "作況・見込み", async () => {
      const [plantings, outlooks, weights] = await Promise.all([
        loadCSV("/logs/planting/all.csv").then(normalizeKeys), loadPlantingOutlooks(), weightsPromise,
      ]);
      if (savedOutlook?.plantingRef && savedOutlook.record
          && (outlooks.lots[savedOutlook.plantingRef]?.revision || 0) < savedOutlook.record.revision) {
        outlooks.lots[savedOutlook.plantingRef] = savedOutlook.record;
      }
      return { plantings, outlooks, weights, totals: monthlyOutlookTotal(plantings, outlooks, weights, month) };
    }],
  ].map(async ([key, label, request]) => {
    let result;
    try {
      result = { state: "ready", value: await request() };
    } catch (error) {
      console.warn(`[work-plan] ${label} load failed`, error);
      result = error.status === 404 ? { state: "missing" }
        : { state: "error", message: `${label}を取得できません：${error.message}` };
    }
    if (generation !== comparisonGeneration || month !== ym) return;
    comparison[key] = result;
    renderComparison();
  }));
  if (generation === comparisonGeneration && month === ym) element("refresh-comparison").disabled = false;
}

function validateShipments(shipments) {
  if (!shipments || typeof shipments !== "object" || Array.isArray(shipments)) throw new Error("出荷予定の保存形式が不正です。");
  for (const [date, count] of Object.entries(shipments)) {
    const last = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0)).getUTCDate();
    if (!date.startsWith(`${ym}-`) || !/^\d{4}-\d{2}-\d{2}$/.test(date)
        || Number(date.slice(8)) < 1 || Number(date.slice(8)) > last
        || !Number.isSafeInteger(count) || count < 0) throw new Error("出荷予定日・基数の保存形式が不正です。");
  }
}

function validateContractUnits(value) {
  if (value !== null && value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error("出荷契約数は0以上の整数で入力してください。");
  }
}

function updateContractUnits() {
  const raw = element("contract-units").value.trim();
  const value = raw === "" ? null : Number(raw);
  try {
    if (raw !== "" && !/^[0-9]+$/.test(raw)) throw new Error("出荷契約数は0以上の整数で入力してください。");
    validateContractUnits(value);
    data.contractUnits = value;
    contractInputError = "";
  } catch (error) {
    contractInputError = error.message;
  }
  element("contract-error").textContent = contractInputError;
  setDirty();
}

function status(message, isError = false) {
  element("status").textContent = message;
  element("status").classList.toggle("error", isError);
}

function setDirty() {
  dirty = true;
  status("未保存の変更があります");
  renderComparison();
}

function currentYm() {
  const param = new URLSearchParams(location.search).get("ym");
  if (param && /^\d{4}-(0[1-9]|1[0-2])$/.test(param)) return param;
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function shiftMonth(value, diff) {
  const [y, m] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1 + diff, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function load() {
  const generation = ++loadGeneration, month = ym;
  const diaryLink = document.getElementById("diary-link");
  if (diaryLink) diaryLink.href = `/schedule/monthly-work/index.html?mode=single&ym=${month}`;
  status("読み込み中…");
  loadReady = false;
  planLoadError = false;
  contractInputError = "";
  element("contract-units").disabled = true;
  element("contract-units").value = "";
  element("contract-error").textContent = "";
  element("save").disabled = true;
  data = { month: ym, days: {}, shipments: {}, memo: "" };
  refreshComparison();
  try {
    const response = await fetch(`/data/work-plan/${month}.json?ts=${Date.now()}`, { cache: "no-store" });
    if (generation !== loadGeneration) return;
    if (response.ok) {
      const loaded = await response.json();
      if (generation !== loadGeneration) return;
      validateShipments(loaded.shipments ?? {});
      validateContractUnits(loaded.contractUnits);
      data = { ...loaded, month: ym, days: loaded.days || {}, shipments: loaded.shipments ?? {}, memo: loaded.memo || "" };
    } else if (response.status !== 404) throw new Error(`月間計画を取得できません（${response.status}）。`);
    loadReady = true;
  } catch (error) {
    if (generation !== loadGeneration) return;
    console.warn("work-plan load failed", error);
    planLoadError = true;
    renderComparison();
    element("calendar").innerHTML = "";
    status(`${error.message} 再読み込みしてください。既存データ保護のため保存できません。`, true);
    return;
  }
  element("save").disabled = false;
  element("contract-units").disabled = !canEdit;
  element("contract-units").value = data.contractUnits ?? "";
  dirty = false;
  element("memo").value = data.memo;
  element("month-title").textContent = `${Number(ym.slice(0, 4))}年${Number(ym.slice(5))}月`;
  render();
  status("");
}

function render() {
  const [year, mon] = ym.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const firstDow = new Date(Date.UTC(year, mon - 1, 1)).getUTCDay();
  const cells = new Array((firstDow + 6) % 7).fill(null);
  for (let day = 1; day <= daysInMonth; day++) cells.push(day);
  while (cells.length % 7) cells.push(null);

  const head = ["月", "火", "水", "木", "金", "土", "日"]
    .map((w) => `<th class="${w === "土" ? "sat" : w === "日" ? "sun" : ""}">${w}</th>`).join("");
  let rows = "";
  for (let i = 0; i < cells.length; i += 7) {
    rows += "<tr>" + cells.slice(i, i + 7).map((day) => {
      if (!day) return '<td class="empty"></td>';
      const date = `${ym}-${String(day).padStart(2, "0")}`;
      const entries = data.days[date] || [];
      const hasShipment = Object.hasOwn(data.shipments || {}, date);
      const shippingNotes = [];
      // 同じ種別はまとめて表示（×件数）。詳細はツールチップで
      const groups = new Map();
      for (const entry of entries) {
        const label = taskLabel(entry);
        if (hasShipment && (entry.type === "shipping-work" || label === "出荷")) {
          if (entry.note) shippingNotes.push(entry.note);
          continue;
        }
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(entry);
      }
      const pills = [...groups.entries()].map(([label, list]) => {
        const type = list[0].type;
        const title = list.map((entry) => `${taskLabel(entry)}${entry.note ? "：" + entry.note : ""}`).join("、");
        const text = list.length === 1
          ? `${taskLabel(list[0])}${list[0].note ? " " + list[0].note : ""}`
          : `${label} ×${list.length}`;
        return `<span class="wp-pill ${TYPE_TONE[type] || ""}" title="${escape(title)}">${escape(text)}</span>`;
      }).join("");
      const shipmentTitle = `契約出荷予定 ${data.shipments?.[date]}基${shippingNotes.length ? "：" + shippingNotes.join("、") : ""}`;
      const shipment = hasShipment
        ? `<span class="wp-pill tone-shipping" title="${escape(shipmentTitle)}">出荷 ${data.shipments[date]}基</span>` : "";
      return `<td class="${canEdit ? "editable" : ""}" data-date="${date}"><span class="day-no">${day}</span>${shipment}${pills}</td>`;
    }).join("") + "</tr>";
  }
  element("calendar").innerHTML =
    `<table class="wp-cal"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  renderComparison();
}

// ───── 日の編集ダイアログ ─────
function parkShipmentEditor() {
  element("day-dialog").insertBefore(element("shipment-editor"), element("day-error"));
}

function updateShipmentEditor() {
  const rows = [...element("day-rows").querySelectorAll(".wp-row")];
  const shipping = rows.find(row => row.dataset.type === "shipping-work");
  const editor = element("shipment-editor");
  if (shipping) shipping.appendChild(editor);
  else parkShipmentEditor();
  editor.hidden = !shipping && !Object.hasOwn(data.shipments || {}, editingDate)
    && element("shipment-count").value.trim() === "";
}

function dayRow(entry = { type: "harvest", note: "" }) {
  const row = document.createElement("div");
  row.className = "wp-row";
  row.dataset.type = entry.type;
  if (entry.type === "other" && !entry.task) row.dataset.legacyOther = "true";
  if (entry.task) row.dataset.task = entry.task;
  if (entry.src) row.dataset.src = entry.src;  // 取り込み由来（移動しても再取り込みしない）
  const last = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0)).getUTCDate();
  row.innerHTML =
    `<input type="date" class="wp-row-date" value="${editingDate}" min="${ym}-01" max="${ym}-${String(last).padStart(2, "0")}">` +
    `<button type="button" class="secondary-btn wp-task-select">${escape(taskLabel(entry) || "作業を選択")}</button>` +
    `<input type="text" class="wp-task-custom" maxlength="100" aria-label="自由入力の作業内容" placeholder="作業内容" value="${escape(entry.type === "other" ? entry.task || "" : "")}"${entry.type === "other" ? "" : " hidden"}>` +
    '<button type="button" class="danger-btn">削除</button>' +
    `<label class="wp-note-field">作業メモ<textarea class="wp-row-note" rows="3" maxlength="1000" placeholder="圃場・段取り・注意点など">${escape(entry.note)}</textarea></label>`;
  row.querySelector(".danger-btn").addEventListener("click", () => {
    parkShipmentEditor();
    row.remove();
    updateShipmentEditor();
  });
  row.querySelector(".wp-task-select").onclick = () => {
    element("day-dialog").close();
    openPlanTaskModal({
      selected: row.dataset.type === "other" ? "__custom__" : row.dataset.task
        || ({ weeding: "草刈り", "hand-weeding": "草とり" }[row.dataset.type] || TYPE_LABEL[row.dataset.type]),
      onSelect: task => {
        delete row.dataset.legacyOther;
        row.dataset.type = !task ? "" : task === "__custom__" ? "other" : TASK_TYPES[task];
        row.dataset.task = task === "__custom__" ? "" : task;
        row.querySelector(".wp-task-select").textContent = !task ? "作業を選択" : task === "__custom__" ? "その他（自由入力）" : task;
        row.querySelector(".wp-task-custom").hidden = task !== "__custom__";
        updateShipmentEditor();
      },
      onClose: () => { element("day-dialog").showModal(); row.querySelector(".wp-task-select").focus(); },
    });
  };
  return row;
}

function openDay(date) {
  if (!loadReady) return;
  editingDate = date;
  element("day-title").textContent =
    `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}` +
    `(${WEEKDAYS[new Date(date + "T00:00:00").getDay()]}) の作業・出荷予定`;
  const rows = element("day-rows");
  parkShipmentEditor();
  rows.innerHTML = "";
  for (const entry of data.days[date] || []) rows.appendChild(dayRow(entry));
  element("shipment-count").value = data.shipments?.[date] ?? "";
  updateShipmentEditor();
  element("day-error").textContent = "";
  element("day-dialog").showModal();
}

function applyDay() {
  const rawCount = element("shipment-count").value.trim();
  const count = rawCount === "" ? null : Number(rawCount);
  if ((rawCount !== "" && !/^[0-9]+$/.test(rawCount)) || (count !== null && (!Number.isSafeInteger(count) || count < 0))) {
    element("day-error").textContent = "出荷基数は0以上の整数で入力してください。空欄でこの日の出荷予定を解除します。";
    return;
  }
  const byDate = new Map();
  for (const row of element("day-rows").querySelectorAll(".wp-row")) {
    if (!row.dataset.type) continue;
    const date = row.querySelector(".wp-row-date").value || editingDate;
    const entry = {
      type: row.dataset.type,
      note: row.querySelector(".wp-row-note").value.trim(),
    };
    const task = entry.type === "other" ? row.querySelector(".wp-task-custom").value.trim() : row.dataset.task;
    if (task) entry.task = task;
    if (entry.type === "other" && !task && !row.dataset.legacyOther) {
      element("day-error").textContent = "その他の作業内容を入力してください。"; return;
    }
    if (!date.startsWith(`${ym}-`) || !row.querySelector(".wp-row-date").checkValidity()) {
      element("day-error").textContent = "作業日は表示中の月内で指定してください。"; return;
    }
    if (row.dataset.src) entry.src = row.dataset.src;
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(entry);
  }
  data.shipments ||= {};
  if (count === null) delete data.shipments[editingDate];
  else data.shipments[editingDate] = count;
  delete data.days[editingDate];
  for (const [date, entries] of byDate) {
    if (date === editingDate) data.days[date] = entries;           // この日の一覧は置き換え
    else data.days[date] = [...(data.days[date] || []), ...entries]; // 移動先には追記
  }
  element("day-dialog").close();
  setDirty();
  render();
}

// ───── 保存（既存の presign 方式で公開バケットへ） ─────
async function save() {
  if (element("save").disabled || !loadReady) return;
  if (contractInputError) {
    status(contractInputError, true);
    element("contract-units").focus();
    return;
  }
  element("save").disabled = true;
  element("contract-units").disabled = true;
  try {
    status("保存中…");
    const body = JSON.stringify({
      ...data, month: ym, days: data.days, shipments: data.shipments || {}, memo: element("memo").value.trim(),
      updated_at: new Date().toISOString(),
    }, null, 1);
    const presign = await saveApiRequest("/presign", {
      key: `data/work-plan/${ym}.json`, contentType: "application/json"
    });
    if (!presign.ok) throw new Error(`presign failed (${presign.status})`);
    const { url } = await presign.json();
    const put = await fetch(url, { method: "PUT", body,
      headers: { "Content-Type": "application/json" } });
    if (!put.ok) throw new Error(`保存に失敗しました（${put.status}）`);
    dirty = false;
    renderComparison();
    status("✅ 保存しました");
    await showSaveResult("月間作業計画を保存しました。");
  } catch (error) {
    console.error(error);
    status(`⚠ ${error.message}`, true);
    await showSaveResult(`${error.message}\n入力は残しています。保存状態を確認してから再操作してください。`);
  } finally {
    element("save").disabled = false;
    element("contract-units").disabled = !canEdit || !loadReady;
  }
}

// ───── 参考データの取り込み（播種計画・定植ログ由来。確定ではなく候補として） ─────
function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

async function gatherSuggestions() {
  const suggestions = [];
  const year = Number(ym.slice(0, 4));

  // 播種計画（logs/schedule/seed/<年>.csv）→ 播種予定・定植予定
  for (const y of [year - 1, year, year + 1]) {
    const rows = normalizeKeys(await loadCSV(`/logs/schedule/seed/${y}.csv`).catch(() => []));
    for (const row of rows) {
      const variety = (row.variety || "").trim();
      const sow = (row.sowDate || row.planSowDate || "").trim();
      if (sow.startsWith(ym)) {
        suggestions.push({ date: sow, type: "seed",
          note: `${variety}${row.trayCount ? ` ${row.trayCount}枚` : ""}`.trim() });
      }
      const plant = (row.planPlantDate || "").trim();
      if (plant.startsWith(ym)) {
        suggestions.push({ date: plant, type: "planting", note: variety });
      }
    }
  }

  // 定植ログ（logs/planting/all.csv）→ 中耕の目安（定植14日目・28日目。一覧ページと同じ目安）
  const plantings = normalizeKeys(await loadCSV("/logs/planting/all.csv").catch(() => []));
  for (const row of plantings) {
    const plantDate = (row.plantDate || row.date || "").trim();
    const field = (row.field || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(plantDate) || !field) continue;
    for (const n of [14, 28]) {
      const due = addDays(plantDate, n);
      if (due.startsWith(ym)) {
        suggestions.push({ date: due, type: "intertill", note: `${field} 定植${n}日目の目安` });
      }
    }
  }

  // 既に計画に入っているもの（取り込み後に移動・編集したものも src で識別）は除く
  const seen = new Set();
  for (const [date, entries] of Object.entries(data.days)) {
    for (const entry of entries) {
      seen.add(`${date}|${entry.type}|${entry.note}`);
      if (entry.src) seen.add(entry.src);
    }
  }
  const unique = [];
  for (const s of suggestions) {
    const key = `${s.date}|${s.type}|${s.note}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(s);
  }
  unique.sort((a, b) => a.date.localeCompare(b.date) || a.type.localeCompare(b.type));
  return unique;
}

async function openImport() {
  status("予定を読み込み中…");
  let suggestions = [];
  try {
    suggestions = await gatherSuggestions();
  } catch (error) {
    console.warn("import failed", error);
  }
  status("");
  const list = element("import-list");
  if (!suggestions.length) {
    list.innerHTML = "<p class='wp-note' role='status'>この月に取り込める予定はありません（または既に計画済みです）。</p>";
  } else {
    list.innerHTML = suggestions.map((s, index) =>
      `<label class="wp-import-row"><input type="checkbox" data-index="${index}" checked>` +
      `<span>${Number(s.date.slice(5, 7))}/${Number(s.date.slice(8, 10))}` +
      `(${WEEKDAYS[new Date(s.date + "T00:00:00").getDay()]}) ` +
      `<b>${TYPE_LABEL[s.type] || s.type}</b>${s.note ? "：" + s.note : ""}</span></label>`).join("");
  }
  element("import-ok").disabled = !suggestions.length;
  element("import-dialog").showModal();
  element("import-ok").onclick = () => {
    let added = 0;
    list.querySelectorAll("input:checked").forEach((box) => {
      const s = suggestions[Number(box.dataset.index)];
      (data.days[s.date] = data.days[s.date] || []).push({
        type: s.type, note: s.note, src: `${s.date}|${s.type}|${s.note}`,
      });
      added += 1;
    });
    element("import-dialog").close();
    if (added) {
      setDirty();
      render();
      status(`📥 ${added}件を計画に追加しました（「保存する」で確定）`);
    }
  };
}

window.addEventListener("DOMContentLoaded", async () => {
  const ok = await verifyLocalAuth();
  if (!ok) return;
  renderHeader({});
  canEdit = ["family", "admin"].includes(window.currentRole);
  element("comparison-card").hidden = !canEdit;
  element("page-area").hidden = false;
  element("save").hidden = !canEdit;
  element("import-plans").hidden = !canEdit;
  element("edit-hint").hidden = !canEdit;
  element("memo").disabled = !canEdit;

  ym = currentYm();
  await load();

  element("prev-month").addEventListener("click", () => switchMonth(-1));
  element("next-month").addEventListener("click", () => switchMonth(1));
  element("save").addEventListener("click", save);
  element("import-plans").addEventListener("click", openImport);
  element("refresh-comparison").addEventListener("click", refreshComparison);
  element("open-monthly-plantings").addEventListener("click", async () => {
    try {
      await showMonthlyPlantingModal({
        month: ym,
        plantingRows: comparison.outlook.state === "ready" ? comparison.outlook.value.plantings : undefined,
        weightRows: comparison.actual.state === "ready" ? comparison.actual.value.rows : undefined,
        onSaved: (plantingRef, record) => refreshComparison({ plantingRef, record }),
      });
    } catch (error) {
      console.error("[work-plan] planting list failed", error);
      element("comparison-errors").textContent = `作付け一覧を表示できません：${error.message}`;
    }
  });
  element("import-cancel").addEventListener("click", () => element("import-dialog").close());
  element("memo").addEventListener("input", setDirty);
  element("contract-units").addEventListener("input", updateContractUnits);
  element("calendar").addEventListener("click", (event) => {
    if (!canEdit) return;
    const cell = event.target.closest("td[data-date]");
    if (cell) openDay(cell.dataset.date);
  });
  element("day-add").addEventListener("click", () => element("day-rows").appendChild(dayRow()));
  element("day-ok").addEventListener("click", applyDay);
  element("day-cancel").addEventListener("click", () => element("day-dialog").close());
  window.addEventListener("beforeunload", (event) => {
    if (dirty) event.preventDefault();
  });

  function switchMonth(diff) {
    if (dirty && !confirm("未保存の変更があります。破棄して移動しますか？")) return;
    ym = shiftMonth(ym, diff);
    history.replaceState(null, "", `?ym=${ym}`);
    load();
  }
});
