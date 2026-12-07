// =========================================================
import { saveApiRequest } from "./save/api.js";
// common/json.js — CloudFront + saveJSON API 対応版
// =========================================================

// ★ CloudFront のベース URL（あなたの環境に合わせて固定）
const CF_BASE = "https://d3sscxnlo0qnhe.cloudfront.net";

// ---------------------------------------------------------
// JSON 読み込み（CloudFront → S3）
// ---------------------------------------------------------
export async function loadJSON(path) {
  // 先頭が "/" の場合は CloudFront 絶対パスに変換
  let url = path.startsWith("/")
    ? `${CF_BASE}${path}`
    : `${CF_BASE}/${path}`;

  // キャッシュ破棄
  url += `?ts=${Date.now()}`;

  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    console.error("[loadJSON] fetch failed:", url, res.status);
    const error = new Error(`JSON fetch failed (${res.status}): ${url}`);
    error.status = res.status;
    throw error;
  }

  return await res.json();
}

// ---------------------------------------------------------
// JSON 保存（saveJSON API）
// ---------------------------------------------------------
export async function saveJSON(path, jsonObj) {
  const body = {
    path: path,
    content: JSON.stringify(jsonObj)
  };

  const res = await saveApiRequest("/save-json", body);

  // ★ HTTP レベルで失敗していないかチェック
  if (!res.ok) {
    throw new Error("saveJSON failed (HTTP): " + res.status);
  }

  // ★ body は文字列 JSON の場合があるので text() で受ける
  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("saveJSON failed: invalid response");
  }

  // Lambda の成功応答は { ok: true }。
  if (data.ok !== true) {
    throw new Error("saveJSON failed: " + text);
  }

  // ★ ここまで来たら成功
  return true;
}
