import { loadCSV } from "/common/csv.js?v=20260821-quote-fix";

function normalizeRef(value) {
  return String(value ?? "").replace(/\s+/g, "");
}

function numberOrNull(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function buildWeighingSummaries(harvestRows, weightRows) {
  const lots = new Map();
  let unassigned = false;
  for (const [rows, columns, label] of [
    [harvestRows, ["plantingRef", "amount"], "収穫"],
    [weightRows, ["plantingRef", "bins", "totalWeight"], "出荷"]
  ]) {
    if (rows.some(row => columns.some(column => !Object.hasOwn(row, column)))) {
      throw new Error(`${label}記録の列が不足しています。`);
    }
  }
  const getLot = row => {
    const ref = normalizeRef(row.plantingRef);
    if (!ref) {
      unassigned = true;
      return null;
    }
    if (!lots.has(ref)) lots.set(ref, { harvested: 0, weighed: 0, weight: 0, weightCount: 0, invalid: false });
    return lots.get(ref);
  };
  for (const row of harvestRows) {
    const lot = getLot(row);
    if (!lot) continue;
    const amount = numberOrNull(row.amount);
    if (amount === null || amount < 0) lot.invalid = true;
    else lot.harvested += amount;
  }
  for (const row of weightRows) {
    const lot = getLot(row);
    if (!lot) continue;
    const bins = numberOrNull(row.bins);
    const weight = numberOrNull(row.totalWeight);
    if (bins === null || bins <= 0 || weight === null || weight < 0) {
      lot.invalid = true;
      continue;
    }
    lot.weighed += bins;
    lot.weight += weight;
    lot.weightCount++;
  }
  return { lots, unassigned };
}

export async function loadWeighingSummaries() {
  const [harvest, weight] = await Promise.all([
    loadCSV("/logs/harvest/all.csv"),
    loadCSV("/logs/weight/all.csv")
  ]);
  return buildWeighingSummaries(harvest, weight);
}

export function weighingForRef(summaries, ref) {
  if (!summaries) return { error: "計量状況を取得できませんでした。再読み込みしてください。" };
  const key = normalizeRef(ref);
  if (!key) return { error: "定植IDがないため計量状況を確認できません。" };
  const lot = summaries.lots.get(key) || { harvested: 0, weighed: 0, weight: 0, weightCount: 0, invalid: false };
  if (lot.invalid || !Number.isFinite(lot.harvested) || !Number.isFinite(lot.weighed) || !Number.isFinite(lot.weight)) {
    return { error: "収穫または出荷記録の基数・重量に不備があり、計量状況を集計できません。" };
  }
  const excess = lot.weighed - lot.harvested;
  return {
    ...lot,
    unweighed: excess > 0.000001 ? null : Math.max(0, lot.harvested - lot.weighed),
    unassigned: summaries.unassigned
  };
}

export function formatWeighingBins(value) {
  return Number(value.toFixed(6)).toLocaleString("ja-JP", { maximumFractionDigits: 6 });
}
