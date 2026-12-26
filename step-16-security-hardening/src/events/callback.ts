import { env } from "cloudflare:workers";

// Step 15: calling an app's webhook. The address comes from outside, so it is the most dangerous input
// this server takes: a bad one could make our server call a machine that only our server can reach, or
// flood someone else's site. We check it ourselves and don't count on Cloudflare to block it.
//
// The checks run before EVERY call, not only when the app subscribes, because a name can point to a
// good address today and to a private one tomorrow.
//
// One gap stays: a Worker can't tell fetch() which address to use, so the name is looked up once by us
// and once more by fetch(). An address that changes in between would pass. See NOTES.md.

const TIMEOUT_MS = 5000;
const MAX_ANSWER_BYTES = 4096;
const DNS_URL = "https://cloudflare-dns.com/dns-query";

// The only reasons an app is ever told, as the Events extension lists them. Never the other side's
// answer: that would let someone use this server to look at places they can't reach themselves. So a
// private address is just "connection_refused", and a redirect, which we don't follow, "http_4xx".
export type FailReason = "connection_refused" | "timeout" | "http_4xx" | "http_5xx" | "challenge_failed";

const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|example|invalid|onion|arpa)$/;

// The rules that need no network. Returns what is wrong, or null.
export function problemWithUrl(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "The callback address is not a valid URL.";
  }
  if (url.protocol !== "https:") return "The callback address must start with https://.";
  if (url.username || url.password) return "The callback address can't contain a user name or password.";
  if (url.hash) return "The callback address can't contain a # part.";
  if (url.port) return "The callback address must use the normal https port.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // new URL() already turned forms like 0x7f.1 into 127.0.0.1, so this catches those too.
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return "The callback address must use a name, not an IP address.";
  if (!host.includes(".") || PRIVATE_NAME.test(host)) return "The callback address must be a public one.";
  if (host === new URL(env.BETTER_AUTH_URL).hostname) return "The callback address can't be this server itself.";
  return null;
}

// Whether an IPv4 address is an ordinary public one. The list is IANA's special-purpose registry.
function isPublicV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  return !(a === 203 && b === 0 && c === 113);
}

// IPv6: only 2000::/3 is public, and parts of it are not (documentation, and ranges that wrap an IPv4
// address, which could be a private one).
function isPublicV6(ip: string): boolean {
  const [first = "", second = ""] = ip.toLowerCase().split(":");
  const a = parseInt(first || "0", 16);
  const b = parseInt(second || "0", 16);
  if (Number.isNaN(a) || a < 0x2000 || a > 0x3fff) return false;
  if (a === 0x2001 && (b < 0x0200 || b === 0x0db8)) return false;
  return a !== 0x2002 && !(a === 0x3fff && b < 0x1000);
}

export const isPublicAddress = (ip: string) => (ip.includes(":") ? isPublicV6(ip) : isPublicV4(ip));

async function lookUp(host: string, type: "A" | "AAAA"): Promise<string[]> {
  const response = await fetch(`${DNS_URL}?name=${encodeURIComponent(host)}&type=${type}`, {
    headers: { Accept: "application/dns-json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`DNS answered ${response.status}`);
  const { Answer = [] } = (await response.json()) as { Answer?: { type: number; data: string }[] };
  return Answer.filter((a) => a.type === (type === "A" ? 1 : 28)).map((a) => a.data);
}

// Every address the name points to must be public. One private address among them is enough to refuse.
async function pointsToPublicPlace(host: string): Promise<boolean> {
  const addresses = (await Promise.all([lookUp(host, "A"), lookUp(host, "AAAA")])).flat();
  return addresses.length > 0 && addresses.every(isPublicAddress);
}

const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

// "whsec_" and then 24 to 64 random bytes in base64. Returns the bytes, or null.
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | null {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return null;
  try {
    const bytes = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

// Standard Webhooks: the app knows the secret, so it can check that a call is really from us and that
// nobody changed it. https://www.standardwebhooks.com
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("The stored webhook secret is not valid.");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1,${toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${timestamp}.${body}`))))}`;
}

export type Destination = {
  subscriptionId: string;
  url: string;
  // Two for a short time after an app changes its secret, so that calls already on their way still pass.
  secrets: string[];
};

export type CallResult = { ok: true; answer: string } | { ok: false; reason: FailReason; status?: number };

// One signed POST. `messageId` stays the same when a message is tried again; the time and the
// signature are new each time.
export async function post(to: Destination, messageId: string, message: object): Promise<CallResult> {
  if (problemWithUrl(to.url)) return { ok: false, reason: "connection_refused" };
  try {
    if (!(await pointsToPublicPlace(new URL(to.url).hostname))) return { ok: false, reason: "connection_refused" };
    // Written once: the signature covers these exact characters.
    const body = JSON.stringify(message);
    const timestamp = Math.floor(Date.now() / 1000);
    const signatures = await Promise.all(to.secrets.map((secret) => sign(secret, messageId, timestamp, body)));
    const response = await fetch(to.url, {
      method: "POST",
      // A redirect could lead to a private address after our checks, so it is never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": messageId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signatures.join(" "),
        "X-MCP-Subscription-Id": to.subscriptionId,
      },
      body,
    });
    if (response.ok) return { ok: true, answer: await readShort(response) };
    await response.body?.cancel();
    return { ok: false, reason: response.status < 500 ? "http_4xx" : "http_5xx", status: response.status };
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_refused" };
  }
}

// At most 4 KB of an answer, so a huge one can't fill the server's memory.
async function readShort(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (size < MAX_ANSWER_BYTES) {
    const { done, value } = await reader.read();
    if (done) return text;
    size += value.length;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

// Compares without stopping at the first difference, so the time it takes says nothing.
function sameText(a: string, b: string): boolean {
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

// Asks the address "do you want these?" before the first event. It must send back our random text.
// Without this, someone could subscribe another person's site and flood it.
export async function verifyCallback(to: Destination): Promise<FailReason | null> {
  const challenge = toBase64(crypto.getRandomValues(new Uint8Array(32)));
  const result = await post(to, `msg_verification_${crypto.randomUUID()}`, { type: "verification", challenge });
  if (!result.ok) return result.reason;
  try {
    const answer = (JSON.parse(result.answer) as { challenge?: unknown } | null)?.challenge;
    return typeof answer === "string" && sameText(answer, challenge) ? null : "challenge_failed";
  } catch {
    return "challenge_failed";
  }
}
