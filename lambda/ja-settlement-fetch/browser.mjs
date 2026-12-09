import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium as playwright } from "playwright-core";
import chromium from "@sparticuz/chromium";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { parseSales } from "./sales-parser.mjs";

const require = createRequire(import.meta.url);
const fontDirectory = path.dirname(require.resolve("@fontsource-variable/noto-sans-jp/package.json"));
const origin = "https://members.aichi-ja.or.jp";
const title = "販売代金精算通知書";

export class SettlementBrowserError extends Error {
  constructor(step, cause) {
    super(`JA browser operation failed: ${step}`, { cause });
    this.step = step;
    this.reason = cause?.name === "TimeoutError" ? "timeout" : "failed";
  }
}

export function compact(text) {
  return text.normalize("NFKC").replace(/\s/g, "");
}

export function parseReports(rows) {
  const parsed = rows.map((row) => {
    const match = /^fOpenReport\('(\d{8})','(\d{6,12})'\);?$/.exec(row.trim());
    if (!match) throw new Error("通知書一覧の形式が変わりました。");
    const [, date, number] = match;
    const parsedDate = new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00Z`);
    if (Number.isNaN(parsedDate.valueOf()) || parsedDate.toISOString().slice(0, 10).replace(/-/g, "") !== date) {
      throw new Error("通知書の日付が不正です。");
    }
    return { date, number };
  });
  if (parsed.some((row, i) => i > 0 && row.date > parsed[i - 1].date)) {
    throw new Error("通知書が日付の新しい順ではありません。");
  }
  if (new Set(parsed.map(row => `${row.date}_${row.number}`)).size !== parsed.length) {
    throw new Error("通知書一覧に重複があります。");
  }
  return parsed;
}

export function latestReport(rows) {
  const parsed = parseReports(rows);
  if (!parsed.length) throw new Error("通知書一覧に対象帳票がありません。");
  if (parsed.length > 1 && parsed[0].date === parsed[1].date) {
    throw new Error("最新日付の通知書が複数あるため、自動選択できません。");
  }
  return parsed[0];
}

export async function validatePdf(pdf, number) {
  if (pdf.length > 20 * 1024 * 1024) throw new Error("PDFが大きすぎます。");
  const document = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
  try {
    let text = "";
    for (let i = 1; i <= document.numPages; i++) {
      const content = await (await document.getPage(i)).getTextContent();
      text += content.items.map((item) => "str" in item ? item.str : "").join("");
    }
    const normalized = compact(text);
    if (!document.numPages || !normalized.includes(title) || !normalized.includes(number)) {
      throw new Error("PDFの帳票名または番号を確認できません。");
    }
    return document.numPages;
  } finally {
    await document.destroy();
  }
}

async function withPage(credentials, browserOverride, action) {
  let step = "browser_launch";
  let browser;
  let context;
  try {
    browser = browserOverride || await playwright.launch({
      args: chromium.args,
      executablePath: await chromium.executablePath(),
      headless: true,
    });
    step = "browser_context";
    context = await browser.newContext();
    let blocked = false;
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol !== "https:" || url.hostname !== "members.aichi-ja.or.jp" || url.port) {
        blocked = true;
        await route.abort();
        return;
      }
      if (url.pathname.startsWith("/__capture_fonts__/")) {
        const name = url.pathname.slice("/__capture_fonts__/".length);
        if (!/^noto-sans-jp-[a-z0-9-]+\.woff2$/.test(name)) {
          throw new Error("フォント名が不正です。");
        }
        await route.fulfill({
          contentType: "font/woff2",
          body: await readFile(path.join(fontDirectory, "files", name)),
        });
        return;
      }
      await route.continue();
    });

    const page = await context.newPage();
    step = "login_page";
    const login = await page.goto(`${origin}/k/th/index.html`, { waitUntil: "load" });
    if (!login?.ok()) throw new Error("JAログイン画面を取得できません。");
    step = "login_form";
    await page.locator("form[name=frmLogin] input[name=UAD]").fill(credentials.username);
    await page.locator("form[name=frmLogin] input[name=PASS]").fill(credentials.password);
    step = "login_submit";
    await Promise.all([
      page.waitForNavigation({ waitUntil: "load" }),
      page.locator("form[name=frmLogin] input[type=submit]").click(),
    ]);

    step = "report";
    const result = await action(page);
    step = "external_resources";
    if (blocked) throw new Error("許可されていない外部リソースが要求されました。");
    return result;
  } catch (error) {
    throw error instanceof SettlementBrowserError ? error : new SettlementBrowserError(step, error);
  } finally {
    try {
      if (context) await context.close();
    } finally {
      if (!browserOverride && browser) await browser.close();
    }
  }
}

async function listingPage(page, year, pageNumber = 1) {
  let step = "listing_navigation";
  try {
    const listing = await page.goto(`${origin}/kumex/report?hid=contentlist&id=HSB102`, { waitUntil: "load" });
    if (!listing?.ok()) throw new Error("通知書一覧を取得できません。");
    step = "listing_years";
    const years = await page.locator("select[name=year] option").evaluateAll((options) =>
      options.map((option) => option.value));
    if (!years.length || years.some((year) => !/^\d{4}$/.test(year))) {
      throw new Error("ログインまたは一覧の年を確認できません。");
    }
    const selectedYear = year || years.toSorted().at(-1);
    if (!years.includes(selectedYear)) return { rows: [], hasNext: false, year: selectedYear };
    step = "listing_year_change";
    if (await page.locator("select[name=year]").inputValue() !== selectedYear) {
      await page.selectOption("select[name=year]", selectedYear);
      await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.evaluate(() => fChangeYear()),
      ]);
    }
    step = "listing_pagination";
    if (pageNumber > 1) {
      const listingUrl = `${origin}/kumex/report?hid=contentlist&id=HSB102&year=${selectedYear}&page=${pageNumber}`;
      const response = await page.goto(listingUrl, { waitUntil: "load" });
      if (!response?.ok() || await page.locator("select[name=year]").inputValue() !== selectedYear) {
        throw new Error("通知書一覧のページを取得できません。");
      }
      step = "listing_reports";
    }
    const rows = await page.locator("a[onclick*='fOpenReport']").evaluateAll((links) =>
      links.map((link) => link.getAttribute("onclick")));
    const parsed = parseReports(rows);
    if (parsed.some(row => !row.date.startsWith(selectedYear))) throw new Error("通知書の年が一致しません。");
    const hasNext = await page.locator("a[onclick*='pageControl']").evaluateAll(links =>
      links.some(link => link.textContent.trim() === "次へ"));
    if (hasNext && !rows.length) throw new Error("通知書一覧のページが空です。");
    return { rows, hasNext, year: selectedYear };
  } catch (error) {
    throw new SettlementBrowserError(step, error);
  }
}

export async function discover(credentials, year, pageNumber, browserOverride) {
  return withPage(credentials, browserOverride, async page => {
    const listing = await listingPage(page, year, pageNumber);
    return { reports: parseReports(listing.rows), hasNext: listing.hasNext };
  });
}

async function extractAnalysis(page) {
  const extracted = await page.evaluate(() => {
    const normalized = value => value.replace(/\s/g, "");
    const products = [...document.querySelectorAll("td, th")]
      .filter(cell => normalized(cell.textContent) === "品名")
      .map(cell => cell.nextElementSibling?.textContent.trim());
    const tables = [...document.querySelectorAll("table")].filter(table =>
      [...table.querySelectorAll("th")].some(cell => normalized(cell.textContent) === "出荷日"));
    const summaries = [...document.querySelectorAll("tr")].filter(row =>
      row.cells.length > 2 && row.textContent.length < 200 &&
      [...row.cells].some(cell => normalized(cell.textContent).includes("総合計")));
    if (products.length !== 1 || tables.length !== 1 || summaries.length !== 1) {
      throw new Error("通知書の品名・明細・合計欄の構造を確認できません。");
    }
    const rows = [...tables[0].rows].slice(1)
      .map(row => [...row.cells].map(cell => cell.textContent.trim()))
      .filter(row => row.some(value => value) && !row.some(value => normalized(value).includes("総合計")));
    const summary = summaries[0];
    const quantityCells = [...summary.cells[0].querySelectorAll("td")];
    const amounts = [...summary.cells[1].childNodes]
      .filter(node => node.nodeType === Node.TEXT_NODE)
      .map(node => node.textContent.trim()).filter(Boolean);
    if (quantityCells.length !== 2 || amounts.length !== 2) {
      throw new Error("通知書の合計欄の構造を確認できません。");
    }
    return {
      product: products[0], rows, totalQuantity: quantityCells[1].textContent.trim(),
      totalAmount: amounts[0], tax: amounts[1],
    };
  });
  return parseSales(extracted);
}

export async function capture(credentials, browserOverride, selectedReport) {
  return withPage(credentials, browserOverride, async page => {
    const report = selectedReport || latestReport((await listingPage(page)).rows);
    const reportUrl = `${origin}/kumex/report?hid=form&mod=HSB102&date=${report.date}&reportif=${report.number}`;
    const response = await page.goto(reportUrl, { waitUntil: "load" });
    if (!response?.ok() || !compact(await page.locator("body").innerText()).includes(title)) {
      throw new Error("通知書を取得できません。");
    }

    const analysis = selectedReport ? await extractAnalysis(page) : undefined;
    const css = (await readFile(path.join(fontDirectory, "index.css"), "utf8"))
      .replaceAll("./files/", `${origin}/__capture_fonts__/`);
    await page.addStyleTag({ content: `${css}\n* { font-family: 'Noto Sans JP Variable', sans-serif !important; }` });
    await page.emulateMedia({ media: "print" });
    await page.evaluate(() => document.fonts.ready);
    const pdf = await page.pdf({ format: "A4", printBackground: true });
    const pages = await validatePdf(pdf, report.number);
    return { ...report, pages, pdf, ...(analysis ? { analysis } : {}) };
  });
}
