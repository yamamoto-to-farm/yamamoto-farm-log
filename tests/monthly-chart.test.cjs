const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const vm = require("node:vm");

const root = join(__dirname, "..", "deploy");
const source = path => readFileSync(join(root, ...path), "utf8")
  .replace(/^import .*;\s*$/gm, "").replace(/^export /gm, "");

function createNode(tag) {
  return {
    tag, children: [], style: {}, attributes: {}, textContent: "",
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(event, callback) { this[event] = callback; },
  };
}

async function setup() {
  const { chartScale, formatYen } = await import(pathToFileURL(join(root, "finance", "finance-logic.js")).href);
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, createNode("div"));
    return nodes.get(id);
  };
  const trends = element("trends");
  const context = vm.createContext({
    chartScale, formatYen, Intl, URLSearchParams,
    document: {
      createElement: createNode,
      createElementNS: (_, tag) => createNode(tag),
      getElementById: element,
    },
    window: { addEventListener() {} },
  });
  vm.runInContext(source(["finance", "monthly-chart.js"]), context);
  vm.runInContext(source(["sales", "sales.js"]), context);
  return { context, trends, element };
}

test("monthly tables start collapsed while both charts remain outside the disclosure", () => {
  for (const [path, chartId, detailsId, bodyId] of [
    [["sales", "index.html"], "trends", "monthly-details", "monthly"],
    [["finance", "index.html"], "supplier-chart", "supplier-monthly-details", "supplier-monthly"],
  ]) {
    const html = readFileSync(join(root, ...path), "utf8");
    const details = new RegExp(`<details id="${detailsId}">[\\s\\S]*?<tbody id="${bodyId}"></tbody>[\\s\\S]*?</details>`);
    assert.match(html, details);
    assert.ok(html.indexOf(`id="${chartId}"`) < html.indexOf(`<details id="${detailsId}">`));
  }
});

test("settlement details start collapsed and the review count remains outside", () => {
  const html = readFileSync(join(root, "sales", "index.html"), "utf8");
  assert.match(html, /<details id="items-details"[^>]*>[\s\S]*?<tbody id="items"><\/tbody>[\s\S]*?<\/details>/);
  assert.ok(html.indexOf('id="summary"') < html.indexOf('<details id="items-details"'));
});

test("sales period selection keeps its start-date limit and updates the chosen preset", async () => {
  const { context, element } = await setup();
  context.todayLocalYmd = () => "2026-12-18";
  vm.runInContext(`updatePeriodButtons = period => { selectedPeriod = period; };
    render = () => {};
    selectPeriod("year");`, context);
  assert.equal(element("from").value, "2026-11-01");
  assert.equal(element("to").value, "2026-12-18");
  assert.equal(context.selectedPeriod, "year");
  vm.runInContext('selectPeriod("previous")', context);
  assert.equal(element("from").value, "2026-11-01");
  assert.equal(element("to").value, "2026-11-30");
  assert.equal(context.selectedPeriod, "previous");
});

test("sales chart shows monthly bars, quantity line and product-specific details", async () => {
  const { context, trends, element } = await setup();
  vm.runInContext(`renderTrends([
    { month: "2026-11", product: "A", amount: 1500, quantity: 30 },
    { month: "2026-12", product: "A", amount: 2000, quantity: 40 },
    { month: "2027-01", product: "A", amount: 3000, quantity: 60 },
    { month: "2027-01", product: "B", amount: 500, quantity: 5 },
    { month: "2027-02", product: "A", amount: 1000, quantity: 20 },
    { month: "2027-04", product: "A", amount: 500, quantity: 10 },
    { month: "2027-05", product: "B", amount: 700, quantity: 7 }
  ])`, context);
  const svg = trends.children[0];
  const groups = svg.children.filter(child => child.tag === "g");
  const [bars, lines, points, targets] = groups;
  assert.equal(bars.children.length, 6);
  assert.equal(points.children.length, 5);
  assert.equal(lines.children.length, 1);
  assert.equal(points.children[1].attributes.cy, 25);
  assert.equal(points.children[0].attributes.cy, 72.5);
  assert.equal(bars.children[0].attributes.height, 71.25);
  assert.equal(lines.children[0].attributes.x1, points.children[0].attributes.cx);
  assert.equal(lines.children[0].attributes.x2, points.children[1].attributes.cx);
  assert.ok(!svg.children.some(child => child.textContent === "平均単価 50円"));
  assert.ok(!svg.children.some(child => child.textContent === "1,500円"));
  targets.children[2].onmouseenter();
  assert.match(element("sales-chart-detail").textContent, /2027-01.*販売額：3,500円.*A：数量 60.*平均単価 50円.*B：数量 5.*平均単価 100円/);
  targets.children[0].onfocus();
  assert.match(element("sales-chart-detail").textContent, /2026-11.*数量 30.*平均単価 50円/);
  targets.children[1].onclick();
  assert.match(element("sales-chart-detail").textContent, /2026-12/);
  let prevented = false;
  targets.children[0].onkeydown({ key: "Enter", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.match(element("sales-chart-detail").textContent, /2026-11/);
  vm.runInContext("renderTrends([])", context);
  assert.match(trends.textContent, /対象期間に取得済みの明細はありません/);
});

test("monthly expense chart retains totals and does not draw misleading negative stacks", async () => {
  const { context, trends } = await setup();
  context.selected = "";
  vm.runInContext(`renderMonthlyChart(document.getElementById("trends"), [
    { month: "2026-11", total: 130, categories: { "農薬費": 100, "種苗費": 30 } },
    { month: "2026-12", total: 80, categories: { "農薬費": 100, "種苗費": -20 } }
  ], ["農薬費", "種苗費"], { onSelect: month => { selected = month; } })`, context);
  const columns = trends.children[1].children[1].children;
  assert.equal(columns[0].children[1].children[1].className, "finance-segment category-1");
  assert.equal(columns[1].children[0].children[0].textContent, "80円");
  assert.equal(columns[1].children[1].children[0].textContent, "棒表示なし");
  assert.match(columns[1].attributes["aria-label"], /マイナス/);
  columns[0].click();
  assert.equal(context.selected, "2026-11");
});

test("annual donut uses category colors and reports negative classifications without drawing", async () => {
  const { context, trends } = await setup();
  vm.runInContext(`renderAnnualDonut(document.getElementById("trends"), {
    drawable: true, rows: [
      { category: "農薬費", amount: 100, percent: 25 },
      { category: "種苗費", amount: 300, percent: 75 }
    ]
  }, ["農薬費", "種苗費"], 2026)`, context);
  assert.equal(trends.children[0].children[1].attributes.class, "category-1");
  assert.equal(trends.children[0].children[1].attributes["stroke-dashoffset"], "-25");
  trends.replaceChildren();
  vm.runInContext(`renderAnnualDonut(document.getElementById("trends"), {
    drawable: false, rows: [{category: "種苗費", amount: -1, percent: null}]
  }, ["種苗費"], 2026)`, context);
  assert.match(trends.children[0].textContent, /マイナス/);
});
