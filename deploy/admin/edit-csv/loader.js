// admin/edit-csv/loader.js
import { parseCsvText } from "/common/csv.js?v=20260820";
import { readWeightSnapshot } from "../../common/save/weight.js?v=20261218-1";
import { parseStrictCsv } from "../../common/strict-csv.js?v=20261218-1";

// ★ キャッシュは使わない（常に最新を取得）
window._csvCache = {};

/**
 * CSV を読み込む
 * @param {string} csvType - planting / harvest / weightど
 * @param {string} csvFile - all.csv など
 */
export async function loadCSV(csvType, csvFile) {
  if (csvType === "weight" && csvFile === "all.csv") {
    const snapshot = await readWeightSnapshot();
    const data = parseStrictCsv(snapshot.content, ["shippingDate", "field", "bins", "totalWeight", "plantingRef"]);
    window._editCsvWeightRevision = snapshot.revision;
    return data.rows;
  }
  try {
    // ==========================================================
    // ★ すべての CSV を CloudFront 経由で統一
    // ==========================================================
    const url = `https://d3sscxnlo0qnhe.cloudfront.net/logs/${csvType}/${csvFile}`;

    // ★ 毎回キャッシュ破棄（編集画面は常に最新を読む）
    delete window._csvCache[url];

    // ★ CloudFront キャッシュ回避（?ts=）
    const res = await fetch(url + "?ts=" + Date.now());
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const data = parseCsvText(text);

    // ★ 必要ならキャッシュ（ただし毎回破棄される）
    window._csvCache[url] = data;

    return data;

  } catch (e) {
    console.error("[admin] CSV 読み込み失敗:", e);
    throw e;
  }
}
