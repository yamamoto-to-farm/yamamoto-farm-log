// ===============================
// モジュール変数
// ===============================
let plantingRef = null;
let plantingRow = null;

// ===============================
// デバッグフラグ
// ===============================
const DEBUG = false;

// ===============================
// 必要なモジュール
// ===============================
import { loadCSV } from "/common/csv.js";
import { saveLog } from "/common/save/index.js";
import { saveTimestampRows } from "/common/timestamp.js?v=1";
import { todayLocalYmd } from "/common/date-utils.js?v=1";
import {
  showSaveModal,
  updateSaveModal,
  completeSaveModal
} from "/common/save-modal.js";
import { enqueueSummaryUpdate } from "/common/summary.js";

// ===============================
// ▼ CSV のキー名 + 値を正規化（完全版）
// ===============================
function normalizeKeys(rows) {
  return rows.map(row => {
    const fixed = {};
    Object.keys(row).forEach(k => {
      const key = k.trim();
      const val = (typeof row[k] === "string")
        ? row[k].trim()          // ← ★ 値も trim（重要）
        : row[k];
      fixed[key] = val;
    });
    return fixed;
  });
}

// ===============================
// 初期化（plantingRef 取得 → 定植データ読み込み）
// ===============================
export async function initDiscardPage() {
  const params = new URLSearchParams(location.search);
  plantingRef = params.get("ref");

  if (DEBUG) {
    console.log("🔥 discard page loaded");
    console.log("受け取った ref =", plantingRef, JSON.stringify(plantingRef));
  }

  if (!plantingRef) {
    alert("plantingRef が指定されていません");
    return;
  }

  await loadPlanting();
  setupAutoCalc();
}

// ===============================
// 定植データ読み込み
// ===============================
async function loadPlanting() {

  // ★ 絶対パスで読み込む
  const rowsRaw = await loadCSV("/logs/planting/all.csv").catch(() => []);

  // ★ キー名 + 値を正規化
  const rows = normalizeKeys(rowsRaw);

  if (DEBUG) {
    console.log("読み込んだ plantingRows =", rows);
    console.log("plantingRows[0] のキー =", Object.keys(rows[0] || {}));
    rows.forEach(r => {
      console.log("比較:", r.plantingRef, JSON.stringify(r.plantingRef));
    });
  }

  // ★ 完全一致検索
  plantingRow = rows.find(r => r.plantingRef === plantingRef);

  if (DEBUG) {
    console.log("検索結果 plantingRow =", plantingRow);
  }

  if (!plantingRow) {
    alert("該当する定植記録が見つかりません");
    return;
  }

  document.getElementById("plantDate").textContent = plantingRow.plantDate;
  document.getElementById("field").textContent = plantingRow.field;
  document.getElementById("variety").textContent = plantingRow.variety;
  document.getElementById("quantity").textContent = plantingRow.quantity;

  // ★ 他の作業ログページと同様、破棄日は初期値として今日の日付を入れておく
  document.getElementById("discardDate").value = todayLocalYmd();
}

// ===============================
// 自動計算セットアップ
// ===============================
function setupAutoCalc() {
  const totalBedsInput = document.getElementById("totalBeds");
  const tilledBedsInput = document.getElementById("tilledBeds");
  const wholeFieldCheckbox = document.getElementById("wholeFieldDiscard");

  const calc = () => {
    const plantingQty = Number(plantingRow?.quantity ?? 0);

    // ★ 圃場全体を破棄する場合は畝数入力を使わず100%破棄として計算
    if (wholeFieldCheckbox.checked) {
      document.getElementById("discardRate").textContent = 100;
      document.getElementById("discardQuantity").textContent = Math.ceil(plantingQty);
      return;
    }

    const total = Number(totalBedsInput.value);
    const tilled = Number(tilledBedsInput.value);

    if (!total || total <= 0) return;

    const rate = tilled / total;
    const discardRate = Math.min(Math.max(rate, 0), 1);
    const discardQty = Math.ceil(plantingQty * discardRate);

    document.getElementById("discardRate").textContent = Math.round(discardRate * 100);
    document.getElementById("discardQuantity").textContent = discardQty;
  };

  wholeFieldCheckbox.addEventListener("change", () => {
    const isWhole = wholeFieldCheckbox.checked;
    totalBedsInput.disabled = isWhole;
    tilledBedsInput.disabled = isWhole;
    calc();
  });

  totalBedsInput.addEventListener("input", calc);
  tilledBedsInput.addEventListener("input", calc);
}

// ===============================
// 保存処理（planting.js と完全統一）
// ===============================
export async function saveDiscard() {
  const discardDate = document.getElementById("discardDate").value;
  const notes = document.getElementById("notes").value;
  const discardQty = Number(document.getElementById("discardQuantity").textContent);

  if (!discardDate) {
    alert("破棄日を入力してください");
    return;
  }

  if (!discardQty || discardQty < 0) {
    alert("破棄株数が計算できていません");
    return;
  }

  const notesClean = notes.replace(/[\r\n,]/g, " ");
  const dateStr = discardDate.replace(/-/g, "");

  const confirmMsg =
    `以下の内容で保存します。\n\n` +
    `破棄日: ${discardDate}\n` +
    `定植日: ${plantingRow.plantDate}\n` +
    `圃場: ${plantingRow.field}\n` +
    `品種: ${plantingRow.variety}\n` +
    `破棄株数: ${discardQty}\n` +
    `備考: ${notesClean || "なし"}\n\n` +
    `よろしいですか？`;

  if (!confirm(confirmMsg)) return;

  showSaveModal("保存しています…");

  // ★ discard-planting/all.csv を replace 保存
  const url = "/logs/discard-planting/all.csv?ts=" + Date.now();
  const res = await fetch(url);
  const text = await res.text();

  let rows = [];
  if (text.trim()) {
    rows = Papa.parse(text, {
      header: true,
      skipEmptyLines: true
    }).data;
  }

  rows.push({
    discardDate,
    plantingRef,
    discardQuantity: discardQty,
    notes: notesClean,
    machine: window.currentMachine ?? "",
    human: window.currentHuman ?? ""
  });

  const csvText = Papa.unparse(rows);

  try {
    await saveLog({
      type: "discard-planting",
      replaceCsv: csvText,
      fileName: "all.csv",
      suppressModal: true,
      summary: { date: discardDate, sourceKey: "discard-planting", count: 1 }
    });
  } catch (e) {
    console.error("[discard-planting] save failed:", e);
    completeSaveModal(`破棄記録の保存に失敗しました: ${e.message}`);
    return;
  }

  await saveTimestampRows([{
    date: discardDate,
    folder: "discard-planting",
    workType: "廃棄定植",
    field: "",
    workers: window.currentHuman ?? "",
    machine: window.currentMachine ?? "",
    time: getCurrentTimeText()
  }]).catch(e => {
    console.warn("[discard-planting] timestamp update failed:", e);
  });

  updateSaveModal("サマリーを更新しています…");
  enqueueSummaryUpdate(plantingRef);

  window.addEventListener(
    "summaryQueueEmpty",
    (event) => {
      if (!event.detail?.success) return;
      alert(
        `破棄ログを保存しました\n\n` +
          `破棄日: ${discardDate}\n` +
          `定植日: ${plantingRow.plantDate}\n` +
          `圃場: ${plantingRow.field}\n` +
          `品種: ${plantingRow.variety}\n` +
          `破棄株数: ${discardQty}\n` +
          `備考: ${notesClean || "なし"}`
      );

      resetDiscardInputs();
    },
    { once: true }
  );
}

function resetDiscardInputs() {
  document.getElementById("totalBeds").value = "";
  document.getElementById("tilledBeds").value = "";
  document.getElementById("notes").value = "";
  document.getElementById("discardRate").textContent = "-";
  document.getElementById("discardQuantity").textContent = "-";
}

function getCurrentTimeText() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
