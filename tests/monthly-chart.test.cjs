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
  const trends = createNode("div");
  const context = vm.createContext({
    chartScale, formatYen, Intl, URLSearchParams,
    document: {
      createElement: createNode,
      createElementNS: (_, tag) => createNode(tag),
      getElementById: () => trends,
    },
    window: { addEventListener() {} },
  });
  vm.runInContext(source(["finance", "monthly-chart.js"]), context);
  vm.runInContext(source(["sales", "sales.js"]), context);
  return { context, trends };
}

test("sales chart groups each month and shows the weighted unit price only for one product", async () => {
  const { context, trends } = await setup();
  vm.runInContext(`renderTrends([
    { month: "2026-11", product: "A", amount: 1500, quantity: 30 },
    { month: "2026-12", product: "A", amount: 2000, quantity: 40 },
    { month: "2026-12", product: "B", amount: 500, quantity: 5 }
  ])`, context);
  const columns = trends.children[1].children[1].children;
  assert.equal(columns.length, 2);
  assert.equal(columns[0].children[0].children[0].textContent, "1,500円");
  assert.equal(columns[0].children[0].children[1].textContent, "平均単価 50円");
  assert.equal(columns[1].children[0].children[0].textContent, "2,500円");
  assert.equal(columns[1].children[0].children[1].textContent, "単価は品名別を参照");
  assert.ok(Math.abs(parseFloat(columns[1].children[1].children[0].style.height) - 2500 / 3000 * 100) < 1e-10);
  vm.runInContext("renderTrends([])", context);
  assert.match(trends.children[0].textContent, /対象の明細がありません/);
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
