// utils.js
import { loadJSON } from "/common/json.js";


// URL から machine を取得（なければ machine1）
export function getMachineParam() {
  const url = new URL(location.href);
  return url.searchParams.get("machine") || "machine1";
}

export function formatDate(date) {
  if (!date) return "";
  const d = new Date(date);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/* ---------------------------------------------------------
   safeFileName（フィールド名・ロット名共通の正規化）
--------------------------------------------------------- */
export function safeFileName(name) {
  const before = name;

  const after = String(name)
    .normalize("NFKC")                 // 全角→半角
    .replace(/[()（）]/g, "")          // 括弧削除
    .replace(/・/g, "_")               // 中黒は区切り
    .replace(/[^\p{L}\p{N}_-]/gu, "_") // 日本語・英数字・_・- 以外は _
    .replace(/_+/g, "_")               // _ の連続を1つに
    .replace(/^_+|_+$/g, "");          // 先頭・末尾の _ 削除

  //console.log("[safeFileName] before =", before, "after =", after);
  return after;
}

/* ---------------------------------------------------------
   safeFieldName（safeFileName と完全統一）
--------------------------------------------------------- */
export function safeFieldName(field) {
  return safeFileName(field);
}

/* ---------------------------------------------------------
   cb（キャッシュバスター）
--------------------------------------------------------- */
export function cb(url) {
  const v = Date.now();
  const out = url.includes("?") ? `${url}&v=${v}` : `${url}?v=${v}`;
  return out;
}

/* ---------------------------------------------------------
   作業完了ボタン（作業ページ専用）
--------------------------------------------------------- */
import { completeAndCloseModal } from "./save-modal.js";

export function attachWorkDoneButton() {
  const formArea = document.getElementById("form-area");
  if (!formArea) return; // 分析ページなど form-area がないページはスキップ

  if (formArea.querySelector("[data-work-done-button='1']")) return;

  const btn = document.createElement("button");
  btn.textContent = "作業完了";
  btn.className = "primary-btn";
  btn.type = "button";
  btn.dataset.workDoneButton = "1";

  btn.addEventListener("click", () => {
    completeAndCloseModal("作業が完了しました。ページを閉じます。");
  });

  formArea.appendChild(btn);
}

/* ---------------------------------------------------------
   fileName → field を逆引きする関数
   （summary-index.json を利用）
--------------------------------------------------------- */
export async function resolveFieldFromFileName(fileName) {
  const targetFile = safeFileName(String(fileName || "").replace(/\.json$/i, "")) + ".json";
  if (targetFile === ".json") return null;

  let sIndex = {};
  try {
    sIndex = await loadJSON("/data/summary-index.json");
  } catch (e) {
    console.error("[resolveField] summary-index.json load failed", e);
    return null;
  }

  // Resolve by the indexed filename; plantingRef may contain hyphens and field names can change.
  for (const [fieldKey, byYear] of Object.entries(sIndex || {})) {
    for (const files of Object.values(byYear || {})) {
      if (!Array.isArray(files)) continue;
      if (files.some(file => safeFileName(String(file).replace(/\.json$/i, "")) + ".json" === targetFile)) {
        return fieldKey;
      }
    }
  }

  console.warn("[resolveField] summary file not found in index:", targetFile);
  return null;
}
/* ============================================================
   印刷ユーティリティ（全ページ共通）
============================================================ */
export async function printInline(selector, title = "印刷", { pageSize: requestedPageSize, extraCss = "" } = {}) {
  const target = document.querySelector(selector);
  if (!target) return;

  const pageSize = String(requestedPageSize || window.__printPageSize || "A4").trim() || "A4";
  const pageMargin = String(window.__printPageMargin || "12mm").trim() || "12mm";

  // 親側で折りたたみ解除（念のため）
  document.querySelectorAll(".field-group > div").forEach(w => {
    w.style.display = "block";
  });

  // iframe を作り非表示で設置（ゼロサイズだとレイアウトが崩れるので幅を確保）
  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.left = "-2000px"; // 画面外に置く
  iframe.style.top = "0";
  iframe.style.width = "1000px"; // レイアウト用の幅
  iframe.style.height = "1400px"; // 印刷プレビューを想定した高さ
  iframe.style.border = "0";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";
  document.body.appendChild(iframe);

  const win = iframe.contentWindow;
  const doc = win.document;

  // ベースHTML
  doc.open();
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><div id="print-root"></div></body></html>`);
  doc.close();

  const head = doc.head;

  const printCss = `
    @page { size: ${pageSize}; margin: ${pageMargin}; }
    html, body {
      margin: 0;
      padding: 0;
      background: #fff;
      color: #222;
      font-family: "Helvetica", "Yu Gothic", "Hiragino Sans", sans-serif;
      font-size: 12px;
      line-height: 1.5;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    #print-root {
      width: 100%;
    }
    h1, h2, h3, h4 {
      margin: 0 0 10px;
      color: #222;
      page-break-after: avoid;
    }
    p, li, div, span, label {
      break-inside: avoid;
    }
    .card, .edit-card, .view-card, .month-box, .list, .filter-block, .diary-container {
      display: block;
      width: 100%;
      margin: 0 0 12px;
      padding: 10px 12px;
      border: 1px solid #ccc;
      border-radius: 6px;
      background: #fff;
      box-shadow: none;
      overflow: visible;
      max-height: none;
      page-break-inside: avoid;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 0 0 12px;
      font-size: 11px;
    }
    th, td {
      border: 1px solid #777;
      padding: 4px 6px;
      vertical-align: top;
      text-align: left;
      word-break: break-word;
    }
    thead { display: table-header-group; }
    tr, img { break-inside: avoid; }
    .show-cultivating .field-row.field-cultivating > td {
      background-color: #e3f5e6 !important;
    }
    ul, ol {
      margin: 0 0 12px 18px;
      padding: 0;
    }
    a {
      color: inherit;
      text-decoration: none;
    }
    img {
      max-width: 100%;
      height: auto;
    }
    input, textarea, select {
      width: 100%;
      max-width: 100%;
      padding: 6px 8px;
      border: 1px solid #bbb;
      background: #fff;
      color: #222;
      font: inherit;
    }
    textarea {
      min-height: 72px;
      resize: none;
    }
    button, .app-header, .app-footer, header, footer, nav, .topbar,
    .modal, .modal-bg, .overlay, .filter-modal, script, iframe {
      display: none !important;
    }
    .print-hide {
      display: none !important;
    }
    /* 播種計画: 計画面積(反)左列 と 削除列は印刷対象外 */
    #table-area .print-hide-plan-area,
    #table-area .print-hide-plan-area *,
    #table-area .print-delete-col,
    #table-area .print-delete-col * {
      display: none !important;
    }
    .collapse-content:not(.print-keep-collapsed):not(.print-hide), .field-group > div:not(.print-hide), #form-area, #page-area, #analysis-container, #workContentWrapper {
      display: block !important;
      visibility: visible !important;
      overflow: visible !important;
      max-height: none !important;
    }
    /* 定植計画: 印刷は計画列のみ（実績列は非表示） */
    .field-status-badge {
      display: none !important;
    }
    .planting-plan-table {
      table-layout: fixed;
    }
    .planting-plan-table col:nth-child(5) {
      display: none !important;
    }
    .planting-plan-table col:nth-child(1) {
      width: 28% !important;
    }
    .planting-plan-table col:nth-child(2) {
      width: 20% !important;
    }
    .planting-plan-table col:nth-child(3) {
      width: 20% !important;
    }
    .planting-plan-table col:nth-child(4) {
      width: 32% !important;
    }
    .planting-plan-table th:nth-child(5),
    .planting-plan-table td:nth-child(5) {
      display: none !important;
    }
    /* 定植計画: 折りたたみの影響をなくし、カード単位で改ページ */
    .planting-area-body {
      display: block !important;
    }
    #table-area > .card {
      break-inside: avoid;
      page-break-inside: avoid;
      break-after: page;
      page-break-after: always;
    }
    #table-area > .card:last-of-type {
      break-after: auto;
      page-break-after: auto;
    }

    /* 播種計画: 大きな上部カードを省き、小型ヘッダーを毎ページ表示 */
    #page-area.seed-print-compact .page-title,
    #page-area.seed-print-compact .plan-control-hub,
    #page-area.seed-print-compact #capacity-card,
    #page-area.seed-print-compact #summary-card {
      display: none !important;
    }
    #page-area.seed-print-compact #seed-print-compact-header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 2.5mm 3mm;
      border: 1px solid #999;
      background: #fff;
      font-size: 9.2pt;
      line-height: 1.2;
      z-index: 9999;
      break-inside: avoid;
      page-break-inside: avoid;
      margin: 0 0 4mm 0;
    }
    #page-area.seed-print-compact #seed-print-compact-header .seed-print-title {
      font-weight: 700;
      margin-right: 4px;
      white-space: nowrap;
    }
    #page-area.seed-print-compact #seed-print-compact-header .seed-print-meta {
      white-space: nowrap;
    }
    #page-area.seed-print-compact #seed-print-compact-header .seed-print-summary {
      white-space: normal;
      flex: 1 1 auto;
    }
    #page-area.seed-print-compact #table-area {
      margin-top: 0 !important;
      break-inside: auto !important;
      page-break-inside: auto !important;
    }

    /* 日誌ページ: A4 1枚寄せ PDF 用（diary.js が class を付与） */
    #form-area.diary-print-onepage {
      font-size: 11px;
      line-height: 1.35;
    }
    #form-area.diary-print-onepage h1,
    #form-area.diary-print-onepage .page-title {
      margin: 0 0 6px !important;
      font-size: 20px !important;
    }
    #form-area.diary-print-onepage h2,
    #form-area.diary-print-onepage .section-title {
      margin: 8px 0 4px !important;
      font-size: 15px !important;
      page-break-after: avoid;
    }
    #form-area.diary-print-onepage .diary-print-date-title {
      margin-top: 0 !important;
    }
    #form-area.diary-print-onepage .diary-print-date-card {
      break-inside: avoid;
      page-break-inside: avoid;
      margin: 0 0 8px !important;
      padding: 0 !important;
      border: 0 !important;
      border-radius: 0 !important;
      background: transparent !important;
      box-shadow: none !important;
    }
    #form-area.diary-print-onepage .diary-print-dateline {
      display: block;
      margin: 0 !important;
      padding: 6px 8px;
      border: 1px solid #cfd8e3;
      border-radius: 4px;
      background: #fff;
      font-size: 12px !important;
      font-weight: 600;
      line-height: 1.35;
      color: #111;
    }
    #form-area.diary-print-onepage .card,
    #form-area.diary-print-onepage .view-card,
    #form-area.diary-print-onepage .edit-card,
    #form-area.diary-print-onepage .weather-card,
    #form-area.diary-print-onepage #workList,
    #form-area.diary-print-onepage #workContentWrapper {
      margin: 0 0 8px !important;
      padding: 8px 10px !important;
      border: 1px solid #ccc !important;
      border-radius: 6px !important;
      background: #fff !important;
      box-shadow: none !important;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    #form-area.diary-print-onepage #weatherBox,
    #form-area.diary-print-onepage #workContentWrapper {
      margin: 0 0 8px !important;
      padding: 0 !important;
      border: none !important;
      border-radius: 0 !important;
      background: transparent !important;
      box-shadow: none !important;
    }
    #form-area.diary-print-onepage #modeSwitchArea,
    #form-area.diary-print-onepage #diaryDateTitle,
    #form-area.diary-print-onepage .diary-date-card,
    #form-area.diary-print-onepage #diaryDateNav,
    #form-area.diary-print-onepage #diarySearchTitle,
    #form-area.diary-print-onepage #diarySearchPanel,
    #form-area.diary-print-onepage #workListTitle,
    #form-area.diary-print-onepage #workList,
    #form-area.diary-print-onepage #saveDiaryBtn {
      display: none !important;
    }
    #form-area.diary-print-onepage #weatherBox {
      break-after: avoid;
      page-break-after: avoid;
      margin-bottom: 6px !important;
    }
    #form-area.diary-print-onepage #workContentWrapper {
      break-before: avoid;
      page-break-before: avoid;
    }
    #form-area.diary-print-onepage .weather-card p,
    #form-area.diary-print-onepage .view-card p,
    #form-area.diary-print-onepage .edit-card p {
      margin: 4px 0 !important;
    }
    #form-area.diary-print-onepage .view-card h3,
    #form-area.diary-print-onepage .edit-card h3,
    #form-area.diary-print-onepage .weather-card h3 {
      margin: 0 0 4px !important;
      font-size: 13px !important;
    }
  `;

  const styleEl = doc.createElement("style");
  styleEl.id = "print-inline-style";
  styleEl.appendChild(doc.createTextNode(printCss + "\n" + extraCss));
  head.appendChild(styleEl);

  // 対象ノードを深くコピーして iframe に挿入
  const clone = target.cloneNode(true);

  // 印刷用 iframe には元ページの CSS（列の表示/非表示切替など）が読み込まれないため、
  // 元ノード側の実際の描画状態（display:none）をクローン側にインライン化して引き継ぐ
  const originalAllEls = target.querySelectorAll("*");
  const cloneAllEls = clone.querySelectorAll("*");
  originalAllEls.forEach((el, index) => {
    if (window.getComputedStyle(el).display === "none") {
      const cloneEl = cloneAllEls[index];
      if (cloneEl) cloneEl.style.display = "none";
    }
  });

  const hasVisibleHeading = !!clone.querySelector("h1, .page-title");
  if (!hasVisibleHeading && title) {
    const titleEl = doc.createElement("h1");
    titleEl.style.fontSize = "20px";
    titleEl.style.marginBottom = "12px";
    titleEl.style.borderBottom = "2px solid #333";
    titleEl.textContent = title;
    doc.getElementById("print-root").appendChild(titleEl);
  }


  // フォーム値を明示的に同期する
  const originalFields = target.querySelectorAll("input, textarea, select");
  const cloneFields = clone.querySelectorAll("input, textarea, select");
  originalFields.forEach((field, index) => {
    const cloneField = cloneFields[index];
    if (!cloneField) return;

    if (field.tagName === "TEXTAREA") {
      cloneField.value = field.value;
      cloneField.textContent = field.value;
      return;
    }

    if (field.tagName === "SELECT") {
      cloneField.value = field.value;
      Array.from(cloneField.options).forEach(option => {
        option.selected = option.value === field.value;
      });
      return;
    }

    if (field.type === "checkbox" || field.type === "radio") {
      cloneField.checked = field.checked;
      return;
    }

    cloneField.value = field.value;
    cloneField.setAttribute("value", field.value);
  });

  clone.querySelectorAll("script, iframe").forEach(el => el.remove());
  // 内部の折りたたみ系を強制展開
  clone.querySelectorAll && clone.querySelectorAll('.collapse-content:not(.print-keep-collapsed):not(.print-hide), .field-group > div:not(.print-hide)').forEach(el => {
    el.style.display = 'block';
    el.style.visibility = 'visible';
    el.style.overflow = 'visible';
    el.style.maxHeight = 'none';
  });

  doc.getElementById('print-root').appendChild(clone);

  // 画像読み込みを待つ
  try {
    const imgs = Array.from(doc.images || []);
    await Promise.race([
      Promise.all(imgs.map(img => new Promise(resolve => {
        if (img.complete) return resolve();
        img.onload = img.onerror = () => resolve();
      }))),
      new Promise(r => setTimeout(r, 3000))
    ]);

    // WebFonts のロードを待つ（対応ブラウザ）
    try { if (doc.fonts && doc.fonts.ready) await doc.fonts.ready; } catch (e) {}

    // 強制的にリフローさせる（レンダリング安定化）
    try { void doc.body.offsetHeight; } catch (e) {}

    // 少し余裕を持たせる
    await new Promise(r => setTimeout(r, 150));

  } catch (e) {
    console.warn('printInline: waiting resources failed', e);
  }

  // 印刷イベントの後処理（iframe 削除）
  const cleanup = () => {
    try { if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe); } catch (e) {}
  };

  // ブラウザ側で afterprint を捕まえて cleanup
  try {
    win.addEventListener('afterprint', cleanup);
  } catch (e) {}

  // フォールバック: print 後に削除
  const fallbackTimeout = setTimeout(() => { cleanup(); }, 10000);

  try {
    win.focus();
    win.print();
  } catch (e) {
    console.warn('printInline: print failed', e);
    cleanup();
  } finally {
    clearTimeout(fallbackTimeout);
  }
}

export async function printCurrentPage(title = document.title || "印刷") {
  let restoreBeforePrint = null;
  if (typeof window.__beforePrintPrepare === "function") {
    try {
      restoreBeforePrint = await window.__beforePrintPrepare();
    } catch (e) {
      console.warn("printCurrentPage: beforePrintPrepare failed", e);
    }
  }

  const selector = document.querySelector("#form-area")
    ? "#form-area"
    : document.querySelector("#page-area")
      ? "#page-area"
      : document.querySelector("#analysis-container")
        ? "#analysis-container"
        : document.querySelector("main")
          ? "main"
          : document.querySelector("#content")
            ? "#content"
            : "body";

  const isMapPage = !!document.querySelector(".leaflet-container");
  if (isMapPage) {
    const waitForMapTiles = async (timeout = 5000, interval = 200) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        const loadedTiles = document.querySelectorAll(".leaflet-tile-loaded").length;
        if (loadedTiles > 0) return true;
        await new Promise(resolve => setTimeout(resolve, interval));
      }
      return false;
    };

    try {
      if (window.map && typeof window.map.invalidateSize === "function") {
        window.map.invalidateSize();
      }
    } catch (e) {
      console.warn("printCurrentPage: map invalidateSize failed", e);
    }

    try {
      await waitForMapTiles();
      await new Promise(resolve => setTimeout(resolve, 300));
      window.print();
      return;
    } finally {
      if (typeof restoreBeforePrint === "function") {
        try {
          await restoreBeforePrint();
        } catch (e) {
          console.warn("printCurrentPage: restoreBeforePrint failed", e);
        }
      }
    }
  }

  try {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await printInline(selector, title);
  } finally {
    if (typeof restoreBeforePrint === "function") {
      try {
        await restoreBeforePrint();
      } catch (e) {
        console.warn("printCurrentPage: restoreBeforePrint failed", e);
      }
    }
  }
}


