import { verifyLocalAuth } from "/common/ui.js";
import { ensureToken, ADMIN_ACCESS_CACHE_KEY } from "/photos/auth.js?v=20261207-account-cache-1";
import { renderHeader } from "/common/header.js?v=1.1";
import { loadSortPreference, saveSortPreference } from "/common/sort-preference.js?v=1";
import { USERS_API_BASE_URL } from "./users-api-config.js";
import { initializeEmployeeDetails } from "./employee-details.js?v=20261208-detail-layout-1";

const ROLE_LABELS = {
  admin: "管理者",
  family: "家族",
  worker: "従業員"
};
const EMPLOYMENT_LABELS = { active: "在籍", on_leave: "休職", retired: "退職" };
const SORT_LABELS = { employeeNumber: "従業員番号", role: "権限", employmentStatus: "在籍状態" };
const SORT_PREFERENCE_KEY = "yamamoto-farm.sort.admin-access.v1";

function updateRetiredVisibility(list, showRetired, emptyMessage) {
  const rows = [...list.querySelectorAll("tr[data-retired]")];
  for (const row of rows) row.hidden = !showRetired && row.dataset.retired === "true";
  emptyMessage.hidden = rows.length === 0 || rows.some(row => !row.hidden);
}

window.addEventListener("DOMContentLoaded", async () => {
  const authenticated = await verifyLocalAuth();
  if (!authenticated) return;
  if (window.currentRole !== "admin") {
    alert("このページは管理者のみ利用できます");
    location.href = "/admin/index.html";
    return;
  }

  renderHeader({ adminPage: true });
  document.getElementById("page-area").style.display = "block";

  const list = document.getElementById("employee-list");
  const showRetired = document.getElementById("show-retired-users");
  const noVisibleUsers = document.getElementById("no-visible-users");
  const status = document.getElementById("users-status");
  const lastUpdated = document.getElementById("users-last-updated");
  const createForm = document.getElementById("create-user-form");
  const createButton = document.getElementById("create-user-btn");
  const createDialog = document.getElementById("create-user-dialog");
  const closeCreateButton = document.getElementById("close-create-user-btn");
  const createStatus = document.getElementById("create-user-status");
  const passwordResult = document.getElementById("temporary-password-result");
  const accountStatusDialog = document.getElementById("account-status-dialog");
  const accountStatusForm = document.getElementById("account-status-form");
  const statusUsername = document.getElementById("status-username");
  const statusEnabled = document.getElementById("status-enabled");
  const statusMessage = document.getElementById("account-status-message");
  const statusSave = document.getElementById("save-account-status-btn");
  const statusClose = document.getElementById("close-account-status-btn");
  let accounts = [];
  let updatedAt = null;
  let cacheWarning = "";
  let cacheStored = false;
  let requestGeneration = 0;
  let pendingMutations = 0;
  const cacheOwner = window.currentHuman;
  const authSessionId = localStorage.getItem("authSessionId");
  const savedSort = loadSortPreference(SORT_PREFERENCE_KEY, Object.keys(SORT_LABELS));
  let sortField = savedSort?.field || "";
  let sortDirection = savedSort?.direction || 1;

  showRetired.addEventListener("click", () => {
    const pressed = showRetired.getAttribute("aria-pressed") !== "true";
    showRetired.setAttribute("aria-pressed", String(pressed));
    updateRetiredVisibility(list, pressed, noVisibleUsers);
  });

  document.getElementById("open-create-user-btn").addEventListener("click", () => {
    createStatus.textContent = "";
    createDialog.showModal();
  });
  closeCreateButton.addEventListener("click", () => createDialog.close());
  createDialog.addEventListener("cancel", event => {
    if (createButton.disabled) event.preventDefault();
  });

  document.getElementById("open-account-status-btn").addEventListener("click", () => {
    statusUsername.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "選択してください";
    statusUsername.appendChild(placeholder);
    for (const account of accounts) {
      const option = document.createElement("option");
      option.value = account.username;
      option.textContent = `${account.displayName || account.username}（${account.username}・${account.enabled ? "有効" : "無効"}）`;
      statusUsername.appendChild(option);
    }
    statusEnabled.value = "true";
    statusMessage.textContent = accounts.length ? "" : "アカウントがありません。一覧を再読み込みしてください。";
    accountStatusDialog.showModal();
  });
  statusUsername.addEventListener("change", () => {
    const account = accounts.find(item => item.username === statusUsername.value);
    statusMessage.textContent = "";
    if (account) statusEnabled.value = String(account.enabled);
  });
  statusClose.addEventListener("click", () => accountStatusDialog.close());
  accountStatusDialog.addEventListener("cancel", event => {
    if (statusSave.disabled) event.preventDefault();
  });

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.style.color = isError ? "#b42318" : "";
  }

  function showLastUpdated(fromCache = false, stale = false) {
    const time = updatedAt === null ? "未取得" : new Date(updatedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    lastUpdated.textContent = `最終取得：${time}${fromCache ? "（キャッシュ表示）" : ""}。`
      + (stale ? "変更結果が未確認です。再読込してください。" : "別の場所での変更は「Cognitoから再読込」で反映されます。")
      + (cacheWarning ? ` ${cacheWarning}` : "");
  }

  function discardCache() {
    requestGeneration++;
    try {
      sessionStorage.removeItem(ADMIN_ACCESS_CACHE_KEY);
      cacheStored = false;
    } catch (error) {
      console.warn("従業員一覧キャッシュを削除できません:", error);
      cacheWarning = "ブラウザーのキャッシュを削除できませんでした。";
      showLastUpdated(false, true);
      if (cacheStored) throw new Error("古いキャッシュを削除できないため変更できません。ブラウザーの設定を確認してください。");
    }
    showLastUpdated(false, true);
  }

  function readCache() {
    if (!cacheOwner || !authSessionId) {
      cacheWarning = "ログインセッションを確認できないため、キャッシュを利用しません。";
      return null;
    }
    try {
      const raw = sessionStorage.getItem(ADMIN_ACCESS_CACHE_KEY);
      if (!raw) return null;
      const cached = JSON.parse(raw);
      if (cached.owner !== cacheOwner || cached.sessionId !== authSessionId) {
        sessionStorage.removeItem(ADMIN_ACCESS_CACHE_KEY);
        return null;
      }
      if (!Number.isFinite(cached.updatedAt) || cached.updatedAt <= 0 ||
          !Array.isArray(cached.users) || !cached.users.every(account =>
            account && typeof account.username === "string" && typeof account.enabled === "boolean" &&
            typeof account.displayName === "string" && typeof account.employeeNumber === "string" &&
            typeof account.profileComplete === "boolean" &&
            ["admin", "family", "worker", null].includes(account.role) &&
            ["assigned", "unassigned", "ambiguous"].includes(account.roleState) &&
            Object.hasOwn(EMPLOYMENT_LABELS, account.employmentStatus))) {
        throw new Error("従業員一覧キャッシュの形式が不正です。");
      }
      cacheStored = true;
      return cached;
    } catch (error) {
      console.warn("従業員一覧キャッシュを読み込めません:", error);
      cacheWarning = "キャッシュを利用できないため、Cognitoから取得します。";
      return null;
    }
  }

  function writeCache(users, timestamp) {
    if (!cacheOwner || !authSessionId || pendingMutations) return;
    try {
      sessionStorage.setItem(ADMIN_ACCESS_CACHE_KEY, JSON.stringify({
        owner: cacheOwner, sessionId: authSessionId, updatedAt: timestamp, users
      }));
      cacheStored = true;
      cacheWarning = "";
    } catch (error) {
      console.warn("従業員一覧キャッシュを保存できません:", error);
      cacheWarning = "ブラウザーにキャッシュできませんでした。次回は再取得します。";
    }
  }

  async function request(path, options = {}) {
    const baseUrl = String(USERS_API_BASE_URL || "").replace(/\/+$/, "");
    if (!baseUrl) {
      throw new Error("ユーザー管理APIが未設定です。SAMスタックをデプロイし、users-api-config.jsを設定してください。");
    }
    const token = await ensureToken();
    if (!token) throw new Error("ログインが切れています。再ログインしてください。");

    const mutatingAccounts = options.method === "PATCH" || (options.method === "POST" && path === "/users");
    if (mutatingAccounts) {
      discardCache();
      pendingMutations++;
    }
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...options.headers
        },
        cache: "no-store"
      });
      const text = await response.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(`ユーザー管理APIの応答が不正です（HTTP ${response.status}）。`);
      }
      if (!response.ok) throw new Error(data.error || `ユーザー管理APIに失敗しました（HTTP ${response.status}）。`);
      return data;
    } finally {
      if (mutatingAccounts) {
        pendingMutations--;
        discardCache();
      }
    }
  }

  const openEmployeeDetails = initializeEmployeeDetails({ request, renderTemporaryPassword });

  function createCell(row, value, label) {
    const cell = document.createElement("td");
    cell.dataset.label = label;
    cell.textContent = value;
    row.appendChild(cell);
    return cell;
  }

  function makeRoleSelect(account) {
    const select = document.createElement("select");
    select.className = "form-input";
    const options = [["", account.roleState === "ambiguous" ? "権限重複（選択してください）" : "権限未設定"], ...Object.entries(ROLE_LABELS)];
    for (const [value, label] of options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = account.role || "";
    return select;
  }

  function sortRows() {
    const body = list.querySelector("tbody");
    if (!body || !sortField) return;
    const rows = [...body.querySelectorAll("tr")];
    function sortValue(row) {
      const input = row.querySelector(`[data-sort-field="${sortField}"]`);
      return input.tagName === "SELECT" ? input.selectedOptions[0]?.textContent || "" : input.value.trim();
    }
    rows.sort((a, b) => {
      const first = sortValue(a), second = sortValue(b);
      if (!first || !second) return first ? -1 : second ? 1 : 0;
      return sortDirection * first.localeCompare(second, "ja", { numeric: true, sensitivity: "base" });
    });
    body.append(...rows);
    for (const button of document.querySelectorAll("[data-sort]")) {
      const selected = button.dataset.sort === sortField;
      button.textContent = (button.dataset.sortLabel || SORT_LABELS[button.dataset.sort]) + (selected ? (sortDirection === 1 ? " ▲" : " ▼") : " ⇅");
      button.setAttribute("aria-label", `${SORT_LABELS[button.dataset.sort]}で並び替え${selected ? (sortDirection === 1 ? "（昇順）" : "（降順）") : ""}`);
      const th = button.closest("th");
      if (th) {
        if (selected) th.setAttribute("aria-sort", sortDirection === 1 ? "ascending" : "descending");
        else th.removeAttribute("aria-sort");
      }
    }
  }

  function chooseSort(field) {
    if (sortField === field) sortDirection *= -1;
    else { sortField = field; sortDirection = 1; }
    sortRows();
    if (!saveSortPreference(SORT_PREFERENCE_KEY, { field: sortField, direction: sortDirection })) {
      setStatus("並び替えましたが、このブラウザーに並び順を保存できませんでした。", true);
    }
  }

  document.querySelectorAll("#account-mobile-sort [data-sort]").forEach(button => {
    button.addEventListener("click", () => chooseSort(button.dataset.sort));
  });

  function renderAccounts(items) {
    list.replaceChildren();
    noVisibleUsers.hidden = true;
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "info-line";
      empty.textContent = "Cognitoユーザーはまだ登録されていません。";
      list.appendChild(empty);
      return;
    }

    const table = document.createElement("table");
    table.className = "employee-table account-table";
    const thead = document.createElement("thead");
    const heading = document.createElement("tr");
    for (const [label, field] of [
      ["従業員番号", "employeeNumber"], ["表示名", ""], ["Cognitoユーザー名", ""],
      ["権限（Cognitoグループ）", "role"], ["在籍状態", "employmentStatus"], ["操作", ""]
    ]) {
      const th = document.createElement("th");
      th.scope = "col";
      if (field) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "account-sort-button";
        button.dataset.sort = field;
        button.dataset.sortLabel = label;
        button.textContent = `${label} ⇅`;
        button.setAttribute("aria-label", `${SORT_LABELS[field]}で並び替え`);
        button.addEventListener("click", () => chooseSort(field));
        th.appendChild(button);
      } else th.textContent = label;
      heading.appendChild(th);
    }
    thead.appendChild(heading);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const account of items) {
      const row = document.createElement("tr");
      row.className = "employee-row";
      row.dataset.retired = String(!account.enabled);

      const numberCell = document.createElement("td");
      numberCell.dataset.label = "従業員番号";
      const numberInput = document.createElement("input");
      numberInput.className = "form-input";
      numberInput.dataset.sortField = "employeeNumber";
      numberInput.setAttribute("aria-label", `${account.username} の従業員番号`);
      numberInput.maxLength = 64;
      numberInput.value = account.employeeNumber || "";
      numberCell.appendChild(numberInput);
      row.appendChild(numberCell);

      const displayCell = document.createElement("td");
      displayCell.dataset.label = "表示名";
      const displayInput = document.createElement("input");
      displayInput.className = "form-input employee-display";
      displayInput.setAttribute("aria-label", `${account.username} の表示名`);
      displayInput.maxLength = 100;
      displayInput.value = account.displayName || "";
      displayInput.placeholder = account.profileComplete ? "" : "プロフィール未登録";
      displayCell.appendChild(displayInput);
      row.appendChild(displayCell);

      createCell(row, account.username, "Cognitoユーザー名");

      const roleCell = document.createElement("td");
      roleCell.dataset.label = "権限（Cognitoグループ）";
      const roleSelect = makeRoleSelect(account);
      roleSelect.dataset.sortField = "role";
      roleSelect.setAttribute("aria-label", `${account.username} の権限`);
      roleCell.appendChild(roleSelect);
      if (account.roleState === "ambiguous") {
        const note = document.createElement("small");
        note.textContent = "複数のアプリ権限グループに所属しています";
        roleCell.appendChild(note);
      }
      row.appendChild(roleCell);

      const employmentCell = document.createElement("td");
      employmentCell.dataset.label = "在籍状態";
      const employmentSelect = document.createElement("select");
      employmentSelect.className = "form-input";
      employmentSelect.dataset.sortField = "employmentStatus";
      employmentSelect.setAttribute("aria-label", `${account.username} の在籍状態`);
      for (const [value, label] of Object.entries(EMPLOYMENT_LABELS)) {
        if (account.enabled && value === "retired" || !account.enabled && value !== "retired") continue;
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        employmentSelect.appendChild(option);
      }
      employmentSelect.value = account.enabled ? account.employmentStatus : "retired";
      employmentSelect.disabled = !account.enabled;
      employmentCell.appendChild(employmentSelect);
      row.appendChild(employmentCell);

      const actionCell = document.createElement("td");
      actionCell.dataset.label = "操作";
      const actions = document.createElement("div");
      actions.className = "account-actions";
      const saveButton = document.createElement("button");
      saveButton.type = "button";
      saveButton.className = "secondary-btn";
      saveButton.textContent = "保存";
      saveButton.addEventListener("click", async () => {
        const displayName = displayInput.value.trim();
        const role = roleSelect.value;
        const employeeNumber = numberInput.value.trim();
        const employmentStatus = employmentSelect.value;
        if (!account.profileComplete && !displayName) {
          setStatus(`「${account.username}」の表示名を入力してください。`, true);
          return;
        }
        if (account.enabled && !role) {
          setStatus(`「${account.username}」を有効にする前にCognitoの権限を設定してください。`, true);
          return;
        }

        const changes = {};
        if (displayName !== account.displayName) changes.displayName = displayName;
        if (role && role !== account.role) changes.role = role;
        if (employeeNumber !== (account.employeeNumber || "")) changes.employeeNumber = employeeNumber;
        if (account.enabled && employmentStatus !== account.employmentStatus) changes.employmentStatus = employmentStatus;
        if (!Object.keys(changes).length) {
          setStatus("変更はありません。");
          return;
        }
        const roleChanged = Boolean(changes.role);
        const message = roleChanged
            ? "Cognitoグループを変更し、既存セッションを失効します。続けますか？"
            : "プロフィールを更新します。続けますか？";
        if (!confirm(message)) return;

        saveButton.disabled = true;
        try {
          const result = await request(`/users/${encodeURIComponent(account.username)}`, {
            method: "PATCH",
            body: JSON.stringify(changes)
          });
          try {
            await reloadUsers(false);
            setStatus(result.warning || "Cognitoアカウントを更新しました。", Boolean(result.warning));
          } catch (error) {
            console.error("Cognitoユーザー一覧の更新に失敗しました:", error);
            setStatus(`Cognitoアカウントは更新されましたが、一覧を更新できませんでした: ${error.message}`, true);
          }
        } catch (error) {
          console.error("Cognitoアカウントの更新に失敗しました:", error);
          setStatus(error.message, true);
        } finally {
          saveButton.disabled = false;
        }
      });
      const detailButton = document.createElement("button");
      detailButton.type = "button";
      detailButton.className = "secondary-btn";
      detailButton.textContent = "詳細設定";
      detailButton.addEventListener("click", () => openEmployeeDetails(account));
      actions.append(detailButton, saveButton);
      actionCell.appendChild(actions);
      row.appendChild(actionCell);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    list.appendChild(table);
    updateRetiredVisibility(list, showRetired.getAttribute("aria-pressed") === "true", noVisibleUsers);
    sortRows();
  }

  async function reloadUsers(showLoading = true) {
    const generation = ++requestGeneration;
    if (showLoading) setStatus("Cognitoユーザーを読み込んでいます…");
    const result = await request("/users");
    if (generation !== requestGeneration) throw new Error("更新中に一覧が変更されました。もう一度再読込してください。");
    if (!Array.isArray(result.users)) throw new Error("Cognitoユーザー一覧の形式が不正です。");
    accounts = result.users;
    updatedAt = Date.now();
    writeCache(accounts, updatedAt);
    renderAccounts(accounts);
    showLastUpdated(false, Boolean(pendingMutations));
    if (showLoading) setStatus(`${result.users.length} 件のCognitoユーザーを読み込みました。`);
    return result.users;
  }

  function renderTemporaryPassword(username, password, target = passwordResult, report = setStatus) {
    target.replaceChildren();
    const panel = document.createElement("div");
    panel.className = "sub-card";
    const title = document.createElement("h3");
    title.textContent = "仮パスワード（今回のみ表示）";
    const note = document.createElement("p");
    note.textContent = `${username} さんに別経路で渡してください。再表示はできません。`;
    const value = document.createElement("code");
    value.textContent = password;
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "secondary-btn";
    copyButton.textContent = "コピー";
    copyButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(password);
        report("仮パスワードをクリップボードにコピーしました。");
      } catch (error) {
        console.error("仮パスワードのコピーに失敗しました:", error);
        report("コピーできませんでした。表示中のパスワードを手動で控えてください。", true);
      }
    });
    panel.append(title, note, value, document.createTextNode(" "), copyButton);
    target.appendChild(panel);
  }

  accountStatusForm.addEventListener("submit", async event => {
    event.preventDefault();
    const account = accounts.find(item => item.username === statusUsername.value);
    if (!account) {
      statusMessage.textContent = "アカウントを選択してください。";
      return;
    }
    const enabled = statusEnabled.value === "true";
    if (enabled === account.enabled) {
      statusMessage.textContent = "利用状態に変更はありません。";
      return;
    }
    const message = enabled
      ? `${account.displayName || account.username} の利用を有効にし、在籍状態を在籍に戻しますか？`
      : `${account.displayName || account.username} の利用を無効にし、退職扱いにしますか？ アカウントと記録は削除されません。`;
    if (!confirm(message)) return;
    statusSave.disabled = true;
    statusClose.disabled = true;
    statusMessage.textContent = "";
    try {
      const result = await request(`/users/${encodeURIComponent(account.username)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled })
      });
      accountStatusDialog.close();
      try {
        await reloadUsers(false);
        setStatus(result.warning || "利用状態を更新しました。", Boolean(result.warning));
      } catch (error) {
        console.error("Cognitoユーザー一覧の更新に失敗しました:", error);
        setStatus(`利用状態は更新されましたが、一覧を更新できませんでした: ${error.message}`, true);
      }
    } catch (error) {
      console.error("利用状態の更新に失敗しました:", error);
      statusMessage.textContent = error.message;
    } finally {
      statusSave.disabled = false;
      statusClose.disabled = false;
    }
  });

  createForm.addEventListener("submit", async event => {
    event.preventDefault();
    const employeeNumber = document.getElementById("new-employee-number").value.trim();
    const username = document.getElementById("new-username").value.trim();
    const displayName = document.getElementById("new-display-name").value.trim();
    const role = document.getElementById("new-role").value;
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(username)) {
      createStatus.textContent = "識別名は半角英数字・._- で入力してください。";
      return;
    }
    if (!displayName || displayName.length > 100 || !role) {
      createStatus.textContent = "表示名と権限を入力してください。";
      return;
    }
    if (employeeNumber.length > 64) {
      createStatus.textContent = "従業員番号は64文字以内で入力してください。";
      return;
    }
    if (!confirm(`${displayName}（${username}）をCognitoに作成し、${ROLE_LABELS[role]}権限を設定しますか？`)) return;

    createButton.disabled = true;
    closeCreateButton.disabled = true;
    createStatus.textContent = "";
    try {
      const result = await request("/users", {
        method: "POST",
        body: JSON.stringify({ username, displayName, role, employeeNumber })
      });
      if (typeof result.temporaryPassword !== "string" || !result.temporaryPassword) {
        throw new Error("ユーザーは作成されましたが、仮パスワードを受け取れませんでした。管理者がCognitoで再設定してください。");
      }
      renderTemporaryPassword(username, result.temporaryPassword);
      createForm.reset();
      createDialog.close();
      passwordResult.scrollIntoView({ behavior: "smooth", block: "center" });
      setStatus("Cognitoユーザーを作成しました。仮パスワードを本人に渡してください。");
      try {
        await reloadUsers(false);
      } catch (error) {
        console.error("Cognitoユーザー一覧の更新に失敗しました:", error);
        setStatus(`ユーザーは作成されましたが、一覧を更新できませんでした: ${error.message}`, true);
      }
    } catch (error) {
      console.error("Cognitoユーザーの作成に失敗しました:", error);
      createStatus.textContent = error.message;
    } finally {
      createButton.disabled = false;
      closeCreateButton.disabled = false;
    }
  });

  document.getElementById("reload-users-btn").addEventListener("click", async () => {
    try {
      await reloadUsers();
    } catch (error) {
      console.error("Cognitoユーザー一覧の読込に失敗しました:", error);
      if (updatedAt === null) showLastUpdated();
      setStatus(error.message, true);
    }
  });

  try {
    const cached = readCache();
    if (cached) {
      accounts = cached.users;
      updatedAt = cached.updatedAt;
      renderAccounts(accounts);
      showLastUpdated(true);
      setStatus(`${accounts.length} 件のCognitoユーザーをキャッシュから表示しています。`);
    } else {
      await reloadUsers();
    }
  } catch (error) {
    console.error("Cognitoユーザー一覧の読込に失敗しました:", error);
    if (updatedAt === null) showLastUpdated();
    setStatus(error.message, true);
  }
});
