import { ENVIRONMENT, connectAs, login } from "./live.ts";

// Signs one test person in to staging (or production, with -- --target=production), for the other scripts:
//
//   npm run login alice
//
// You type the password on the server's own page in the browser, never here.

const name = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";
await login(name);
const { client } = await connectAs(name);
const { tools } = await client.listTools();
console.log(`${name} is signed in to ${ENVIRONMENT}. The server lists ${tools.length} tools.`);
await client.close();
