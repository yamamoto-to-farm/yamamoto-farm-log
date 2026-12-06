const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

class Element {
  constructor(tag = "") {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.textContent = "";
    this.hidden = false;
  }
  append(...children) {
    for (const child of children) {
      if (child.tag === "fragment") this.children.push(...child.children);
      else this.children.push(child);
    }
  }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  insertRow() { const row = new Element("tr"); this.append(row); return row; }
  createTHead() { const head = new Element("thead"); this.append(head); return head; }
  createTBody() { const body = new Element("tbody"); this.append(body); return body; }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for KPI rendering");
}

function startPage(salesRequest, { area = 1, bins = "1" } = {}) {
  const detailRefs = [];
  const infoModals = [];
  const elements = Object.fromEntries([
    "period-from", "period-to", "sales-login", "sales-status", "month-title",
    "apply-period", "kpi-area-help", "kpi-month-body", "kpi-month-total",
  ].map(id => [id, new Element()]));
  const rows = [
    { shippingDate: "2026-11-08", plantingRef: "A", totalWeight: "40", bins },
    { shippingDate: "2026-11-09", plantingRef: "A", totalWeight: "20", bins },
  ];
  const context = vm.createContext({
    Node: Element,
    document: {
      getElementById: id => elements[id],
      createElement: tag => new Element(tag),
      createDocumentFragment: () => new Element("fragment"),
      createTextNode: text => ({ textContent: text }),
    },
    location: { search: "?from=2026-11-01&to=2026-11-26", pathname: "/performance/kpi-month.html", hash: "" },
    history: { replaceState() {} },
    URLSearchParams,
    console: { error() {}, warn() {} },
    loadCSV: async () => rows,
    loadJSON: async path => path.includes("summary-index")
      ? { A: { 2026: ["A.json"] } } : { plantingRef: "A", planting: { field: "A", variety: "X" } },
    safeFileName: value => String(value || ""),
    calcAreaTanFromSummaryPlanting: () => area,
    showPlantingDetailModal: ref => { detailRefs.push(ref); return Promise.resolve(); },
    showInfoModal: (title, html) => infoModals.push({ title, html }),
    hasSession: () => true,
    login: async () => {},
    salesApi: () => salesRequest,
    openSettlementPdf: async () => {},
    analyzeSales: (reports, weights, from, to) => ({
      daily: weights.filter(row => row.shippingDate >= from && row.shippingDate <= to).map(row => ({
        ...row, weight: Number(row.totalWeight), bins: Number(row.bins),
        amount: Number(row.totalWeight) * 50, unitPrice: 50, matchStatus: "照合済み",
      })),
    }),
    validateLotRefs() {},
    groupDailyEntries: entries => entries,
  });
  const source = readFileSync(join(__dirname, "..", "deploy", "performance", "kpi-month.js"), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/init\(\);\s*$/, "globalThis.finished = init();");
  vm.runInContext(source, context);
  return { elements, finished: context.finished, detailRefs, infoModals };
}

function cellValue(cell) {
  return cell.children[0]?.textContent || cell.textContent;
}

test("KPI renders before sales loads and preserves period and expanded lot after update", async () => {
  const request = deferred();
  const { elements, finished } = startPage(request.promise);
  await waitFor(() => elements["kpi-month-body"].children.length === 2);
  assert.match(elements["sales-status"].textContent, /読み込み中/);
  let row = elements["kpi-month-body"].children[0];
  assert.equal(cellValue(row.children[4]), "60");
  assert.equal(row.children[7].textContent, "読込中");
  row.children[0].children[0].listeners.click();

  elements["period-from"].value = "2026-11-08";
  elements["period-to"].value = "2026-11-08";
  await elements["apply-period"].listeners.click();
  request.resolve({ reports: [{}] });
  await finished;
  row = elements["kpi-month-body"].children[0];
  assert.equal(cellValue(row.children[4]), "40");
  assert.equal(row.children[7].textContent, "2,000円");
  assert.equal(row.children[0].children[0].attributes["aria-expanded"], "true");
  assert.equal(elements["kpi-month-body"].children[1].hidden, false);
  assert.match(elements["month-title"].textContent, /2026-11-08〜2026-11-08/);
});

test("sales failure keeps harvest visible and reports unavailable sales", async () => {
  const request = deferred();
  const { elements, finished } = startPage(request.promise);
  await waitFor(() => elements["kpi-month-body"].children.length === 2);
  request.reject(new Error("通信エラー"));
  await finished;
  const row = elements["kpi-month-body"].children[0];
  assert.equal(cellValue(row.children[4]), "60");
  assert.equal(row.children[7].textContent, "未確定");
  assert.match(elements["sales-status"].textContent, /取得できません：通信エラー/);
});

test("area opens its planting record and the column help explains area totals", async () => {
  const request = deferred();
  request.resolve({ reports: [{}] });
  const { elements, finished, detailRefs, infoModals } = startPage(request.promise);
  await finished;

  const areaButton = elements["kpi-month-body"].children[0].children[3].children[0];
  assert.equal(areaButton.textContent, "1.00");
  areaButton.listeners.click();
  assert.deepEqual(detailRefs, ["A"]);

  elements["kpi-area-help"].listeners.click();
  assert.equal(infoModals[0].title, "面積（反）の見方");
  assert.match(infoModals[0].html, /対象期間に出荷記録がある作付け/);
  assert.match(infoModals[0].html, /ロットごとに1回だけ/);

  const html = readFileSync(join(__dirname, "..", "deploy", "performance", "kpi-month.html"), "utf8");
  assert.match(html, /面積（反）<button id="kpi-area-help"/);
});

test("weight and bin cells open the same selected-period lot analysis", async () => {
  const request = deferred();
  request.resolve({ reports: [{}] });
  const { elements, finished, infoModals } = startPage(request.promise);
  await finished;
  const row = elements["kpi-month-body"].children[0];

  row.children[4].children[0].listeners.click();
  assert.equal(infoModals.length, 1);
  assert.match(infoModals[0].html, /対象期間：<\/b>2026-11-01 〜 2026-11-26/);
  assert.match(infoModals[0].html, /出荷重量：<\/b>60 kg/);
  assert.match(infoModals[0].html, /出荷基数：<\/b>2 基/);
  assert.match(infoModals[0].html, /反当たり出荷重量：<\/b>60 kg\/反/);
  assert.match(infoModals[0].html, /反当たり出荷基数：<\/b>2 基\/反/);
  assert.match(infoModals[0].html, /1基あたり平均重量：<\/b>30 kg\/基/);
  assert.match(infoModals[0].html, /作付け全期間の合計ではありません/);

  row.children[5].children[0].listeners.click();
  assert.equal(infoModals.length, 2);
  assert.equal(infoModals[1].html, infoModals[0].html);
});

test("lot analysis shows unavailable ratios when area and bin count are zero", async () => {
  const request = deferred();
  request.resolve({ reports: [{}] });
  const { elements, finished, infoModals } = startPage(request.promise, { area: 0, bins: "0" });
  await finished;

  elements["kpi-month-body"].children[0].children[4].children[0].listeners.click();
  assert.match(infoModals[0].html, /反当たり出荷重量：<\/b>—/);
  assert.match(infoModals[0].html, /反当たり出荷基数：<\/b>—/);
  assert.match(infoModals[0].html, /1基あたり平均重量：<\/b>—/);
});
