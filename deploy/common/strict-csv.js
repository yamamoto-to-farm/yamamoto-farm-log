const LOG_ORIGIN = "https://yamamoto-farm-log.s3.ap-northeast-1.amazonaws.com";

export function parseStrictCsv(text, required) {
  if (!String(text || "").trim()) throw new Error("記録ファイルが空です。");
  const firstRow = Papa.parse(text, { preview: 1, skipEmptyLines: "greedy" });
  const normalizeHeader = value => String(value).trim().replace(/^\uFEFF/, "");
  const columns = (firstRow.data[0] || []).map(normalizeHeader);
  if (firstRow.errors.length || columns.some(column => !column) || new Set(columns).size !== columns.length) {
    throw new Error("記録ファイルの列名が不正です。");
  }
  if (required.some(key => !columns.includes(key))) throw new Error("記録ファイルの列が不足しています。");
  const parsed = Papa.parse(text, {
    header: true, skipEmptyLines: "greedy", transformHeader: normalizeHeader,
    transform: value => typeof value === "string" ? value.trim() : value
  });
  if (parsed.errors.length) throw new Error("記録ファイルのCSV形式が不正です。");
  return { rows: parsed.data, columns };
}

export async function loadStrictCsv(path, required) {
  const response = await fetch(`${LOG_ORIGIN}${path}?ts=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path} の取得に失敗しました（HTTP ${response.status}）`);
  return parseStrictCsv(await response.text(), required);
}
