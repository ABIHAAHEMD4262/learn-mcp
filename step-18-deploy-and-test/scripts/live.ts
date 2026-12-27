import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { DEPLOYED, chooseDeployed } from "./environments.ts";

// How the eval, verification and isolation scripts reach a live server: staging, or production with
// --target=production. They sign in the way Claude and ChatGPT do: you type the password on the server's own
// page in your browser, and the script only ever gets a token. The token goes to
// .tokens/<environment>-<name>.json, which git ignores. Delete that folder to sign out.

export const ENVIRONMENT = chooseDeployed(process.argv.slice(2), "staging");
export const SERVER = `${DEPLOYED[ENVIRONMENT].origin}/mcp`;

const PORT = 8976;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const FOLDER = join(import.meta.dirname, "..", ".tokens");

// Reading only: neither script ever needs to change anything on the live server.
const SCOPE = "openid offline_access sales:read";

type ClientInfo = Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
type Tokens = Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
type Saved = { client?: ClientInfo; tokens?: Tokens };

// One signed-in person. `name` is only a label for the file, such as alice or bob.
class SavedSignIn implements OAuthClientProvider {
  private saved: Saved = {};
  private verifier = "";
  private readonly expectedState = crypto.randomUUID();
  private readonly file: string;
  private readonly interactive: boolean;
  private readonly open: (url: URL) => void;

  constructor(name: string, interactive: boolean, open: (url: URL) => void = showLink) {
    if (!/^[a-z]{1,20}$/.test(name)) throw new Error("Use a short name in small letters, such as alice.");
    this.file = join(FOLDER, `${ENVIRONMENT}-${name}.json`);
    this.interactive = interactive;
    this.open = open;
    // A new sign-in starts from nothing, so a second person never gets the first person's token.
    if (interactive) return;
    try {
      this.saved = JSON.parse(readFileSync(this.file, "utf8")) as Saved;
    } catch {
      throw new Error(`${name} is not signed in to ${ENVIRONMENT} yet. Run: npm run login ${name}`);
    }
  }

  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata() {
    return {
      client_name: "Step 18 checks",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    };
  }
  state() {
    return this.expectedState;
  }
  isOurs(state: string | null) {
    return state === this.expectedState;
  }
  clientInformation() {
    return this.saved.client;
  }
  saveClientInformation(client: NonNullable<ClientInfo>) {
    this.saved.client = client;
  }
  tokens() {
    return this.saved.tokens;
  }
  saveTokens(tokens: NonNullable<Tokens>) {
    this.saved.tokens = tokens;
    mkdirSync(FOLDER, { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.saved), { mode: 0o600 });
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
  redirectToAuthorization(url: URL) {
    if (!this.interactive) throw new Error("The saved sign-in has ended. Run npm run login <name> again.");
    // The client library asks for everything the server offers. We need less.
    url.searchParams.set("scope", SCOPE);
    this.open(url);
  }
}

// Not opened by itself: in a normal window the browser may still be signed in as the other person.
function showLink(url: URL): void {
  console.log(`Open this link in a PRIVATE browser window and sign in:\n\n${url.href}\n`);
}

const newClient = () => new Client({ name: "step-18-checks", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });

// Connects as someone who signed in before.
export async function connectAs(name: string) {
  const signIn = new SavedSignIn(name, false);
  const client = newClient();
  await client.connect(new StreamableHTTPClientTransport(new URL(SERVER), { authProvider: signIn }));
  return { client, accessToken: () => signIn.tokens()?.access_token };
}

// Signs in without a person: `walk` gets the sign-in address, goes through the pages itself, and returns what
// the server sent back. Only for the test users on staging (scripts/staging-login.ts).
export async function loginWith(name: string, walk: (url: URL) => Promise<URLSearchParams>): Promise<void> {
  if (ENVIRONMENT !== "staging") throw new Error("Only staging has test users that a script may sign in.");
  let address: URL | undefined;
  const signIn = new SavedSignIn(name, true, (url) => (address = url));
  const transport = new StreamableHTTPClientTransport(new URL(SERVER), { authProvider: signIn });
  try {
    await newClient().connect(transport);
  } catch (error) {
    if (!(error instanceof UnauthorizedError) || !address) throw error;
    const answer = await walk(address);
    if (!signIn.isOurs(answer.get("state"))) throw new Error("The sign-in came back with the wrong state.");
    await transport.finishAuth(answer);
  }
}

// Opens the sign-in page, waits up to 5 minutes for the browser to come back, and saves the token.
export async function login(name: string): Promise<void> {
  const signIn = new SavedSignIn(name, true);
  let arrived!: (params: URLSearchParams) => void;
  const answer = new Promise<URLSearchParams>((resolve) => (arrived = resolve));
  const listener = createServer((request, response) => {
    const url = new URL(request.url ?? "/", REDIRECT);
    if (url.pathname !== "/callback" || !signIn.isOurs(url.searchParams.get("state"))) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/plain" }).end("You can close this page and go back to the terminal.");
    arrived(url.searchParams);
  });
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(PORT, "127.0.0.1", resolve));
  const timer = setTimeout(() => {
    console.error("Nobody signed in within 5 minutes. Try again.");
    process.exit(1);
  }, 5 * 60_000);
  try {
    const transport = new StreamableHTTPClientTransport(new URL(SERVER), { authProvider: signIn });
    try {
      await newClient().connect(transport);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
      await transport.finishAuth(await answer);
    }
  } finally {
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
  }
}
