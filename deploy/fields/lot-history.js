import { loadStrictCsv } from "/common/strict-csv.js?v=20261218-1";
import { getFieldWorkRows } from "./work-logs.js?v=20261218-1";
import { todayLocalYmd } from "/common/date-utils.js";

const refKey = value => String(value || "").replace(/\s+/g, "");
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

export function buildLotHistory(ref, plantingRows, seedRows, nurseryRows, nurseryPesticideRows, harvestRows, weightRows) {
  const planting = plantingRows.find(row => refKey(row.plantingRef) === refKey(ref));
  if (!planting) throw new Error("指定された定植IDが見つかりません。");
  const seedRefs = String(planting.seedRef || "").split(/[\/,]/).map(refKey).filter(Boolean);
  const seeds = seedRows.filter(row => seedRefs.includes(refKey(row.seedRef)));
  const events = seeds.map(row => ({ date: row.seedDate, label: "播種", detail: `${row.seedRef} / ${row.varietyName} / ${row.trayCount}トレイ` }));
  for (const row of nurseryRows.filter(item => seedRefs.includes(refKey(item.seedRef)))) {
    events.push({ date: "", label: "育苗記録（日付なし）", detail: `${row.seedRef} / 破棄 ${row.discard || "未記録"}` });
  }
  for (const row of nurseryPesticideRows) {
    let targets;
    try {
      targets = JSON.parse(row.targets);
    } catch {
      throw new Error("育苗防除記録の対象データが不正です。");
    }
    if (!Array.isArray(targets)) throw new Error("育苗防除記録の対象データが不正です。");
    if (targets.some(target => seedRefs.includes(refKey(target?.seedRef)))) {
      events.push({ date: row.date, label: "育苗防除", detail: row.notes || "対象播種IDに一致" });
    }
  }
  events.push({ date: planting.plantDate, label: "定植", detail: `${planting.field} / ${planting.variety} / ${planting.quantity}株` });
  const harvest = harvestRows.filter(row => refKey(row.plantingRef) === refKey(ref));
  for (const row of harvest) {
    events.push({ date: row.harvestDate, label: "収穫", detail: `${row.amount}基 / 出荷予定 ${row.shippingDate}` });
  }
  for (const row of weightRows.filter(row => refKey(row.plantingRef) === refKey(ref))) {
    events.push({ date: row.shippingDate, label: "出荷・計量", detail: `${row.bins}基 / ${row.totalWeight}kg` });
  }
  events.sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
  const start = [...seeds.map(row => row.seedDate), planting.plantDate].filter(Boolean).sort()[0];
  const end = harvest.map(row => row.harvestDate).filter(Boolean).sort().at(-1) || todayLocalYmd();
  return { planting, seedRefs, seeds, events, start, end };
}

export async function initLotHistory() {
  const host = document.getElementById("history");
  const ref = new URLSearchParams(location.search).get("ref");
  try {
    if (!ref) throw new Error("定植IDが指定されていません。");
    const files = await Promise.all([
      loadStrictCsv("/logs/planting/all.csv", ["plantingRef", "seedRef", "field", "plantDate"]),
      loadStrictCsv("/logs/seed/all.csv", ["seedRef", "seedDate", "varietyName", "trayCount"]),
      loadStrictCsv("/logs/nursery/all.csv", ["seedRef", "discard"]),
      loadStrictCsv("/logs/nursery-pesticide/all.csv", ["date", "targets"]),
      loadStrictCsv("/logs/harvest/all.csv", ["plantingRef", "harvestDate", "shippingDate", "amount"]),
      loadStrictCsv("/logs/weight/all.csv", ["plantingRef", "shippingDate", "bins", "totalWeight"])
    ]);
    const data = buildLotHistory(ref, ...files.map(file => file.rows));
    if (!data.start || !data.end || data.start > data.end) throw new Error("参考作業の対象期間を確定できません。播種日・定植日・収穫日を確認してください。");
    const fields = [...new Set(String(data.planting.field).split(/[、,\/／]/).map(value => value.trim()).filter(Boolean))];
    if (!fields.length) throw new Error("圃場名がありません。");
    let fieldRows = [];
    let fieldError = "";
    try {
      fieldRows = (await Promise.all(fields.map(async field =>
        (await getFieldWorkRows(field, data.start, data.end)).map(row => ({ ...row, field }))
      ))).flat().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    } catch (error) {
      console.error("[lot-history] 参考作業を取得できません:", error);
      fieldError = error.message;
    }
    host.innerHTML = `
      <p><strong>定植ID：</strong>${escapeHtml(ref)}</p>
      <p>播種ID：${escapeHtml(data.seedRefs.join("、") || "未登録")}${data.seedRefs.some(ref => !data.seeds.some(seed => refKey(seed.seedRef) === ref)) ? "（一致しない播種IDがあります）" : ""}</p>
      <h2>記録が直接対応する履歴</h2>
      <ul>${data.events.map(event => `<li>${escapeHtml(event.date || "日付不明")}：${escapeHtml(event.label)} — ${escapeHtml(event.detail)}</li>`).join("")}</ul>
      <h2>参考：圃場・期間が一致する作業</h2>
      <p>${escapeHtml(data.start)} ～ ${escapeHtml(data.end)}。同じ圃場の別作付けが含まれる場合があり、このロットへの紐付けは確定していません。</p>
      ${fieldError ? `<p>参考作業を取得できません：${escapeHtml(fieldError)}</p>` : fieldRows.length ? `<ul>${fieldRows.map(row => `<li>${escapeHtml(row.date)}：${escapeHtml(row.field)} / ${escapeHtml(row.workLabel)} ${escapeHtml(row.subLabel)}</li>`).join("")}</ul>` : "<p>対象期間の参考記録はありません。</p>"}
    `;
  } catch (error) {
    console.error("[lot-history] 読み込みに失敗しました:", error);
    host.textContent = `履歴を表示できません: ${error.message}`;
  }
}
