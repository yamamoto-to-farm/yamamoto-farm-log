import { config } from "/photos/config.js";
import { ensureToken } from "/photos/auth.js?v=20261207-cognito-groups";
import { lineApi } from "/admin/message/line.js";
import { readStaffCard } from "/admin/shift/staff-fields.js?v=1";

const el = id => document.getElementById(id);

async function shiftApi(path, body) {
  const token = await ensureToken();
  if (!token) throw new Error("ログインが切れています。再ログインしてください。");
  const response = await fetch(`${config.api}${path}`, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || `シフトAPIエラー（${response.status}）。`);
  return result;
}

function todayInJapan() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = name => parts.find(item => item.type === name).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function initializeEmployeeDetails({ request, renderTemporaryPassword, shiftOnly = false, onShiftSaved = () => {} }) {
  const dialog = el("employee-detail-dialog");
  const form = el("detail-shift-form");
  const choice = el("detail-shift-choice");
  const field = name => form.querySelector(`[data-field="${name}"]`);
  const tabs = shiftOnly ? ["shift"] : ["shift", "line", "password"];
  let account, cfg, member, selected, dirty, busy, activeTab;

  function notice(tab, message, error = false) {
    const target = el(`detail-${tab}-status`);
    target.textContent = message;
    target.classList.toggle("error", error);
  }

  async function run(tab, task) {
    if (busy) return;
    busy = true;
    dialog.inert = true;
    try { await task(); }
    catch (error) {
      console.error(`詳細設定（${tab}）に失敗しました:`, error);
      notice(tab, error.message, true);
    } finally {
      dialog.inert = false;
      busy = false;
    }
  }

  function showTab(tab) {
    activeTab = tab;
    for (const name of tabs) {
      const active = name === tab;
      if (!shiftOnly) {
        el(`detail-tab-${name}`).setAttribute("aria-selected", String(active));
        el(`detail-tab-${name}`).tabIndex = active ? 0 : -1;
      }
      el(`detail-${name}`).hidden = !active;
    }
    el("detail-shift-reload").hidden = tab !== "shift";
    el("detail-shift-save").hidden = tab !== "shift" || form.hidden;
    if (tab === "line" && member === undefined) void run("line", loadLine);
  }

  for (const name of shiftOnly ? [] : tabs) {
    const button = el(`detail-tab-${name}`);
    button.addEventListener("click", () => showTab(name));
    button.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.indexOf(name);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      showTab(tabs[next]);
      el(`detail-tab-${tabs[next]}`).focus();
    });
  }

  function fillStaff(staff) {
    field("name").value = staff.name || "";
    field("hourly").value = staff.hourly ?? cfg.base_hourly;
    field("target").value = staff.target_days ?? "";
    field("protected").checked = Boolean(staff.protected);
    field("match").value = (staff.match || []).join(", ");
    field("latest").value = Object.entries(staff.latest_end || {}).map(([day, time]) => `${day}:${time}`).join(", ");
    field("unavailable").value = (staff.unavailable_days_of_month || []).join(", ");
    for (const box of form.querySelectorAll('[data-field="wd"]')) {
      box.checked = (staff.fixed_weekdays || []).includes(box.value);
    }
    form.hidden = false;
    el("detail-shift-save").hidden = activeTab !== "shift";
    dirty = false;
  }

  async function loadShift() {
    notice("shift", "読み込み中…");
    form.hidden = true;
    el("detail-shift-save").hidden = true;
    el("detail-shift-link").hidden = true;
    el("detail-shift-choice-area").hidden = true;
    const result = await shiftApi("/shift/config");
    if (!Array.isArray(result.staff) || typeof result._revision !== "string" || !result._revision) {
      throw new Error("シフト設定の形式または競合防止のリビジョンが不正です。APIの更新を確認してください。");
    }
    cfg = result;
    const linked = cfg.staff.map((staff, index) => ({ staff, index }))
      .filter(item => item.staff.login === account.username);
    if (linked.length > 1) {
      notice("shift", "同じアカウントに複数の従業員が紐づいています。シフト運用設定で重複を解消してください。", true);
      return;
    }
    if (linked.length === 1) {
      selected = String(linked[0].index);
      fillStaff(linked[0].staff);
      notice("shift", "この従業員の労働条件等を設定します。");
      return;
    }
    choice.replaceChildren();
    const addOption = (value, text) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = text;
      choice.appendChild(option);
    };
    addOption("", "選択してください");
    const unlinked = cfg.staff.map((staff, index) => ({ staff, index })).filter(item => !item.staff.login);
    for (const { staff, index } of unlinked) addOption(String(index), staff.name);
    choice.value = "";
    selected = "";
    dirty = false;
    el("detail-shift-inherit").hidden = unlinked.length === 0;
    el("detail-shift-link").hidden = false;
    notice("shift", "シフト設定はまだありません。シフト対象の場合は設定を追加してください。");
  }

  el("detail-shift-add").addEventListener("click", () => {
    selected = "new";
    fillStaff({ name: account.displayName || account.username, hourly: cfg.base_hourly });
    el("detail-shift-link").hidden = true;
    notice("shift", "シフト設定を入力し、保存してください。");
  });
  el("detail-shift-inherit").addEventListener("click", () => {
    el("detail-shift-choice-area").hidden = false;
    choice.focus();
  });
  choice.addEventListener("change", () => {
    selected = choice.value;
    if (!selected) return;
    fillStaff(cfg.staff[Number(selected)]);
    el("detail-shift-link").hidden = true;
    notice("shift", "引き継ぐ設定を確認し、保存してください。");
  });
  form.addEventListener("input", () => { dirty = true; });
  form.addEventListener("change", () => { dirty = true; });
  el("detail-shift-reload").addEventListener("click", () => {
    if (dirty && !confirm("入力したシフト設定を破棄して読み直しますか？")) return;
    void run("shift", loadShift);
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void run("shift", async () => {
      const out = structuredClone(cfg);
      const index = selected === "new" ? -1 : Number(selected);
      if (!selected || (index !== -1 && (!out.staff[index]
          || (out.staff[index].login && out.staff[index].login !== account.username)))) {
        throw new Error("スタッフの紐づけを確認してから読み直してください。");
      }
      const staff = { ...readStaffCard(form, index === -1 ? {} : out.staff[index]), login: account.username };
      if (index === -1) out.staff.push(staff);
      else out.staff[index] = staff;
      if (!confirm(`${staff.name} のシフト設定を保存しますか？ 保存前の設定はバックアップされます。`)) return;
      const result = await shiftApi("/shift/config", out);
      if (typeof result.revision !== "string" || !result.revision) {
        throw new Error("保存結果のリビジョンを確認できません。読み直して保存状態を確認してください。");
      }
      out._revision = result.revision;
      cfg = out;
      selected = String(index === -1 ? out.staff.length - 1 : index);
      el("detail-shift-link").hidden = true;
      dirty = false;
      await onShiftSaved();
      notice("shift", "保存しました。次回の自動生成（毎月26日）から反映されます。");
      let months;
      try { months = await shiftApi("/shift/months"); }
      catch (error) {
        console.error("シフトの月一覧を取得できません:", error);
        notice("shift", `設定は保存済みですが、再計算対象を確認できませんでした。${error.message}`, true);
        return;
      }
      const month = months.months?.[0];
      if (month && confirm(`${month} のシフト案を新しい設定でいま再計算しますか？（約1分）`)) {
        try {
          await shiftApi("/shift/regenerate", { month });
          notice("shift", `設定を保存し、${month} の再計算を開始しました。`);
        } catch (error) {
          console.error("シフトの再計算を開始できません:", error);
          notice("shift", `設定は保存済みですが、再計算の開始を確認できません。${error.message}`, true);
        }
      }
    });
  });

  async function loadLine() {
    notice("line", "読み込み中…");
    member = undefined;
    el("detail-line-state").textContent = "状態を取得中です。";
    for (const action of ["issue", "approve", "unlink"]) el(`detail-line-${action}`).hidden = true;
    const result = await lineApi(null, null, todayInJapan());
    if (!Array.isArray(result.members)) throw new Error("LINE登録状態の形式が不正です。");
    member = result.members.find(item => item.worker === account.username) || null;
    const available = Boolean(member);
    el("detail-line-state").textContent = !available
      ? "LINE連携の対象外です。有効な従業員・家族のプロフィールを確認してください。"
      : member.linked ? `${member.blocked ? "ブロック検知・送信停止" : "登録済み"}：${member.display_name || ""}`
        : member.pending ? `承認待ち：LINE表示名「${member.pending.display_name}」` : "未登録";
    el("detail-line-issue").hidden = !available || member.linked;
    el("detail-line-approve").hidden = !available || !member.pending;
    el("detail-line-unlink").hidden = !available || !(member.linked || member.pending);
    notice("line", "");
  }

  if (!shiftOnly) {
    el("detail-line-reload").addEventListener("click", () => void run("line", loadLine));
    for (const action of ["issue", "approve", "unlink"]) {
      el(`detail-line-${action}`).addEventListener("click", () => void run("line", async () => {
        if (!member) throw new Error("LINE登録状態を再取得してください。");
        if (action === "issue" && (member.pending || member.expires_at * 1000 > Date.now())
            && !confirm(`${member.name}さんの登録コードを発行し直しますか？以前のコード・承認待ちは無効になります。`)) return;
        if (action === "approve" && (!member.pending
            || !confirm(`${member.name}さんのLINE表示名が「${member.pending.display_name}」であることを、本人に確認しましたか？`))) return;
        if (action === "unlink" && !confirm(`${member.name}さんのLINE登録・承認待ちを解除します。未送信の連絡は停止されます。よろしいですか？`)) return;
        const pendingId = member.pending?.id;
        member = undefined;
        for (const button of ["issue", "approve", "unlink"]) el(`detail-line-${button}`).hidden = true;
        el("detail-line-code").value = "";
        el("detail-line-code-area").hidden = true;
        let result;
        try {
          result = await lineApi(action, { worker: account.username, pending_id: pendingId, confirm: true });
        } catch (error) {
          throw new Error(`LINE操作の結果を確認できません。状態を再取得してください。${error.message}`);
        }
        if (action === "issue") {
          if (typeof result.registration_message !== "string" || !result.registration_message) {
            throw new Error("登録メッセージを受け取れませんでした。状態を確認して再発行してください。");
          }
          el("detail-line-code").value = result.registration_message;
          el("detail-line-code-area").hidden = false;
        }
        try {
          await loadLine();
          notice("line", action === "issue" ? "登録メッセージを発行しました。" : "LINE連携を更新しました。");
        } catch (error) {
          console.error("LINE登録状態を再取得できません:", error);
          notice("line", `操作は受け付けられましたが、状態を再取得できません。${error.message}`, true);
        }
      }));
    }
    el("detail-line-copy").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(el("detail-line-code").value);
        notice("line", "登録メッセージをコピーしました。");
      } catch (error) {
        console.error("登録メッセージのコピーに失敗しました:", error);
        notice("line", "コピーできませんでした。表示中のメッセージを手動でコピーしてください。", true);
      }
    });

    el("detail-password-reset").addEventListener("click", () => void run("password", async () => {
      if (!confirm(`${account.username} のパスワードを再設定し、既存セッションを失効しますか？`)) return;
      el("detail-password-result").replaceChildren();
      let result;
      try {
        result = await request(`/users/${encodeURIComponent(account.username)}/temporary-password`, { method: "POST" });
      } catch (error) {
        throw new Error(`${error.message} 状態を確認し、必要ならもう一度再発行してください。`);
      }
      if (typeof result.temporaryPassword !== "string" || !result.temporaryPassword) {
        throw new Error("仮パスワードを受け取れませんでした。状態を確認し、必要ならもう一度再発行してください。");
      }
      renderTemporaryPassword(account.username, result.temporaryPassword, el("detail-password-result"),
        (message, error) => notice("password", message, error));
      notice("password", result.warning || "仮パスワードを再発行しました。本人に渡してください。", Boolean(result.warning));
    }));
  }

  function canClose() {
    if (busy) return false;
    if (dirty && !confirm("未保存のシフト設定を破棄しますか？")) return false;
    if (!shiftOnly && el("detail-password-result").childElementCount
        && !confirm("仮パスワードは再表示できません。控えましたか？")) return false;
    return true;
  }
  el("detail-close").addEventListener("click", () => { if (canClose()) dialog.close(); });
  dialog.addEventListener("cancel", event => { if (!canClose()) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    if (!shiftOnly) {
      el("detail-password-result").replaceChildren();
      el("detail-line-code").value = "";
      el("detail-line-code-area").hidden = true;
    }
    cfg = null;
    member = undefined;
    account = null;
    dirty = false;
  });

  return selectedAccount => {
    account = selectedAccount;
    member = undefined;
    cfg = null;
    selected = "";
    dirty = false;
    el("detail-account").textContent = shiftOnly ? account.displayName || account.username : `${account.displayName || account.username}（${account.username}）`;
    if (!shiftOnly) {
      notice("password", "");
      notice("line", "");
      el("detail-line-state").textContent = "";
      for (const action of ["issue", "approve", "unlink"]) el(`detail-line-${action}`).hidden = true;
    }
    showTab("shift");
    dialog.showModal();
    void run("shift", loadShift);
  };
}
