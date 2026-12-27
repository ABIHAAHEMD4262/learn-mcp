import { DEPLOYED } from "./environments.ts";
import { connectAs, loginWith } from "./live.ts";

// Signs the two test people in to STAGING without a browser, so that the pipeline can check staging:
//
//   npm run login:staging
//
// It goes through the same steps as the sign-in pages (src/auth/pages.ts): password, then consent. The two
// passwords come from STAGING_ALICE_PASSWORD and STAGING_BOB_PASSWORD, which are GitHub secrets. They belong
// to made-up people on staging only, and production doesn't know them.

const ORIGIN = DEPLOYED.staging.origin;

async function walk(name: string, start: URL): Promise<URLSearchParams> {
  const variable = `STAGING_${name.toUpperCase()}_PASSWORD`;
  const password = process.env[variable];
  if (!password) throw new Error(`${variable} is missing.`);
  const cookies = new Map<string, string>();

  async function send(url: URL, body?: object): Promise<Response> {
    if (url.origin !== ORIGIN) throw new Error("The sign-in left staging, so it was stopped.");
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      headers: {
        accept: "application/json",
        origin: ORIGIN,
        cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }
  const post = async (path: string, body: object, page: URL): Promise<URL> => {
    const response = await send(new URL(`/api/auth${path}`, ORIGIN), { ...body, oauth_query: page.search.slice(1) });
    const data = (await response.json().catch(() => ({}))) as { url?: string; message?: string };
    if (!response.ok || !data.url) throw new Error(`${name}: ${path} answered ${response.status} ${data.message ?? ""}`);
    return new URL(data.url, ORIGIN);
  };

  // At most a few pages: sign-in, consent, and back to the callback address.
  let next = start;
  for (let step = 0; step < 6; step++) {
    if (next.searchParams.has("code")) return next.searchParams;
    if (next.pathname === "/sign-in") next = await post("/sign-in/email", { email: `${name}@example.com`, password }, next);
    else if (next.pathname === "/consent") next = await post("/oauth2/consent", { accept: true, scope: next.searchParams.get("scope") ?? "" }, next);
    else {
      const response = await send(next);
      const to = response.headers.get("location");
      if (!to) throw new Error(`${name}: ${next.pathname} answered ${response.status} and led nowhere.`);
      next = new URL(to, ORIGIN);
    }
  }
  throw new Error(`${name}: the sign-in didn't end.`);
}

for (const name of ["alice", "bob"]) {
  await loginWith(name, (url) => walk(name, url));
  const { client } = await connectAs(name);
  console.log(`${name} is signed in to staging. The server lists ${(await client.listTools()).tools.length} tools.`);
  await client.close();
}
