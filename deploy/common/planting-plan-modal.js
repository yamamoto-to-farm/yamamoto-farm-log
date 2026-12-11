import { loadCSV, normalizeKeys } from "/common/csv.js?v=20260821-quote-fix";
import { printInline } from "/common/utils.js?v=20261210-3";
import { calcAreaTanFromPlantingRow } from "/performance/kpi-utils.js?v=20261001-1";
import { showPlantingDetailModal, showPlantingOutlookModal } from "/common/planting-detail.js?v=20261210-outlook-3";
import { OUTLOOK_STATUSES, escapeOutlookHtml as escape, ensureOutlookStyles, loadPlantingOutlooks,
  remainingForMonth, selectMonthlyPlantings } from "/common/planting-outlook.js?v=20261210-3";

export async function showMonthlyPlantingModal({ month, plantingRows, seedRows, weightRows, varieties = null,
  includeMoved = true, onSaved } = {}) {
  if (!["family", "admin"].includes(window.currentRole)) throw new Error("作付け一覧を表示する権限がありません。");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) throw new Error("対象月が不正です。");
  ensureOutlookStyles();
  document.getElementById("planting-plan-bg")?.remove();
  const origin = document.activeElement;
  const bg = document.createElement("div");
  bg.id = "planting-plan-bg";
  bg.className = "modal-bg";
  bg.innerHTML = `<div class="modal planting-plan-modal" role="dialog" aria-modal="true" aria-labelledby="planting-plan-title">
    <button class="modal-close" id="planting-plan-close" type="button" aria-label="閉じる">×</button>
    <div id="planting-plan-print"><h3 id="planting-plan-title">${escape(month)} 収穫予定の定植記録</h3>
      <p class="planting-outlook-note">${includeMoved ? "作付け計画の収穫予定または最新の収穫見込みが対象月の作付けです。" : "作付け計画の収穫予定月で集計しています。KPIの定植面積は変更しません。"} 定植日は定植情報、収穫見込み・残り見込み・作況・確認日は作況の確認・編集を開きます。</p>
      <p id="planting-plan-error" class="planting-outlook-error" role="status"></p>
      <div id="planting-plan-content" class="planting-plan-scroll" tabindex="0" role="region" aria-label="月別作付け一覧">読み込み中…</div>
    </div>
    <div class="modal-footer"><button id="planting-plan-reload" class="secondary-btn" type="button">一覧を再読込</button>
      <button id="planting-plan-print-btn" class="secondary-btn" type="button">印刷</button>
      <button id="planting-plan-done" class="secondary-btn" type="button">閉じる</button></div></div>`;
  document.body.appendChild(bg);
  const find = id => bg.querySelector(`#${id}`);
  const close = () => { bg.remove(); origin?.focus(); };
  find("planting-plan-close").onclick = find("planting-plan-done").onclick = close;
  bg.onclick = event => { if (event.target === bg) close(); };
  find("planting-plan-print-btn").onclick = () => printInline("#planting-plan-print", `${month} 収穫予定の定植記録`, {
    pageSize: "A4 landscape",
    extraCss: `
      #print-root > h1 { display: none; }
      #planting-plan-print, #planting-plan-content { overflow: visible !important; max-height: none !important; break-inside: auto !important; }
      #planting-plan-print .planting-monthly-table { width: 100%; table-layout: fixed; font-size: 9px; }
      #planting-plan-print .planting-monthly-table th, #planting-plan-print .planting-monthly-table td { padding: 3px; overflow-wrap: anywhere; }
      #planting-plan-print .planting-monthly-table tfoot { display: table-row-group; }
      #planting-plan-print .planting-plan-link { display: inline !important; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; }
    `,
  });
  let plantings = plantingRows, seeds = seedRows, weights = weightRows, outlooks = null, errors = [];
  const render = () => {
    if (!bg.isConnected) return;
    const scroll = find("planting-plan-content"), top = scroll.scrollTop, left = scroll.scrollLeft;
    const rows = selectMonthlyPlantings(plantings, outlooks || { lots: {} }, month, includeMoved)
      .filter(row => !varieties?.length || varieties.includes(row.variety));
    find("planting-plan-title").textContent = `${month} 収穫予定の定植記録（${rows.length}件）`;
    find("planting-plan-error").textContent = errors.join("\n");
    const total = rows.reduce((sum, row) => sum + calcAreaTanFromPlantingRow(row), 0);
    scroll.innerHTML = rows.length ? `<table class="planting-monthly-table"><thead><tr>
      <th>定植日</th><th>圃場・品種</th><th>播種日</th><th>株数</th><th>面積(反)</th><th>収穫予定(作付け計画)</th>
      <th>収穫見込み(月・週)</th><th>${escape(month)}の残り見込み(基)</th><th>作況</th><th>確認日</th>
      </tr></thead><tbody>${rows.map(row => {
      const record = outlooks?.lots[row.plantingRef];
      const remaining = outlooks && weights ? remainingForMonth(record, month, row.plantingRef, weights) : null;
      const remainingText = !outlooks || !weights ? "取得エラー"
        : !record ? "未入力" : record.status === "unconfirmed" ? "未確認"
        : remaining === null ? "基数未確認"
        : `${remaining.units.toLocaleString("ja-JP")}基${remaining.overrun ? "（見込み超過・要再確認）" : ""}`;
      const dates = [...new Set(String(row.seedRef || "").split(/[\/,]/).map(ref => seeds.find(seed =>
        String(seed.seedRef || "").replace(/\s+/g, "") === ref.replace(/\s+/g, ""))?.seedDate).filter(Boolean))];
      const button = (kind, content, label) => `<button class="planting-plan-link planting-plan-${kind}" type="button" data-ref="${escape(row.plantingRef)}" data-kind="${kind}" aria-label="${escape(label)}"${row.plantingRef ? "" : " disabled"}>${content}</button>`;
      return `<tr><td>${button("date", escape(row.plantDate || "未登録"), `${row.plantDate || "未登録"}の定植情報`)}</td>
        <td><a href="/fields/index.html?field=${encodeURIComponent(row.field || "")}">${escape(row.field)}</a><br>
        <a href="/varieties/index.html?variety=${encodeURIComponent(row.variety || "")}">${escape(row.variety)}</a></td>
        <td>${dates.map(escape).join("<br>") || "未登録"}</td><td>${Number(row.quantity || 0).toLocaleString("ja-JP")}</td>
        <td>${calcAreaTanFromPlantingRow(row).toFixed(2)}</td><td>${escape(row.harvestPlanYM || "未設定")}</td>
        <td>${button("outlook", record?.months.map(item => `${escape(item.month)}${item.week ? ` 第${item.week}週` : ""}`).join("<br>") || "—", "収穫見込みを確認・編集")}</td>
        <td>${button("remaining", escape(remainingText), "残り見込みを確認・編集")}</td>
        <td>${button("status", escape(!outlooks ? "取得エラー" : record ? OUTLOOK_STATUSES[record.status] : "未入力"), "作況を確認・編集")}</td>
        <td>${button("checked", escape(record?.checkedDate || "—"), "確認日を確認・編集")}</td></tr>`;
    }).join("")}</tbody><tfoot><tr><th colspan="4">合計</th><th>${total.toFixed(2)}</th><td colspan="5"></td></tr></tfoot></table>`
      : "<p>該当する定植記録はありません。</p>";
    scroll.scrollTop = top;
    scroll.scrollLeft = left;
    scroll.querySelectorAll(".planting-plan-link").forEach(button => {
      button.onclick = async () => {
        bg.inert = true;
        try {
          const options = {
            onClose: () => {
              bg.inert = false;
              const target = [...scroll.querySelectorAll(".planting-plan-link")].find(node =>
                node.dataset.ref === button.dataset.ref && node.dataset.kind === button.dataset.kind);
              (target || find("planting-plan-done")).focus();
            },
          };
          if (button.dataset.kind === "date") {
            await showPlantingDetailModal(button.dataset.ref, { ...options, canDiscard: window.currentRole === "admin" });
          } else {
            await showPlantingOutlookModal(button.dataset.ref, { ...options, onSaved: async saved => {
              if (!outlooks) outlooks = { schemaVersion: 1, lots: {} };
              outlooks.lots[button.dataset.ref] = saved;
              render();
              await onSaved?.(button.dataset.ref, saved);
            } });
          }
        } catch (error) {
          bg.inert = false;
          console.error("[planting-plan] detail failed", error);
          find("planting-plan-error").textContent = `詳細を表示できません：${error.message}`;
        }
      };
    });
  };
  const load = async () => {
    find("planting-plan-reload").disabled = true;
    errors = [];
    try {
      const optionalCsv = async path => {
        try { return normalizeKeys(await loadCSV(path)); } catch (error) {
          if (error.status !== 404) throw error;
          errors.push(`${path}は未作成です。`);
          return [];
        }
      };
      const [nextPlantings, nextSeeds] = await Promise.all([
        plantingRows ? Promise.resolve(plantingRows) : loadCSV("/logs/planting/all.csv").then(normalizeKeys),
        seedRows ? Promise.resolve(seedRows) : optionalCsv("/logs/seed/all.csv"),
      ]);
      plantings = nextPlantings;
      seeds = nextSeeds;
      await Promise.all([
        loadPlantingOutlooks().then(value => { outlooks = value; }).catch(error => {
          console.error("[planting-plan] outlook load failed", error);
          outlooks = null; errors.push(`作況を取得できません：${error.message}`);
        }),
        (weightRows ? Promise.resolve(weightRows) : optionalCsv("/logs/weight/all.csv")).then(value => { weights = value; }).catch(error => {
          console.error("[planting-plan] shipping load failed", error);
          weights = null; errors.push(`出荷記録を取得できません：${error.message}`);
        }),
      ]);
      render();
    } catch (error) {
      console.error("[planting-plan] load failed", error);
      if (bg.isConnected) {
        find("planting-plan-error").textContent = `一覧を取得できません：${error.message}`;
        find("planting-plan-content").textContent = "一覧を再読込してください。";
      }
    } finally {
      if (bg.isConnected) find("planting-plan-reload").disabled = false;
    }
  };
  find("planting-plan-reload").onclick = load;
  await load();
}
