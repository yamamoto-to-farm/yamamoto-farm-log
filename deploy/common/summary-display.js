import { splitSeedRefs } from "/common/seed-remaining.js?v=1";

export function seedRecordLinks(value) {
  const refs = splitSeedRefs(value);
  if (!refs.length) return "播種ID未登録";
  return refs.map(ref => {
    const label = ref.replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
    return `<a href="/list/list.html?mode=seed&amp;seedRef=${encodeURIComponent(ref)}">播種記録を見る（${label}）</a>`;
  }).join("<br>");
}

export function hasShippingWeight(shipping) {
  const weight = shipping?.totalWeight;
  return Number(shipping?.count) > 0 && weight !== null && weight !== undefined &&
    String(weight).trim() !== "" && Number.isFinite(Number(weight)) && Number(weight) > 0;
}

export function shippingWeightText(shipping) {
  if (shipping?.count === null || shipping?.count === undefined || String(shipping.count).trim() === "" ||
      !Number.isFinite(Number(shipping.count)) || Number(shipping.count) < 0) return "確認できません";
  if (Number(shipping.count) === 0) return "記録なし";
  if (hasShippingWeight(shipping)) return `${Number(shipping.totalWeight).toFixed(1)} kg`;
  if (shipping?.totalWeight !== null && shipping?.totalWeight !== undefined &&
      String(shipping.totalWeight).trim() !== "" && Number(shipping.totalWeight) === 0) {
    return "集計値 0.0 kg（未入力分を含む可能性あり）";
  }
  return "確認できません";
}
