// common/planting-detail.js
// 定植記録の詳細モーダルを共通化（定植一覧・播種一覧など複数ページから同じ内容を表示するため）
import { loadCSV, normalizeKeys } from "/common/csv.js?v=20260821-quote-fix";
import { OUTLOOK_STATUSES, calculateOutlookUnits, calculateContainerCapacity, outlookAllocation, escapeOutlookHtml, ensureOutlookStyles, loadPlantingOutlooks, savePlantingOutlook } from "/common/planting-outlook.js?v=20261210-3";
import { todayLocalYmd } from "/common/date-utils.js?v=1";

let plantingRowsCache = null;
let discardMapCache = null;
let seedRowsCache = null;
let loadingPromise = null;

async function ensureLoaded() {
  if (plantingRowsCache && discardMapCache) return;
  if (!loadingPromise) {
    loadingPromise = Promise.all([
      loadCSV("/logs/planting/all.csv").catch(() => []),
      loadCSV("/logs/discard-planting/all.csv").catch(() => []),
      loadCSV("/logs/seed/all.csv").catch(() => [])
    ]).then(([plantingRaw, discardRaw, seedRaw]) => {
      plantingRowsCache = normalizeKeys(plantingRaw || []);
      discardMapCache = buildDiscardQuantityMap(normalizeKeys(discardRaw || []));
      seedRowsCache = normalizeKeys(seedRaw || []);
    });
  }
  await loadingPromise;
}

function buildDiscardQuantityMap(discardRows) {
  const map = {};
  discardRows.forEach(row => {
    const ref = String(row?.plantingRef || "").trim();
    if (!ref) return;
    const qty = Number(row?.discardQuantity || row?.discard || 0);
    if (!Number.isFinite(qty) || qty === 0) return;
    map[ref] = (map[ref] || 0) + qty;
  });
  return map;
}

export async function getPlantingDetail(plantingRef) {
  await ensureLoaded();
  const row = plantingRowsCache.find(r => r.plantingRef === plantingRef);
  if (!row) {
    return { title: "データなし", html: "<p>該当データがありません。</p>" };
  }

  const discarded = Number(discardMapCache[plantingRef] || 0);
  const remaining = Math.max(0, Number(row.quantity || 0) - discarded);
  const seedRefs = String(row.seedRef || "").split(/[\/,]/).map(ref => ref.trim()).filter(Boolean);
  const seedDates = seedRefs
    .map(ref => seedRowsCache.find(seed => String(seed.seedRef || "").replace(/\s+/g, "") === ref.replace(/\s+/g, ""))?.seedDate)
    .filter(Boolean);
  const uniqueSeedDates = [...new Set(seedDates)];
  const escapeHtml = value => String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");

  return {
    title: `定植情報：${plantingRef}`,
    planting: row,
    html: `
      <p><b>圃場：</b>${escapeHtml(row.field)}</p>
      <p><b>品種：</b>${escapeHtml(row.variety)}</p>
      <p><b>定植日：</b>${escapeHtml(row.plantDate)}</p>
      <p><b>株数：</b>${escapeHtml(row.quantity)}</p>
      ${discarded ? `<p><b>破棄株数：</b>${discarded.toLocaleString()}（残 ${remaining.toLocaleString()} 株）</p>` : ""}
      <p><b>株間：</b>${escapeHtml(row.spacingRow)} cm</p>
      <p><b>畝間：</b>${escapeHtml(row.spacingBed)} cm</p>
      <p><b>トレイ種別：</b>${escapeHtml(row.trayType)}</p>
      <p><b>収穫予定(作付け計画)：</b>${escapeHtml(row.harvestPlanYM)}</p>
      <p><b>播種日：</b>${uniqueSeedDates.length ? uniqueSeedDates.map(escapeHtml).join("、") : "未登録"}</p>
      ${["family", "admin"].includes(window.currentRole) ? `<p><a href="/fields/lot-history.html?ref=${encodeURIComponent(plantingRef)}">播種から出荷までの履歴</a></p>` : ""}
      <p><b>作業者：</b>${escapeHtml(row.worker)}</p>
      <p><b>機械：</b>${escapeHtml(row.machine)}</p>
      <p><b>メモ：</b><br>${escapeHtml(row.notes)}</p>
    `
  };
}

function showOutlookCalculator({ planting, trigger, onApply }) {
  const storageKey = "planting-outlook-calculator-v1";
  let preferences = null, storageMessage = "";
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw !== null) {
      const saved = JSON.parse(raw);
      if (saved?.schemaVersion !== 1 || !saved.dimensions) throw new Error("保存形式が不正です。");
      calculateContainerCapacity(saved.dimensions);
      if (saved.measurement != null) {
        const measurement = saved.measurement, date = measurement.recordedDate;
        const capacity = calculateContainerCapacity(measurement.dimensions);
        if (!capacity.count || !Number.isSafeInteger(measurement.actualCount) || measurement.actualCount < 1
            || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || Number.isNaN(Date.parse(`${date}T00:00:00Z`))
            || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date || date > todayLocalYmd()) {
          throw new Error("実測記録の形式が不正です。");
        }
      }
      preferences = saved;
      storageMessage = "このブラウザーの前回条件を復元しました。今回のキャベツの平均サイズを確認してください。";
    }
  } catch (error) {
    console.warn("[outlook-calculator] preferences load failed", error);
    storageMessage = `ブラウザーの保存条件を読み込めません：${error.message}。手入力で計算できます。`;
  }
  const dimensionFields = [
    ["widthCm", "鉄コンの内幅(cm)"], ["depthCm", "鉄コンの内奥行(cm)"],
    ["heightCm", "鉄コンの使える内高さ(cm)"], ["diameterCm", "キャベツの平均直径(cm)"],
    ["cabbageHeightCm", "キャベツの平均高さ(cm)"],
  ];
  const dialog = document.createElement("dialog");
  dialog.className = "planting-outlook-calculator";
  dialog.setAttribute("aria-labelledby", "outlook-calculator-title");
  dialog.innerHTML = `
    <h3 id="outlook-calculator-title">作付け全体の見込み基数を計算</h3>
    <p>定植株数：${escapeOutlookHtml(planting.quantity ?? "未登録")} 株</p>
    <p class="planting-outlook-note">定植株数÷1基あたりの株数で、作付け全体の参考基数を計算します。出荷済み・破棄分は自動控除しません。計算後、実際に収穫できる残り基数を各月へ入力してください。</p>
    <label>計算に使う1基あたりの株数(玉)・手動補正可<input id="outlook-calc-per-unit" type="text" inputmode="numeric" pattern="[0-9]*" placeholder="例：120"></label>
    <details class="outlook-capacity-assist">
      <summary>鉄コン・キャベツの寸法から概算する</summary>
      <p class="planting-outlook-note">すべてcm単位・小数第1位まで。鉄コンは外寸でなく内寸、キャベツは外葉を含む出荷時のサイズです。直径が同じ玉を整列して積む仮定で、横の玉数×奥の玉数×段数を計算します。千鳥積み・大小・隙間で実際の玉数は変わります。重量制限や積み付けの安全性は判定しません。</p>
      <div class="outlook-capacity-grid">${dimensionFields.map(([key, label]) =>
        `<label>${label}<input id="outlook-dimension-${key}" type="text" inputmode="decimal"></label>`).join("")}</div>
      <p id="outlook-capacity-result" role="status" aria-live="polite"></p>
      <div class="planting-outlook-actions"><button id="outlook-capacity-use" class="secondary-btn" type="button" disabled>概算玉数を入力欄へ反映</button><button id="outlook-capacity-save" class="secondary-btn" type="button" disabled>計算条件をこのブラウザーに保存</button></div>
      <label>実際に1基へ入った玉数(玉)<input id="outlook-capacity-actual" type="text" inputmode="numeric" pattern="[0-9]*"></label>
      <p id="outlook-capacity-comparison" role="status" aria-live="polite"></p>
      <div class="planting-outlook-actions"><button id="outlook-actual-use" class="secondary-btn" type="button" disabled>実測玉数を入力欄へ反映</button><button id="outlook-actual-save" class="secondary-btn" type="button" disabled>実測を記録（前回を更新）</button></div>
      <p id="outlook-capacity-last" class="planting-outlook-note"></p>
      <p class="planting-outlook-note">保存先はこのブラウザーだけです。端末間の共有はせず、実測は計算条件・記録日とともに最新1件を保持します。条件保存・実測記録は、このモーダルのキャンセルとは別に実行されます。寸法を変えても入力済みの1基あたりの株数は変えません。必要なら改めて反映してください。</p>
      <p id="outlook-capacity-storage" role="status" aria-live="polite"></p>
    </details>
    <p id="outlook-calc-result" role="status" aria-live="polite">1基あたりの株数を入力してください。</p>
    <p class="planting-outlook-note">端数は切り捨てます。全体の参考基数だけを反映し、月別の入力値は変えません。「作況・見込みを保存」で確定します。</p>
    <div class="planting-outlook-actions"><button id="outlook-calc-apply" class="primary-btn" type="button" disabled>全体の見込み基数に反映</button><button id="outlook-calc-cancel" class="secondary-btn" type="button">キャンセル</button></div>`;
  const find = id => dialog.querySelector(`#${id}`);
  const storageStatus = find("outlook-capacity-storage");
  storageStatus.textContent = storageMessage;
  storageStatus.className = storageMessage && !preferences ? "planting-outlook-error" : "";
  for (const [key] of dimensionFields) {
    find(`outlook-dimension-${key}`).value = preferences ? String(preferences.dimensions[key]) : "";
  }
  const describeComparison = (actual, estimated) => {
    const difference = actual - estimated;
    return `概算${estimated.toLocaleString("ja-JP")}玉／実測${actual.toLocaleString("ja-JP")}玉（差${difference > 0 ? "+" : ""}${difference.toLocaleString("ja-JP")}玉・実測は概算の${(actual / estimated).toFixed(2)}倍）`;
  };
  const renderMeasurement = () => {
    const measurement = preferences?.measurement;
    if (!measurement) {
      find("outlook-capacity-last").textContent = "前回の実測記録：未登録";
      return;
    }
    const d = measurement.dimensions;
    find("outlook-capacity-last").textContent = `前回の実測記録（${measurement.recordedDate}）：鉄コン${d.widthCm}×${d.depthCm}×${d.heightCm}cm、キャベツ直径${d.diameterCm}×高さ${d.cabbageHeightCm}cm。${describeComparison(measurement.actualCount, calculateContainerCapacity(d).count)}。別のサイズへの自動補正はしません。`;
  };
  const updateAssistance = () => {
    let dimensions = null, capacity = null;
    const output = find("outlook-capacity-result");
    try {
      const values = dimensionFields.map(([key]) => {
        const raw = find(`outlook-dimension-${key}`).value.trim();
        if (!/^(?:\d+(?:\.\d)?|\.\d)$/.test(raw)) throw new Error("5つの寸法をcm単位・小数第1位までの正の数で入力してください。");
        return [key, Number(raw)];
      });
      dimensions = Object.fromEntries(values);
      capacity = calculateContainerCapacity(dimensions);
      output.textContent = `概算：${capacity.count.toLocaleString("ja-JP")}玉／基（横${capacity.across}玉×奥${capacity.deep}玉×${capacity.layers}段）${capacity.count ? "" : "。この向きでは1玉も入りません。寸法を確認してください。"}`;
      output.className = capacity.count ? "" : "planting-outlook-error";
    } catch (error) {
      const empty = dimensionFields.every(([key]) => !find(`outlook-dimension-${key}`).value.trim());
      output.textContent = empty ? "鉄コン3辺とキャベツの直径・高さを入力してください。" : error.message;
      output.className = empty ? "" : "planting-outlook-error";
    }
    find("outlook-capacity-use").disabled = !capacity?.count;
    find("outlook-capacity-save").disabled = !capacity;
    const rawActual = find("outlook-capacity-actual").value.trim();
    const actualCount = /^\d+$/.test(rawActual) && Number.isSafeInteger(Number(rawActual)) && Number(rawActual) > 0 ? Number(rawActual) : null;
    const comparison = find("outlook-capacity-comparison");
    comparison.textContent = rawActual && actualCount === null ? "実測玉数は1以上の整数で入力してください。"
      : actualCount === null ? "実測玉数を入力すると概算との差を確認できます。"
      : capacity?.count ? describeComparison(actualCount, capacity.count) : "有効な寸法を入力すると概算との差を確認できます。";
    comparison.className = rawActual && actualCount === null ? "planting-outlook-error" : "";
    find("outlook-actual-use").disabled = actualCount === null;
    find("outlook-actual-save").disabled = !capacity?.count || actualCount === null;
    return { dimensions, capacity, actualCount };
  };
  const persist = includeMeasurement => {
    const { dimensions, capacity, actualCount } = updateAssistance();
    if (!capacity || (includeMeasurement && (!capacity.count || actualCount === null))) return;
    const next = {
      schemaVersion: 1, dimensions,
      measurement: includeMeasurement ? { dimensions, actualCount, recordedDate: todayLocalYmd() } : preferences?.measurement ?? null,
    };
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      preferences = next;
      storageStatus.textContent = includeMeasurement ? "計算条件と実測をこのブラウザーに記録しました。" : "計算条件をこのブラウザーに保存しました。";
      storageStatus.className = "";
      renderMeasurement();
    } catch (error) {
      console.warn("[outlook-calculator] preferences save failed", error);
      storageStatus.textContent = `ブラウザーに保存できません：${error.message}。入力は残しています。`;
      storageStatus.className = "planting-outlook-error";
    }
  };
  const calculate = () => {
    const plants = String(planting.quantity ?? "").trim();
    const perUnit = find("outlook-calc-per-unit").value.trim();
    if (!/^\d+$/.test(plants)) throw new Error("定植株数を確認してください。");
    if (!/^\d+$/.test(perUnit)) throw new Error("1基あたりの株数は1以上の整数で入力してください。");
    return calculateOutlookUnits(Number(plants), Number(perUnit));
  };
  const update = () => {
    const result = find("outlook-calc-result"), apply = find("outlook-calc-apply");
    try {
      const estimate = calculate();
      result.textContent = `${estimate.units.toLocaleString("ja-JP")}基（端数 ${estimate.extraPlants.toLocaleString("ja-JP")}株）`;
      result.className = "";
      apply.disabled = false;
      return estimate;
    } catch (error) {
      result.textContent = error.message;
      result.className = "planting-outlook-error";
      apply.disabled = true;
      return null;
    }
  };
  dialog.oninput = () => { updateAssistance(); update(); };
  find("outlook-capacity-use").onclick = () => {
    const { capacity } = updateAssistance();
    if (!capacity?.count) return;
    find("outlook-calc-per-unit").value = String(capacity.count);
    update();
  };
  find("outlook-actual-use").onclick = () => {
    const { actualCount } = updateAssistance();
    if (actualCount === null) return;
    find("outlook-calc-per-unit").value = String(actualCount);
    update();
  };
  find("outlook-capacity-save").onclick = () => persist(false);
  find("outlook-actual-save").onclick = () => persist(true);
  find("outlook-calc-apply").onclick = () => {
    const estimate = update();
    if (!estimate) return;
    onApply(estimate.units);
    dialog.close();
  };
  find("outlook-calc-cancel").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (trigger.isConnected) trigger.focus();
  }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
  renderMeasurement();
  updateAssistance();
  find("outlook-calc-per-unit").focus();
}

// plantingRefOrList: 単一の plantingRef、または複数まとめて切り替え表示したい場合は配列を渡す
export async function showPlantingDetailModal(plantingRefOrList, { canDiscard = false, index = 0, onClose } = {}) {
  const refs = Array.isArray(plantingRefOrList) ? plantingRefOrList : [plantingRefOrList];
  const safeIndex = Math.min(Math.max(index, 0), Math.max(refs.length - 1, 0));
  const currentRef = refs[safeIndex];

  const data = await getPlantingDetail(currentRef);

  const navHtml = refs.length > 1
    ? `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:12px;">
        <button class="secondary-btn" id="planting-modal-prev" type="button" ${safeIndex === 0 ? "disabled" : ""}>← 前へ</button>
        <span>${safeIndex + 1} / ${refs.length}</span>
        <button class="secondary-btn" id="planting-modal-next" type="button" ${safeIndex === refs.length - 1 ? "disabled" : ""}>次へ →</button>
      </div>
    `
    : "";

  const discardActionHtml = canDiscard && currentRef
    ? `<div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:12px;"><button class="secondary-btn" id="planting-modal-discard-btn" type="button">破棄ページへ</button><a id="planting-modal-csv-link" class="secondary-btn" href="/admin/edit-csv/index.html?type=planting&file=all.csv&search=${encodeURIComponent(currentRef)}">CSVを編集</a></div>`
    : "";

  ensureOutlookStyles();
  const dialog = document.createElement("dialog");
  dialog.className = "planting-detail-dialog";
  dialog.setAttribute("aria-labelledby", "planting-detail-title");
  dialog.innerHTML = `<h2 id="planting-detail-title">${escapeOutlookHtml(data.title)}</h2>
    ${data.html}${navHtml}${discardActionHtml}
    <div class="planting-outlook-actions"><button id="planting-detail-close" class="secondary-btn" type="button">閉じる</button></div>`;
  dialog.querySelector("#planting-detail-close").onclick = () => dialog.close();
  dialog.addEventListener("close", () => { dialog.remove(); onClose?.(); }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();

  if (refs.length > 1) {
    document.getElementById("planting-modal-prev")?.addEventListener("click", () => {
      dialog.close();
      showPlantingDetailModal(refs, { canDiscard, index: safeIndex - 1, onClose });
    });
    document.getElementById("planting-modal-next")?.addEventListener("click", () => {
      dialog.close();
      showPlantingDetailModal(refs, { canDiscard, index: safeIndex + 1, onClose });
    });
  }

  if (canDiscard && currentRef) {
    const discardBtn = document.getElementById("planting-modal-discard-btn");
    if (discardBtn) {
      discardBtn.addEventListener("click", () => {
        location.href = `/planting/discard-planting.html?ref=${encodeURIComponent(currentRef)}&return=${encodeURIComponent(location.pathname + location.search)}`;
      });
    }
  }
}

export async function showPlantingOutlookModal(currentRef, { onSaved, onClose } = {}) {
  if (!["family", "admin"].includes(window.currentRole)) throw new Error("作況を編集する権限がありません。");
  const data = await getPlantingDetail(currentRef);
  if (!data.planting) throw new Error("該当する定植記録がありません。");
  ensureOutlookStyles();
  let editorDirty = false, saving = false;
  const mayClose = () => !saving && (!editorDirty || confirm("作況に未保存の変更があります。破棄して閉じますか？"));
  const dialog = document.createElement("dialog");
  dialog.className = "planting-detail-dialog planting-outlook-dialog";
  dialog.setAttribute("aria-labelledby", "planting-outlook-title");
  dialog.innerHTML = `<h2 id="planting-outlook-title">最新の作況・収穫見込み</h2>
    <p>${escapeOutlookHtml(data.planting.field)}・${escapeOutlookHtml(data.planting.variety)}（定植日：${escapeOutlookHtml(data.planting.plantDate)}）</p>
    <section id="planting-outlook-editor" class="planting-outlook-form" aria-label="最新の作況・収穫見込み"><p>作況を読み込み中…</p></section>
    <div class="planting-outlook-actions"><button id="planting-outlook-close" class="secondary-btn" type="button">閉じる</button></div>`;
  dialog.querySelector("#planting-outlook-close").onclick = () => { if (mayClose()) dialog.close(); };
  dialog.addEventListener("cancel", event => { if (!mayClose()) event.preventDefault(); });
  dialog.addEventListener("close", () => { dialog.remove(); onClose?.(); }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
  const editor = dialog.querySelector("#planting-outlook-editor");
  const loadEditor = async () => {
    editor.innerHTML = "<p>作況を読み込み中…</p>";
    editorDirty = false;
    try {
      const outlooks = await loadPlantingOutlooks();
      if (!editor.isConnected) return;
      const record = outlooks.lots[currentRef];
      let revision = record?.revision || 0;
      let estimatedTotalUnits = record?.estimatedTotalUnits ?? null;
      editor.innerHTML = `
        <p class="planting-outlook-note">当初の定植記録は変更しません。確認日までの出荷を除いた「残り基数」を月別に入力してください。確認日より後の出荷は自動で差し引きます。同日の出荷を済ませてから確認してください。</p>
        <p class="planting-outlook-note">作況は遅れ・病害の共有と、収穫見込みを見直す目印です。作況の選択だけでは基数を自動補正しません（収穫終了は残り0基）。確認日は実際に圃場・残り株数を確認した日です。</p>
        <fieldset id="outlook-fields">
          <label>作況 <select id="outlook-status">${Object.entries(OUTLOOK_STATUSES).map(([key, label]) =>
            `<option value="${key}"${(record?.status || "unconfirmed") === key ? " selected" : ""}>${label}</option>`).join("")}</select></label>
          <label>確認日 <input id="outlook-date" type="date" max="${todayLocalYmd()}" value="${escapeOutlookHtml(record?.checkedDate || todayLocalYmd())}"></label>
          <div class="planting-outlook-actions"><button id="outlook-calculate" class="secondary-btn" type="button" aria-haspopup="dialog">見込み基数を計算</button><output id="outlook-total" aria-live="polite"></output></div>
          <p class="planting-outlook-note">全体の参考基数から、上の行で入力した基数を順に差し引きます。表示の「残り」は未配分の参考基数です。空欄は未配分のため差し引きません。出荷済み・破棄分を除いた、実際の残り見込みを月別に入力してください。</p>
          <div id="outlook-months"></div>
          <p id="outlook-allocation-error" class="planting-outlook-error" role="status"></p>
          <button id="outlook-add-month" class="secondary-btn" type="button">＋ 翌月を追加</button>
          <p class="planting-outlook-note">基数の空欄は未確認、0は出荷見込みなしです。確認済みの作況では、登録していない月の残りを0基として扱います。月を移す場合は行の月を変更してください。収穫終了は行なし、または残り0基で保存します。</p>
          <label>作況メモ（1000文字まで）<textarea id="outlook-memo" maxlength="1000">${escapeOutlookHtml(record?.memo || "")}</textarea></label>
          <p class="planting-outlook-note">従来の公開作業計画と同じ保存先区分です。個人情報・契約金額など非公開情報は記入しないでください。</p>
        </fieldset>
        <p id="outlook-save-status" class="planting-outlook-error" role="status" aria-live="polite"></p>
        <div class="planting-outlook-actions"><button id="outlook-save" class="primary-btn" type="button">作況・見込みを保存</button><button id="outlook-reload" class="secondary-btn" type="button">作況を再読込</button></div>`;
      const find = id => editor.querySelector(`#${id}`);
      const monthRows = () => [...editor.querySelectorAll(".planting-outlook-month")];
      const updateAllocation = () => {
        find("outlook-total").textContent = `計算結果：${estimatedTotalUnits === null ? "未計算" : `${estimatedTotalUnits.toLocaleString("ja-JP")}基`}`;
        const rows = monthRows();
        find("outlook-add-month").textContent = rows.length ? "＋ 翌月を追加" : "＋ 収穫見込み月を追加";
        try {
          const allocation = outlookAllocation(estimatedTotalUnits, rows.map(row => {
            const raw = row.querySelector(".outlook-units").value.trim();
            if (raw && !/^\d+$/.test(raw)) throw new Error("月別の基数は0以上の整数、または空欄で入力してください。");
            return raw === "" ? null : Number(raw);
          }));
          rows.forEach((row, index) => {
            const value = allocation.rows[index], output = row.querySelector(".outlook-allocation");
            output.textContent = `${value.units === null ? "未入力" : `${value.units.toLocaleString("ja-JP")}基`}／${estimatedTotalUnits === null ? "全体未計算" : `全体${estimatedTotalUnits.toLocaleString("ja-JP")}基　残り${value.remaining.toLocaleString("ja-JP")}基`}`;
            output.className = `outlook-allocation${value.remaining < 0 ? " planting-outlook-error" : ""}`;
          });
          find("outlook-allocation-error").textContent = allocation.overrun ? "月別基数の合計が全体の見込み基数を超えています。入力を見直してください。" : "";
          find("outlook-save").disabled = saving || allocation.overrun;
        } catch (error) {
          rows.forEach(row => { row.querySelector(".outlook-allocation").textContent = "入力を確認してください。"; });
          find("outlook-allocation-error").textContent = error.message;
          find("outlook-save").disabled = true;
        }
      };
      find("outlook-calculate").onclick = () => showOutlookCalculator({
        planting: data.planting, trigger: find("outlook-calculate"),
        onApply: units => { estimatedTotalUnits = units; editorDirty = true; updateAllocation(); },
      });
      const addMonth = (row = {}) => {
        const element = document.createElement("div");
        element.className = "planting-outlook-month";
        let defaultMonth = data.planting.harvestPlanYM >= todayLocalYmd().slice(0, 7)
          ? data.planting.harvestPlanYM : todayLocalYmd().slice(0, 7);
        const lastMonth = monthRows().at(-1)?.querySelector(".outlook-month").value;
        if (!row.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(lastMonth || "")) {
          const next = new Date(`${lastMonth}-01T00:00:00Z`);
          next.setUTCMonth(next.getUTCMonth() + 1);
          defaultMonth = next.toISOString().slice(0, 7);
        }
        element.innerHTML = `<label>収穫見込み(月)<input class="outlook-month" type="month" value="${escapeOutlookHtml(row.month || defaultMonth)}"></label>
          <label>目安週<select class="outlook-week"><option value="">月全体・未指定</option>${[1, 2, 3, 4, 5].map(week =>
            `<option value="${week}"${row.week === week ? " selected" : ""}>第${week}週</option>`).join("")}</select></label>
          <label>残り見込み基数<input class="outlook-units" type="text" inputmode="numeric" pattern="[0-9]*" value="${row.remainingUnits ?? ""}"><output class="outlook-allocation" aria-live="polite"></output></label>
          <button type="button" class="secondary-btn outlook-remove">行を外す</button>`;
        element.querySelector(".outlook-remove").onclick = () => { element.remove(); editorDirty = true; updateAllocation(); };
        find("outlook-months").appendChild(element);
      };
      for (const month of record?.months || []) addMonth(month);
      find("outlook-add-month").onclick = () => { addMonth(); editorDirty = true; updateAllocation(); };
      editor.oninput = () => { editorDirty = true; updateAllocation(); };
      find("outlook-reload").onclick = () => { if (!saving && (!editorDirty || confirm("未保存の作況を破棄して再読込しますか？"))) loadEditor(); };
      find("outlook-save").onclick = async () => {
        if (saving) return;
        const message = find("outlook-save-status");
        let next;
        try {
          next = {
            status: find("outlook-status").value, checkedDate: find("outlook-date").value, memo: find("outlook-memo").value.trim(),
            ...(estimatedTotalUnits === null ? {} : { estimatedTotalUnits }),
            months: [...editor.querySelectorAll(".planting-outlook-month")].map(row => {
              const raw = row.querySelector(".outlook-units").value.trim();
              if (raw && !/^\d+$/.test(raw)) throw new Error("残り基数は0以上の整数、または空欄で入力してください。");
              return { month: row.querySelector(".outlook-month").value,
                week: row.querySelector(".outlook-week").value ? Number(row.querySelector(".outlook-week").value) : null,
                remainingUnits: raw === "" ? null : Number(raw) };
            }),
          };
          saving = true;
          find("outlook-fields").disabled = find("outlook-save").disabled = find("outlook-reload").disabled = true;
          message.textContent = "保存中…";
          const saved = await savePlantingOutlook(currentRef, next, revision);
          revision = saved.revision;
          editorDirty = false;
          message.textContent = "保存しました。";
          try { await onSaved?.(saved); } catch (error) {
            console.error("[outlook] refresh after save failed", error);
            message.textContent = `作況は保存済みですが、一覧の更新に失敗しました：${error.message}`;
          }
        } catch (error) {
          console.error("[outlook] save failed", error);
          message.textContent = `${error.message}\n入力は残しています。`;
        } finally {
          saving = false;
          find("outlook-fields").disabled = find("outlook-save").disabled = find("outlook-reload").disabled = false;
          updateAllocation();
        }
      };
      updateAllocation();
      editorDirty = false;
    } catch (error) {
      console.error("[outlook] load failed", error);
      if (!editor.isConnected) return;
      editor.innerHTML = `<p class="planting-outlook-error" role="alert">作況を取得できません：${escapeOutlookHtml(error.message)}。上書き防止のため保存できません。</p><button class="secondary-btn" type="button">再試行</button>`;
      editor.querySelector("button").onclick = loadEditor;
    }
  };
  await loadEditor();
}
