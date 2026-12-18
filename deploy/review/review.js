import { loadStrictCsv } from "/common/strict-csv.js?v=20261218-1";
import { reconcileShipping } from "/common/shipping-reconciliation.js?v=20261218-2";
import { safeFieldName, safeFileName } from "/common/utils.js";

const ORIGIN = "https://yamamoto-farm-log.s3.ap-northeast-1.amazonaws.com";
const refKey = value => String(value || "").replace(/\s+/g, "");

function validDate(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

export function buildRecordReview(planting, harvest, weight) {
  const refs = planting.map(row => refKey(row.plantingRef));
  if (refs.some(ref => !ref) || new Set(refs).size !== refs.length) {
    throw new Error("定植記録に定植IDの欠落または重複があります。");
  }
  for (const [rows, quantity, label] of [[harvest, "amount", "収穫"], [weight, "bins", "出荷"]]) {
    for (const row of rows) {
      if (!row.plantingRef || !validDate(row.shippingDate) || (label === "収穫" && !validDate(row.harvestDate)) ||
          !row.field || String(row[quantity] ?? "").trim() === "" ||
          !Number.isFinite(Number(row[quantity])) || Number(row[quantity]) < 0 ||
          (label === "出荷" && (Number(row[quantity]) <= 0 || String(row.totalWeight ?? "").trim() === "" ||
            !Number.isFinite(Number(row.totalWeight)) || Number(row.totalWeight) < 0))) {
        throw new Error(`${label}記録に日付・定植ID・基数・重量の不備があります。`);
      }
    }
  }
  const reconciliation = reconcileShipping(harvest, weight);
  const lots = new Map(planting.filter(row => row.plantingRef).map(row => [refKey(row.plantingRef), {
    planting: row, harvestCount: 0, harvested: 0, harvestDates: [],
    weightCount: 0, weighed: 0, totalWeight: 0, shippingDates: []
  }]));
  const unknown = new Set();
  for (const row of harvest) {
    const lot = lots.get(refKey(row.plantingRef));
    if (!lot) { unknown.add(row.plantingRef); continue; }
    lot.harvestCount++;
    lot.harvested += Number(row.amount);
    if (row.harvestDate) lot.harvestDates.push(row.harvestDate);
  }
  for (const row of weight) {
    const lot = lots.get(refKey(row.plantingRef));
    if (!lot) { unknown.add(row.plantingRef); continue; }
    lot.weightCount++;
    lot.weighed += Number(row.bins);
    lot.totalWeight += Number(row.totalWeight);
    if (row.shippingDate) lot.shippingDates.push(row.shippingDate);
  }
  const unweighed = [...reconciliation.groups.values()]
    .filter(group => !reconciliation.blockedRefs.has(group.plantingRef) && group.harvested - group.assigned > 0.000001);
  return { lots, reconciliation, unweighed, unknown: [...unknown] };
}

export function summaryMismatch(lot, summary) {
  if (!summary || typeof summary !== "object" || !summary.harvest || !summary.shipping) return true;
  const values = [summary.harvest.count, summary.harvest.totalAmount, summary.shipping.count, summary.shipping.totalWeight];
  if (values.some(value => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)))) return true;
  const harvestDates = [...lot.harvestDates].sort();
  const shippingDates = [...lot.shippingDates].sort();
  return Number(summary.harvest.count) !== lot.harvestCount ||
    Math.abs(Number(summary.harvest.totalAmount) - lot.harvested) > 0.000001 ||
    Number(summary.shipping.count) !== lot.weightCount ||
    Math.abs(Number(summary.shipping.totalWeight) - lot.totalWeight) > 0.000001 ||
    refKey(summary.plantingRef) !== refKey(lot.planting.plantingRef) ||
    (summary.harvest.firstDate || null) !== (harvestDates[0] || null) ||
    (summary.harvest.lastDate || null) !== (harvestDates.at(-1) || null) ||
    (summary.shipping.firstDate || null) !== (shippingDates[0] || null) ||
    (summary.shipping.lastDate || null) !== (shippingDates.at(-1) || null);
}

async function fetchJson(path) {
  const response = await fetch(`${ORIGIN}${path}?ts=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) {
    const error = new Error(`${path}（HTTP ${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function addList(host, title, entries) {
  const section = document.createElement("section");
  section.className = "card";
  const heading = document.createElement("h2");
  heading.textContent = `${title}（${entries.length}件）`;
  section.appendChild(heading);
  if (!entries.length) {
    const empty = document.createElement("p");
    empty.textContent = "該当なし";
    section.appendChild(empty);
  } else {
    const list = document.createElement("ul");
    for (const entry of entries) {
      const item = document.createElement("li");
      item.append(document.createTextNode(`${entry.text} `));
      if (entry.href) {
        const link = document.createElement("a");
        link.href = entry.href;
        link.textContent = entry.linkLabel || "確認";
        item.appendChild(link);
      }
      list.appendChild(item);
    }
    section.appendChild(list);
  }
  host.appendChild(section);
}

export async function initRecordReview() {
  const status = document.getElementById("review-status");
  const host = document.getElementById("review-results");
  try {
    const [planting, harvest, weight] = await Promise.all([
      loadStrictCsv("/logs/planting/all.csv", ["plantingRef", "plantDate", "field"]),
      loadStrictCsv("/logs/harvest/all.csv", ["plantingRef", "harvestDate", "shippingDate", "amount", "field"]),
      loadStrictCsv("/logs/weight/all.csv", ["plantingRef", "shippingDate", "bins", "totalWeight", "field"])
    ]);
    const review = buildRecordReview(planting.rows, harvest.rows, weight.rows);
    const lotLink = ref => `/fields/lot-history.html?ref=${encodeURIComponent(ref)}`;
    addList(host, "収穫・出荷の不整合", [
      ...review.reconciliation.issues.map(group => ({
        text: `${group.shippingDate} / ${group.field} / ${group.plantingRef}：${group.reason}（収穫 ${Number(group.harvested.toFixed(6))}基 / 出荷 ${Number(group.assigned.toFixed(6))}基）`,
        href: review.lots.has(refKey(group.plantingRef)) ? lotLink(group.plantingRef) : "",
        linkLabel: "ロット履歴"
      })),
      ...review.reconciliation.unresolved.map(({ row, reason }) => ({
        text: `${row.shippingDate} / ${row.field} / ${row.plantingRef} / 出荷 ${row.bins}基：${reason}`,
        href: review.lots.has(refKey(row.plantingRef)) ? lotLink(row.plantingRef) : "",
        linkLabel: "ロット履歴"
      }))
    ]);
    addList(host, "未計量の収穫", review.unweighed.map(group => ({
      text: `${group.shippingDate} / ${group.field} / ${group.plantingRef}：${Number((group.harvested - group.assigned).toFixed(6))}基`,
      href: "/shipping/index.html", linkLabel: "出荷画面"
    })));
    addList(host, "定植ID不明", review.unknown.map(ref => ({
      text: `${ref}：定植記録が見つかりません`
    })));

    status.textContent = "収穫・出荷の照合が完了しました。サマリーを確認しています…";
    let index;
    try {
      index = await fetchJson("/data/summary-index.json");
      if (!index || typeof index !== "object" || Array.isArray(index)) throw new Error("サマリー索引の形式が不正です。");
    } catch (error) {
      console.error("[record-review] サマリー索引を確認できません:", error);
      addList(host, "サマリーの確認不能", [{ text: `索引を取得できません：${error.message}` }]);
      status.textContent = "収穫・出荷の照合は完了しましたが、サマリーは確認できません。";
      return;
    }

    const issues = [];
    const lots = [...review.lots.values()];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(6, lots.length) }, async () => {
      while (cursor < lots.length) {
        const lot = lots[cursor++];
        const row = lot.planting;
        const field = safeFieldName(row.field);
        const year = String(row.plantDate || "").slice(0, 4);
        const file = `${safeFileName(row.plantingRef)}.json`;
        const addIssue = text => issues.push({ text: `${row.plantingRef}：${text}`, href: lotLink(row.plantingRef), linkLabel: "ロット履歴" });
        if (!field || !/^\d{4}$/.test(year)) { addIssue("圃場または定植日が不正です"); continue; }
        const entries = index[field]?.[year];
        if (!Array.isArray(entries) || !entries.includes(file)) { addIssue("サマリー索引にありません"); continue; }
        try {
          const summary = await fetchJson(`/logs/summary/${encodeURIComponent(field)}/${year}/${encodeURIComponent(file)}`);
          if (summaryMismatch(lot, summary)) addIssue("収穫・出荷の件数または合計がサマリーと一致しません");
        } catch (error) {
          addIssue(error.status === 404 ? "サマリーがありません" : `サマリーを確認できません（${error.message}）`);
        }
      }
    }));
    issues.sort((a, b) => a.text.localeCompare(b.text, "ja"));
    addList(host, "サマリー未登録・不一致・確認不能", issues);
    status.textContent = "照合が完了しました。サマリーの確認不能は不一致とは区別して表示しています。";
  } catch (error) {
    console.error("[record-review] 読み込みに失敗しました:", error);
    status.textContent = `照合できません: ${error.message}`;
    host.replaceChildren();
  }
}
