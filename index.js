import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_MS = 60_000;

export class FerniError extends Error {
  constructor(message, { status, code, requestId, body, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "FerniError";
    this.status = status; // undefined when there was no answer
    this.code = code;
    this.requestId = requestId;
    this.body = body; // the whole error answer
    this.retryAfter = retryAfter; // seconds
  }
}

const segment = (value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError("An id is missing or not usable in a path");
  return encodeURIComponent(text);
};

const crud = (call, path) => ({
  create: (body) => call("POST", path, { body }),
  list: (query) => call("GET", path, { query }),
  get: (id) => call("GET", `${path}/${segment(id)}`),
  update: (id, body) => call("PUT", `${path}/${segment(id)}`, { body }),
  delete: (id) => call("DELETE", `${path}/${segment(id)}`),
});

export class Ferni {
  #apiKey;
  #options;

  constructor({ apiKey, ...options } = {}) {
    // Checked here because fetch would print a key with a line break in it inside its own error.
    if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey)) throw new TypeError("Ferni needs an apiKey without spaces or line breaks");
    this.#apiKey = apiKey;
    this.#options = { baseUrl: "https://api.ferni.ai/api/v2", timeout: 60_000, maxRetries: 3, ...options };
    const call = (...args) => this.#request(...args);

    const mcp = crud(call, "/mcp-servers");
    this.mcp = {
      ...mcp,
      // Ferni's SDK example gives only a name and an endpoint, but its guide says these two are required.
      create: (server) => mcp.create({ description: server.name, ...(server.endpoint && { transport: "http" }), ...server }),
      test: (id) => call("POST", `/mcp-servers/${segment(id)}/test`),
      tools: (id) => call("GET", `/mcp-servers/${segment(id)}/tools`),
    };
    this.tools = { ...crud(call, "/tools"), test: (id, body) => call("POST", `/tools/${segment(id)}/test`, { body }) };
    this.webhooks = {
      ...crud(call, "/webhooks"),
      test: (id) => call("POST", `/webhooks/${segment(id)}/test`),
      logs: (id, query) => call("GET", `/webhooks/${segment(id)}/logs`, { query }),
    };
    this.workflows = {
      ...crud(call, "/workflows"),
      execute: (id, input) => call("POST", `/workflows/${segment(id)}/execute`, { body: { input } }),
      test: (id, input, { dryRun = true } = {}) => call("POST", `/workflows/${segment(id)}/test`, { body: { dryRun, input } }),
      executions: (id, query) => call("GET", `/workflows/${segment(id)}/executions`, { query }),
      execution: (id, executionId) => call("GET", `/workflows/${segment(id)}/executions/${segment(executionId)}`),
    };
    this.activities = { ...crud(call, "/activities"), stats: (query) => call("GET", "/activities/stats", { query }) };
    this.oauth = {
      providers: crud(call, "/oauth/providers"),
      authorize: (body) => call("POST", "/oauth/authorize", { body }),
      tokens: { list: () => call("GET", "/oauth/tokens"), revoke: (id) => call("DELETE", `/oauth/tokens/${segment(id)}`) },
    };
  }

  async #request(method, path, { query = {}, body } = {}) {
    const url = new URL(`${this.#options.baseUrl}/developers${path}`);
    for (const [name, value] of Object.entries(query)) if (value != null) url.searchParams.set(name, value);
    const headers = { authorization: `Bearer ${this.#apiKey}`, accept: "application/json" };
    // Ferni's server refuses a POST without a length, so one is always sent, even for an empty body.
    if (method !== "GET" && method !== "DELETE") {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body ?? {});
    }

    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(url, { method, headers, body });
      } catch (error) {
        const { status } = error;
        // Ferni documents no idempotency keys, so only a read is repeated after a lost answer or a 5xx. A 429 was turned away.
        const retryable = status === 429 || (method === "GET" && (error.code === "no_answer" || status >= 500));
        const backoff = Math.min(30_000, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);
        const wait = Math.max(backoff, (error.retryAfter ?? 0) * 1000);
        if (!retryable || attempt >= this.#options.maxRetries || wait > MAX_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  async #once(url, init) {
    let response, text;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(this.#options.timeout) });
      text = await response.text(); // read here, so an answer that breaks off counts as lost
    } catch (cause) {
      throw new FerniError(`No answer from Ferni: ${cause.message}`, { code: "no_answer", cause });
    }
    const { status, headers } = response;
    const requestId = headers.get("x-request-id") ?? undefined;
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch (cause) {
      if (response.ok) throw new FerniError("Ferni answered with something that is not JSON", { status, code: "not_json", requestId, body: text, cause });
    }
    if (response.ok && body?.success !== false) return body?.data;
    const reset = status === 429 ? Number(headers.get("x-ratelimit-reset")) : 0; // Unix seconds
    const seconds = Number(headers.get("retry-after")) || (reset ? Math.max(1, Math.ceil(reset - Date.now() / 1000)) : undefined);
    const message = typeof body?.error === "string" ? body.error : body?.error?.message;
    throw new FerniError(message ?? `Ferni answered ${status}`, {
      status,
      code: typeof body?.error?.code === "string" ? body.error.code : undefined,
      requestId,
      body: body ?? text,
      retryAfter: seconds,
    });
  }
}

/** Checks a webhook and returns its event. Give it the raw body, not the parsed one. */
export function verifyWebhook(rawBody, headers, secret) {
  if (!secret) throw new TypeError("verifyWebhook needs the webhook's secret");
  const header = headers.get?.("x-ferni-signature") ?? headers["x-ferni-signature"] ?? "";
  const { t = "", v1 = "" } = Object.fromEntries(String(header).split(",").map((part) => part.trim().split("=")));
  const given = Buffer.from(v1);
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest("hex"));
  // The lengths are compared first, because timingSafeEqual throws a RangeError when they differ.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new FerniError("Not a valid Ferni webhook", { code: "invalid_signature" });
  }
  if (!(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) throw new FerniError("This Ferni webhook is too old", { code: "too_old" });
  return JSON.parse(Buffer.from(rawBody).toString());
}
