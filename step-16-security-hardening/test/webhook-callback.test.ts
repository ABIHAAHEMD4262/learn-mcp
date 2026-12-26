import { afterEach, describe, expect, it, vi } from "vitest";
import { isPublicAddress, post, problemWithUrl, secretBytes, sign, verifyCallback } from "../src/events/callback";

// Step 15, prompt 4: calling an address that an app gave us. No database, and no real network: fetch is
// replaced, so nothing here calls anybody.

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const TO = { subscriptionId: "sub_1", url: "https://hooks.app-under-test.com/in", secrets: [SECRET] };

type Outside = { addresses?: string[]; answer?: (request: Request) => Response | Promise<Response> };
// Answers the name look-up with `addresses`, and the app's address with `answer`. Returns the calls made.
function outside({ addresses = ["93.184.216.34"], answer = () => new Response("ok") }: Outside) {
  const calls: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const v6 = url.searchParams.get("type") === "AAAA";
      return Response.json({ Answer: addresses.filter((a) => a.includes(":") === v6).map((data) => ({ type: v6 ? 28 : 1, data })) });
    }
    calls.push(request.clone());
    return answer(request);
  });
  return calls;
}
afterEach(() => vi.restoreAllMocks());

describe("which addresses are allowed", () => {
  it.each([
    "http://app.example.com/hook", "ftp://app.com/x", "not a url", "https://user:pw@app.com/", "https://app.com:8443/", "https://app.com/#x",
    "https://localhost/", "https://foo.localhost/", "https://intranet/", "https://db.internal/", "https://printer.local/", "https://app.com.internal./",
    "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://[::ffff:10.0.0.1]/", "https://169.254.169.254/latest", "https://93.184.216.34/",
  ])("refuses %s", (url) => expect(problemWithUrl(url)).toBeTruthy());

  it("accepts an ordinary https address", () => expect(problemWithUrl("https://hooks.app.com/in?x=1")).toBeNull());

  it.each(["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "192.0.2.1", "198.18.0.1", "203.0.113.9", "224.0.0.1", "255.255.255.255", "999.1.1.1", "::1", "::", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "2001:db8::1", "2002:a00:1::", "64:ff9b::a00:1", "ff02::1"])(
    "%s is not a public address",
    (ip) => expect(isPublicAddress(ip)).toBe(false),
  );
  it.each(["93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4001::200e"])("%s is a public address", (ip) => expect(isPublicAddress(ip)).toBe(true));

  it.each([[["10.0.0.5"]], [["93.184.216.34", "10.0.0.5"]], [["93.184.216.34", "fd00::1"]], [[]]])("never calls a name that points to %j", async (addresses) => {
    const calls = outside({ addresses });
    expect(await post(TO, "msg_1", {})).toEqual({ ok: false, reason: "connection_refused" });
    expect(calls).toHaveLength(0);
  });

  it("checks the name again before every call, because it can change", async () => {
    outside({});
    expect((await post(TO, "msg_1", {})).ok).toBe(true);
    vi.restoreAllMocks();
    const calls = outside({ addresses: ["192.168.0.10"] });
    expect((await post(TO, "msg_1", {})).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("the call itself", () => {
  it("is signed, so the app can check it with its secret", async () => {
    const calls = outside({});
    await post({ ...TO, secrets: [SECRET, `whsec_${btoa("another-secret-of-32-characters!")}`] }, "msg_1", { hello: "world" });
    const request = calls[0]!;
    const body = await request.text();
    const time = request.headers.get("webhook-timestamp")!;
    expect(Math.abs(Number(time) - Date.now() / 1000)).toBeLessThan(10);
    expect(request.headers.get("webhook-id")).toBe("msg_1");
    expect(request.headers.get("X-MCP-Subscription-Id")).toBe("sub_1");

    // Checked the way an app would, with the platform's own HMAC check.
    const signatures = request.headers.get("webhook-signature")!.split(" ");
    expect(signatures).toHaveLength(2); // the new secret and the old one
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("0123456789abcdef0123456789abcdef"), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const given = Uint8Array.from(atob(signatures[0]!.replace("v1,", "")), (c) => c.charCodeAt(0));
    const check = (text: string) => crypto.subtle.verify("HMAC", key, given, new TextEncoder().encode(text));
    expect(await check(`msg_1.${time}.${body}`)).toBe(true);
    expect(await check(`msg_1.${time}.${body} `)).toBe(false);
  });

  // The example from the Standard Webhooks library's own tests.
  it("matches the published example", async () => {
    expect(await sign("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}')).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("never follows a redirect", async () => {
    const calls = outside({ answer: () => new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } }) });
    expect(await post(TO, "msg_1", {})).toMatchObject({ ok: false, reason: "http_4xx", status: 302 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
  });

  it("says only what kind of failure it was", async () => {
    outside({ answer: () => new Response("secret details", { status: 500 }) });
    expect(await post(TO, "msg_1", {})).toEqual({ ok: false, reason: "http_5xx", status: 500 });
    vi.restoreAllMocks();
    outside({ answer: () => { throw new DOMException("too slow", "TimeoutError"); } });
    expect(await post(TO, "msg_1", {})).toEqual({ ok: false, reason: "timeout" });
  });

  it("reads only the start of a very long answer", async () => {
    outside({ answer: () => new Response("x".repeat(1_000_000)) });
    const result = await post(TO, "msg_1", {});
    expect(result.ok && result.answer.length).toBeLessThan(100_000);
  });
});

describe("asking an address first", () => {
  it("accepts one that sends our text back, and nothing else", async () => {
    outside({ answer: async (r) => Response.json({ challenge: ((await r.json()) as { challenge: string }).challenge }) });
    expect(await verifyCallback(TO)).toBeNull();
    for (const answer of ["ok", "null", '{"challenge":""}', '{"challenge":"guess"}', '{"challenge":1}']) {
      vi.restoreAllMocks();
      outside({ answer: () => new Response(answer) });
      expect(await verifyCallback(TO), answer).toBe("challenge_failed");
    }
  });
});

describe("the app's secret", () => {
  it.each(["", "whsec_", "whsec_short", SECRET.slice(6), `whsec_${btoa("x".repeat(23))}`, `whsec_${btoa("x".repeat(65))}`, "whsec_!!!!"])("refuses %j", (s) => expect(secretBytes(s)).toBeNull());
  it("accepts 24 to 64 bytes", () => {
    expect(secretBytes(`whsec_${btoa("x".repeat(24))}`)).toHaveLength(24);
    expect(secretBytes(`whsec_${btoa("x".repeat(64))}`)).toHaveLength(64);
  });
});
