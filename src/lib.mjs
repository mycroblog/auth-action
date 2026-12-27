// SPDX-License-Identifier: MIT

// What the two steps share: the workflow commands of the runner, and requests that try again.

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** An error whose message tells the reader what to check. */
export class ActionError extends Error {}

/** `text` as the message of a workflow command, which ends at a line break. */
const escaped = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

export const command = (name, text) => process.stdout.write(`::${name}::${escaped(text)}\n`);

/** Writes `name` to the runner's file `file` (GITHUB_OUTPUT or GITHUB_STATE). */
export function put(file, name, value) {
  const end = `end_${randomUUID()}`;
  appendFileSync(process.env[file], `${name}<<${end}\n${value}\n${end}\n`);
}

export const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

/** The origin of the server: the `aud` it expects, with no path and no slash at the end. */
export function originOf(server) {
  if (!URL.canParse(server)) throw new ActionError(`"server" is not a URL: ${server}. Write it as https://my.example.`);
  const url = new URL(server);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new ActionError(`"server" must start with https://: ${server}`);
  return url.origin;
}

const attempts = 4;

/**
 * Fetches `url`, and again a few times while the network fails or the answer says to come back (429, 5xx). It follows
 * no redirect, so that what it sends goes to `url` alone. Returns the status and the JSON of the answer, if it is JSON.
 */
export async function request(url, what, options = {}) {
  for (let attempt = 1; ; attempt++) {
    let wait = 2 ** attempt * 500;
    let failure;
    try {
      const res = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      let body = {};
      try {
        body = JSON.parse(text) ?? {};
      } catch {
        // No JSON: the status says enough.
      }
      if ((res.status !== 429 && res.status < 500) || attempt === attempts) return { status: res.status, body };
      const after = Number(res.headers.get("Retry-After"));
      if (after > 0) wait = Math.min(after, 30) * 1000;
    } catch (error) {
      failure = error;
    }
    if (attempt === attempts)
      throw new ActionError(`${what} did not answer: ${failure?.cause?.message ?? failure?.message}`);
    await sleep(wait);
  }
}
