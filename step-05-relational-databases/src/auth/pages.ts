// The three pages a person sees while connecting the server from Claude or ChatGPT:
//   /sign-in         sign in, or create an account (open sign-up, no email verification)
//   /choose-company  pick which company this connection works in
//   /consent         allow or deny the app
//
// Better Auth redirects to each page with a signed copy of the original authorization request in
// the query string. Each page sends that query back unchanged as `oauth_query`; Better Auth checks
// the signature, so a page can't change what the app asked for. Each call answers with
// `{ redirect: true, url }`, and the page goes to `url`: the next page, or back to the app.
//
// Plain HTML with a little inline script, served by the Worker. React arrives in step 9.
// Text from the database or the app (company names, app names) is set with textContent, never
// innerHTML, because an app picks its own name when it registers and could put HTML in it.

// Shared by every page: the signed query, a JSON POST helper and "go where Better Auth says".
const SHARED_SCRIPT = `
const oauthQuery = location.search.slice(1);
const errorBox = document.getElementById("error");
function showError(message) { errorBox.textContent = message; errorBox.hidden = false; }
async function call(method, path, body) {
  const res = await fetch("/api/auth" + path, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify({ ...body, oauth_query: oauthQuery || undefined }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong (" + res.status + ").");
  return data;
}
function follow(data, fallback) {
  if (data && data.url) location.href = data.url;
  else document.querySelector("main").textContent = fallback;
}
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom sales</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  label { display: block; margin: .75rem 0 .25rem; }
  input[type=text], input[type=email], input[type=password] { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .5rem 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; }
  #error { color: #b42318; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p id="error" role="alert" hidden></p>
${body}
</main>
<script>${SHARED_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The pages may talk only to this Worker, and may not be framed by another site: that stops
      // a page from hiding the consent screen in an invisible frame and tricking a click (clickjacking).
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in",
    `<form id="sign-in">
  <label for="si-email">Email</label><input id="si-email" type="email" autocomplete="email" required>
  <label for="si-password">Password</label><input id="si-password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
</form>
<h2>New here? Create an account</h2>
<p class="muted">Any email and password works. There is no email check.</p>
<form id="sign-up">
  <label for="su-name">Name</label><input id="su-name" type="text" autocomplete="name" required maxlength="100">
  <label for="su-email">Email</label><input id="su-email" type="email" autocomplete="email" required>
  <label for="su-password">Password (at least 8 characters)</label><input id="su-password" type="password" autocomplete="new-password" required minlength="8">
  <button type="submit">Create account</button>
</form>`,
    `
const done = "You're signed in. You can close this tab.";
document.getElementById("sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    follow(await call("POST", "/sign-in/email", {
      email: document.getElementById("si-email").value,
      password: document.getElementById("si-password").value,
    }), done);
  } catch (error) { showError(error.message); }
});
document.getElementById("sign-up").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    follow(await call("POST", "/sign-up/email", {
      name: document.getElementById("su-name").value,
      email: document.getElementById("su-email").value,
      password: document.getElementById("su-password").value,
    }), done);
  } catch (error) { showError(error.message); }
});
`,
  );
}

export function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    `<p>Which company should this connection work in? You'll only see that company's data.</p>
<form id="choose">
  <div id="companies"><p class="muted">Loading your companies…</p></div>
  <button type="submit">Continue</button>
</form>`,
    `
(async () => {
  const list = document.getElementById("companies");
  try {
    const companies = await call("GET", "/organization/list");
    list.textContent = "";
    if (!companies.length) { showError("Your account isn't in any company yet."); return; }
    companies.forEach((company, index) => {
      const label = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio"; radio.name = "company"; radio.value = company.id; radio.checked = index === 0;
      label.append(radio, " ", company.name);
      list.append(label);
    });
  } catch (error) { showError(error.message); }
})();
document.getElementById("choose").addEventListener("submit", async (event) => {
  event.preventDefault();
  const chosen = document.querySelector("input[name=company]:checked");
  if (!chosen) { showError("Pick a company first."); return; }
  try {
    await call("POST", "/organization/set-active", { organizationId: chosen.value });
    follow(await call("POST", "/oauth2/continue", { postLogin: true }), "Company chosen. You can close this tab.");
  } catch (error) { showError(error.message); }
});
`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access?",
    `<p><strong id="app-name">An app</strong> wants to read your Stockroom sales data in <strong id="company-name">your company</strong>.</p>
<p class="muted">It will be able to: <span id="scopes"></span></p>
<p class="muted">After you allow it, you'll return to <span id="return-host">the app</span>.</p>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>`,
    `
const params = new URLSearchParams(location.search);
const describe = { openid: "know who you are", profile: "see your name", email: "see your email address", offline_access: "stay connected until you disconnect it" };
document.getElementById("scopes").textContent =
  (params.get("scope") || "").split(" ").filter(Boolean).map((s) => describe[s] || s).join(", ") || "use the server";
(async () => {
  try {
    // The app's name is self-chosen at registration, so we also show where you'll be sent back.
    const app = await call("GET", "/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""));
    if (app.client_name) document.getElementById("app-name").textContent = app.client_name;
    const redirect = params.get("redirect_uri");
    if (redirect) document.getElementById("return-host").textContent = new URL(redirect).host;
    const current = await call("GET", "/get-session");
    const companies = await call("GET", "/organization/list");
    const company = companies.find((c) => c.id === current?.session?.activeOrganizationId);
    if (company) document.getElementById("company-name").textContent = company.name;
  } catch (error) { showError(error.message); }
})();
async function answer(accept) {
  try { follow(await call("POST", "/oauth2/consent", { accept }), accept ? "Allowed." : "Denied."); }
  catch (error) { showError(error.message); }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));
`,
  );
}
