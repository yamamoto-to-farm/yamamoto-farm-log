import { chartScale, formatYen } from "./finance-logic.js?v=20261107-dashboard-1";

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function renderMonthlyChart(chart, rows, categories, { onSelect, secondaryLabel } = {}) {
  chart.replaceChildren();
  if (!rows.length) {
    chart.append(node("p", "対象の明細がありません。"));
    return;
  }
  const drawable = row => Object.values(row.categories).every(value => value >= 0);
  const { maximum, ticks } = chartScale(rows.filter(drawable));
  const axis = node("div", undefined, "finance-axis");
  const plot = node("div", undefined, "finance-plot");
  const grid = node("div", undefined, "finance-grid");
  grid.setAttribute("aria-hidden", "true");
  for (const tick of ticks) {
    const position = `${(1 - tick / maximum) * 100}%`;
    const label = node("span", tick >= 10000 ? `${tick / 10000}万円` : formatYen(tick));
    label.style.top = position;
    axis.append(label);
    const line = node("div", undefined, "finance-gridline");
    line.style.top = position;
    grid.append(line);
  }
  const columns = node("div", undefined, "finance-columns");
  for (const row of rows) {
    const valid = drawable(row);
    const column = node(onSelect ? "button" : "div", undefined, "finance-column");
    if (onSelect) {
      column.type = "button";
      column.addEventListener("click", () => onSelect(row.month));
    }
    const secondary = secondaryLabel?.(row) || "";
    column.setAttribute("aria-label", `${row.month} ${formatYen(row.total)}${secondary ? ` ${secondary}` : ""}${valid ? "" : " マイナスの分類があるため棒を表示していません"}`);
    const header = node("span");
    header.append(node("span", formatYen(row.total)));
    if (secondary) header.append(node("span", secondary));
    const stack = node("div", undefined, "finance-stack");
    if (valid) {
      for (const [index, category] of categories.entries()) {
        const amount = row.categories[category] || 0;
        const segment = node("div", "", `finance-segment category-${index}`);
        segment.style.height = `${amount / maximum * 100}%`;
        segment.title = `${category}：${formatYen(amount)}`;
        stack.append(segment);
      }
    } else {
      stack.append(node("span", "棒表示なし", "finance-chart-negative"));
    }
    column.append(header, stack, node("span", row.month));
    columns.append(column);
  }
  plot.append(grid, columns);
  chart.append(axis, plot);
}

export function renderAnnualDonut(area, annual, categories, year) {
  if (!annual.drawable) {
    area.append(node("p", annual.rows.some(row => row.amount < 0)
      ? "返品等で分類別合計がマイナスのため、円グラフは表示せず金額を表示します。"
      : "対象年の分類割合を表示できる金額がありません。"));
    return;
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 120 120");
  svg.setAttribute("class", "finance-donut");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${year}年の分類割合：${annual.rows.map(row => `${row.category} ${row.percent.toFixed(1)}%`).join("、")}`);
  let offset = 0;
  for (const row of annual.rows.filter(row => row.amount > 0)) {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    for (const [key, value] of Object.entries({
      cx: 60, cy: 60, r: 44, fill: "none", "stroke-width": 20, pathLength: 100,
      "stroke-dasharray": `${row.percent} ${100 - row.percent}`,
      "stroke-dashoffset": -offset, transform: "rotate(-90 60 60)",
      class: `category-${categories.indexOf(row.category)}`,
    })) circle.setAttribute(key, String(value));
    svg.appendChild(circle);
    offset += row.percent;
  }
  area.append(svg);
}
