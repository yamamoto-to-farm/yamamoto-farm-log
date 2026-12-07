import { verifyLocalAuth } from "/common/ui.js";
import { ensureToken } from "/photos/auth.js?v=20261207-cognito-groups";
import { renderHeader } from "/common/header.js?v=1.1";
import { USERS_API_BASE_URL } from "./users-api-config.js";

const ROLE_LABELS = {
  admin: "管理者",
  family: "家族",
  worker: "従業員"
};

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
  const status = document.getElementById("users-status");
  const createForm = document.getElementById("create-user-form");
  const createButton = document.getElementById("create-user-btn");
  const createDialog = document.getElementById("create-user-dialog");
  const closeCreateButton = document.getElementById("close-create-user-btn");
  const createStatus = document.getElementById("create-user-status");
  const passwordResult = document.getElementById("temporary-password-result");

  document.getElementById("open-create-user-btn").addEventListener("click", () => {
    createStatus.textContent = "";
    createDialog.showModal();
  });
  closeCreateButton.addEventListener("click", () => createDialog.close());
  createDialog.addEventListener("cancel", event => {
    if (createButton.disabled) event.preventDefault();
  });

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.style.color = isError ? "#b42318" : "";
  }

  async function request(path, options = {}) {
    const baseUrl = String(USERS_API_BASE_URL || "").replace(/\/+$/, "");
    if (!baseUrl) {
      throw new Error("ユーザー管理APIが未設定です。SAMスタックをデプロイし、users-api-config.jsを設定してください。");
    }
    const token = await ensureToken();
    if (!token) throw new Error("ログインが切れています。再ログインしてください。");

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
  }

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

  function renderAccounts(accounts) {
    list.replaceChildren();
    if (!accounts.length) {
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
    for (const label of ["表示名", "Cognitoユーザー名", "権限（Cognitoグループ）", "利用状態", "操作"]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      heading.appendChild(th);
    }
    thead.appendChild(heading);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const account of accounts) {
      const row = document.createElement("tr");
      row.className = "employee-row";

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
      roleSelect.setAttribute("aria-label", `${account.username} の権限`);
      roleCell.appendChild(roleSelect);
      if (account.roleState === "ambiguous") {
        const note = document.createElement("small");
        note.textContent = "複数のアプリ権限グループに所属しています";
        roleCell.appendChild(note);
      }
      row.appendChild(roleCell);

      const enabledCell = document.createElement("td");
      enabledCell.dataset.label = "利用状態";
      const enabledLabel = document.createElement("label");
      const enabledInput = document.createElement("input");
      enabledInput.type = "checkbox";
      enabledInput.checked = account.enabled;
      enabledLabel.append(enabledInput, document.createTextNode(account.enabled ? " 有効" : " 停止中"));
      enabledInput.addEventListener("change", () => {
        enabledLabel.lastChild.textContent = enabledInput.checked ? " 有効" : " 停止中";
      });
      enabledCell.appendChild(enabledLabel);
      row.appendChild(enabledCell);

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
        const enabled = enabledInput.checked;
        if (!account.profileComplete && !displayName) {
          setStatus(`「${account.username}」の表示名を入力してください。`, true);
          return;
        }
        if (enabled && !role) {
          setStatus(`「${account.username}」を有効にする前にCognitoの権限を設定してください。`, true);
          return;
        }

        const changes = {};
        if (displayName !== account.displayName) changes.displayName = displayName;
        if (role && role !== account.role) changes.role = role;
        if (enabled !== account.enabled) changes.enabled = enabled;
        if (!Object.keys(changes).length) {
          setStatus("変更はありません。");
          return;
        }
        const roleChanged = Boolean(changes.role);
        const disabling = changes.enabled === false;
        const message = disabling
          ? "このCognitoアカウントを無効化し、作業記録の表示名は保持します。続けますか？"
          : roleChanged
            ? "Cognitoグループを変更し、既存セッションを失効します。続けますか？"
            : "プロフィールを更新します。続けますか？";
        if (!confirm(message)) return;

        saveButton.disabled = true;
        try {
          const result = await request(`/users/${encodeURIComponent(account.username)}`, {
            method: "PATCH",
            body: JSON.stringify(changes)
          });
          await reloadUsers(false);
          setStatus(result.warning || "Cognitoアカウントを更新しました。");
        } catch (error) {
          console.error("Cognitoアカウントの更新に失敗しました:", error);
          setStatus(error.message, true);
        } finally {
          saveButton.disabled = false;
        }
      });
      actions.appendChild(saveButton);
      const resetButton = document.createElement("button");
      resetButton.type = "button";
      resetButton.className = "secondary-btn";
      resetButton.textContent = "仮パスワード再発行";
      resetButton.addEventListener("click", async () => {
        if (!confirm(`${account.username} のパスワードを再設定し、既存セッションを失効しますか？`)) return;
        resetButton.disabled = true;
        try {
          const result = await request(`/users/${encodeURIComponent(account.username)}/temporary-password`, {
            method: "POST"
          });
          if (typeof result.temporaryPassword !== "string" || !result.temporaryPassword) {
            throw new Error("仮パスワードを受け取れませんでした。もう一度再発行してください。");
          }
          renderTemporaryPassword(account.username, result.temporaryPassword);
          passwordResult.scrollIntoView({ behavior: "smooth", block: "center" });
          setStatus(result.warning || "仮パスワードを再発行しました。本人に渡してください。", Boolean(result.warning));
        } catch (error) {
          console.error("仮パスワードの再発行に失敗しました:", error);
          setStatus(`${error.message} 状態を確認し、必要ならもう一度再発行してください。`, true);
        } finally {
          resetButton.disabled = false;
        }
      });
      actions.appendChild(resetButton);
      actionCell.appendChild(actions);
      row.appendChild(actionCell);
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    list.appendChild(table);
  }

  async function reloadUsers(showLoading = true) {
    if (showLoading) setStatus("Cognitoユーザーを読み込んでいます…");
    const result = await request("/users");
    if (!Array.isArray(result.users)) throw new Error("Cognitoユーザー一覧の形式が不正です。");
    renderAccounts(result.users);
    if (showLoading) setStatus(`${result.users.length} 件のCognitoユーザーを読み込みました。`);
    return result.users;
  }

  function renderTemporaryPassword(username, password) {
    passwordResult.replaceChildren();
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
        setStatus("仮パスワードをクリップボードにコピーしました。");
      } catch (error) {
        console.error("仮パスワードのコピーに失敗しました:", error);
        setStatus("コピーできませんでした。表示中のパスワードを手動で控えてください。", true);
      }
    });
    panel.append(title, note, value, document.createTextNode(" "), copyButton);
    passwordResult.appendChild(panel);
  }

  createForm.addEventListener("submit", async event => {
    event.preventDefault();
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
    if (!confirm(`${displayName}（${username}）をCognitoに作成し、${ROLE_LABELS[role]}権限を設定しますか？`)) return;

    createButton.disabled = true;
    closeCreateButton.disabled = true;
    createStatus.textContent = "";
    try {
      const result = await request("/users", {
        method: "POST",
        body: JSON.stringify({ username, displayName, role })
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
      setStatus(error.message, true);
    }
  });

  try {
    await reloadUsers();
  } catch (error) {
    console.error("Cognitoユーザー一覧の読込に失敗しました:", error);
    setStatus(error.message, true);
  }
});
