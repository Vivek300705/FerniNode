# Ferni for Node (unofficial sample)

A typed Node client for the [Ferni Developer Platform](https://ferni.ai/developers/getting-started). One file, no dependencies, Node 18 or later. It has the shape of the TypeScript example in Ferni's own guide. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with Ferni.

```
npm install github:Vivek300705/FerniNode
```

```js
import { Ferni } from "ferni-node";

const ferni = new Ferni({ apiKey: process.env.FERNI_API_KEY });

const server = await ferni.mcp.create({ name: "my-crm", endpoint: "https://mcp.yourcompany.com" });
const check = await ferni.mcp.test(server.id);
console.log(check.connected ? check.tools.map((tool) => tool.name) : check.error);
```

The rest follows the API reference: `ferni.mcp`, `ferni.tools`, `ferni.webhooks`, `ferni.workflows`, `ferni.activities` and `ferni.oauth.providers` each have `create`, `list`, `get`, `update` and `delete`. Next to those there are `mcp.tools`, `webhooks.logs`, `workflows.execute`, `workflows.test`, `workflows.executions`, `activities.stats` and the OAuth tokens.

Receiving a webhook:

```js
import { createServer } from "node:http";
import { verifyWebhook } from "ferni-node";

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const event = verifyWebhook(Buffer.concat(chunks), req.headers, process.env.FERNI_WEBHOOK_SECRET);
    if (event.type === "session.ended") console.log(event.data.sessionId, event.data.duration);
    res.end(JSON.stringify({ received: true })); // Ferni counts an answer without a body as failed
  } catch {
    res.writeHead(401).end();
  }
}).listen(3000);
```

Ferni sends an event again when a delivery fails, so remember each `event.id` you have handled.

## What it handles for you

- **Careful retries.** Ferni documents no idempotency keys, so after a lost answer or a 5xx only reads are sent again. A workflow is never run twice.
- **The rate limit.** A 429 is waited out until `X-RateLimit-Reset`, up to a minute. A longer wait is reported at once, with `retryAfter`.
- **Required fields.** The guide's SDK example leaves out `description` and `transport`, which the MCP guide lists as required. They are filled in with the name and `http`.
- **Webhooks.** The signature and the five minute limit are checked, and each event has its own type.
- **Errors.** `FerniError` has `status`, `code`, `body` and `requestId`. It never contains the API key.

## Tests, and what is not tested

`npm test` runs against a local stand-in server, so it needs no key. Nothing has been run with a real key yet.

On 25 December 2026 the real server was asked without a key. It knows every documented route (401) except `GET /workflows/:id/executions`, `POST /workflows/:id/test` and `GET /oauth/callback`, which answered 404. The first two are in this client because they are in the docs. `sandbox.ferni.ai` had no address either, so there is no sandbox option.

The docs do not describe the bodies for tools, activities, OAuth and `execute`, or the query options of lists. Those are typed loosely, and `execute` sends the same `{ input }` as the documented test call.
