// SPDX-License-Identifier: MIT

// Exchanges the ID token that GitHub signs for this job for an access token of the server, with the JWT bearer grant
// (RFC 7523 §2.1). The post step (post.mjs) revokes it when the job ends.

import { ActionError, command, input, originOf, put, request } from "./lib.mjs";

/** The ID token of this job for `audience`. */
async function idToken(audience) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: address, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token } = process.env;
  if (!address || !token)
    throw new ActionError(
      'This job cannot get an ID token. Add "id-token: write" to its "permissions". ' +
        "A workflow that a pull request from a fork starts cannot have it.",
    );
  const url = new URL(address);
  url.searchParams.set("audience", audience);
  const { status, body } = await request(url, "GitHub", { headers: { Authorization: `Bearer ${token}` } });
  if (status !== 200 || typeof body.value !== "string")
    throw new ActionError(`GitHub gave no ID token (status ${status}). Run the job again.`);
  command("add-mask", body.value);
  return body.value;
}

/** What a trust policy compares, from the claims of `jwt`; none of it is a secret. */
function claimsOf(jwt) {
  const claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
  return ["iss", "sub", "aud", "repository_id", "repository_owner_id"]
    .filter((name) => claims[name] !== undefined)
    .map((name) => `  ${name}: ${claims[name]}`)
    .join("\n");
}

/** What to check when `origin` refused `jwt`. */
function refusal(origin, { status, body }, jwt) {
  const { error, error_description: description } = body;
  const said = `${origin} gave no access token (${typeof error === "string" ? error : `status ${status}`}).`;
  switch (error) {
    case "invalid_grant":
      return `${said} No trust policy of the app accepts this job. The app's page in Settings → Apps shows why. The job's ID token has:\n${claimsOf(jwt)}`;
    case "invalid_client":
    case "unauthorized_client":
      return `${said} Check "client-id": it is the client ID of an app registered on this server under Settings → Apps.`;
    case "unsupported_grant_type":
      return `${said} The server does not support trust policies yet. Its operator can update it.`;
    case "temporarily_unavailable":
      return `${said} The server could not read GitHub's keys, or had too many requests. Run the job again later.`;
    default:
      return typeof error === "string"
        ? `${said} ${typeof description === "string" ? description : ""}`.trim()
        : `${said} Check that "server" is the address of a mycroblog server.`;
  }
}

try {
  const server = input("server");
  const clientId = input("client-id");
  if (server === "") throw new ActionError('Set "server" to the address of the server, such as https://my.example.');
  if (clientId === "") throw new ActionError('Set "client-id" to the client ID of your app.');
  const origin = originOf(server);
  const jwt = await idToken(origin);
  const answer = await request(`${origin}/oauth/token`, origin, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      client_id: clientId,
      assertion: jwt,
    }),
  });
  const token = answer.body.access_token;
  if (answer.status !== 200 || typeof token !== "string" || token === "")
    throw new ActionError(refusal(origin, answer, jwt));
  command("add-mask", token);
  put("GITHUB_STATE", "origin", origin);
  put("GITHUB_STATE", "client-id", clientId);
  put("GITHUB_STATE", "access-token", token);
  put("GITHUB_OUTPUT", "access-token", token);
  console.log(`Got an access token of ${origin}. It is revoked when the job ends.`);
} catch (error) {
  command("error", error instanceof ActionError ? error.message : String(error?.stack ?? error));
  process.exitCode = 1;
}
