// SPDX-License-Identifier: MIT

// Runs the two steps as the runner does, against a fake of GitHub's ID token endpoint and of a server.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const claims = { iss: "https://token.actions.githubusercontent.com", sub: "repo:a@1/b@2:ref:refs/heads/main" };
const jwt = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;

let dir, http, origin, requests, answers;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "auth-action-"));
  requests = [];
  answers = {
    "/id": [[200, { value: jwt }]],
    "/oauth/token": [[200, { access_token: "secret-token", token_type: "Bearer", expires_in: 3600 }]],
    "/oauth/revoke": [[200, {}]],
  };
  http = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://localhost");
    requests.push({ path: url.pathname, query: url.searchParams, form: new URLSearchParams(body), headers: req.headers });
    const queue = answers[url.pathname];
    // The last answer stays.
    const [status, json, headers = {}] = queue.length > 1 ? queue.shift() : queue[0];
    res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(json));
  });
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${http.address().port}`;
});

afterEach(() => {
  http.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The values of a file that the runner reads back. */
const values = (file) =>
  Object.fromEntries(
    [...readFileSync(join(dir, file), "utf8").matchAll(/^(.+?)<<(.+)\n([\s\S]*?)\n\2$/gm)].map(([, k, , v]) => [k, v]),
  );

async function run(step, env) {
  writeFileSync(join(dir, "output"), "");
  writeFileSync(join(dir, "state"), "");
  const child = spawn(process.execPath, [fileURLToPath(new URL(`../src/${step}.mjs`, import.meta.url))], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(dir, "output"), GITHUB_STATE: join(dir, "state"), ...env },
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const code = await new Promise((done) => child.on("close", done));
  return { code, log, output: values("output"), state: values("state") };
}

const main = (env = {}) =>
  run("main", {
    INPUT_SERVER: origin,
    "INPUT_CLIENT-ID": "client",
    ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/id?api-version=2`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token",
    ...env,
  });

const post = (state) => run("post", Object.fromEntries(Object.entries(state).map(([k, v]) => [`STATE_${k}`, v])));

test("exchanges the job's ID token, masks the access token, and revokes it at the end", async () => {
  // The audience is the origin, whatever path or slash follows it.
  const got = await main({ INPUT_SERVER: `${origin}/` });

  assert.equal(got.code, 0, got.log);
  assert.equal(got.output["access-token"], "secret-token");
  const [id, exchange] = requests;
  assert.equal(id.query.get("audience"), origin);
  assert.equal(id.query.get("api-version"), "2");
  assert.equal(id.headers.authorization, "Bearer runner-token");
  assert.deepEqual(Object.fromEntries(exchange.form), {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    client_id: "client",
    assertion: jwt,
  });
  // Each secret shows once, in the command that masks it.
  assert.deepEqual(
    got.log.split("\n").filter((line) => line.includes("secret-token") || line.includes(jwt)),
    [`::add-mask::${jwt}`, "::add-mask::secret-token"],
  );

  const end = await post(got.state);
  assert.equal(end.code, 0);
  assert.equal(requests[2].path, "/oauth/revoke");
  assert.deepEqual(Object.fromEntries(requests[2].form), { client_id: "client", token: "secret-token" });
  assert.doesNotMatch(end.log, /secret-token|::warning/);
});

test("says what the job's ID token has when no trust policy accepts it", async () => {
  answers["/oauth/token"] = [[400, { error: "invalid_grant" }]];
  const got = await main();

  assert.equal(got.code, 1);
  assert.match(got.log, /^::error::.*invalid_grant.*%0A {2}sub: repo:a@1\/b@2:ref:refs\/heads\/main/m);
  assert.deepEqual(got.output, {});
  assert.deepEqual(got.state, {});
});

for (const [what, answer, message] of [
  ["an unknown app", [401, { error: "invalid_client" }], /::error::.*client-id/],
  ["a server without the grant", [400, { error: "unsupported_grant_type" }], /::error::.*update/],
  ["another error, in the server's words", [400, { error: "x", error_description: "Why.\n::set-output::" }], /::error::.*\(x\)\. Why\.%0A::set-output::$/m],
  ["what is no such server", [404, null], /::error::.*status 404.*"server"/],
  ["a redirect, which it does not follow", [307, {}, { Location: "/oauth/revoke" }], /::error::.*status 307/],
])
  test(`fails for ${what}`, async () => {
    answers["/oauth/token"] = [answer];
    const got = await main();

    assert.equal(got.code, 1);
    assert.match(got.log, message);
    assert.equal(requests.length, 2);
  });

test("tries again while the server is away", async () => {
  answers["/oauth/token"].unshift([503, { error: "temporarily_unavailable" }]);
  answers["/id"].unshift([500, {}]);

  assert.equal((await main()).output["access-token"], "secret-token");
  assert.equal(requests.length, 4);
});

test("says which permission a job without ID tokens lacks", async () => {
  const got = await main({ ACTIONS_ID_TOKEN_REQUEST_URL: "" });

  assert.equal(got.code, 1);
  assert.match(got.log, /::error::.*id-token: write/);
});

for (const [name, env] of [
  ["no server", { INPUT_SERVER: "" }],
  ["no client ID", { "INPUT_CLIENT-ID": " " }],
  ["a server that is no URL", { INPUT_SERVER: "my.example" }],
  ["a server without TLS", { INPUT_SERVER: "http://my.example" }],
])
  test(`asks for no ID token with ${name}`, async () => {
    const got = await main(env);

    assert.equal(got.code, 1);
    assert.match(got.log, /^::error::.*(server|client-id)/m);
    assert.equal(requests.length, 0);
  });

test("warns, and does not fail the job, when the token is not revoked", async () => {
  answers["/oauth/revoke"] = [[400, { error: "invalid_client" }]];
  const end = await post({ origin, "client-id": "client", "access-token": "secret-token" });

  assert.equal(end.code, 0);
  assert.match(end.log, /^::warning::/m);
});

test("revokes nothing when no token was given", async () => {
  assert.equal((await post({})).code, 0);
  assert.equal(requests.length, 0);
});
