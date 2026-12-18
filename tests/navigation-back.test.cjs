const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const root = join(__dirname, "..", "deploy");
const read = path => readFileSync(join(root, ...path.split("/")), "utf8");

function setup({ search = "", referrer = "", historyLength = 1, fallback = "" } = {}) {
  const button = {
    id: "origin-back-btn", tagName: "BUTTON", dataset: { fallback },
    addEventListener(type, handler) { if (type === "click") this.click = handler; },
  };
  const location = { origin: "https://farm.example", pathname: "/target", search, hash: "", href: "" };
  const history = { length: historyLength, back() { this.called = true; } };
  const document = { referrer, getElementById: id => id === button.id ? button : null };
  const context = vm.createContext({ document, location, history, URL, URLSearchParams });
  vm.runInContext(read("common/navigation-back.js").replace(/^export /gm, ""), context);
  vm.runInContext(read("common/origin-back-button.js").replace(/^import .*;\s*$/gm, ""), context);
  const click = () => button.click({ preventDefault() {} });
  return { button, click, location, history };
}

test("requested pages load the common back button in their page content", () => {
  for (const path of [
    "sales/index.html", "bank/index.html", "performance/harvest-kpi.html", "performance/kpi-month.html",
    "weather/index.html", "fields/field-performance.html", "analysis/field-performance.html",
    "schedule/plan.html", "schedule/annual-list/annual-list.html", "schedule/monthly-work/index.html",
    "admin/index.html", "admin/machine-qr.html", "admin/roadmap.html",
    "admin/edit-csv/index.html", "admin/summary-view/index.html",
  ]) {
    const html = read(path);
    assert.match(html, /<script type="module" src="\/common\/origin-back-button\.js\?v=20261218-1"><\/script>/, path);
    assert.match(html, /<button id="origin-back-btn"[^>]*type="button"[^>]*>元のページへ戻る<\/button>/, path);
  }
});

test("back button uses an explicit return or same-origin referrer with its query", () => {
  const explicit = setup({ search: "?return=%2Fsales%2Findex.html%3Ffrom%3D2026-11-01", referrer: "https://farm.example/other" });
  explicit.click();
  assert.equal(explicit.location.href, "/sales/index.html?from=2026-11-01");
  const referred = setup({ referrer: "https://farm.example/schedule/plan.html?year=2026#chart" });
  referred.click();
  assert.equal(referred.location.href, "/schedule/plan.html?year=2026#chart");
});

test("back button falls back to history or the configured safe page", () => {
  const withHistory = setup({ referrer: "https://external.example/page", historyLength: 2 });
  withHistory.click();
  assert.equal(withHistory.history.called, true);
  const direct = setup({ fallback: "/admin/index.html" });
  direct.click();
  assert.equal(direct.location.href, "/admin/index.html");
  const defaultFallback = setup();
  defaultFallback.click();
  assert.equal(defaultFallback.location.href, "/");
});
