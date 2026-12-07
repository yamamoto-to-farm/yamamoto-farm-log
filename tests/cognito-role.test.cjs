const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "photos", "auth.js"), "utf8")
  .replace(/^import .*;\r?\n/gm, "")
  .replace(/\bexport /g, "");
const context = vm.createContext({ localStorage: { getItem: () => null }, atob });
vm.runInContext(source, context);

test("Cognito roles require exactly one recognized application group", () => {
  assert.equal(vm.runInContext('roleFromCognitoGroups(["admin"])', context), "admin");
  assert.equal(vm.runInContext('roleFromCognitoGroups(["family", "other"])', context), "family");
  assert.equal(vm.runInContext('roleFromCognitoGroups(["admin", "worker"])', context), null);
  assert.equal(vm.runInContext('roleFromCognitoGroups([])', context), null);
});

test("access token groups determine the application role", () => {
  const payload = Buffer.from(JSON.stringify({
    username: "test-user",
    "cognito:groups": "[worker]"
  })).toString("base64url");
  const storage = new Map([[
    "farm-photo-session",
    JSON.stringify({ accessToken: `header.${payload}.signature`, refreshToken: "refresh" })
  ]]);
  context.localStorage = { getItem: key => storage.get(key) || null };
  assert.equal(vm.runInContext("getCognitoRole()", context), "worker");
  assert.equal(vm.runInContext("getUsername()", context), "test-user");
});

test("clearing the Cognito session also removes the tab's employee cache", () => {
  const removed = [];
  context.localStorage = { removeItem: key => removed.push(key) };
  context.sessionStorage = { removeItem: key => removed.push(key) };
  vm.runInContext("clearSession()", context);
  assert.deepEqual(removed, ["farm-photo-session", "farm-admin-accounts-cache-v1"]);
});
