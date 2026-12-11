import { loadJSON } from "/common/json.js";
import { saveApiRequest } from "/common/save/api.js";
import { safeFileName } from "/common/utils.js?v=20260930-1";
import { todayLocalYmd } from "/common/date-utils.js?v=1";

export const OUTLOOK_PATH = "logs/schedule/planting-outlook/all.json";
export const OUTLOOK_STATUSES = Object.freeze({
  unconfirmed: "未確認", good: "順調", delayed: "遅れ", disease: "病害あり", finished: "収穫終了",
});
export const escapeOutlookHtml = value => String(value ?? "").replace(/[&<>"']/g,
  char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

export function calculateOutlookUnits(plants, plantsPerUnit) {
  if (!Number.isSafeInteger(plants) || plants < 0) throw new Error("計算対象の残り株数は0以上の整数で入力してください。");
  if (!Number.isSafeInteger(plantsPerUnit) || plantsPerUnit < 1) throw new Error("1基あたりの株数は1以上の整数で入力してください。");
  return { units: Math.floor(plants / plantsPerUnit), extraPlants: plants % plantsPerUnit };
}

export function calculateContainerCapacity({ widthCm, depthCm, heightCm, diameterCm, cabbageHeightCm }) {
  const dimensions = [widthCm, depthCm, heightCm, diameterCm, cabbageHeightCm].map(value => {
    if (typeof value !== "number" || !/^\d+(\.\d)?$/.test(String(value)) || value <= 0
        || !Number.isSafeInteger(Math.round(value * 10))) {
      throw new Error("寸法はcm単位・小数第1位までの正の数で入力してください。");
    }
    return Math.round(value * 10);
  });
  const [width, depth, height, diameter, cabbageHeight] = dimensions;
  const across = Math.floor(width / diameter), deep = Math.floor(depth / diameter), layers = Math.floor(height / cabbageHeight);
  const count = across * deep * layers;
  if (!Number.isSafeInteger(count)) throw new Error("概算玉数が大きすぎます。寸法を確認してください。");
  return { across, deep, layers, count };
}

export function outlookAllocation(total, units) {
  if (total !== null && (!Number.isSafeInteger(total) || total < 0)) throw new Error("全体の見込み基数が不正です。");
  let used = 0;
  const rows = units.map(value => {
    if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new Error("月別の基数は0以上の整数、または空欄で入力してください。");
    used += value ?? 0;
    if (!Number.isSafeInteger(used)) throw new Error("月別基数の合計が大きすぎます。");
    return { units: value, remaining: total === null ? null : total - used };
  });
  return { rows, remaining: total === null ? null : total - used, overrun: total !== null && used > total };
}

export function validateOutlook(record) {
  const date = record?.checkedDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "") || Number.isNaN(Date.parse(`${date}T00:00:00Z`))
      || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date || date > todayLocalYmd()) {
    throw new Error("確認日は今日以前の正しい日付を入力してください。");
  }
  if (!Object.hasOwn(OUTLOOK_STATUSES, record.status) || typeof record.memo !== "string" || record.memo.length > 1000
      || !Array.isArray(record.months) || record.months.length > 24) throw new Error("作況・メモ・月別見込みを確認してください。");
  const seen = new Set();
  for (const row of record.months) {
    if (!row || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(row.month || "") || seen.has(row.month) || row.month < date.slice(0, 7)
        || (row.remainingUnits !== null && (!Number.isSafeInteger(row.remainingUnits) || row.remainingUnits < 0))
        || (row.week !== null && (!Number.isInteger(row.week) || row.week < 1 || row.week > 5))) {
      throw new Error("月・残り基数・目安週を確認してください。同じ月は1行だけ登録できます。");
    }
    if (record.status === "finished" && row.remainingUnits !== 0) throw new Error("収穫終了の残り基数は0基にしてください。");
    seen.add(row.month);
  }
  if (!["unconfirmed", "finished"].includes(record.status) && !record.months.length) throw new Error("月別見込みを1行以上登録してください。");
  if (outlookAllocation(record.estimatedTotalUnits ?? null, record.months.map(row => row.remainingUnits)).overrun) {
    throw new Error("月別基数の合計が全体の見込み基数を超えています。");
  }
  return record;
}

export async function loadPlantingOutlooks() {
  let document;
  try {
    document = await loadJSON(`/${OUTLOOK_PATH}`);
  } catch (error) {
    if (error.status === 404) return { schemaVersion: 1, lots: {} };
    throw error;
  }
  if (document?.schemaVersion !== 1 || !document.lots || typeof document.lots !== "object" || Array.isArray(document.lots)) {
    throw new Error("作況ファイルの形式が不正です。");
  }
  for (const record of Object.values(document.lots)) {
    validateOutlook(record);
    if (!Number.isSafeInteger(record.revision) || record.revision < 1) throw new Error("作況のリビジョンが不正です。");
  }
  return document;
}

export async function savePlantingOutlook(plantingRef, record, revision) {
  if (!["family", "admin"].includes(window.currentRole)) throw new Error("作況を編集する権限がありません。");
  validateOutlook(record);
  const response = await saveApiRequest("/save-json", {
    path: OUTLOOK_PATH, plantingRef, revision, outlook: record,
  });
  const result = await response.json();
  if (!response.ok || result.ok !== true) throw new Error(result.error || `作況の保存に失敗しました（${response.status}）。`);
  validateOutlook(result.outlook);
  if (record.estimatedTotalUnits != null && result.outlook.estimatedTotalUnits !== record.estimatedTotalUnits) {
    throw new Error("全体の見込み基数の保存を確認できません。保存APIの更新と、再読込で保存状態を確認してください。");
  }
  if (result.outlook.revision !== revision + 1) throw new Error("保存応答を確認できません。再読込して保存状態を確認してください。");
  return result.outlook;
}

export function remainingForMonth(record, month, plantingRef, weights) {
  if (!record || record.status === "unconfirmed") return null;
  const row = record.months.find(item => item.month === month);
  if (!row) return { units: 0, overrun: false };
  if (row.remainingUnits === null) return null;
  let shipped = 0;
  for (const weight of weights) {
    if (safeFileName(weight.plantingRef || "") !== safeFileName(plantingRef)
        || !String(weight.shippingDate || "").startsWith(`${month}-`) || weight.shippingDate <= record.checkedDate) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(weight.shippingDate) || Number.isNaN(Date.parse(`${weight.shippingDate}T00:00:00Z`))
        || new Date(`${weight.shippingDate}T00:00:00Z`).toISOString().slice(0, 10) !== weight.shippingDate) {
      throw new Error("確認日以降の出荷日が不正です。");
    }
    if (weight.bins === undefined || weight.bins === null || String(weight.bins).trim() === "") return null;
    const bins = Number(weight.bins);
    if (!Number.isFinite(bins) || bins < 0) throw new Error("確認日以降の出荷基数が不正です。");
    shipped += bins;
  }
  return { units: Math.max(0, row.remainingUnits - shipped), overrun: shipped > row.remainingUnits };
}

export function selectMonthlyPlantings(plantings, outlooks, month, includeMoved = true) {
  return plantings.filter(row => row.harvestPlanYM === month || (includeMoved
    && outlooks.lots[row.plantingRef]?.months.some(item => item.month === month)));
}

export function monthlyOutlookTotal(plantings, outlooks, weights, month) {
  const rows = selectMonthlyPlantings(plantings, outlooks, month);
  let units = 0, unknown = 0, overrun = 0;
  for (const row of rows) {
    const remaining = remainingForMonth(outlooks.lots[row.plantingRef], month, row.plantingRef, weights);
    if (remaining === null) unknown++;
    else { units += remaining.units; if (remaining.overrun) overrun++; }
  }
  return { units, unknown, overrun, count: rows.length };
}

export function ensureOutlookStyles() {
  if (document.getElementById("planting-outlook-styles")) return;
  const link = document.createElement("link");
  link.id = "planting-outlook-styles";
  link.rel = "stylesheet";
  link.href = "/common/css/planting-outlook.css?v=20261210-3";
  document.head.appendChild(link);
}
