const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

function screen() {
  const element = tagName => ({
    tagName, children: [], style: {}, textContent: "",
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; this.textContent = ""; },
    setAttribute(key, value) { this[key] = value; },
  });
  const elements = Object.fromEntries(["trends", "trend-legend", "trend-detail"].map(id => [id, element("div")]));
  const context = vm.createContext({
    document: {
      getElementById: id => elements[id],
      createElement: element,
      createElementNS: (_namespace, tag) => element(tag),
      createTextNode: text => ({ textContent: text }),
    },
    window: { addEventListener() {} },
    todayLocalYmd: () => "2026-12-09",
  });
  const read = path => readFileSync(join(__dirname, "..", "deploy", ...path.split("/")), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
  vm.runInContext(read("finance/finance-logic.js"), context);
  vm.runInContext(read("sales/sales.js"), context);
  return { context, elements };
}

test("monthly bars use only sales for height and put weighted prices below the month", () => {
  const { context, elements } = screen();
  context.renderTrends([
    { month: "2026-11", product: "A", amount: 1200, quantity: 30 },
    { month: "2026-12", product: "A", amount: 600, quantity: 10 },
  ]);
  const svg = elements.trends.children[0];
  const bars = svg.children.filter(child => child.tagName === "g");
  const rect = group => group.children.find(child => child.tagName === "rect");
  assert.equal(bars.length, 2);
  assert.equal(rect(bars[0]).height, 2 * rect(bars[1]).height);
  assert.equal(rect(bars[0]).fill, rect(bars[1]).fill);
  assert.equal(bars[0].children.find(child => child.class === "sales-trend-amount").textContent, "1,200円");
  assert.equal(bars[1].children.at(-1).textContent, "平均単価 60円");
  assert.ok(bars[1].children.at(-1).y > svg.children.find(child => child.textContent === "2026-12").y);
  assert.doesNotMatch(bars[0]["aria-label"], /月途中/);
  assert.match(bars[1]["aria-label"], /月途中・取得済み分/);
  bars[1].onfocus();
  assert.match(elements["trend-detail"].textContent, /2026-12.*A.*600円.*60円/);
});

test("products retain distinct colors and aligned monthly slots, including zero sales", () => {
  const { context, elements } = screen();
  context.renderTrends([
    { month: "2026-11", product: "B", amount: 0, quantity: 5 },
    { month: "2026-11", product: "A", amount: 1200, quantity: 30 },
    { month: "2026-12", product: "B", amount: 600, quantity: 10 },
  ]);
  const svg = elements.trends.children[0];
  const groups = svg.children.filter(child => child.tagName === "g");
  const rects = groups.map(group => group.children.find(child => child.tagName === "rect"));
  assert.equal(rects[0].height, 0);
  assert.equal(rects[0].fill, rects[2].fill);
  assert.notEqual(rects[0].fill, rects[1].fill);
  assert.ok(rects[0].x > rects[1].x);
  assert.ok(rects[2].x > rects[0].x);
  assert.ok(rects.every(rect => Number.isFinite(rect.y) && Number.isFinite(rect.height)));
  assert.equal(elements["trend-legend"].children.length, 2);
  assert.equal(groups[0].children.at(-1).textContent, "平均単価 0円");
  context.renderTrends([{ month: "2026-12", product: "A", amount: 0, quantity: 5 }]);
  const zero = elements.trends.children[0].children.find(child => child.tagName === "g");
  const zeroRect = zero.children.find(child => child.tagName === "rect");
  assert.equal(zeroRect.height, 0);
  assert.ok(Number.isFinite(zeroRect.y));
  context.renderTrends([]);
  assert.equal(elements.trends.children.length, 0);
  assert.match(elements.trends.textContent, /明細はありません/);
  assert.equal(elements["trend-legend"].children.length, 0);
  assert.equal(elements["trend-detail"].textContent, "");
});
