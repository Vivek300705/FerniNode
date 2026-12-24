import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Ferni, verifyWebhook } from "./index.js";

let calls, answers, server, ferni;
before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const next = answers.shift() ?? [200, { success: true, data: {} }];
    if (next === "lost") return req.socket.destroy();
    const [status, answer, headers] = next;
    res.writeHead(status, headers).end(typeof answer === "object" ? JSON.stringify(answer) : answer);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  ferni = new Ferni({ apiKey: "pk_test_x", baseUrl: `http://127.0.0.1:${server.address().port}/api/v2`, timeout: 2000 });
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  answers = [];
});
const line = ({ method, url }) => `${method} ${url.replace("/api/v2/developers", "")}`;

test("Ferni's own SDK example works, with the two required fields filled in", async () => {
  answers = [[200, { success: true, data: { id: "mcp_1" } }]];
  const server = await ferni.mcp.create({ name: "my-crm", endpoint: "https://mcp.yourcompany.com" });
  assert.deepEqual(server, { id: "mcp_1" });
  assert.equal(calls[0].url, "/api/v2/developers/mcp-servers");
  assert.equal(calls[0].headers.authorization, "Bearer pk_test_x");
  assert.deepEqual(JSON.parse(calls[0].body), { description: "my-crm", transport: "http", name: "my-crm", endpoint: "https://mcp.yourcompany.com" });
  await ferni.mcp.create({ name: "local", description: "Files", transport: "stdio", command: "node" });
  assert.deepEqual(JSON.parse(calls[1].body), { description: "Files", name: "local", transport: "stdio", command: "node" });
});

test("every endpoint in the API reference has a method", async () => {
  for (const [name, path] of [["mcp", "mcp-servers"], ["tools", "tools"], ["webhooks", "webhooks"], ["workflows", "workflows"], ["activities", "activities"]]) {
    calls = [];
    await ferni[name].create({ name: "a" });
    await ferni[name].list();
    await ferni[name].get("a/b");
    await ferni[name].update("1", {});
    await ferni[name].delete("1");
    assert.deepEqual(calls.map(line), [`POST /${path}`, `GET /${path}`, `GET /${path}/a%2Fb`, `PUT /${path}/1`, `DELETE /${path}/1`]);
  }
  calls = [];
  await ferni.mcp.test("1");
  await ferni.mcp.tools("1");
  await ferni.tools.test("1", { arguments: {} });
  await ferni.webhooks.test("1");
  await ferni.webhooks.logs("1", { limit: 5, cursor: undefined });
  await ferni.workflows.execute("1", { a: 1 });
  await ferni.workflows.test("1", { a: 1 });
  await ferni.workflows.executions("1");
  await ferni.workflows.execution("1", "2");
  await ferni.activities.stats();
  await ferni.oauth.providers.list();
  await ferni.oauth.authorize({ providerId: "1" });
  await ferni.oauth.tokens.list();
  await ferni.oauth.tokens.revoke("1");
  assert.deepEqual(calls.map(line), [
    "POST /mcp-servers/1/test", "GET /mcp-servers/1/tools", "POST /tools/1/test", "POST /webhooks/1/test", "GET /webhooks/1/logs?limit=5",
    "POST /workflows/1/execute", "POST /workflows/1/test", "GET /workflows/1/executions", "GET /workflows/1/executions/2",
    "GET /activities/stats", "GET /oauth/providers", "POST /oauth/authorize", "GET /oauth/tokens", "DELETE /oauth/tokens/1",
  ]);
  assert.equal(calls[0].body, "{}"); // the real server answers 411 to a POST with no length
  assert.deepEqual(JSON.parse(calls[6].body), { dryRun: true, input: { a: 1 } });
  assert.throws(() => ferni.mcp.get(".."), TypeError);
  assert.throws(() => ferni.mcp.delete(undefined), TypeError);
});

test("a read is sent again after a lost answer or a 5xx", async () => {
  answers = ["lost", [503, "busy"], [200, { success: true, data: [] }]];
  assert.deepEqual(await ferni.webhooks.list(), []);
  assert.equal(calls.length, 3);
});

test("a workflow is never run twice, and nothing is made or deleted twice", async () => {
  answers = ["lost", [500, {}], "lost", "lost"];
  await assert.rejects(ferni.workflows.execute("wf_1"), { code: "no_answer", status: undefined });
  await assert.rejects(ferni.workflows.execute("wf_1"), { status: 500 });
  await assert.rejects(ferni.webhooks.create({ name: "a" }), { code: "no_answer" });
  await assert.rejects(ferni.tools.delete("1"), { code: "no_answer" });
  assert.equal(calls.length, 4);
});

test("a 429 is waited out until X-RateLimit-Reset, or thrown when that is far away", async () => {
  const reset = (seconds) => ({ "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + seconds) });
  answers = [[429, { error: "Rate limit exceeded" }, reset(2)]];
  const start = Date.now();
  await ferni.workflows.execute("wf_1");
  assert.ok(Date.now() - start >= 1000);
  assert.equal(calls.length, 2);
  answers = [[429, { error: "Rate limit exceeded" }, reset(3600)]];
  await assert.rejects(ferni.mcp.list(), (error) => error.status === 429 && error.retryAfter > 3500);
  assert.equal(calls.length, 3);
});

test("errors are readable and never contain the key", async () => {
  // The first is copied from the real API.
  answers = [[401, { error: "Missing API key" }, { "x-request-id": "r1" }], [404, "Not Found"], [200, { success: false, error: { message: "Name taken", code: "conflict" } }], [200, "<html>"]];
  await assert.rejects(ferni.mcp.list(), { status: 401, message: "Missing API key", requestId: "r1" });
  await assert.rejects(ferni.workflows.executions("1"), { status: 404, message: "Ferni answered 404", body: "Not Found" });
  await assert.rejects(ferni.tools.create({}), { message: "Name taken", code: "conflict" });
  await assert.rejects(ferni.tools.create({}), { code: "not_json" });
  assert.equal(calls.length, 4);
  assert.throws(() => new Ferni({ apiKey: "pk_live_secret\n" }), (error) => error instanceof TypeError && !error.message.includes("secret"));
  assert.throws(() => new Ferni({}), TypeError);
});

test("webhooks: a real one passes, a forged, changed, short or old one does not", () => {
  const raw = JSON.stringify({ id: "evt_1", type: "session.ended", data: { note: "é" } });
  const sign = (body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", "whsec").update(`${t}.${body}`).digest("hex")}`;
  assert.equal(verifyWebhook(raw, { "x-ferni-signature": sign(raw) }, "whsec").id, "evt_1");
  assert.equal(verifyWebhook(Buffer.from(raw), new Headers({ "X-Ferni-Signature": sign(raw) }), "whsec").id, "evt_1");
  const refused = { code: "invalid_signature" };
  assert.throws(() => verifyWebhook(raw + " ", { "x-ferni-signature": sign(raw) }, "whsec"), refused);
  assert.throws(() => verifyWebhook(raw, { "x-ferni-signature": sign(raw) }, "other"), refused);
  assert.throws(() => verifyWebhook(raw, { "x-ferni-signature": "t=1,v1=abc" }, "whsec"), refused);
  assert.throws(() => verifyWebhook(raw, {}, "whsec"), refused);
  assert.throws(() => verifyWebhook(raw, { "x-ferni-signature": sign(raw, Math.floor(Date.now() / 1000) - 301) }, "whsec"), { code: "too_old" });
  assert.throws(() => verifyWebhook(raw, {}, ""), TypeError);
});
