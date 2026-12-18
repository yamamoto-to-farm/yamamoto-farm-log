// ===============================
// import
// ===============================
import { readWeightSnapshot, replaceWeightSnapshot } from "../common/save/weight.js?v=20261218-1";
import { getMachineParam } from "../common/utils.js";
import { saveTimestampRows } from "/common/timestamp.js?v=1";
import { todayLocalYmd } from "../common/date-utils.js";
import { reconcileShipping } from "../common/shipping-reconciliation.js?v=20261218-1";
import { parseStrictCsv, loadStrictCsv } from "../common/strict-csv.js?v=20261218-1";

// ★ サマリー自動更新
import { enqueueSummaryUpdate } from "../common/summary.js";

// ★ 保存モーダル
import {
  showSaveModal,
  updateSaveModal,
  completeSaveModal,
  confirmSaveBeforeSubmit
} from "../common/save-modal.js";

const DEBUG = localStorage.getItem("debugShipping") === "1";
const log = (...args) => { if (DEBUG) console.log("[shipping]", ...args); };

// ===============================
// チェック順管理
// ===============================
let checkedOrder = [];
let unshippedByKey = new Map();


// ===============================
// 初期化
// ===============================
export function initShippingPage() {
  const today = todayLocalYmd();
  document.getElementById("shippingDate").value = today;

  document.getElementById("weights").addEventListener("input", refreshShippingSummary);
  loadUnshipped().catch(error => {
    console.error("[shipping] 未計量一覧の取得に失敗しました:", error);
    unshippedByKey.clear();
    checkedOrder = [];
    document.getElementById("unshippedArea").textContent = `記録を読み込めませんでした。再読み込みしてください。${error.message}`;
    refreshShippingSummary();
  });
}


// ===============================
// ★ CSV 読み込み（壊れたヘッダー修正版）
// ===============================
async function loadCSV(url) {
  log("loadCSV", url);

  const required = url.includes("/harvest/")
    ? ["shippingDate", "plantingRef", "field", "amount"]
    : ["shippingDate", "plantingRef", "field", "bins", "totalWeight"];
  let parsed, revision;
  if (url === "/logs/weight/all.csv") {
    const snapshot = await readWeightSnapshot();
    parsed = parseStrictCsv(snapshot.content, required);
    revision = snapshot.revision;
  } else {
    parsed = await loadStrictCsv(url, required);
  }
  const { rows, columns } = parsed;
  const isHarvest = url.includes("/harvest/");
  if (rows.some(row => {
    const quantity = isHarvest ? row.amount : row.bins;
    const value = Number(quantity);
    const weight = Number(row.totalWeight);
    return !isValidDate(row.shippingDate) || !String(row.plantingRef ?? "").trim() || !String(row.field ?? "").trim() ||
      !String(quantity ?? "").trim() || !Number.isFinite(value) || (isHarvest ? value < 0 : value <= 0) ||
      (!isHarvest && (!String(row.totalWeight ?? "").trim() || !Number.isFinite(weight) || weight < 0));
  })) {
    throw new Error("記録ファイルに日付・圃場・定植ID・基数・重量の不備があります。");
  }
  return { rows, columns, revision };
}

function isValidDate(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}


// ===============================
// 未計量の収穫
// ===============================
async function loadUnshipped() {
  const [harvestFile, weightFile] = await Promise.all([
    loadCSV("/logs/harvest/all.csv"),
    loadCSV("/logs/weight/all.csv")
  ]);
  const reconciliation = reconcileShipping(harvestFile.rows, weightFile.rows);
  renderUnresolved(reconciliation, weightFile);
  const unshipped = [...reconciliation.groups.values()]
    .filter(group => !reconciliation.blockedRefs.has(group.plantingRef) && group.harvested - group.assigned > 0.000001)
    .map(group => ({ ...group, remainBins: group.harvested - group.assigned }));

  const area = document.getElementById("unshippedArea");
  area.innerHTML = "";
  unshippedByKey = new Map(unshipped.map(item => [item.key, item]));
  checkedOrder = checkedOrder.filter(key => unshippedByKey.has(key));

  unshipped.forEach(u => {
    const div = document.createElement("div");
    div.className = "card";
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "refCheck";
    cb.value = u.key;
    cb.checked = checkedOrder.includes(u.key);
    cb.addEventListener("change", () => onCheckChange(u.key, cb.checked));
    label.append(cb, document.createTextNode(` ${u.shippingDate} / ${u.field} / ${u.plantingRef}（未計量 ${u.remainBins} 基）`));
    const orderLabel = document.createElement("span");
    orderLabel.className = "order-label";
    orderLabel.dataset.key = u.key;
    orderLabel.textContent = "順番：－";
    div.append(label, orderLabel);
    area.appendChild(div);
  });
  refreshShippingSummary();
  updateOrderLabels();
}

function renderUnresolved(reconciliation, weightFile) {
  const area = document.getElementById("unresolvedArea");
  area.replaceChildren();
  if (!reconciliation.unresolved.length) {
    area.textContent = "対応付けが必要な出荷記録はありません。";
    return;
  }
  const heading = document.createElement("strong");
  heading.textContent = `要確認：${reconciliation.unresolved.length}件`;
  area.appendChild(heading);
  const description = document.createElement("p");
  description.textContent = "元の収穫日が不明なロットは、誤った二重計量を防ぐため選択できません。記録を確認し、出荷基数を収穫予定日ごとに入力してください。";
  area.appendChild(description);
  for (const problem of reconciliation.unresolved) {
    const section = document.createElement("details");
    const label = document.createElement("summary");
    label.textContent = `出荷 ${problem.row.shippingDate} / ${problem.row.field} / ${problem.row.plantingRef} / ${problem.row.bins}基 / ${problem.row.totalWeight}kg：${problem.reason}`;
    section.appendChild(label);
    const groups = [...reconciliation.groups.values()].filter(group => group.plantingRef === problem.row.plantingRef);
    if (!groups.length) {
      const missing = document.createElement("p");
      missing.textContent = "この定植IDに対応する収穫記録がありません。収穫・出荷記録の定植IDを確認してください。";
      section.appendChild(missing);
    }
    const inputs = groups.map(group => {
      const wrapper = document.createElement("label");
      wrapper.textContent = `収穫予定 ${group.shippingDate}（収穫 ${formatShippingNumber(group.harvested)}基、確定済み ${formatShippingNumber(group.assigned)}基） `;
      const input = document.createElement("input");
      input.type = "number";
      input.min = "0";
      input.step = "any";
      input.placeholder = "対応基数";
      wrapper.appendChild(input);
      section.appendChild(wrapper);
      return { group, input };
    });
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary-btn";
    button.textContent = "対応付けを保存";
    button.disabled = !inputs.length;
    button.addEventListener("click", async () => {
      const allocations = inputs
        .filter(item => item.input.value.trim() !== "" && Number(item.input.value) !== 0)
        .map(item => ({ shippingDate: item.group.shippingDate, bins: Number(item.input.value) }));
      button.disabled = true;
      try {
        const latestHarvest = await loadCSV("/logs/harvest/all.csv");
        const before = [...reconciliation.groups.values()].filter(group => group.plantingRef === problem.row.plantingRef)
          .map(group => [group.key, group.harvested]).sort();
        const after = [...reconcileShipping(latestHarvest.rows, weightFile.rows).groups.values()]
          .filter(group => group.plantingRef === problem.row.plantingRef)
          .map(group => [group.key, group.harvested]).sort();
        if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("収穫記録が変更されました。入力を控えて再読み込みしてください。");
        const rows = weightFile.rows.map(row => ({ ...row }));
        rows[problem.index].harvestAllocations = JSON.stringify(allocations);
        const checked = reconcileShipping(latestHarvest.rows, rows);
        if (checked.unresolved.some(item => item.index === problem.index)) {
          throw new Error("対応先と基数を確認してください。出荷基数と合計が一致し、収穫基数を超えない必要があります。");
        }
        const columns = [...new Set([...weightFile.columns, "harvestAllocations"])];
        await replaceWeightSnapshot(Papa.unparse(rows, { columns }), weightFile.revision);
        status.textContent = "対応付けを保存しました。一覧を更新します。";
        try {
          await loadUnshipped();
        } catch (error) {
          console.error("[shipping] 対応付け保存後の再読込に失敗しました:", error);
          status.textContent = "保存しましたが一覧を更新できません。再読み込みしてください。";
          unshippedByKey.clear();
          checkedOrder = [];
          document.getElementById("unshippedArea").textContent = "一覧を更新できません。再読み込みしてください。";
          refreshShippingSummary();
        }
      } catch (error) {
        console.error("[shipping] 対応付けを保存できません:", error);
        status.textContent = `保存できませんでした: ${error.message}`;
        button.disabled = false;
      }
    });
    section.append(button, status);
    area.appendChild(section);
  }
}

// ===============================
// チェック順更新
// ===============================
function onCheckChange(key, checked) {
  if (checked) {
    if (!checkedOrder.includes(key)) checkedOrder.push(key);
  } else {
    checkedOrder = checkedOrder.filter(k => k !== key);
  }
  updateOrderLabels();
  refreshShippingSummary();
}

function updateOrderLabels() {
  document.querySelectorAll(".order-label").forEach(label => {
    const index = checkedOrder.indexOf(label.dataset.key);
    label.textContent = index < 0 ? "順番：－" : `順番：${index + 1}`;
  });
}


// ===============================
// 重量パース
// ===============================
function parseWeights(raw) {
  const entries = raw
    .split(/[\s,]+/)
    .map(v => v.trim())
    .filter(Boolean);
  const values = [];
  const invalid = [];

  entries.forEach(entry => {
    const value = Number(entry);
    if (!Number.isFinite(value) || value <= 0) {
      invalid.push(entry);
    } else {
      values.push(value);
    }
  });

  return { values, invalid };
}

function formatShippingNumber(value) {
  return Number(value.toFixed(2)).toLocaleString("ja-JP", { maximumFractionDigits: 2 });
}

function getSelectedTargets() {
  return checkedOrder
    .map(key => unshippedByKey.get(key))
    .filter(Boolean)
    .map(item => ({
      ...item,
      originalRemain: item.remainBins,
      remainBins: item.remainBins,
      assignedBins: 0,
      totalWeight: 0
    }));
}

function getShippingInputSummary() {
  const targets = getSelectedTargets();
  const parsedWeights = parseWeights(document.getElementById("weights").value);
  const selectedBins = targets.reduce((sum, target) => sum + target.originalRemain, 0);
  const requiredWeights = Math.ceil(selectedBins / 2);
  const totalWeight = parsedWeights.values.reduce((sum, weight) => sum + weight, 0);

  allocateWeights(targets, parsedWeights.values);

  return {
    targets,
    weights: parsedWeights.values,
    invalidWeights: parsedWeights.invalid,
    selectedBins,
    requiredWeights,
    totalWeight,
    allocatedBins: targets.reduce((sum, target) => sum + target.assignedBins, 0),
    allocatedWeight: targets.reduce((sum, target) => sum + target.totalWeight, 0),
    unallocatedBins: targets.reduce((sum, target) => sum + target.remainBins, 0)
  };
}

function refreshShippingSummary() {
  const summary = document.getElementById("shippingSummary");
  const preview = document.getElementById("allocationPreview");
  const saveButton = document.getElementById("saveShippingButton");
  if (!summary || !preview || !saveButton) return;

  const input = getShippingInputSummary();
  const tooManyWeights = input.weights.length > input.requiredWeights;
  const canSave = input.targets.length > 0 &&
    input.weights.length > 0 &&
    input.invalidWeights.length === 0 &&
    !tooManyWeights;

  saveButton.disabled = !canSave;

  if (input.targets.length === 0) {
    summary.textContent = "対象を選択すると、基数と重量の割当内容を表示します。";
  } else {
    const message = [
      `選択：${input.targets.length}件 / ${formatShippingNumber(input.selectedBins)}基`,
      `重量：${input.weights.length}件 / ${formatShippingNumber(input.totalWeight)}kg`,
      `必要な重量入力数：${input.requiredWeights}件（1件あたり最大2基分）`,
      `今回の計量：${formatShippingNumber(input.allocatedBins)}基 / ${formatShippingNumber(input.allocatedWeight)}kg`
    ];

    if (input.invalidWeights.length) {
      message.push(`入力エラー：${input.invalidWeights.join("、")} は0より大きい数値で入力してください。`);
    } else if (tooManyWeights) {
      message.push(`重量入力が${input.weights.length - input.requiredWeights}件多いため、入力を見直してください。`);
    } else if (input.unallocatedBins > 0) {
      message.push(`未計量：${formatShippingNumber(input.unallocatedBins)}基（今回は出荷記録に含まれません）`);
    }
    summary.textContent = message.join("\n");
  }

  preview.replaceChildren();
  if (input.targets.length) {
    const heading = document.createElement("strong");
    heading.textContent = "重量の割当先（選択順）";
    preview.appendChild(heading);

    const list = document.createElement("ul");
    input.targets.forEach(target => {
      const item = document.createElement("li");
      item.textContent = `${target.field} / ${target.plantingRef}：${formatShippingNumber(target.assignedBins)}基・${formatShippingNumber(target.totalWeight)}kg`;
      list.appendChild(item);
    });
    preview.appendChild(list);
  }
}


// ===============================
// 重量割当
// ===============================
function allocateWeights(targets, weights) {
  for (let W of weights) {
    let remainBinsInW = 2.0;

    for (let t of targets) {
      if (remainBinsInW <= 0) break;
      if (t.remainBins <= 0) continue;

      const binsForThis = Math.min(t.remainBins, remainBinsInW);
      const weightForThis = W * (binsForThis / 2.0);

      t.totalWeight += weightForThis;
      t.assignedBins += binsForThis;
      t.remainBins -= binsForThis;

      remainBinsInW -= binsForThis;
    }
  }
}


// ===============================
// ★ 保存処理（replace 方式 + human 正規化）
// ===============================
async function saveShipping() {
  const shippingDate = document.getElementById("shippingDate").value;
  const notes = document.getElementById("notes").value;
  const machine = getMachineParam();

  // ★ human を完全正規化（クォート除去）
  const rawHuman = window.currentHuman || "";
  const cleanHuman = rawHuman.replace(/"/g, "").trim();

  if (!isValidDate(shippingDate)) {
    alert("出荷日を入力してください");
    return;
  }

  if (checkedOrder.length === 0) {
    alert("対象を選択してください");
    return;
  }

  const input = getShippingInputSummary();
  if (input.invalidWeights.length > 0) {
    alert(`重量に無効な入力があります: ${input.invalidWeights.join("、")}（0より大きい数値を入力してください）`);
    return;
  }
  const weightList = input.weights;
  if (weightList.length === 0) {
    alert("重量を入力してください");
    return;
  }
  if (weightList.length > input.requiredWeights) {
    alert(`重量入力が多すぎます。選択した基数に必要な重量入力数は${input.requiredWeights}件です。`);
    return;
  }
  const totalWeight = weightList.reduce((sum, weight) => sum + weight, 0);

  const confirmed = await confirmSaveBeforeSubmit({
    lines: [
      `出荷日: ${shippingDate}`,
      `対象件数: ${input.targets.length}件`,
      `選択基数: ${formatShippingNumber(input.selectedBins)}基`,
      `重量入力数: ${weightList.length}件`,
      `重量合計: ${formatShippingNumber(totalWeight)}kg`,
      `今回の計量: ${formatShippingNumber(input.allocatedBins)}基 / ${formatShippingNumber(input.allocatedWeight)}kg`,
      ...input.targets.map(t =>
        `割当 ${t.field} / ${t.plantingRef}: ${formatShippingNumber(t.assignedBins)}基 / ${formatShippingNumber(t.totalWeight)}kg`
      ),
      ...(input.unallocatedBins > 0
        ? [`未計量: ${formatShippingNumber(input.unallocatedBins)}基（今回は出荷記録に含まれません）`]
        : []),
      `機械: ${machine || "未設定"}`,
      `備考: ${String(notes || "").trim() || "なし"}`
    ]
  });
  if (!confirmed) return;

  // ★ 保存モーダル（保存中…）
  showSaveModal("保存中です…");

  let harvest, weight, weightColumns, weightRevision;
  try {
    const [harvestFile, weightFile] = await Promise.all([
      loadCSV("/logs/harvest/all.csv"),
      loadCSV("/logs/weight/all.csv")
    ]);
    harvest = harvestFile.rows;
    weight = weightFile.rows;
    weightColumns = weightFile.columns;
    weightRevision = weightFile.revision;
  } catch (error) {
    console.error("[shipping] 保存前の記録取得に失敗しました:", error);
    completeSaveModal(`記録を確認できないため保存を中止しました。再読み込みしてください。${error.message}`);
    return;
  }

  const reconciliation = reconcileShipping(harvest, weight);

  const targets = input.targets.map(({ key }) => {
    const group = reconciliation.groups.get(key);
    const remain = group && !reconciliation.blockedRefs.has(group.plantingRef)
      ? group.harvested - group.assigned : NaN;

    return {
      key,
      plantingRef: group?.plantingRef,
      shippingDate: group?.shippingDate,
      field: group?.field,
      originalRemain: remain,
      remainBins: remain,
      assignedBins: 0,
      totalWeight: 0
    };
  });

  if (targets.some(t => !unshippedByKey.has(t.key) || !Number.isFinite(t.remainBins) || t.remainBins <= 0 ||
      Math.abs(t.remainBins - unshippedByKey.get(t.key).remainBins) > 0.000001)) {
    completeSaveModal("選択後に収穫または出荷記録が変更されました。再読み込みして対象を選び直してください。");
    return;
  }
  allocateWeights(targets, weightList);

  // ===============================
  // ★ weight/all.csv を replace 保存
  // ===============================
  const newRows = [];
  targets.forEach(t => {
    if (t.assignedBins <= 0) return;

    const shippedBins = t.originalRemain - t.remainBins;

    newRows.push({
      shippingDate,
      field: t.field,
      bins: shippedBins,
      totalWeight: t.totalWeight,
      notes: notes.replace(/[\r\n,]/g, " "),
      plantingRef: t.plantingRef,
      harvestAllocations: JSON.stringify([{ shippingDate: t.shippingDate, bins: shippedBins }]),
      machine,
      human: cleanHuman
    });
  });

  const rows = [...weight, ...newRows];
  const csvText = Papa.unparse(rows, {
    columns: [...new Set([
      ...weightColumns,
      "shippingDate",
      "field",
      "bins",
      "totalWeight",
      "notes",
      "plantingRef",
      "machine",
      "human",
      "harvestAllocations"
    ])]
  });

  try {
    await replaceWeightSnapshot(csvText, weightRevision);
  } catch (e) {
    console.error("[shipping] save failed:", e);
    completeSaveModal(`出荷記録の保存に失敗しました: ${e.message}`);
    return;
  }

  await saveTimestampRows(newRows.map(r => ({
    date: r.shippingDate,
    folder: "weight",
    workType: "出荷",
    field: r.field,
    workers: r.human,
    machine: r.machine,
    time: getCurrentTimeText()
  }))).catch(e => {
    console.warn("[shipping] timestamp update failed:", e);
  });

  // ★ サマリー更新
  targets
    .filter(t => t.assignedBins > 0)
    .forEach(t => enqueueSummaryUpdate(t.plantingRef));

  // ★ モーダルを「サマリー更新中…」に
  updateSaveModal("サマリー更新中…");
}

function getCurrentTimeText() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

window.saveShipping = saveShipping;
