import { ensureToken } from "/photos/auth.js?v=20261207-cognito-groups";
import { SAVE_API_BASE_URL } from "./config.js";

export async function saveApiRequest(path, body) {
  const base = SAVE_API_BASE_URL.replace(/\/+$/, "");
  if (!base) throw new Error("保存APIが未設定です。管理者にお問い合わせください。");
  const token = await ensureToken();
  if (!token) throw new Error("ログインが切れています。再ログインしてください。");
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    cache: "no-store"
  });
}
