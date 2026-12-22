import { WORK_TYPES, loadOverviewMonth, clearOverview, summarizeWork } from "./overview-data.js?v=20261223-1";
import { classifyWeather, weatherIcon } from "/common/weather/weather.js?v=1";
import { listUndatedWorkSources } from "./work-summary.js?v=20261223-1";
import { diaryWorkers } from "./participation.js?v=20261108-saved-fold-1";

const escape = value => String(value ?? "").replace(/[&<>"']/g,
  char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const typeByKey = Object.fromEntries(WORK_TYPES.map(type => [type.key, type]));
const allTypes = WORK_TYPES.map(type => type.key);
const duration = value => `${Math.floor(value / 60)}時間${value % 60 ? `${value % 60}分` : ""}`;
const rangeMinutes = group => {
  if (!group.start || !group.end) return null;
  const toMinutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  return toMinutes(group.end) - toMinutes(group.start);
};
const two = value => String(value).padStart(2, "0");
const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};
const validMonth = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const validDate = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
};
function shiftMonth(ym, amount) {
  const [year, month] = ym.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1 + amount, 1));
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}`;
}
const monthLabel = ym => `${Number(ym.slice(0, 4))}年${Number(ym.slice(5, 7))}月`;
function dayLabel(date) {
  const day = new Date(`${date}T00:00:00Z`);
  return `${monthLabel(date.slice(0, 7))}${Number(date.slice(8))}日（${"日月火水木金土"[day.getUTCDay()]}）`;
}

const weatherCache = new Map();
async function weatherYear(year) {
  if (!weatherCache.has(year)) {
    weatherCache.set(year, (async () => {
      const response = await fetch(`/data/weather/${year}.json`, { cache: "no-store" });
      if (response.status === 404) return {};
      if (!response.ok) throw new Error(`気象データを取得できません（${response.status}）。`);
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("気象データの形式が不正です。");
      return data;
    })());
  }
  try { return await weatherCache.get(year); }
  catch (error) { weatherCache.delete(year); throw error; }
}
function numeric(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function weatherFor(row) {
  if (!row || typeof row !== "object") return null;
  const precip = numeric(row.precip);
  const sunshine = numeric(row.sunshine);
  const type = precip === null || sunshine === null ? "" : classifyWeather(precip, sunshine);
  return { precip, sunshine, type, tmax: numeric(row.tmax), tmin: numeric(row.tmin) };
}
function weatherText(weather, error = false) {
  if (error) return "気象を取得できません";
  if (!weather) return "気象未取得";
  const type = weather.type ? `${weatherIcon(weather.type)} ${weather.type}` : "天気判定不可";
  return `${type} / 降水量 ${weather.precip === null ? "未記録" : `${weather.precip}mm`}`;
}
function renderWeather(weather, error) {
  return `<a class="ov-weather" href="/weather/index.html" title="天候詳細を見る。天気は降水量・日照時間による簡易判定です。"><span>${escape(weatherText(weather, error))}</span>
    ${weather ? `<span>最高 ${weather.tmax ?? "未記録"}℃ / 最低 ${weather.tmin ?? "未記録"}℃ / 日照 ${weather.sunshine ?? "未記録"}時間</span>` : ""}</a>`;
}
function names(value) {
  return (Array.isArray(value) ? value : [value]).map(item => String(item || "").trim()).filter(Boolean).join("／");
}
function renderWorkers(group) {
  const participation = group.participation && typeof group.participation === "object" ? group.participation : {};
  const workers = [...new Set([...diaryWorkers(group.workers), ...Object.keys(participation)])];
  if (!workers.length) return `<p>従事者：未入力</p>${!Object.hasOwn(group, "participation") && group.start && group.end ? "<p>人別の参加時間は未記録です。</p>" : ""}`;
  const preview = `${workers.slice(0, 2).join("／")}${workers.length > 2 ? ` ほか${workers.length - 2}人` : ""}`;
  const people = workers.map(worker => {
    const ranges = participation[worker];
    const time = Array.isArray(ranges) && ranges.length
      ? ranges.map(range => `${escape(range.start)}〜${escape(range.end)}`).join("・") : "未記録";
    return `<li>${escape(worker)}：${time}</li>`;
  }).join("");
  return `<details class="ov-workers"><summary>従事者：${escape(preview)}</summary><ul>${people}</ul></details>`;
}
function harvestQuantity(group, logs, groups = [group]) {
  const items = group.items || [];
  const raw = group.rawItems || [];
  if (!items.length || items.some(item => !item.sourceKey || !raw.some(row => row.sourceKey === item.sourceKey))) return null;
  const harvest = raw.filter(item => item.folder === "harvest");
  if (!harvest.length) return null;
  const unique = [...new Set(harvest.map(item => item.logIndex))];
  if (unique.some(index => !Number.isInteger(index) || groups.some(other =>
    other !== group && (other.rawItems || []).some(item => item.folder === "harvest" && item.logIndex === index)))) return null;
  const amounts = unique.map(index => numeric(logs[index]?.data?.amount));
  if (amounts.some(value => value === null || value < 0)) return null;
  return amounts.reduce((sum, amount) => sum + amount, 0);
}
function currentUrl(state) {
  const params = new URLSearchParams({ ym: state.ym, mode: state.mode, date: state.date,
    types: state.selected.length ? state.selected.join(",") : "none" });
  return `/schedule/monthly-work/index.html?${params}`;
}
function diaryLink(date, state, mode = "view") {
  const params = new URLSearchParams({ date, mode, return: currentUrl(state) });
  return `/diary/index.html?${params}`;
}

export async function mountDiaryOverview(host, { compact = false } = {}) {
  const params = new URLSearchParams(location.search);
  const date = !compact && validDate(params.get("date") || "") ? params.get("date") : today();
  const ym = !compact && validMonth(params.get("ym") || "") ? params.get("ym") : date.slice(0, 7);
  const modes = ["single", "around2", "sameMonth", "latest4"];
  const mode = !compact && modes.includes(params.get("mode")) ? params.get("mode") : "single";
  const rawTypes = !compact ? params.get("types") : null;
  const selected = rawTypes === "none" ? [] : rawTypes
    ? rawTypes.split(",").filter(key => typeByKey[key]) : [...allTypes];
  const state = { date, ym, mode, selected, tab: "day", months: {}, weather: {}, weatherErrors: new Set(), undated: [], indexUpdated: "" };
  let generation = 0;

  function syncUrl() {
    if (!compact) history.replaceState(null, "", currentUrl(state));
  }
  async function visibleMonths() {
    if (state.mode === "single") return [state.ym];
    if (state.mode === "around2") return [-2, -1, 0, 1, 2].map(n => shiftMonth(state.ym, n));
    const response = await fetch("/data/monthly-work-index.json", { cache: "no-store" });
    if (!response.ok) throw new Error(`過去の表示月を取得できません（${response.status}）。`);
    const summary = await response.json();
    if (!summary?.months || typeof summary.months !== "object" || Array.isArray(summary.months)) {
      throw new Error("過去の表示月の形式が不正です。");
    }
    state.indexUpdated = typeof summary.lastUpdated === "string" ? summary.lastUpdated : "";
    const available = Object.keys(summary.months).filter(validMonth).sort().reverse();
    if (state.mode === "latest4") return available.slice(0, 4);
    return [...new Set([state.ym, ...available.filter(value => value.slice(5) === state.ym.slice(5))])].sort();
  }
  function selectedGroups(day) {
    return (day?.groups || []).filter(group => group.types.some(key => state.selected.includes(key)));
  }
  function calendar(ym) {
    const month = state.months[ym] || {};
    const currentDate = today();
    const [year, number] = ym.split("-").map(Number);
    const first = new Date(Date.UTC(year, number - 1, 1)).getUTCDay();
    const count = new Date(Date.UTC(year, number, 0)).getUTCDate();
    const cells = Array.from({ length: first }, () => '<span class="ov-empty"></span>');
    for (let day = 1; day <= count; day++) {
      const date = `${ym}-${two(day)}`;
      const isToday = date === currentDate;
      const record = month[date];
      const groups = selectedGroups(record);
      const grouped = WORK_TYPES.map(type => ({ ...type, count: groups.filter(group => group.types.includes(type.key)).length }))
        .filter(type => type.count);
      const labels = grouped.slice(0, compact ? 2 : 3).map(type => {
        let detail = "";
        if (state.selected.length > 0 && state.selected.length <= 2) {
          if (type.key === "harvest") {
            const amounts = groups.filter(group => group.types.includes("harvest")).map(group => harvestQuantity(group, record.logs, record.groups));
            detail = amounts.some(amount => amount === null) ? " 数量未確認" : ` ${amounts.reduce((sum, amount) => sum + amount, 0)}基`;
          } else detail = ` ${type.count}件`;
        }
        return `<span class="ov-tag ov-${type.tone}">${escape(type.label)}${detail}</span>`;
      }).join("");
      const extra = grouped.length > (compact ? 2 : 3) ? '<span class="ov-more">ほか</span>' : "";
      const weather = weatherFor(state.weather[ym.slice(0, 4)]?.[date]);
      const precip = weather?.precip;
      const weatherShort = weather ? `${weather.type ? weatherIcon(weather.type) : ""}${precip === null ? "" : `${precip}mm`}` : "";
      const status = record?.state === "error" ? '<span class="ov-status ov-error">取得エラー</span>'
        : record?.state === "pending" ? '<span class="ov-status">日誌未保存</span>' : "";
      cells.push(`<button type="button" class="ov-day${isToday ? " is-today" : ""}${date === state.date ? " is-selected" : ""}" data-date="${date}" aria-label="${escape(dayLabel(date))}${isToday ? " 今日" : ""}${record?.state === "error" ? " 取得エラー" : ""}"${isToday ? ' aria-current="date"' : ""} aria-pressed="${date === state.date}"><span class="ov-day-head"><span class="ov-day-number"><strong>${day}</strong>${isToday ? '<span class="ov-today-label" aria-hidden="true">今日</span>' : ""}</span><small>${escape(weatherShort)}</small></span>${labels}${extra}${status}</button>`);
    }
    return `<section class="ov-month"><h2>${escape(monthLabel(ym))}</h2><div class="ov-calendar"><div class="ov-weekdays">${"日月火水木金土".split("").map(d => `<span>${d}</span>`).join("")}</div><div class="ov-grid">${cells.join("")}</div></div></section>`;
  }
  function dayPanel() {
    const day = state.months[state.date.slice(0, 7)]?.[state.date];
    if (!day) return `<p>選択日のデータを確認できません。月を選び直してください。</p>`;
    if (day.state === "error") return `<p role="alert">作業日誌を確認できません。記録の有無は判定していません。${escape(day.error?.message || "")}</p><button type="button" data-action="retry">再試行</button><div class="ov-actions"><a href="${escape(diaryLink(state.date, state, window.currentRole === "admin" ? "edit" : "view"))}">日別日誌で確認</a></div>`;
    const groups = selectedGroups(day);
    const cards = groups.map(group => {
      const tone = typeByKey[group.types.find(type => state.selected.includes(type))]?.tone || "other";
      const amount = group.types.includes("harvest") ? harvestQuantity(group, day.logs, day.groups) : null;
      const quantity = group.types.includes("harvest") ? (amount === null ? "収穫数量未確認" : `${amount}基`) : "";
      const time = group.start && group.end ? `${group.start}〜${group.end}` : "未入力";
      const items = (group.items || []).length > 1
        ? `<details><summary>作業の内訳</summary><ul>${group.items.map(item => `<li>${escape(item.type || item.workType || "作業")}：${escape(names(item.field) || "圃場未入力")}</li>`).join("")}</ul></details>` : "";
      const simultaneous = group.simultaneous?.length
        ? `<details><summary>同時施肥の内容</summary><ul>${group.simultaneous.map(item => {
          const entries = (item.distributed || []).filter(entry => String(entry.field || "").normalize("NFKC").trim() === String(item.field || "").normalize("NFKC").trim());
          const amounts = entries.map(entry => {
            const amount = numeric(entry.amount_kg);
            return `${entry.name || entry.fertilizer_id || "肥料"} ${amount === null || amount < 0 ? "未記録" : `${amount}kg`}`;
          }).join("／") || "使用量未記録";
          return `<li>${escape(item.field || "圃場未入力")}：${escape(amounts)}</li>`;
        }).join("")}</ul></details>` : "";
      return `<article class="ov-work ov-${tone}"><strong>${escape(group.type || group.workType || "作業")}</strong>${group.simultaneous?.length ? "（同時施肥あり）" : ""}<p>圃場：${escape(names(group.field) || "未入力")}${quantity ? ` / ${escape(quantity)}` : ""}</p><p>時間：${escape(time)}</p>${renderWorkers(group)}
        ${group.machine ? `<p>機械：${escape(group.machine)}</p>` : ""}
        ${items}${simultaneous}</article>`;
    }).join("");
    const status = { saved: "日誌保存済み", pending: "作業ログから表示（日誌未保存）", empty: "記録なし" }[day.state];
    const weather = weatherFor(state.weather[state.date.slice(0, 4)]?.[state.date]);
    const weatherError = state.weatherErrors.has(state.date.slice(0, 4));
    return `<div class="ov-detail-heading"><h2>${escape(dayLabel(state.date))}</h2>${renderWeather(weather, weatherError)}</div><p class="ov-muted">${status}</p>
      ${cards || `<p>${day.groups.length ? "選択した作業はありません。" : "作業記録はありません。"}</p>`}
      ${day.diary?.memo ? `<p class="ov-memo"><strong>日誌メモ：</strong> ${escape(day.diary.memo)}</p>` : ""}
      <div class="ov-day-actions"><a class="ov-primary" href="${escape(diaryLink(state.date, state, window.currentRole === "admin" ? "edit" : "view"))}">${window.currentRole === "admin" ? "日別日誌を編集" : "日別日誌を開く"}</a>
      <nav class="ov-related-links" aria-label="関連する予定・計画">
      <a href="/schedule/daily-plan/index.html?date=${state.date}">この日の作業予定</a>
      <a href="/schedule/work-plan/index.html?ym=${state.date.slice(0, 7)}">この月の作業計画</a></nav></div>`;
  }
  function analysisPanel() {
    if (!state.selected.length || state.selected.length > 2) return '<p>作業を１〜２種類選択すると分析を表示します。</p>';
    const ym = state.date.slice(0, 7);
    const data = state.months[ym];
    if (!data) return "<p>分析対象の月を取得できません。</p>";
    let summary;
    try { summary = summarizeWork(data, state.selected); }
    catch (error) {
      console.error("[diary-overview] analysis failed", error);
      return '<p role="alert">入力された時間を確認できないため、分析を表示できません。日別日誌で確認してください。</p>';
    }
    const labels = state.selected.map(key => typeByKey[key].label).join("・");
    const caution = summary.failedDays ? `<p class="ov-warning">${summary.failedDays}日分を取得できないため、確認できた分のみ表示しています。</p>` : "";
    if (state.tab === "labor") {
      const max = Math.max(1, ...summary.participants.map(person => person.minutes));
      const people = summary.participants.map(person => `<li>${escape(person.name)}：${person.minutes ? duration(person.minutes) : "時間未記録"}${person.missing ? `（${person.missing}作業で時間未記録）` : ""}${person.minutes ? `<span class="ov-bar" aria-hidden="true"><span style="width:${person.minutes / max * 100}%"></span></span>` : ""}</li>`).join("");
      return `<h2>${escape(monthLabel(ym))}の労務分析</h2><p>${escape(labels)} / 人別の入力済み参加時間</p>${caution}
        <p>同じ人の同日の重複時間は除いています。勤務・給与の時間ではありません。</p>${summary.unknownWorkers ? `<p>${summary.unknownWorkers}件は作業者未入力です。</p>` : ""}<ul>${people || "<li>人別の参加時間はありません。</li>"}</ul>`;
    }
    const rows = summary.rows.map(({ date, group }) => `<li><button type="button" data-date="${date}">${escape(dayLabel(date))}</button> ${escape(group.type || "作業")}：${group.start && group.end ? `${escape(group.start)}〜${escape(group.end)}` : "時間未入力"}</li>`).join("");
    const daily = new Map();
    for (const { date, group } of summary.rows) {
      const entry = daily.get(date) || { minutes: 0, missing: 0 };
      const value = rangeMinutes(group);
      if (value === null) entry.missing++;
      else entry.minutes += value;
      daily.set(date, entry);
    }
    const max = Math.max(1, ...[...daily.values()].map(item => item.minutes));
    const bars = [...daily].map(([date, item]) => `<li>${escape(dayLabel(date))}：${item.minutes ? duration(item.minutes) : "時間未入力"}${item.missing ? `（未入力${item.missing}件）` : ""}${item.minutes ? `<span class="ov-bar" aria-hidden="true"><span style="width:${item.minutes / max * 100}%"></span></span>` : ""}</li>`).join("");
    const links = state.selected.map(key => typeByKey[key]).filter(type => type.href)
      .map(type => `<a href="${type.href}">${escape(type.label)}の${type.key === "harvest" ? "KPI" : "一覧"}を見る</a>`).join(" ");
    return `<h2>${escape(monthLabel(ym))}の作業分析</h2><p>${escape(labels)}</p>${caution}
      <p>実施 ${summary.dayCount}日 / ${summary.rows.length}件 / 作業時間の延べ ${summary.workMinutes ? duration(summary.workMinutes) : "未入力"}（入力済み分）</p>
      ${summary.missingWorkTimes ? `<p>${summary.missingWorkTimes}件は作業時間未入力です。</p>` : ""}
      <p class="ov-muted">作業ごとの時間を合計しています。重複する時間を含み、実働時間ではありません。</p>
      ${bars ? `<h3>日別の入力済み作業時間</h3><ul>${bars}</ul>` : ""}
      <ul class="ov-analysis-list">${rows || "<li>選択した作業はありません。</li>"}</ul><div class="ov-actions">${links}</div>`;
  }
  function render() {
    const monthCards = Object.keys(state.months).sort().map(calendar).join("") || "<p>表示できる月がありません。</p>";
    const tab = compact ? "" : `<nav class="ov-tabs" aria-label="詳細の種類">
      ${[["day", "日別日誌"], ["work", "作業分析"], ["labor", "労務分析"]].map(([key, label]) => `<button type="button" data-tab="${key}" aria-pressed="${state.tab === key}">${label}</button>`).join("")}</nav>`;
    host.innerHTML = `<div class="ov-root${compact ? " ov-compact" : ""}">
      <header class="ov-header"><h1>作業日誌</h1>${compact ? `<a href="${escape(currentUrl(state))}">作業日誌を開く</a>` : ""}</header>
      ${state.undated.length ? `<details class="ov-muted"><summary>日付を確認できない記録があります</summary><p>${state.undated.map(item => `${escape(item.label)} ${item.count}件`).join("、")}は日付を確認できないためカレンダーに表示できません。</p></details>` : ""}
      ${["sameMonth", "latest4"].includes(state.mode) ? `<p class="ov-muted">登録済みの月を表示しています。月の一覧が最新でない場合があります。${state.indexUpdated ? `（一覧更新：${escape(state.indexUpdated)}）` : ""}</p>` : ""}
      <div class="ov-controls"><button type="button" data-action="previous">前月</button><label><span>基準月</span><input type="month" data-month value="${state.ym}"></label><button type="button" data-action="next">翌月</button>
      ${compact ? "" : `<label><span>表示</span><select data-mode><option value="single"${state.mode === "single" ? " selected" : ""}>１か月</option><option value="around2"${state.mode === "around2" ? " selected" : ""}>前後２か月</option><option value="sameMonth"${state.mode === "sameMonth" ? " selected" : ""}>各年の同じ月</option><option value="latest4"${state.mode === "latest4" ? " selected" : ""}>登録済みの直近４か月</option></select></label>`}</div>
      ${compact ? "" : `<div class="ov-filter-controls"><button type="button" data-action="filter">作業を絞り込む</button><span>${state.selected.length === allTypes.length ? "すべて表示中" : `選択 ${state.selected.length}種類`}</span></div>`}
      <div class="ov-layout"><div class="ov-months">${monthCards}</div><aside class="ov-detail">${tab}<div aria-live="polite">${state.tab === "day" || compact ? dayPanel() : analysisPanel()}</div></aside></div>
      <dialog class="ov-filter"><form method="dialog"><h2>作業を絞り込む</h2><p>${escape(monthLabel(state.date.slice(0, 7)))}の日誌カード数</p>
      ${[["start", "栽培開始"], ["soil", "土づくり"], ["care", "管理"], ["supply", "資材"], ["harvest", "収穫"], ["other", "その他"]].map(([tone, label]) => `<fieldset class="ov-filter-group"><legend>${label}</legend><div class="ov-options">${WORK_TYPES.filter(type => type.tone === tone).map(type => {
        const month = state.months[state.date.slice(0, 7)] || {};
        const count = Object.values(month).reduce((sum, day) => sum + (day.groups || []).filter(group => group.types.includes(type.key)).length, 0);
        return `<label><input type="checkbox" name="type" value="${type.key}"${state.selected.includes(type.key) ? " checked" : ""}><span class="ov-tag ov-${type.tone}">${escape(type.label)}</span><span>${count}件</span></label>`;
      }).join("")}</div></fieldset>`).join("")}
      ${Object.values(state.months[state.date.slice(0, 7)] || {}).some(day => day.state === "error") ? '<p class="ov-warning">取得できた日だけの件数です。</p>' : ""}
      <div class="ov-actions"><button type="button" data-action="select-all">すべて選択</button><button type="button" data-action="clear">クリア</button><button value="cancel">キャンセル</button><button value="apply">適用</button></div></form></dialog></div>`;
  }
  async function refresh() {
    const seq = ++generation;
    syncUrl();
    host.innerHTML = '<p role="status">作業日誌を読み込み中…</p>';
    try {
      const months = await visibleMonths();
      if (!months.includes(state.date.slice(0, 7))) state.date = `${months.includes(state.ym) ? state.ym : months[0] || state.ym}-01`;
      const years = [...new Set(months.map(month => month.slice(0, 4)))];
      const [monthResults, weatherResults] = await Promise.all([
        Promise.all(months.map(async month => [month, await loadOverviewMonth(month)])),
        Promise.all(years.map(async year => {
          try { return [year, await weatherYear(year), false]; }
          catch (error) { console.error("[diary-overview] weather failed", year, error); return [year, {}, true]; }
        }))
      ]);
      const undated = await listUndatedWorkSources();
      if (seq !== generation) return;
      state.months = Object.fromEntries(monthResults);
      state.weather = Object.fromEntries(weatherResults.map(([year, data]) => [year, data]));
      state.weatherErrors = new Set(weatherResults.filter(([, , failed]) => failed).map(([year]) => year));
      state.undated = undated;
      syncUrl();
      render();
    } catch (error) {
      if (seq !== generation) return;
      console.error("[diary-overview] load failed", error);
      host.innerHTML = `<p role="alert">作業日誌を取得できません。記録の有無は確認できません。${escape(error.message)}</p><button type="button" data-action="retry">再試行</button><button type="button" data-action="single">１か月表示に戻る</button>`;
    }
  }
  host.addEventListener("click", event => {
    const dateButton = event.target.closest("[data-date]");
    if (dateButton && validDate(dateButton.dataset.date)) {
      state.date = dateButton.dataset.date;
      if (state.tab !== "day") state.tab = "day";
      syncUrl();
      render();
      if (matchMedia("(max-width: 760px)").matches) host.querySelector(".ov-detail")?.scrollIntoView({ behavior: "smooth" });
      return;
    }
    const tab = event.target.closest("[data-tab]");
    if (tab) { state.tab = tab.dataset.tab; render(); return; }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "previous" || action === "next") {
      state.ym = shiftMonth(state.ym, action === "previous" ? -1 : 1);
      state.date = `${state.ym}-01`;
      void refresh();
    } else if (action === "filter") host.querySelector(".ov-filter")?.showModal();
    else if (action === "retry") { clearOverview(); weatherCache.clear(); void refresh(); }
    else if (action === "single") { state.mode = "single"; void refresh(); }
    else if (action === "select-all" || action === "clear") {
      host.querySelectorAll('.ov-filter input[name="type"]').forEach(input => { input.checked = action === "select-all"; });
    }
  });
  host.addEventListener("change", event => {
    if (event.target.matches("[data-month]") && validMonth(event.target.value)) {
      state.ym = event.target.value; state.date = `${state.ym}-01`; void refresh();
    } else if (event.target.matches("[data-mode]")) {
      state.mode = event.target.value; void refresh();
    }
  });
  host.addEventListener("close", event => {
    const dialog = event.target;
    if (!dialog.matches(".ov-filter") || dialog.returnValue !== "apply") return;
    state.selected = [...dialog.querySelectorAll('input[name="type"]:checked')].map(input => input.value);
    syncUrl(); render();
  }, true);
  await refresh();
}
