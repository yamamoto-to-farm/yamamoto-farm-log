import { verifyLocalAuth } from "/common/ui.js";
import { showSaveResult } from "/common/save-modal.js?v=20261105-result-1";
import { renderHeader } from "/common/header.js?v=1.1";
import { setupSmartBackButton } from "/common/navigation-back.js?v=1";
import { loadSortPreference, saveSortPreference } from "/common/sort-preference.js?v=1";
import { config } from "/photos/config.js";
import { clearSession, ensureToken, hasSession, login } from "/photos/auth.js?v=20261029-2";
import { USERS_API_BASE_URL } from "/admin/users-api-config.js";
import { initializeEmployeeDetails } from "/admin/employee-details.js?v=20261209-employees-1";

const element = (id) => document.getElementById(id);
const staffRows = new WeakMap();
const EMPLOYEE_SORT_KEY = "yamamoto-farm.sort.shift-config.v1";
let cfg = null;
let workers = [];  // 公開 data/workers.json（ログインアカウント台帳・在籍状況）
let employees = [];
let employeeSortDirection = 0;
let dirty = false;
let openDetails;

function status(message, isError = false) {
  element("status").textContent = message;
  element("status").classList.toggle("error", isError);
}

async function api(path, { body } = {}) {
  const token = await ensureToken();
  if (!token) throw new Error("ログインの期限が切れました。再ログインしてください。");
  const options = { cache: "no-store", headers: { Authorization: `Bearer ${token}` } };
  if (body) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`${config.api}${path}`, options);
  if (response.status === 401) {
    clearSession();
    throw new Error("ログインをやり直してください。");
  }
  if (!response.ok) {
    let message = `シフトAPIでエラーが発生しました（${response.status}）。`;
    try {
      const parsed = await response.json();
      if (typeof parsed.message === "string") message += ` ${parsed.message}`;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    throw new Error(message);
  }
  return response.json();
}

// ───── 全体設定 ─────
const GLOBALS = [
  ["g-base-hourly", (c) => c.base_hourly, (c, v) => (c.base_hourly = v)],
  ["g-hours-target", (c) => c.hours_per_day_target, (c, v) => (c.hours_per_day_target = v)],
  ["g-tpd-min", (c) => c.target_person_days.min, (c, v) => (c.target_person_days.min = v)],
  ["g-tpd-center", (c) => c.target_person_days.center, (c, v) => (c.target_person_days.center = v)],
  ["g-tpd-max", (c) => c.target_person_days.max, (c, v) => (c.target_person_days.max = v)],
  ["g-budget-min", (c) => c.labor_budget_yen.min, (c, v) => (c.labor_budget_yen.min = v)],
  ["g-budget-max", (c) => c.labor_budget_yen.max, (c, v) => (c.labor_budget_yen.max = v)],
  ["g-commute-day", (c) => c.commute.per_day, (c, v) => (c.commute.per_day = v)],
  ["g-commute-cap", (c) => c.commute.monthly_cap, (c, v) => (c.commute.monthly_cap = v)],
  ["g-min-hours", (c) => c.min_work_hours, (c, v) => (c.min_work_hours = v)],
  ["g-max-hours", (c) => c.max_work_hours, (c, v) => (c.max_work_hours = v)],
  ["g-peak-hours", (c) => c.peak_max_work_hours, (c, v) => (c.peak_max_work_hours = v)],
  ["g-flex-hours", (c) => c.flex_all_day_assumed_hours, (c, v) => (c.flex_all_day_assumed_hours = v)],
  ["g-weekly-max", (c) => c.weekly_max_days, (c, v) => (c.weekly_max_days = v)],
  ["g-consec-max", (c) => c.consecutive_max_days, (c, v) => (c.consecutive_max_days = v)],
  ["g-break-no", (c) => c.break_minutes.not_spanning_noon, (c, v) => (c.break_minutes.not_spanning_noon = v)],
  ["g-break-noon", (c) => c.break_minutes.spanning_noon, (c, v) => (c.break_minutes.spanning_noon = v)],
];
const TIME_GLOBALS = [
  ["g-am-start", "am_default", "start"], ["g-am-end", "am_default", "end"],
  ["g-pm-start", "pm_default", "start"], ["g-pm-end", "pm_default", "end"],
  ["g-all-start", "allday_default", "start"], ["g-all-end", "allday_default", "end"],
];

function pad(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time || "");
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
}

function renderGlobals() {
  for (const [id, get] of GLOBALS) element(id).value = get(cfg);
  for (const [id, key, part] of TIME_GLOBALS) element(id).value = pad(cfg[key]?.[part]);
  element("g-calendar-code").value = cfg.timetree_calendar_code || "";
}

function collectGlobals(out) {
  for (const [id, , set] of GLOBALS) {
    const value = Number(element(id).value);
    if (!Number.isFinite(value)) throw new Error(`「${element(id).closest("label").textContent.trim()}」を入力してください。`);
    set(out, value);
  }
  for (const [id, key, part] of TIME_GLOBALS) {
    const value = element(id).value;
    if (!value) throw new Error("AM/PM/終日の時間帯をすべて入力してください。");
    out[key][part] = value;
  }
  out.timetree_calendar_code = element("g-calendar-code").value.trim();
}

// ───── 従業員 ─────
async function loadWorkers() {
  const response = await fetch(`/data/workers.json?v=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`従業員一覧を取得できません（${response.status}）。`);
  const result = await response.json();
  if (!Array.isArray(result)) throw new Error("従業員一覧の形式が不正です。");
  workers = result;
}

async function loadEmployees() {
  const token = await ensureToken();
  if (!token) throw new Error("ログインの期限が切れました。再ログインしてください。");
  const response = await fetch(`${USERS_API_BASE_URL.replace(/\/+$/, "")}/shift-employees`, {
    cache: "no-store", headers: { Authorization: `Bearer ${token}` },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `従業員一覧を取得できません（${response.status}）。`);
  if (!Array.isArray(result.employees)) throw new Error("従業員一覧の形式が不正です。");
  employees = result.employees;
}

function renderEmployees() {
  const list = element("employee-list");
  list.replaceChildren();
  const labels = { active: "在籍", on_leave: "休職", retired: "退職" };
  const sortedEmployees = [...employees];
  if (employeeSortDirection) {
    sortedEmployees.sort((a, b) => {
      const first = (a.employeeNumber || "").trim();
      const second = (b.employeeNumber || "").trim();
      if (!first || !second) return first ? -1 : second ? 1 : 0;
      return employeeSortDirection * first.localeCompare(second, "ja", { numeric: true, sensitivity: "base" });
    });
  }
  for (const employee of sortedEmployees) {
    const row = document.createElement("tr");
    const number = document.createElement("td");
    number.textContent = employee.employeeNumber || "—";
    const nameCell = document.createElement("td");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = employee.displayName || employee.username;
    button.addEventListener("click", () => {
      if (dirty) {
        alert("未保存の全体設定または連携・対象の変更があります。保存するか、読み直してから個別設定を開いてください。");
        return;
      }
      openDetails(employee);
    });
    nameCell.appendChild(button);
    const state = document.createElement("td");
    state.textContent = labels[employee.employmentStatus] || "不明";
    row.append(number, nameCell, state);
    list.appendChild(row);
  }
  const unresolved = cfg.staff.filter(member => !member.login || !employees.some(employee => employee.username === member.login));
  const duplicate = employees.filter(employee => cfg.staff.filter(member => member.login === employee.username).length > 1);
  const issues = [];
  if (unresolved.length) issues.push(`未連携または従業員が見つからない設定が${unresolved.length}件`);
  if (duplicate.length) issues.push(`複数の設定が紐づく従業員が${duplicate.length}人`);
  element("employee-list-note").textContent = issues.length
    ? `${issues.join("、")}あります。「連携・対象の管理」で確認してください。` : "";
}

function updateEmployeeSortButton() {
  const button = element("employee-number-sort");
  button.textContent = `従業員番号 ${employeeSortDirection === 1 ? "▲" : employeeSortDirection === -1 ? "▼" : "⇅"}`;
  button.setAttribute("aria-label", `従業員番号で並び替え${employeeSortDirection ? (employeeSortDirection === 1 ? "（昇順）" : "（降順）") : ""}`);
  const heading = button.closest("th");
  if (employeeSortDirection) heading.setAttribute("aria-sort", employeeSortDirection === 1 ? "ascending" : "descending");
  else heading.removeAttribute("aria-sort");
}

function setupEmployeeSort() {
  const savedSort = loadSortPreference(EMPLOYEE_SORT_KEY, ["employeeNumber"]);
  employeeSortDirection = savedSort?.direction || 0;
  updateEmployeeSortButton();
  element("employee-number-sort").addEventListener("click", () => {
    employeeSortDirection = employeeSortDirection === 1 ? -1 : 1;
    updateEmployeeSortButton();
    renderEmployees();
    element("employee-sort-status").textContent = saveSortPreference(EMPLOYEE_SORT_KEY, {
      field: "employeeNumber", direction: employeeSortDirection,
    }) ? "" : "並び替えましたが、このブラウザーに並び順を保存できませんでした。";
  });
}

function workerByLogin(loginName) {
  return workers.find((w) => w.name === loginName);
}

function employmentBadge(loginName) {
  if (!loginName) return ['⚪ 未紐づけ', ""];
  const worker = workerByLogin(loginName);
  if (!worker) return ["⚠ アカウントが見つかりません", "warn"];
  if (worker.active !== false && worker.availableForWork === false) return ["🟡 勤務対象外", "warn"];
  return worker.active === false || worker.employmentStatus === "retired"
    ? ["🔴 退職済み", "retired"]
    : ["🟢 在籍中", "active"];
}

function staffCard(member) {
  const card = document.createElement("div");
  card.className = "staff-card";
  staffRows.set(card, member);
  const row = document.createElement("div");
  row.className = "cfg-employee-row";
  const name = document.createElement("span");
  name.className = "cfg-employee-name";
  name.textContent = member.name;
  const label = document.createElement("label");
  label.className = "cfg-label";
  label.textContent = "ログイン連携";
  const select = document.createElement("select");
  select.className = "login-select";
  select.dataset.field = "login";
  select.setAttribute("aria-label", `${member.name}のログイン連携`);
  const addOption = (value, text) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    select.appendChild(option);
  };
  addOption("", "（未選択）");
  if (member.login && !workerByLogin(member.login)) {
    addOption(member.login, `${member.login}（アカウントが見つかりません）`);
  }
  for (const worker of workers) addOption(worker.name, `${worker.display || worker.name}（${worker.name}）`);
  select.value = member.login || "";
  label.appendChild(select);
  const badge = document.createElement("span");
  badge.dataset.field = "badge";
  const updateBadge = () => {
    const [text, kind] = employmentBadge(select.value);
    badge.textContent = text;
    badge.className = `emp-badge ${kind}`;
  };
  updateBadge();
  select.addEventListener("change", updateBadge);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "danger-btn cfg-remove";
  remove.textContent = "シフト対象から外す";
  remove.addEventListener("click", () => {
    if (confirm(`「${member.name}」をシフト対象から外しますか？\n（「保存する」を押すまで確定しません）`)) {
      card.remove();
      dirty = true;
    }
  });
  row.appendChild(name);
  row.appendChild(label);
  row.appendChild(badge);
  row.appendChild(remove);
  card.appendChild(row);
  return card;
}

function renderStaff() {
  const list = element("staff-list");
  list.innerHTML = "";
  for (const member of cfg.staff) list.appendChild(staffCard(member));
}

function collectStaff() {
  return [...element("staff-list").querySelectorAll(".staff-card")].map(card => ({
    ...staffRows.get(card),
    login: card.querySelector('[data-field="login"]').value || "",
  }));
}

// ───── 読み込み・保存 ─────
async function load() {
  status("読み込み中…");
  element("retry-load").hidden = true;
  element("config-area").hidden = true;
  await loadWorkers();
  await loadEmployees();
  cfg = await api("/shift/config");
  if (typeof cfg._revision !== "string" || !cfg._revision) {
    throw new Error("設定のリビジョンがありません。シフトAPIの更新を確認してください。");
  }
  renderGlobals();
  renderStaff();
  renderEmployees();
  dirty = false;
  element("save").disabled = false;
  element("config-area").hidden = false;
  status("");
}

function reportLoadError(error) {
  status(error.message, true);
  element("retry-load").hidden = false;
}

// 在籍状況（workers.json）との同期：退職済みに紐づく従業員を一覧から外す
function syncEmployment() {
  const cards = [...element("staff-list").querySelectorAll(".staff-card")];
  const unlinked = [];
  const targets = cards.filter((card) => {
    const loginName = card.querySelector('[data-field="login"]').value;
    if (!loginName) {
      unlinked.push(staffRows.get(card).name);
      return false;
    }
    const worker = workerByLogin(loginName);
    return worker?.active === false || worker?.employmentStatus === "retired";
  });
  if (!targets.length) {
    alert("退職済みの従業員はいません。在籍状況と一致しています。"
      + (unlinked.length ? `\n※未紐づけ: ${unlinked.join("、")}（ログイン連携を設定すると自動で判定できます）` : ""));
    return;
  }
  const names = targets.map((card) => staffRows.get(card).name).join("、");
  if (!confirm(`退職済みの ${names} をシフト対象から外しますか？\n（「保存する」を押すまで確定しません）`)) return;
  for (const card of targets) card.remove();
  dirty = true;
  element("save-result").textContent = `🔄 ${names} を外しました。「保存する」で確定してください。`;
}

async function save() {
  if (element("save").disabled) return;
  if (typeof cfg?._revision !== "string" || !cfg._revision) {
    element("save-result").textContent = "⚠ 設定のリビジョンがありません。読み直してください。";
    return;
  }
  element("save").disabled = true;
  let saved = false;
  element("save-result").textContent = "";
  try {
    const out = JSON.parse(JSON.stringify(cfg));
    collectGlobals(out);
    out.staff = collectStaff();
    if (!confirm("設定を保存しますか？（保存前の設定は自動でバックアップされます）")) return;
    const result = await api("/shift/config", { body: out });
    saved = true;
    if (typeof result.revision !== "string" || !result.revision) {
      throw new Error("保存結果のリビジョンがありません。読み直して保存状態を確認してください。");
    }
    out._revision = result.revision;
    cfg = out;
    dirty = false;
    renderEmployees();
    element("save-result").textContent = `✅ 保存しました（従業員${result.staff}人）。`;
    await showSaveResult(`設定を保存しました（従業員${result.staff}人）。`);
    await offerRegenerate();
  } catch (error) {
    element("save-result").textContent = `⚠ ${error.message}`;
    await showSaveResult(`${saved ? "設定は保存済みですが、後続処理を確認できません。" : "設定の保存を確認できません。入力は残しています。"}\n${error.message}`);
  } finally { element("save").disabled = false; }
}

// 保存後、最新月のシフト案の再計算を提案する
async function offerRegenerate() {
  let month = "";
  try {
    const result = await api("/shift/months");
    month = result.months[0] || "";
  } catch (error) {
    console.warn("months load failed", error);
  }
  if (!month) return;
  if (!confirm(`${month} のシフト案を、新しい設定でいま再計算しますか？（約1分）`)) {
    element("save-result").textContent += " 次回の自動生成（毎月26日）から反映されます。";
    return;
  }
  const result = await api("/shift/regenerate", { body: { month } });
  element("save-result").textContent += ` 🔄 ${month} の再計算を開始しました。${result.note || ""}`;
}

window.addEventListener("DOMContentLoaded", async () => {
  const ok = await verifyLocalAuth();
  if (!ok) return;
  if (!["admin", "family"].includes(window.currentRole)) {
    alert("このページは admin / family のみアクセスできます");
    location.href = "/index.html";
    return;
  }
  renderHeader({ adminPage: true });
  element("access-link").hidden = window.currentRole !== "admin";
  setupSmartBackButton({ elementId: "config-back", fallbackPath: "/admin/shift/index.html" });
  element("page-area").hidden = false;
  setupEmployeeSort();
  openDetails = initializeEmployeeDetails({
    shiftOnly: true,
    onShiftSaved: async () => {
      element("save").disabled = true;
      try {
        await load();
      } catch (error) {
        reportLoadError(error);
        throw new Error(`個別設定は保存済みですが、画面を更新できません。読み直してください。${error.message}`);
      }
    },
  });
  element("config-area").addEventListener("input", () => { dirty = true; });
  element("config-area").addEventListener("change", () => { dirty = true; });
  element("login").addEventListener("click", () => login(`/admin/shift/config.html${location.search}`));
  element("save").addEventListener("click", save);
  element("reload").addEventListener("click", () => load().catch(reportLoadError));
  element("retry-load").addEventListener("click", () => load().catch(reportLoadError));
  element("sync-employment").addEventListener("click", syncEmployment);
  if (!hasSession()) {
    element("login-area").hidden = false;
    return;
  }
  try {
    await load();
  } catch (error) {
    if (!hasSession()) {
      element("login-area").hidden = false;
      status("");
      return;
    }
    reportLoadError(error);
  }
});
