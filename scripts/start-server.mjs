// SPDX-License-Identifier: MIT

// Starts a server of mycroblog/my for the workflow that tries the action on GitHub (ci.yml): on a fresh database,
// with a user, an app of theirs, and a trust policy that accepts the job this runs in. It leaves the server running
// and writes `server` and `client-id` as outputs of its step.
//
// usage: node scripts/start-server.mjs <the my binary> <an empty directory>

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [bin, dir] = process.argv.slice(2).map((path) => resolve(path));
const host = "localhost:8787";
const origin = `http://${host}`;
const user = { username: "octo", email: "octo@example.test", password: randomBytes(24).toString("base64url") };

mkdirSync(join(dir, "blobs"), { recursive: true });
writeFileSync(join(dir, "kek"), randomBytes(32).toString("base64"), { mode: 0o600 });
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  MY_PROFILE: "development",
  MY_HOST: host,
  MY_LISTEN: "127.0.0.1:8787",
  MY_WEB_ORIGIN: origin,
  MY_DATABASE: "sqlite",
  MY_DATABASE_URL: join(dir, "my.db"),
  MY_BLOB: "fs",
  MY_BLOB_FS_DIR: join(dir, "blobs"),
  MY_KEK_FILE: join(dir, "kek"),
};
const my = (args, input = "") => execFileSync(bin, args, { env, input, stdio: ["pipe", "ignore", "inherit"] });
my(["schema", "apply"]);
my(["db", "upgrade"]);
my(["admin", "create", "-username", user.username, "-email", user.email], `${user.password}\n`);
const log = openSync(join(dir, "server.log"), "a");
spawn(bin, ["serve"], { env, stdio: ["ignore", log, log], detached: true }).unref();
for (let tries = 0; !(await fetch(`${origin}/readyz`).catch(() => undefined))?.ok; tries++) {
  assert.ok(tries < 150, "the server did not start within 30 seconds");
  await sleep(200);
}

// Signs in as the web client does: a trust policy can be added by the server's own client only.
const cookies = new Map();
async function browse(path, form) {
  const res = await fetch(new URL(path, origin), {
    method: form === undefined ? "GET" : "POST",
    redirect: "manual",
    headers: {
      Cookie: [...cookies].map((pair) => pair.join("=")).join("; "),
      ...(form === undefined ? {} : { Origin: origin, "Sec-Fetch-Site": "same-origin" }),
    },
    ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
  });
  for (const cookie of res.headers.getSetCookie()) {
    const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie);
    cookies.set(name, value);
  }
  return res;
}
const verifier = randomBytes(32).toString("base64url");
const redirect_uri = `${origin}/login/callback`;
const authorize = `/oauth/authorize?${new URLSearchParams({
  response_type: "code",
  client_id: "my-web",
  redirect_uri,
  state: "test",
  code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  code_challenge_method: "S256",
})}`;
const page = await browse((await browse(authorize)).headers.get("Location"));
const [, json] = /<script type="application\/json" id="auth">(.*?)<\/script>/s.exec(await page.text());
const { csrfToken, returnTo } = JSON.parse(json);
const { email, password } = user;
await browse("/auth/sign_in", { csrf_token: csrfToken, return_to: returnTo, email, password });
const code = new URL((await browse(authorize)).headers.get("Location"), origin).searchParams.get("code");
assert.ok(code, "the sign-in gave no code");

async function send(path, body, headers = {}) {
  const res = await fetch(`${origin}${path}`, { method: "POST", body, headers });
  const text = await res.text();
  assert.ok(res.ok, `POST ${path} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}
const grant = { grant_type: "authorization_code", client_id: "my-web", redirect_uri, code, code_verifier: verifier };
const { access_token } = await send("/oauth/token", new URLSearchParams(grant));
const create = (path, body) =>
  send(path, JSON.stringify(body), { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" });

const { app } = await create("/api/v1/oauth_apps", {
  name: "auth-action",
  redirect_uris: ["http://127.0.0.1/callback"],
  scope: "read write:statuses",
  client_type: "public",
});

/** The `sub` that GitHub signs for this job, which a person reads in its documentation. */
async function subject() {
  const res = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=sub-only`, {
    headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const { value } = await res.json();
  return JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString("utf8")).sub;
}
const sub = process.env.TEST_SUBJECT ?? (await subject());
await create(`/api/v1/oauth_apps/${app.id}/trusts`, {
  issuer: "https://token.actions.githubusercontent.com",
  subjects: [sub],
  scope: "read write:statuses",
  password,
});
console.log(`${origin} trusts ${sub}`);
if (process.env.GITHUB_OUTPUT)
  appendFileSync(process.env.GITHUB_OUTPUT, `server=${origin}\nclient-id=${app.client_id}\n`);
