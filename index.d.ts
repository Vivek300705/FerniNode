export class FerniError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** Ferni's own code if it sends one, or: no_answer, not_json, invalid_signature, too_old. */
  code?: string;
  requestId?: string;
  /** The whole error answer. */
  body?: any;
  /** Seconds. */
  retryAfter?: number;
}

export interface ClientOptions {
  /** pk_live_... or pk_test_... */
  apiKey: string;
  baseUrl?: string;
  /** Milliseconds for one try. */
  timeout?: number;
  maxRetries?: number;
}

type Query = Record<string, string | number | boolean | undefined>;
/** Ferni does not document every field, so others are allowed and come back untyped. */
type Open = { [field: string]: any };

export interface Resource<Create, Item, Update = Partial<Create>> {
  create(body: Create): Promise<Item>;
  list(query?: Query): Promise<Item[]>;
  get(id: string): Promise<Item>;
  /** Send only the fields that change. */
  update(id: string, body: Update): Promise<Item>;
  delete(id: string): Promise<unknown>;
}

interface ServerFields {
  /** Unique, in kebab-case. */
  name: string;
  /** The name, when left out. */
  description?: string;
  /** Values for {{secrets.NAME}}, encrypted by Ferni. An update merges them. */
  secrets?: Record<string, string>;
  autoConnect?: boolean;
  enabled?: boolean;
  /** Milliseconds. */
  timeout?: number;
}
export type McpServerInput = ServerFields &
  (
    | { transport?: "http" | "websocket"; endpoint: string; headers?: Record<string, string> }
    | { transport: "stdio"; command: string; args?: string[] }
  );
export interface McpServerUpdate extends Partial<ServerFields> {
  transport?: "http" | "websocket" | "stdio";
  endpoint?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
}
export interface McpServer {
  id: string;
  name: string;
  description: string;
  status: string;
  transport: "http" | "websocket" | "stdio";
  endpoint?: string;
  autoConnect: boolean;
  enabled: boolean;
  toolCount: number;
  createdAt: string;
  updatedAt: string;
}
export interface McpTool {
  name: string;
  description: string;
  inputSchema?: object;
}
export type McpTest =
  | { connected: true; latencyMs: number; serverInfo: { name: string; version: string }; toolCount: number; tools: McpTool[]; testedAt: string }
  | { connected: false; error: string; testedAt: string };

export type EventType = FerniEvent["type"];
export interface WebhookInput {
  name: string;
  url: string;
  events: (EventType | (string & {}))[];
  enabled?: boolean;
}
export interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  status: string;
  attempts: number;
  statusCode?: number;
  latencyMs?: number;
  deliveredAt?: string;
  lastAttemptAt?: string;
  error?: string;
}

export interface WorkflowNode extends Open {
  id: string;
  type: "start" | "end" | "mcp_call" | "webhook" | "llm_prompt" | "condition" | "parallel" | "wait" | "set_variable" | "activity" | "speak";
  name?: string;
  config?: Open;
  onError?: { type: "goto"; targetNodeId: string };
  retry?: { maxAttempts: number; backoffMs: number; backoffMultiplier: number };
}
export interface WorkflowInput {
  name: string;
  description?: string;
  trigger: { type: "voice_command" | "schedule" | "event" | "api"; config?: Open };
  nodes: WorkflowNode[];
  edges: { id?: string; sourceId: string; targetId: string; condition?: string }[];
  entryNodeId?: string;
  errorHandler?: { nodeId: string };
  enabled?: boolean;
}
export interface Execution {
  id: string;
  workflowId: string;
  status: string;
  triggeredBy: string;
  startedAt: string;
  completedAt?: string;
  duration?: number;
  nodeResults?: Record<string, { status: string; duration: number; result?: any }>;
}

type Item<T> = T & Open & { id: string };

export class Ferni {
  constructor(options: ClientOptions);
  mcp: Resource<McpServerInput, McpServer, McpServerUpdate> & {
    /** A server that cannot be reached is an answer with connected: false, not an error. */
    test(id: string): Promise<McpTest>;
    tools(id: string): Promise<McpTool[]>;
  };
  tools: Resource<Open, Item<{}>> & { test(id: string, body?: Open): Promise<any> };
  webhooks: Resource<WebhookInput, Item<WebhookInput>> & {
    test(id: string): Promise<any>;
    logs(id: string, query?: Query): Promise<Delivery[]>;
  };
  workflows: Resource<WorkflowInput, Item<WorkflowInput>> & {
    /** Never sent twice: after code "no_answer" the workflow may have run. */
    execute(id: string, input?: Open): Promise<any>;
    /** Without side effects, unless dryRun is false. */
    test(id: string, input?: Open, options?: { dryRun?: boolean }): Promise<any>;
    executions(id: string, query?: Query): Promise<Execution[]>;
    execution(id: string, executionId: string): Promise<Execution>;
  };
  activities: Resource<Open, Item<{}>> & { stats(query?: Query): Promise<any> };
  oauth: {
    providers: Resource<Open, Item<{}>>;
    authorize(body: Open): Promise<any>;
    tokens: { list(): Promise<any[]>; revoke(id: string): Promise<unknown> };
  };
}

interface Event<T extends string, D> {
  /** The same on every delivery of one event. */
  id: string;
  type: T;
  timestamp: string;
  publisherId: string;
  data: D;
}
type Session = { sessionId: string; userId: string; personaId: string };
type Tool = { sessionId: string; toolId: string; toolName: string };
export type FerniEvent =
  | Event<"session.started", Session>
  | Event<"session.ended", Session & { duration: number; turnCount: number }>
  | Event<"tool.called", Tool & { arguments: Record<string, any> }>
  | Event<"tool.completed", Tool & { success: boolean; duration: number }>
  | Event<"workflow.completed", { workflowId: string; executionId: string; status: string; duration: number; stepsExecuted: number }>
  | Event<"webhook.test", any>;

/** Checks a webhook and returns its event. Give it the raw body, not the parsed one. Throws a FerniError for a forged or old one. */
export function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | string[] | undefined>,
  secret: string,
): FerniEvent;
