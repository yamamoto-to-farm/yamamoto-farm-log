import { verifyLocalAuth } from "/common/ui.js?v=1";
import { showSaveResult } from "/common/save-modal.js?v=20261105-result-1";
import { renderHeader } from "/common/header.js?v=1";
import { formatLocalYmd, parseDateInputLocal } from "/common/date-utils.js?v=1";
import { loadPlanWorkers, openPlanTaskModal, resolveShiftWorker as resolveWorker } from "/common/work-plan-form.js?v=20261106-diary-time-1";
import { openWorkerSelectModal } from "/common/filter/filter-worker.js?v=20261104-work-1";
import { fetchWorkPlanRecord, writeWorkPlan } from "/diary/planned-work.js?v=20261201-task-memo-1";
import { availableWorkTimes, participationForWork, individualWorkParticipation, freeParticipationForWork, mergeTimeRanges, validTimeRange } from "/common/work-plan-time.js?v=20261219-free-times-1";
import { hasSession, login, ensureToken } from "/photos/auth.js?v=20261029-2";
import { config } from "/photos/config.js";
import { openFieldModal } from "/common/filter/filter-field.js?v=1";
import { getFilterData, setFilterData } from "/common/filter/filter-core.js?v=1";
import { applyAdjustments, defaultScenarioIndex, fitRemaining, toInputTime } from "/admin/shift/shift-logic.js?v=20261101-6";

const el = id => document.getElementById(id);
const escape = value => String(value ?? "").replace(/[&<>"']/g,
  char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const newBlock = () => ({ task: "", start: "", end: "", fields: [], field: "", shed: false, memo: "" });

export function createUnifiedPlan(family, parts, blocks, memo, reporter = "", off = false, reason = "", source = "direct", attendance = null, familyRecipients = []) {
  const all = [...family, ...parts];
  if (!all.length || all.some(name => !name.trim()) || new Set(all).size !== all.length || all.length > 20) {
    throw new Error("作業者を重複なく1〜20人選択してください。");
  }
  const kind = family.length || !parts.length ? "1" : parts.length > 1 ? "2" : "3";
  if (!off && kind === "2" && !parts.includes(reporter)) throw new Error("連絡係をパートから選択してください。");
  if ((!off && !blocks.length) || blocks.length > 30) throw new Error("作業内容を1〜30件指定してください。");
  const timed = parts.length && attendance && blocks.every(block => block.participation
    && Object.keys(block.participation).every(name => all.includes(name)) && parts.every(name => block.participation[name]?.length));
  if (parts.length && attendance && !off && !timed) throw new Error("各パートの作業参加時間を確認してください。");
  const validated = blocks.map(block => {
    if (!block.task.trim()) throw new Error("作業内容を入力してください。");
    if (block.memo !== undefined && (typeof block.memo !== "string" || block.memo.length > 2000)) {
      throw new Error("作業メモは2000文字以内で入力してください。");
    }
    if ((block.start || block.end) && (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(block.start)
      || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(block.end) || block.start >= block.end)) {
      throw new Error("時刻は開始・終了を両方入力し、終了を開始より後にしてください。");
    }
    return {
      task: block.task.trim(), start: block.start, end: block.end,
      fields: [...block.fields], field: "", shed: Boolean(block.shed),
      ...(block.memo?.trim() ? { memo: block.memo.trim() } : {}),
      ...(timed ? { participation: Object.fromEntries(parts.map(name => [name, structuredClone(block.participation[name])])) } : {}),
      ...(parts.length && family.length ? { companions: (block.companions || family).filter(name => family.includes(name)) } : {}),
    };
  });
  if (new Set(familyRecipients).size !== familyRecipients.length || familyRecipients.some(name => !family.includes(name))) {
    throw new Error("家族の連絡先は選択した家族から指定してください。");
  }
  const duty = timed ? Object.fromEntries(parts.map(name => [name, attendance[name]])) : {};
  if (familyRecipients.length && (!off || timed)) {
    if (parts.length && !timed) throw new Error("パートの勤務時間を確認してください。");
    for (const name of familyRecipients) {
      if (validated.some(block => !validTimeRange(block) || (parts.length && !block.companions.includes(name)))) {
        throw new Error("連絡する家族は全作業に参加し、全作業の開始・終了時刻を指定してください。");
      }
      duty[name] = mergeTimeRanges(validated.map(({ start, end }) => ({ start, end })));
    }
    for (const block of validated) {
      block.participation = { ...block.participation, ...Object.fromEntries(
        familyRecipients.map(name => [name, [{ start: block.start, end: block.end }]])) };
    }
  }
  return {
    source, names: parts.length ? [...parts] : [...family], recipients: [...parts, ...familyRecipients],
    kind, reporter: kind === "2" ? reporter : "", off, off_reason: reason.trim(),
    blocks: validated, memo: memo.trim(), manual_text: false, message: "",
    ...(Object.keys(duty).length ? { attendance: duty } : {}),
  };
}

let record;
let loadedDate = "";
let editingId = null;
let source = "direct";
let blocks = [newBlock()];
let workerMaster = [];
let selectedFamily = [];
let selectedParts = [];
let selectedFamilyRecipients = [];
let shiftEligible = null;
let shiftReady = false;
let cleanSnapshot = "";
let sequence = 0;
let shiftSequence = 0;
let busy = false;
let shiftGroups = [];
let inputScope = "family";
let noonBreak = null;
let savedAttendance = {};
let legacyEditing = false;
const attendanceForSelection = () => Object.fromEntries(selectedParts.map(name => {
  const ranges = shiftReady ? shiftGroups.filter(group => group.names.includes(name)).map(({ start, end }) => ({ start, end }))
    : savedAttendance[name] || [];
  return [name, mergeTimeRanges(ranges)];
}));
function blockAvailability(index) {
  return availableWorkTimes(selectedParts, attendanceForSelection(), record.data.plans, editingId,
    blocks.filter((_, other) => other !== index), noonBreak);
}
function blockFamily(block) {
  return (block.companions || selectedFamily).filter(name => selectedFamily.includes(name));
}
function initializeWorkTime(reset = false) {
  if (!selectedParts.length || !shiftReady || !record) return;
  if (!legacyEditing) {
    const block = blocks[0];
    if (!validTimeRange(block)) return;
    const free = freeParticipationForWork(block, selectedParts, blockAvailability(0));
    block.windows ||= {};
    for (const [name, ranges] of Object.entries(free)) {
      if (reset || !Object.hasOwn(block.windows, name)) block.windows[name] = structuredClone(ranges);
    }
    return;
  }
  for (let index = 0; index < blocks.length; index++) {
    if (blocks[index].start || blocks[index].end) continue;
    const availability = blockAvailability(index);
    if (availability.candidates.length === 1) Object.assign(blocks[index], availability.candidates[0]);
  }
}
const snapshot = () => JSON.stringify([selectedFamily, selectedParts, selectedFamilyRecipients, blocks, editingId,
  el("plan-memo").value, el("plan-reporter").value, el("plan-off").checked, el("plan-off-reason").value, el("plan-kind").value]);
const canDiscard = () => snapshot() === cleanSnapshot || confirm("入力中の予定を破棄しますか？");
const activeParts = () => workerMaster.filter(worker =>
  worker.role === "worker" && worker.active !== false && worker.employmentStatus !== "retired" && worker.availableForWork !== false
);
const selectableParts = () => activeParts().filter(worker => shiftEligible === null || shiftEligible.has(worker.display));
const shiftDescription = () => `${shiftEligible.size}人の出勤予定：${shiftGroups.map(group =>
  `${group.names.join("・")} ${group.start}〜${group.end}`).join("／") || "なし"}`;
const inferKind = () => selectedFamily.length ? selectedParts.length ? "mixed" : "family"
  : selectedParts.length > 1 ? "parts" : "single";
export function workerAssignments(name, plans) {
  return Object.entries(plans).flatMap(([id, plan]) => plan.off ? [] : plan.blocks
    .filter(block => plan.names.includes(name) || (block.companions || []).includes(name))
    .flatMap(block => block.participation?.[name]
      ? block.participation[name].map(range => ({ id, task: block.task, ...range }))
      : [{ id, task: block.task, start: block.start, end: block.end }]));
}
function renderUnplannedParts() {
  const missing = record && shiftEligible !== null ? selectableParts()
    .filter(worker => !workerAssignments(worker.display, record.data.plans).length).map(worker => worker.display) : [];
  el("unplanned-parts").textContent = !shiftReady ? "シフト読込後、出勤パートの作業予定の登録有無を確認します。"
    : !shiftEligible.size ? "この日の出勤パートはありません。"
    : missing.length ? `${missing.join("・")}は作業予定がありません（中止を除く）。`
      : "出勤パートの作業予定は登録済みです（時間の充足は判定しません）。";
}
function renderScope() {
  el("plan-scope").value = inputScope;
  const mode = legacyEditing ? el("plan-kind").value
    : selectedFamily.length || selectedParts.length ? inferKind() : "";
  const options = (inputScope === "family" ? [["family", "①家族のみ"], ["mixed", "②家族＋パート"]]
    : [["mixed", "②家族＋パート"], ["parts", "③パート複数"], ["single", "④パート１人"]])
    .filter(([value]) => value !== "parts" || !shiftReady || shiftEligible.size >= 2);
  el("plan-kind").innerHTML = '<option value="">作業形態を選択</option>' + options.map(([value, label]) =>
    `<option value="${value}">${label}</option>`).join("");
  el("plan-kind").value = options.some(([value]) => value === mode) ? mode
    : mode === "parts" && inputScope === "parts" && shiftReady && shiftEligible.size === 1
      && !selectedFamily.length && selectedParts.length <= 1 ? "single" : inputScope === "family" ? "family" : "";
}
export function resolveShiftWorker(person, staff, workers) {
  return resolveWorker(person, staff, workers);
}
function validateParticipants() {
  if (!legacyEditing && !selectedFamily.length && !selectedParts.length) throw new Error("作業者を選択してください。");
  const mode = legacyEditing ? el("plan-kind").value : inferKind();
  if (!mode) throw new Error("作業形態を選択してください。");
  if ((mode === "family" && (!selectedFamily.length || selectedParts.length))
    || (mode === "mixed" && (!selectedFamily.length || !selectedParts.length))
    || (mode === "parts" && (selectedFamily.length || selectedParts.length < 2))
    || (mode === "single" && (selectedFamily.length || selectedParts.length !== 1))) {
    throw new Error("作業形態に合う作業者を選択してください。");
  }
  if (shiftEligible !== null && selectedParts.some(name => !shiftEligible.has(name))) {
    throw new Error("この日のシフトにいないパート従業員が含まれています。作業者を選び直してください。");
  }
}
function notice(message, error = false) {
  el("status").textContent = message;
  el("status").classList.toggle("error", error);
  el("form-status").textContent = error ? message : "";
  el("plan-login").hidden = hasSession();
}
function renderWorkers() {
  if (!legacyEditing) {
    inputScope = selectedParts.length ? "parts" : "family";
  }
  renderScope();
  if (!legacyEditing) el("plan-kind").value = selectedFamily.length || selectedParts.length ? inferKind() : "";
  const mode = legacyEditing ? el("plan-kind").value
    : selectedFamily.length || selectedParts.length ? inferKind() : "";
  el("plan-workers").textContent = [...selectedFamily, ...selectedParts].join(" / ") || "未選択";
  const familyContacts = workerMaster.filter(worker =>
    ["admin", "family"].includes(worker.role) && worker.active !== false && worker.availableForWork !== false && selectedFamily.includes(worker.display)
  );
  selectedFamilyRecipients = selectedFamilyRecipients.filter(name => familyContacts.some(worker => worker.display === name));
  el("family-recipients").innerHTML = familyContacts.map(worker =>
    `<label><input type="checkbox" data-family-recipient="${escape(worker.display)}"${selectedFamilyRecipients.includes(worker.display) ? " checked" : ""}> ${escape(worker.display)}</label>`).join("");
  el("family-recipients-group").hidden = !familyContacts.length;
  el("participant-kind").textContent = !legacyEditing
    ? selectedFamily.length || selectedParts.length
      ? `作業形態：${{ family: "家族のみ", mixed: "家族＋パート", parts: "パート複数", single: "パート１人" }[mode]}`
      : "作業者を選択してください。"
    : {
    family: "家族従業員を選択してください。",
    mixed: "家族従業員とパート従業員を選択してください（LINE報告なし）。",
    parts: "パート従業員を2人以上選択し、連絡係を指定してください。",
    single: "パート従業員を1人選択してください（本人が報告）。",
  }[mode] || "作業形態を選択してください。";
  if (mode === "parts" && selectedParts.length === 1) el("participant-kind").textContent = "③パート複数ですが、1人しか選択されていません。2人以上選択してください。";
  el("participant-kind").classList.toggle("warning", mode === "parts" && selectedParts.length === 1);
  el("reporter-group").hidden = mode !== "parts";
  const reporter = el("plan-reporter").value;
  el("plan-reporter").innerHTML = '<option value="">連絡係を選択</option>' + selectedParts.map(name =>
    `<option value="${escape(name)}">${escape(name)}</option>`).join("");
  el("plan-reporter").value = selectedParts.includes(reporter) ? reporter : selectedParts[0] || "";
  el("plan-reporter").disabled = mode !== "parts" || selectedParts.length < 2;
  renderUnplannedParts();
}
function renderBlocks() {
  if (!legacyEditing) {
    const block = blocks[0];
    el("plan-basics").hidden = false;
    el("plan-basics").innerHTML = `<label>作業内容 <input class="form-input" data-block="0" data-key="task" value="${escape(block.task)}" maxlength="200"></label>
      <button type="button" class="secondary-btn" data-task="0">作業を選択</button>
      <h3>作業全体の時間</h3><div class="personal-time-row">
        <label>開始 <input type="time" class="form-input" data-block="0" data-key="start" value="${escape(block.start)}"></label>
        <label>終了 <input type="time" class="form-input" data-block="0" data-key="end" value="${escape(block.end)}"></label>
      </div>`;
    let timeWarning = "";
    if (selectedParts.length && shiftReady) {
      try {
        const unknown = blockAvailability(0).unknown;
        if (unknown.length) timeWarning = `${unknown.join("・")}の時間未指定の予定は重複確認できません。`;
      } catch (error) {
        timeWarning = error.message;
      }
    }
    const times = selectedParts.map(name => {
      const ranges = block.windows?.[name] || [];
      const duty = attendanceForSelection()[name];
      const assigned = record ? workerAssignments(name, record.data.plans).filter(item => item.id !== editingId) : [];
      return `<div class="personal-times"><strong>${escape(name)}</strong>
        <p class="plan-note">勤務：${duty?.length ? duty.map(range => `${escape(range.start)}〜${escape(range.end)}`).join("／") : "シフト未読込"}</p>
        ${assigned.length ? `<p class="plan-note">他の予定：${assigned.map(item => `${escape(item.task)} ${item.start && item.end ? `${escape(item.start)}〜${escape(item.end)}` : "時間未指定"}`).join("／")}</p>` : ""}
        ${ranges.map((range, index) => `<div class="personal-time-row">
          <label>開始 <input type="time" class="form-input" data-person="${escape(name)}" data-range="${index}" data-edge="start" value="${escape(range.start)}"></label>
          <label>終了 <input type="time" class="form-input" data-person="${escape(name)}" data-range="${index}" data-edge="end" value="${escape(range.end)}"></label>
          ${ranges.length > 1 ? `<button type="button" class="secondary-btn" data-remove-person="${escape(name)}" data-range="${index}">削除</button>` : ""}
        </div>`).join("")}
        ${!shiftReady ? "<p>シフトを読み込んでください。</p>" : !validTimeRange(block) ? "<p>作業全体の開始・終了を指定してください。</p>"
          : !ranges.length ? '<p class="plan-note warning">参加できる時間なし。作業者か作業時間を変更してください。</p>' : ""}
        <button type="button" class="secondary-btn" data-add-person="${escape(name)}">＋時間帯</button>
      </div>`;
    }).join("");
    el("plan-blocks").innerHTML = `<div class="plan-block">
      ${selectedParts.length || selectedFamily.length ? `<h3>各人の参加時間</h3>` : ""}
      ${selectedParts.length ? `<p class="plan-note">作業時間とシフトの重なる時間から、昼休憩・他の予定を除いて設定します。</p>
        <button type="button" class="secondary-btn" data-reset-times>作業時間から参加時間を再設定</button>
        <p class="plan-note">個別に調整した時間は、自動では上書きしません。</p>${timeWarning ? `<p class="plan-note warning">${escape(timeWarning)}</p>` : ""}` : ""}
      ${selectedFamily.map(name => `<p>${escape(name)}：${validTimeRange(block) ? `${escape(block.start)}〜${escape(block.end)}` : "時間未指定"}（作業全体）</p>`).join("")}
      ${times}
      <h3>圃場・集合場所</h3>
      <div class="plan-actions"><button type="button" class="secondary-btn plan-toggle" data-shed="0" aria-pressed="${Boolean(block.shed)}">作業場集合</button>
      <button type="button" class="secondary-btn" data-field="0">圃場を追加（複数可）</button></div>
      <div>${block.fields.map((field, target) => `<button type="button" class="secondary-btn" data-remove-field="0" data-field-index="${target}">${escape(field)} ×</button>`).join("")}</div>
      <label>作業メモ <textarea class="form-textarea" data-block="0" data-key="memo" maxlength="2000">${escape(block.memo || "")}</textarea></label>
    </div>`;
    return;
  }
  el("plan-basics").hidden = true;
  el("plan-basics").innerHTML = "";
  el("plan-blocks").innerHTML = blocks.map((block, index) => {
    const family = blockFamily(block);
    const mixed = selectedParts.length > 0 && family.length > 0;
    let times = "";
    let bounds = "";
    if (selectedParts.length) {
      try {
        if (!shiftReady) {
          const saved = blocks[index].participation;
          const description = saved ? selectedParts.map(name => `${name}：${(saved[name] || []).map(range =>
            `${range.start}〜${range.end}`).join("・")}`).join("／") : "";
          throw new Error(`${description ? `保存済み参加時間 ${description}。` : ""}シフトを読み込むと勤務時間・他の予定から時間候補を表示します。`);
        }
        const availability = blockAvailability(index);
        const starts = availability.candidates.map(range => range.start).sort();
        const ends = availability.candidates.map(range => range.end).sort();
        bounds = !mixed && starts.length ? ` min="${starts[0]}" max="${ends.at(-1)}"` : "";
        times = `<div class="work-time-candidates"><p>${mixed ? "パートの参加時間候補（作業全体の時間は変更できます）" : "作業時間の候補（勤務・昼休憩・別予定を考慮）"}</p>${availability.candidates.map((range, target) =>
          `<button type="button" class="secondary-btn plan-toggle" data-time-block="${index}" data-time-choice="${target}" aria-pressed="${block.start === range.start && block.end === range.end}">${range.start}〜${range.end}${range.through ? "（通し・昼休憩あり）" : ""}</button>`).join("")
          || "<p>選択した全員が参加できる時間候補がありません。</p>"}
          ${availability.unknown.length ? `<p class="plan-note">${escape(availability.unknown.join("・"))}の時間未指定の予定は差し引いていません。</p>` : ""}
          <p class="plan-note" data-help="作業全体と参加時間の扱い">${mixed
            ? "開始・終了は家族を含む作業全体の時間です。パートは本人の勤務時間内だけ参加し、昼休憩を除きます。"
            : "通しは昼休憩を挟んで同じ作業を行います。作業時間は候補内で短く調整でき、各人の参加時間から昼休憩を除きます。"}</p>`;
        if (validTimeRange(block)) {
          try {
            const participation = participationForWork(block, selectedParts, availability, mixed);
            if (mixed) times += `<p>家族：${escape(family.join("・"))} ${escape(block.start)}〜${escape(block.end)}（作業全体）</p>`;
            times += Object.entries(participation).map(([name, ranges]) =>
              `<p>${escape(name)}：${ranges.map(range => `${range.start}〜${range.end}`).join("・")}</p>`).join("");
          } catch (error) { times += `<p class="plan-note warning">${escape(error.message)}</p>`; }
        }
        times += "</div>";
      } catch (error) {
        times = `<p class="plan-note warning">${escape(error.message)}</p>`;
      }
    }
    return `<fieldset class="plan-block">
    <legend>作業 ${index + 1}</legend>
    <button type="button" class="secondary-btn" data-task="${index}">作業内容を選択</button>
    <p>${escape(block.task || "未選択")}</p>
    <label>作業内容（自由入力・修正）<input class="form-input" data-block="${index}" data-key="task" value="${escape(block.task)}" maxlength="200"></label>
    <label>この作業全体のメモ <textarea class="form-textarea" data-block="${index}" data-key="memo" maxlength="2000">${escape(block.memo || "")}</textarea></label>
    <p class="plan-note">通しの場合、メモは午前・午後を含むこの作業全体に適用します。作業やメモが異なる場合は別の作業として追加してください。</p>
    <details${selectedParts.length || block.start || block.fields.length || block.shed ? " open" : ""}><summary>時間・圃場${mixed ? "（作業全体と各人の参加時間）" : selectedParts.length ? "（パートの時間は勤務内）" : "（任意）"}</summary>
      ${times}
      <label>${mixed ? "作業全体の開始" : "開始"} <input type="time" class="form-input" data-block="${index}" data-key="start" value="${escape(block.start)}"${bounds}></label>
      <label>${mixed ? "作業全体の終了" : "終了"} <input type="time" class="form-input" data-block="${index}" data-key="end" value="${escape(block.end)}"${bounds}></label>
      <div class="plan-actions"><button type="button" class="secondary-btn plan-toggle" data-shed="${index}" aria-pressed="${Boolean(block.shed)}">作業場集合</button></div>
      <button type="button" class="secondary-btn" data-field="${index}">圃場を追加（複数可）</button>
      <div>${block.fields.map((field, target) => `<button type="button" class="secondary-btn" data-remove-field="${index}" data-field-index="${target}">${escape(field)} ×</button>`).join("")}</div>
    </details>
    ${selectedFamily.length && selectedParts.length && block.companions
      && (block.companions.length !== selectedFamily.length || selectedFamily.some(name => !block.companions.includes(name)))
      ? `<details><summary>既存の作業別参加者設定</summary><p>${escape(block.companions.join("・") || "なし")}</p><button type="button" class="secondary-btn" data-companions="${index}">この作業の家族を選択</button></details>` : ""}
    ${blocks.length > 1 ? `<button type="button" class="secondary-btn" data-remove-block="${index}">この作業を削除</button>` : ""}
  </fieldset>`;
  }).join("");
}
function clearForm() {
  el("plan-form").reset();
  el("plan-options").open = false;
  setPlanOff(false);
  selectedFamily = [];
  selectedParts = [];
  selectedFamilyRecipients = [];
  blocks = [newBlock()];
  editingId = null;
  legacyEditing = false;
  el("legacy-modes").hidden = true;
  el("add-block").hidden = true;
  source = "direct";
  savedAttendance = {};
  el("plan-kind").value = "";
  renderScope();
  renderWorkers();
  renderBlocks();
  el("editing-label").textContent = "新しい作業";
  cleanSnapshot = snapshot();
}
function setPlanOff(off) {
  el("plan-off").checked = off;
  el("plan-off-toggle").setAttribute("aria-pressed", String(off));
}
function hasSentCommunication(id, plan) {
  return plan.last_communication?.status === "sent"
    || record.data.communications.some(item => item.plan_id === id && item.status === "sent");
}
function communicationRecipients(plan) {
  return plan.recipients || (plan.source === "message" ? plan.names : []);
}
function comparableValue(value) {
  if (Array.isArray(value)) return value.map(comparableValue);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, comparableValue(value[key])]));
  return value;
}
function communicationPlanSections(plan) {
  const blocks = plan.blocks;
  return {
    "作業者・宛先": [plan.names, communicationRecipients(plan), blocks.map(block => block.companions || [])],
    "出退勤・作業時間": [plan.attendance || {}, blocks.map(block =>
      [block.start || "", block.end || "", block.participation || {}])],
    "作業内容": blocks.map(block => block.task),
    "圃場・集合場所": blocks.map(block => [block.fields || (block.field ? [block.field] : []), Boolean(block.shed)]),
    "作業形態・連絡係": [plan.kind || "1", plan.reporter || ""],
    "中止・中止理由": [plan.off, plan.off_reason || ""],
    "メモ・予定の補足": [plan.memo || "", blocks.map(block => block.memo || ""), Boolean(plan.manual_text), plan.message || ""],
  };
}
export function communicationHistoryGroups(communications) {
  const events = new Map();
  for (const item of communications) {
    const recipients = [...item.recipients].sort();
    const key = JSON.stringify([recipients, item.at, item.author, item.status, item.message]);
    if (!events.has(key)) events.set(key, { ...item, recipients, items: [] });
    events.get(key).items.push(item);
  }
  const groups = new Map();
  for (const event of [...events.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
    const key = JSON.stringify(event.recipients);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  return [...groups.values()];
}
export function communicationChanges(event, plans) {
  const changes = new Set();
  const copiedIds = new Set(event.items.map(item => item.plan_id));
  for (const item of event.items) {
    const current = plans[item.plan_id];
    if (!current) { changes.add("予定の削除"); continue; }
    const before = communicationPlanSections(item.plan);
    const after = communicationPlanSections(current);
    for (const label of Object.keys(before)) {
      if (JSON.stringify(comparableValue(before[label])) !== JSON.stringify(comparableValue(after[label]))) changes.add(label);
    }
  }
  if (Object.entries(plans).some(([id, plan]) => !copiedIds.has(id)
    && communicationRecipients(plan).some(name => event.recipients.includes(name)))) changes.add("予定の追加");
  return [...changes];
}
function communicationTime(at) {
  return new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
}
function communicationSnapshotHtml(event) {
  return `<details class="communication-detail"><summary>連絡時点の予定・文面を確認</summary>
    ${event.items.map(item => `<div class="communication-snapshot"><p>作業者：${escape(item.plan.names.join("・"))}${item.plan.off ? `（中止：${escape(item.plan.off_reason || "理由未指定")}）` : ""}</p>
      ${Object.entries(item.plan.attendance || {}).map(([name, ranges]) =>
        `<p>${escape(name)} 出退勤：${ranges.map(range => `${escape(range.start)}〜${escape(range.end)}`).join("・")}</p>`).join("")}
      ${item.plan.blocks.map(block => `<p>${block.start && block.end ? `${escape(block.start)}〜${escape(block.end)}　` : ""}${escape(block.task)}${block.fields?.length || block.field ? `｜${escape((block.fields || [block.field]).join("・"))}` : ""}${block.shed ? "（作業場集合）" : ""}${block.companions?.length ? `（共同作業：${escape(block.companions.join("・"))}）` : ""}</p>
        ${block.memo ? `<p style="white-space:pre-wrap">作業メモ：${escape(block.memo)}</p>` : ""}
        ${Object.entries(block.participation || {}).map(([name, ranges]) => `<p class="plan-note">${escape(name)} 参加：${ranges.map(range => `${escape(range.start)}〜${escape(range.end)}`).join("・")}</p>`).join("")}`).join("")}
      ${item.plan.memo ? `<p>メモ：${escape(item.plan.memo)}</p>` : ""}</div>`).join("")}
    <p class="plan-note">コピー・送信時点の文面（共通の注意事項・手修正を含みます）</p><pre>${escape(event.message)}</pre></details>`;
}
function renderCommunicationHistory() {
  const groups = communicationHistoryGroups(record.data.communications);
  el("communication-history").innerHTML = groups.length ? groups.map(([latest, ...past]) => {
    const changes = communicationChanges(latest, record.data.plans);
    return `<article class="communication-recipient"><h3>${escape(latest.recipients.join("・"))} へ</h3>
      <p>最新：${escape(communicationTime(latest.at))}（日本時間） ${latest.status === "sent" ? "送信済み（LINE受付・配達未確認）" : "コピー済み"}</p>
      <p class="plan-note${changes.length ? " warning" : ""}">${changes.length
        ? `変更あり・再連絡が必要（${changes.map(escape).join("／")}）` : "現在の予定から変更なし"}</p>
      ${communicationSnapshotHtml(latest)}
      ${past.length ? `<details class="communication-past"><summary>過去の履歴 ${past.length}件</summary>${past.map(event =>
        `<article class="communication-event"><p>${escape(communicationTime(event.at))}（日本時間） ${event.status === "sent" ? "送信済み（LINE受付・配達未確認）" : "コピー済み"}</p>${communicationSnapshotHtml(event)}</article>`).join("")}</details>` : ""}
    </article>`;
  }).join("") : "<p>連絡の控えはありません。</p>";
}
const formatRanges = ranges => ranges.length
  ? ranges.map(range => `${range.start}〜${range.end}`).join("／") : "時間未指定";
const blockLocation = block => [
  ...(block.shed ? ["作業場集合"] : []), ...(block.fields || (block.field ? [block.field] : [])),
].join("・") || "場所未指定";
function savedBlockHtml(plan, block) {
  const workers = [...new Set([...plan.names, ...(block.companions || [])])];
  const groups = new Map();
  for (const name of workers) {
    const ranges = block.participation?.[name] || (validTimeRange(block) ? [{ start: block.start, end: block.end }] : []);
    const label = formatRanges(ranges);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(name);
  }
  return `${plan.blocks.length > 1 ? `<h4>${escape(block.task)}｜${escape(validTimeRange(block) ? `${block.start}〜${block.end}` : "時間未指定")}</h4>
    <p>${escape(blockLocation(block))}</p>` : ""}
    ${groups.size === 1 ? `<p>担当：${escape(workers.join("・"))}</p><p>全員 ${escape([...groups.keys()][0])}</p>`
      : `<dl class="saved-participation">${[...groups].map(([time, names]) =>
        `<div><dt>${escape(names.join("・"))}</dt><dd>${escape(time)}</dd></div>`).join("")}</dl>`}
    ${block.memo ? `<p class="saved-memo">メモ：${escape(block.memo)}</p>` : ""}`;
}
function renderSaved(expandedId = null) {
  renderUnplannedParts();
  const openIds = new Set([...el("saved-plans").querySelectorAll("details[data-plan-card][open]")]
    .map(card => card.dataset.planCard));
  const plans = Object.entries(record.data.plans).sort(([, a], [, b]) =>
    (a.blocks.map(block => block.start || "99:99").sort()[0] || "99:99")
      .localeCompare(b.blocks.map(block => block.start || "99:99").sort()[0] || "99:99"));
  el("open-plans").disabled = el("close-plans").disabled = !plans.length;
  el("saved-plans").innerHTML = plans.length ? plans.map(([id, plan]) => {
    const participants = [...new Set([...plan.names, ...plan.blocks.flatMap(block => block.companions || [])])];
    const sent = hasSentCommunication(id, plan);
    const recipients = communicationRecipients(plan);
    const hasRecipients = recipients.length > 0;
    const accepted = new Set(record.data.communications.filter(item => item.plan_id === id
      && item.status === "sent" && item.plan_revision === plan.updated_at).flatMap(item => item.recipients));
    const acceptedCount = recipients.filter(name => accepted.has(name)).length;
    const sentLabel = acceptedCount > 0 && acceptedCount < recipients.length
      ? `一部LINE受付済み（${acceptedCount}/${recipients.length}名）` : "LINE受付済み";
    const changed = plan.last_communication && plan.communication_changed;
    const label = changed ? "再連絡が必要" : plan.last_communication
      ? plan.last_communication.status === "sent" ? sentLabel : "コピー済み" : "連絡前";
    const first = plan.blocks[0];
    const time = plan.blocks.map(block => block.start).filter(Boolean).sort()[0];
    const end = plan.blocks.map(block => block.end).filter(Boolean).sort().at(-1);
    const locations = [...new Set(plan.blocks.map(blockLocation))].join("／");
    return `<details class="saved-plan${plan.off ? " saved-plan--off" : ""}" data-plan-card="${escape(id)}"${id === expandedId || openIds.has(id) ? " open" : ""}>
      <summary><span class="saved-heading">${escape(time && end ? `${time}〜${end}` : "時間未指定")}　${escape(plan.blocks.length === 1 ? first.task : "作業予定（複数作業）")}</span>
        ${plan.off ? '<span class="plan-badge plan-badge--warning">中止</span>' : ""}
        ${hasRecipients || plan.last_communication ? `<span class="plan-badge${changed ? " plan-badge--warning" : plan.last_communication?.status === "sent" ? " plan-badge--sent" : ""}">${escape(label)}</span>` : ""}
        <span class="saved-overview">${escape(locations)}｜${escape(participants.length > 4 ? `${participants.length}人` : participants.join("・"))}</span>
      </summary><div class="saved-content">
      ${changed ? '<p class="plan-note warning">連絡後に変更あり・現在の予定を再連絡してください。</p>' : ""}
      ${plan.off ? `<p>中止${plan.off_reason ? `：${escape(plan.off_reason)}` : ""}</p>` : ""}
      ${plan.blocks.map(block => savedBlockHtml(plan, block)).join("")}
      ${plan.memo ? `<p style="white-space:pre-wrap">予定全体のメモ：${escape(plan.memo)}</p>` : ""}
      <div class="plan-actions"><button type="button" class="secondary-btn" data-edit="${escape(id)}">編集</button>
        ${hasRecipients ? `<a class="secondary-btn" href="/admin/message/index.html?date=${loadedDate}">連絡文を開く</a>` : ""}
        <details class="saved-options"><summary>その他</summary><div class="plan-actions">
        <button type="button" class="secondary-btn" data-off="${escape(id)}">${plan.off ? "中止を解除" : "中止にする"}</button>
        <button type="button" class="secondary-btn" data-delete="${escape(id)}"${sent ? " disabled" : ""}>削除</button>
        </div></details></div></div>
    </details>`;
  }).join("") : "<p>この日の予定は保存されていません。</p>";
  renderCommunicationHistory();
}
async function loadDay(preferredId = null, expandedId = null) {
  const current = ++sequence;
  ++shiftSequence;
  const date = el("plan-date").value;
  if (date !== loadedDate) { shiftEligible = null; shiftGroups = []; shiftReady = false; noonBreak = null; }
  record = null;
  loadedDate = date;
  clearForm();
  el("plan-inputs").disabled = true;
  el("saved-plans").replaceChildren();
  el("saved-plans").inert = true;
  el("continue-team").disabled = true;
  el("open-plans").disabled = el("close-plans").disabled = true;
  el("communication-history").replaceChildren();
  el("shift-state").textContent = shiftReady
    ? `${shiftDescription()}（読み込み済み）` : "";
  el("message-link").href = `/admin/message/index.html?date=${date}`;
  el("work-plan-link").href = `/schedule/work-plan/index.html?ym=${date.slice(0, 7)}`;
  notice("予定を読み込み中…");
  try {
    const [result, workers, response] = await Promise.all([
      fetchWorkPlanRecord(date), loadPlanWorkers(), fetch("/data/fields.json", { cache: "no-store" }),
    ]);
    if (current !== sequence) return;
    if (!Object.hasOwn(result, "revision") || (result.revision !== null && typeof result.revision !== "string")
      || !result.data.plans || !Array.isArray(result.data.communications)) throw new Error("予定APIの更新が必要です。新しいLambdaを公開してください。");
    if (!response.ok) throw new Error(`圃場を取得できません（${response.status}）。`);
    const rows = await response.json();
    if (current !== sequence) return;
    if (!Array.isArray(rows)) throw new Error("圃場データの形式が不正です。");
    const children = Object.create(null);
    for (const row of rows) if (row.area && row.name) (children[row.area] ||= []).push(row.name);
    setFilterData({ ...(getFilterData() || {}), fields: { parents: Object.keys(children), children } });
    workerMaster = workers;
    record = result;
    clearForm();
    renderSaved(expandedId);
    el("saved-plans").inert = false;
    el("plan-inputs").disabled = false;
    el("continue-team").disabled = false;
    notice("");
    if (typeof preferredId === "string" && record.data.plans[preferredId]) editPlan(preferredId);
  } catch (error) {
    if (current !== sequence) return;
    console.error("[daily-plan] load failed", error);
    notice(`${error.message}「再読み込み」で再試行してください。`, true);
  }
}
async function saveRequest(request) {
  if (busy || !record || loadedDate !== el("plan-date").value) return;
  busy = true;
  el("page-area").inert = true;
  try {
    const result = await writeWorkPlan({ date: loadedDate, revision: record.revision, ...request });
    await loadDay(null, request.operation === "delete" ? null : result?.id || request.id);
    notice(record ? "予定を保存しました。" : "保存済みですが、再取得できません。再読み込みしてください。", !record);
    await showSaveResult(record ? "予定を保存しました。" : "保存済みですが、再取得できません。再読み込みしてください。");
  } catch (error) {
    console.error("[daily-plan] save failed", error);
    record = null;
    el("continue-team").disabled = true;
    renderUnplannedParts();
    el("plan-inputs").disabled = true;
    el("saved-plans").inert = true;
    notice(`${error.message} 保存状態を確認するため「再読み込み」を押してください。`, true);
    await showSaveResult(`${error.message} 保存状態を確認するため「再読み込み」を押してください。`);
  } finally { busy = false; el("page-area").inert = false; }
}
function editPlan(id) {
  if (!canDiscard()) return;
  const plan = record.data.plans[id];
  clearForm();
  editingId = id;
  legacyEditing = plan.blocks.length !== 1;
  el("legacy-modes").hidden = !legacyEditing;
  el("add-block").hidden = !legacyEditing;
  source = plan.source;
  savedAttendance = structuredClone(plan.attendance || {});
  const partNames = new Set(workerMaster
    .filter(worker => worker.role === "worker" && worker.active !== false)
    .map(worker => worker.display));
  const all = [...new Set([...plan.names, ...plan.blocks.flatMap(block => block.companions || [])])];
  selectedFamily = all.filter(name => !partNames.has(name));
  selectedParts = all.filter(name => partNames.has(name));
  selectedFamilyRecipients = communicationRecipients(plan).filter(name => selectedFamily.includes(name));
  inputScope = selectedParts.length ? "parts" : "family";
  renderScope();
  el("plan-kind").value = inferKind();
  blocks = plan.blocks.map(block => ({ ...structuredClone(block), fields: block.fields ? [...block.fields] : block.field ? [block.field] : [] }));
  if (!legacyEditing && blocks[0].participation) {
    blocks[0].windows = Object.fromEntries(selectedParts.filter(name => blocks[0].participation[name])
      .map(name => [name, structuredClone(blocks[0].participation[name])]));
  }
  renderWorkers();
  renderBlocks();
  el("plan-reporter").value = plan.reporter || selectedParts[0] || "";
  el("plan-memo").value = plan.memo || "";
  setPlanOff(plan.off);
  el("plan-off-reason").value = plan.off_reason || "";
  el("plan-options").open = Boolean(plan.off || plan.off_reason || plan.memo || selectedFamilyRecipients.length);
  el("editing-label").textContent = "保存済み予定を編集";
  cleanSnapshot = snapshot();
  el("plan-form").scrollIntoView({ block: "start" });
}
async function shiftApi(path, query = {}, method = "GET") {
  const token = await ensureToken();
  if (!token) throw new Error("シフト読込にはログインが必要です。");
  const response = await fetch(`${config.api}${path}${method === "GET" ? `?${new URLSearchParams(query)}` : ""}`, {
    method, cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(query) } : {}),
  });
  if (response.status === 404 && path === "/shift/edits") return { overrides: {}, base: null, autofit: false };
  if (!response.ok) throw new Error(`シフトを取得できません（${response.status}）。`);
  return response.json();
}
async function loadShift() {
  if (!record) { notice("先にこの日の予定を再読み込みしてください。", true); return; }
  const current = ++shiftSequence;
  const date = el("plan-date").value;
  shiftEligible = new Set();
  shiftReady = false;
  shiftGroups = [];
  renderWorkers();
  el("shift-state").textContent = "シフトを読み込み中…";
  try {
    const [plan, edits, settings] = await Promise.all([shiftApi("/shift/plan", { month: date.slice(0, 7) }),
      shiftApi("/shift/edits", { month: date.slice(0, 7) }), shiftApi("/shift/config")]);
    if (current !== shiftSequence || date !== el("plan-date").value) return;
    const scenario = plan.scenarios[defaultScenarioIndex(plan)];
    let items = applyAdjustments(plan, scenario, edits.overrides || {}, edits.base || null);
    if (edits.autofit) items = fitRemaining(plan, items, scenario.budget_max, edits.base || null).items;
    const groups = new Map();
    const activeNames = new Set(activeParts().map(worker => worker.display));
    for (const item of items.filter(item => item.date === date && !["hold", "skip"].includes(item.status) && item.proposed_hours > 0)) {
      const name = resolveShiftWorker(item.person, settings.staff || plan.staff || [], workerMaster.filter(worker => worker.role === "worker"));
      if (!activeNames.has(name)) continue;
      const start = toInputTime(item.start || ""), end = toInputTime(item.proposed_end || "");
      const key = `${start}|${end}`;
      if (!groups.has(key)) groups.set(key, { names: [], start, end });
      if (!groups.get(key).names.includes(name)) groups.get(key).names.push(name);
    }
    shiftGroups = [...groups.values()];
    const configuredBreak = plan.targets?.break_minutes?.spanning_noon ?? settings.break_minutes?.spanning_noon;
    if (!Number.isInteger(configuredBreak) || configuredBreak < 0 || configuredBreak > 180) {
      throw new Error("昼休憩の設定を確認できません。シフト設定を確認してください。");
    }
    noonBreak = configuredBreak;
    if (shiftGroups.some(group => !validTimeRange(group))) throw new Error("シフトの開始・終了時刻が不正です。");
    shiftEligible = new Set(shiftGroups.flatMap(group => group.names));
    shiftReady = true;
    initializeWorkTime();
    renderBlocks();
    renderWorkers();
    if (selectedParts.some(name => !shiftEligible.has(name))) {
      notice("選択中にこの日のシフトにいないパート従業員がいます。作業者を選び直してください。", true);
    } else notice("");
    el("shift-state").textContent = `${shiftDescription()}${plan.generated_at ? ` データ：${plan.generated_at}` : ""}`;
  } catch (error) {
    if (current !== shiftSequence) return;
    console.error("[daily-plan] shift load failed", error);
    renderWorkers();
    notice(error.message, true);
    el("shift-state").textContent = "シフト読込に失敗しました。再度読み込んでください。";
  }
}
async function refreshShift() {
  if (busy || !confirm("TimeTreeの最新データでシフトを再計算しますか？（約1〜2分）")) return;
  const date = el("plan-date").value;
  busy = true;
  el("page-area").inert = true;
  try {
    const before = await shiftApi("/shift/plan", { month: date.slice(0, 7) });
    await shiftApi("/shift/regenerate", { month: date.slice(0, 7) }, "POST");
    el("shift-state").textContent = "TimeTreeから再取得中…";
    const deadline = Date.now() + 120000;
    let ready = false;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10000));
      const latest = await shiftApi("/shift/plan", { month: date.slice(0, 7) });
      if (latest.generated_at && latest.generated_at !== before.generated_at) { ready = true; break; }
    }
    if (!ready) throw new Error("再取得の完了を確認できません。時間をおいてシフトを読み込んでください。");
    await loadShift();
  } catch (error) { console.error("[daily-plan] regenerate failed", error); notice(error.message, true); }
  finally { busy = false; el("page-area").inert = false; }
}
window.addEventListener("DOMContentLoaded", async () => {
  if (!await verifyLocalAuth() || !["admin", "family"].includes(window.currentRole)) return;
  renderHeader();
  el("page-area").hidden = false;
  clearForm();
  el("family-recipients").onchange = event => {
    const name = event.target.dataset.familyRecipient;
    if (!name || !selectedFamily.includes(name)) return;
    selectedFamilyRecipients = event.target.checked
      ? [...new Set([...selectedFamilyRecipients, name])]
      : selectedFamilyRecipients.filter(item => item !== name);
  };
  const params = new URLSearchParams(location.search);
  const requested = params.get("date"), parsed = parseDateInputLocal(requested);
  el("plan-date").value = requested && parsed && formatLocalYmd(parsed) === requested ? requested : formatLocalYmd(new Date());
  el("select-workers").onclick = async () => {
    const mode = el("plan-kind").value;
    const selectedDate = loadedDate, current = sequence;
    if (legacyEditing && !mode) { notice("作業形態を選択してください。", true); return; }
    if (legacyEditing && mode !== "family" && shiftEligible === null) await loadShift();
    if (current !== sequence || selectedDate !== loadedDate || (legacyEditing && mode !== el("plan-kind").value)) return;
    if (!record || (legacyEditing && mode !== "family" && (!shiftEligible || !shiftEligible.size))) {
      notice("この日のシフトにいるパート従業員を確認できません。シフトを読み込み直してください。", true); return;
    }
    const family = !legacyEditing || ["family", "mixed"].includes(mode)
      ? workerMaster.filter(worker => ["admin", "family"].includes(worker.role) && worker.active !== false && worker.availableForWork !== false) : [];
    const parts = legacyEditing && mode === "family" ? [] : selectableParts();
    const workers = [...family, ...parts];
    const descriptions = Object.fromEntries(workers.map(worker => {
      const isPart = worker.role === "worker";
      const assignments = workerAssignments(worker.display, record.data.plans);
      const detail = assignments.map(item => `${item.start && item.end ? `${item.start}〜${item.end}` : "時間未指定"} ${item.task}`).join("／");
      const hours = shiftGroups.filter(group => group.names.includes(worker.display))
        .map(group => group.start && group.end ? `${group.start}〜${group.end}` : "時間未指定").join("・");
      return [worker.display, (!legacyEditing || mode === "mixed" ? isPart ? "パート従業員　" : "家族従業員　" : "")
        + (isPart ? `出勤：${hours || "シフト未読込"}\n${detail || "作業予定未登録"}` : "")];
    }));
    openWorkerSelectModal({ workers, descriptions, title: "作業者の選択", single: legacyEditing && mode === "single",
      selected: [...selectedFamily, ...selectedParts].filter(name => workers.some(worker => worker.display === name)),
      onApply: async names => {
        if (current !== sequence || selectedDate !== loadedDate || !record) return;
        selectedFamily = names.filter(name => family.some(worker => worker.display === name));
        selectedParts = names.filter(name => parts.some(worker => worker.display === name));
        blocks.forEach(block => {
          if (!legacyEditing) delete block.companions;
          else if (block.companions) block.companions = block.companions.filter(name => selectedFamily.includes(name));
        });
        renderWorkers(); initializeWorkTime(); renderBlocks();
        if (!legacyEditing && selectedParts.length && !shiftReady) await loadShift();
      },
    });
  };
  let previousKind = el("plan-kind").value;
  el("plan-scope").onchange = () => {
    if ((selectedFamily.length || selectedParts.length) && !confirm("入力対象を変更すると選択済みの作業者が解除されます。変更しますか？")) {
      el("plan-scope").value = inputScope;
      return;
    }
    inputScope = el("plan-scope").value;
    selectedFamily = []; selectedParts = [];
    blocks.forEach(block => { delete block.companions; });
    el("plan-kind").value = "";
    renderScope(); renderWorkers(); renderBlocks();
    previousKind = el("plan-kind").value;
  };
  el("plan-kind").onfocus = () => { previousKind = el("plan-kind").value; };
  el("plan-kind").onchange = () => {
    const mode = el("plan-kind").value;
    const removesFamily = selectedFamily.length && !["family", "mixed"].includes(mode);
    const removesParts = selectedParts.length && (mode === "family" || !mode || (mode === "single" && selectedParts.length > 1));
    if ((removesFamily || removesParts) && !confirm("作業形態を変更すると選択済みの作業者が解除されます。変更しますか？")) {
      el("plan-kind").value = previousKind;
      return;
    }
    if (!["family", "mixed"].includes(mode)) {
      selectedFamily = [];
      blocks.forEach(block => { delete block.companions; });
    }
    if (mode === "family" || !mode || (mode === "single" && selectedParts.length > 1)) selectedParts = [];
    renderWorkers(); renderBlocks();
    previousKind = el("plan-kind").value;
  };
  el("add-block").onclick = () => { blocks.push(newBlock()); initializeWorkTime(); renderBlocks(); };
  el("plan-basics").oninput = el("plan-blocks").oninput = event => {
    const { person, range, edge } = event.target.dataset;
    if (person && edge && blocks[0].windows?.[person]?.[Number(range)]) {
      blocks[0].windows[person][Number(range)][edge] = event.target.value;
      return;
    }
    const index = Number(event.target.dataset.block);
    if (!blocks[index] || !event.target.dataset.key) return;
    blocks[index][event.target.dataset.key] = event.target.type === "checkbox" ? event.target.checked : event.target.value;
  };
  el("plan-basics").onchange = el("plan-blocks").onchange = event => {
    if (["start", "end"].includes(event.target.dataset.key)) {
      try { initializeWorkTime(); }
      catch (error) { console.error("[daily-plan] time initialization failed", error); notice(error.message, true); }
      renderBlocks();
    }
  };
  el("plan-basics").onclick = el("plan-blocks").onclick = event => {
    if (event.target.closest("[data-reset-times]")) {
      try {
        if (!validTimeRange(blocks[0])) throw new Error("作業全体の開始・終了を指定してください。");
        if (!shiftReady) throw new Error("シフトを読み込んでください。");
        if (blocks[0].windows && !confirm("各人の参加時間を作業時間・シフト・他の予定から再設定します。個別の調整を上書きしますか？")) return;
        initializeWorkTime(true);
        renderBlocks();
        notice("参加時間を再設定しました。参加できる時間がない人は、作業者か作業時間を変更してください。");
      } catch (error) { console.error("[daily-plan] time reset failed", error); notice(error.message, true); }
      return;
    }
    const addPerson = event.target.closest("[data-add-person]");
    if (addPerson) {
      blocks[0].windows ||= {};
      (blocks[0].windows[addPerson.dataset.addPerson] ||= []).push({ start: "", end: "" });
      renderBlocks();
      return;
    }
    const removePerson = event.target.closest("[data-remove-person]");
    if (removePerson) {
      blocks[0].windows[removePerson.dataset.removePerson].splice(Number(removePerson.dataset.range), 1);
      renderBlocks();
      return;
    }
    const shed = event.target.closest("[data-shed]");
    if (shed) {
      const block = blocks[Number(shed.dataset.shed)];
      block.shed = !block.shed;
      shed.setAttribute("aria-pressed", String(block.shed));
      return;
    }
    const time = event.target.closest("[data-time-block]");
    if (time) {
      const index = Number(time.dataset.timeBlock);
      try {
        const range = blockAvailability(index).candidates[Number(time.dataset.timeChoice)];
        if (!range) throw new Error("時間候補が変更されました。作業者・予定を確認してください。");
        Object.assign(blocks[index], range); initializeWorkTime(); renderBlocks();
      } catch (error) { console.error("[daily-plan] time selection failed", error); notice(error.message, true); }
      return;
    }
    const task = event.target.closest("[data-task]");
    if (task) openPlanTaskModal({ selected: blocks[Number(task.dataset.task)].task, onSelect: value => {
      blocks[Number(task.dataset.task)].task = value === "__custom__" ? "" : value;
      renderBlocks();
      if (value === "__custom__") el(legacyEditing ? "plan-blocks" : "plan-basics")
        .querySelector(`[data-block="${task.dataset.task}"][data-key="task"]`).focus();
    } });
    const field = event.target.closest("[data-field]");
    if (field) openFieldModal({ mode: "select", selectWithConfirm: true, onSelect: name => {
      const block = blocks[Number(field.dataset.field)];
      if (name && !block.fields.includes(name)) block.fields.push(name);
      renderBlocks();
    } });
    const removeField = event.target.closest("[data-remove-field]");
    if (removeField) { blocks[Number(removeField.dataset.removeField)].fields.splice(Number(removeField.dataset.fieldIndex), 1); renderBlocks(); }
    const removeBlock = event.target.closest("[data-remove-block]");
    if (removeBlock) { blocks.splice(Number(removeBlock.dataset.removeBlock), 1); renderBlocks(); }
    const companions = event.target.closest("[data-companions]");
    if (companions) {
      const block = blocks[Number(companions.dataset.companions)];
      openWorkerSelectModal({ workers: selectedFamily.map(display => ({ display })), selected: block.companions || selectedFamily,
        onApply: names => { block.companions = names; renderBlocks(); } });
    }
  };
  el("cancel-edit").onclick = () => { if (canDiscard()) clearForm(); };
  el("plan-off-toggle").onclick = () => setPlanOff(!el("plan-off").checked);
  el("continue-team").onclick = () => {
    if (!record || !canDiscard()) return;
    clearForm();
    el("plan-form").scrollIntoView({ block: "start" });
    el("select-workers").focus();
    notice("次の作業予定を入力してください。同じ人を別の作業にも選択できます。");
  };
  el("reload").onclick = () => { if (canDiscard()) return loadDay(); };
  el("plan-login").onclick = () => login(`/schedule/daily-plan/index.html?date=${el("plan-date").value}`);
  el("plan-date").onchange = () => {
    if (!el("plan-date").value || !canDiscard()) { el("plan-date").value = loadedDate; return; }
    return loadDay();
  };
  el("load-shift").onclick = loadShift;
  el("refresh-shift").onclick = refreshShift;
  for (const [id, open] of [["open-plans", true], ["close-plans", false]]) {
    el(id).onclick = () => {
      el("saved-plans").querySelectorAll("details[data-plan-card]").forEach(card => { card.open = open; });
    };
  }
  el("plan-form").onsubmit = async event => {
    event.preventDefault();
    try {
      validateParticipants();
      if (blocks.some(block => block.memo?.trim()) && record.block_memo_support !== true) {
        throw new Error("作業メモの保存に対応したAPIへ更新が必要です。");
      }
      if (selectedParts.length && !el("plan-off").checked) {
        if (record.time_support !== true) throw new Error("勤務時間保存に対応したAPIへ更新が必要です。");
        const current = sequence, date = loadedDate;
        if (!shiftReady) {
          el("page-area").inert = true;
          try { await loadShift(); } finally { el("page-area").inert = false; }
        }
        if (current !== sequence || date !== loadedDate) throw new Error("日付が変更されました。入力を確認してください。");
        if (!shiftReady) throw new Error("パートの勤務時間を確認できません。シフトを読み込み直してください。");
        blocks.forEach((block, index) => {
          if (legacyEditing) {
            block.participation = participationForWork(block, selectedParts, blockAvailability(index), blockFamily(block).length > 0);
          } else {
            if (!validTimeRange(block)) throw new Error("作業全体の開始・終了を指定してください。");
            block.participation = individualWorkParticipation(block.windows || {}, selectedParts,
              attendanceForSelection(), blockAvailability(index));
            const ranges = Object.values(block.participation).flat();
            if (ranges.some(range => range.start < block.start || range.end > block.end)) {
              throw new Error("参加時間は作業全体の時間内にしてください。全体時間を変更した場合は参加時間を再設定できます。");
            }
          }
        });
      }
      const plan = createUnifiedPlan(selectedFamily, selectedParts, blocks, el("plan-memo").value,
        el("plan-reporter").value, el("plan-off").checked, el("plan-off-reason").value, source,
        selectedParts.length && (shiftReady || Object.keys(savedAttendance).length) ? attendanceForSelection() : null,
        selectedFamilyRecipients);
      await saveRequest({ plan, ...(editingId ? { id: editingId } : {}) });
    } catch (error) { console.error("[daily-plan] invalid input", error); notice(error.message, true); }
  };
  el("saved-plans").onclick = event => {
    if (!record) return;
    const edit = event.target.closest("[data-edit]");
    if (edit) editPlan(edit.dataset.edit);
    const remove = event.target.closest("[data-delete]");
    if (remove && canDiscard()) {
      const plan = record.data.plans[remove.dataset.delete];
      if (hasSentCommunication(remove.dataset.delete, plan)) { notice("送信済みの予定は削除できません。中止・変更してください。", true); return; }
      const copied = Boolean(plan.last_communication);
      if (confirm(copied ? "連絡用にコピー済みです。送った内容と食い違う可能性があります。この予定を削除しますか？連絡時点の控えは残ります。" : "この予定を削除しますか？他の予定は残ります。")) {
        return saveRequest({ id: remove.dataset.delete, operation: "delete", confirm_copied: copied });
      }
    }
    const off = event.target.closest("[data-off]");
    if (off && canDiscard()) {
      const plan = record.data.plans[off.dataset.off];
      if (confirm(plan.off ? "この予定の中止を解除しますか？" : "予定を残して中止にしますか？必要に応じて再連絡してください。")) {
        return saveRequest({ id: off.dataset.off, plan: { ...plan, off: !plan.off, off_reason: plan.off_reason || "作業の都合により" } });
      }
    }
  };
  window.addEventListener("beforeunload", event => {
    if (!busy && snapshot() !== cleanSnapshot) { event.preventDefault(); event.returnValue = ""; }
  });
  await loadDay(params.get("id"));
});
