import { connectAs, login } from "./live.ts";

// Signs one test person in to the live server, for npm run evals and npm run verify:
//
//   npm run login alice
//
// You type the password on the server's own page in the browser, never here.

const name = process.argv[2] ?? "";
await login(name);
const { client } = await connectAs(name);
const { tools } = await client.listTools();
console.log(`${name} is signed in. The server lists ${tools.length} tools.`);
await client.close();
