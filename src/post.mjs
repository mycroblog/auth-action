// SPDX-License-Identifier: MIT

// Revokes the access token when the job ends. A failure does not fail the job, whose work is done: the token ends
// within the hour by itself.

import { command, request } from "./lib.mjs";

const {
  STATE_origin: origin,
  "STATE_client-id": clientId,
  "STATE_access-token": token,
} = process.env;

if (token) {
  let failure;
  try {
    const { status } = await request(`${origin}/oauth/revoke`, origin, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, token }),
    });
    if (status !== 200) failure = `status ${status}`;
  } catch (error) {
    failure = error.message;
  }
  if (failure === undefined) console.log("Revoked the access token.");
  else command("warning", `The access token was not revoked (${failure}). It stops working an hour after it was given.`);
}
