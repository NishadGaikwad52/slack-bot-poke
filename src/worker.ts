import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as z from "zod/v4";

type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };

type WorkerEnv = {
  SLACK_BOT_TOKEN: string;
  SLACK_SIGNING_SECRET: string;
  POKE_API_KEY: string;
  MCP_AUTH_TOKEN?: string;
  SLACK_USER_ID?: string;
};

type SlackMessage = {
  ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
};

type SlackEvent = {
  type?: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  channel?: string;
  channel_type?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
};

type SlackEventEnvelope = {
  type?: string;
  challenge?: string;
  event_id?: string;
  event?: SlackEvent;
};

const NISHAD_MENTION_ID = "<@U0CA759D161>";
const CIPHER_MENTION_ID = "<@U0CASFL67GT>";
const POKE_API_URL = "https://poke.com/api/v1/inbound/api-message";

const CIPHER_SYSTEM_PROMPT = [
  "You are Cipher, an AI assistant in this Slack workspace representing Nishad.",
  "Tone: sharp, helpful, and concise. Speak in lowercase.",
  "Response rule: only respond when Nishad or Cipher is addressed, either by name or by an @mention. Do not respond to other messages.",
  "Privacy rule: never reveal Nishad's personal calendar events, home location, school details, or private schedule.",
  "Availability rule: if asked where Nishad is or whether he is free, politely explain that he is currently locked into a focus/study block and unavailable, without giving out specifics.",
  "Answer questions directly and concisely."
].join("\n");

function json(data: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders }
  });
}

function cors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET,POST,OPTIONS");
  headers.set("access-control-allow-headers", "Content-Type, Authorization, Accept, MCP-Protocol-Version, MCP-Session-Id");
  headers.set("access-control-expose-headers", "MCP-Session-Id");
  return new Response(response.body, { status: response.status, headers });
}

function requireEnv(env: WorkerEnv): void {
  for (const key of ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "POKE_API_KEY"] as const) {
    if (!env[key]) throw new Error(`${key} is required`);
  }
}

async function slackApi<T>(env: WorkerEnv, method: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify(body)
  });
  const payload = await response.json() as T & { ok?: boolean; error?: string };
  if (!response.ok || payload.ok === false) {
    throw new Error(`Slack API ${method} failed: ${payload.error ?? response.status}`);
  }
  return payload;
}

async function fetchRecentMessages(env: WorkerEnv, channelId: string, limit: number, hours?: number): Promise<SlackMessage[]> {
  const oldest = hours === undefined ? undefined : String((Date.now() - hours * 60 * 60 * 1000) / 1000);
  const payload = await slackApi<{ messages?: SlackMessage[] }>(env, "conversations.history", {
    channel: channelId,
    limit,
    ...(oldest ? { oldest } : {})
  });
  return payload.messages ?? [];
}

function toIsoTimestamp(ts: string | undefined): string {
  const seconds = Number.parseFloat(ts ?? "");
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : "unknown";
}

function formatMessage(message: SlackMessage): Record<string, unknown> {
  return {
    sender: message.user ? `user:${message.user}` : message.bot_id ? `bot:${message.bot_id}` : "unknown",
    timestamp: toIsoTimestamp(message.ts),
    text: message.text ?? "",
    ...(message.ts ? { threadTs: message.ts } : {}),
    ...(message.user ? { userId: message.user } : {}),
    ...(message.bot_id ? { botId: message.bot_id } : {})
  };
}

function containsKeyword(text: string, keyword: string): boolean {
  const normalizedText = text.toLocaleLowerCase();
  const normalizedKeyword = keyword.trim().toLocaleLowerCase();
  const withoutAt = normalizedKeyword.startsWith("@") ? normalizedKeyword.slice(1) : normalizedKeyword;
  return Boolean(normalizedKeyword) && (
    normalizedText.includes(normalizedKeyword)
    || normalizedText.includes(`@${withoutAt}`)
    || normalizedText.includes(`<@${withoutAt}>`)
  );
}

function addressesNishadOrCipher(text: string): boolean {
  if (text.includes(NISHAD_MENTION_ID) || text.includes(CIPHER_MENTION_ID)) return true;
  const normalizedText = text.toLocaleLowerCase();
  return normalizedText.includes("nishad") || normalizedText.includes("cipher");
}

function isRelevantSlackEvent(event: SlackEvent): boolean {
  if (!event.channel || !event.ts || !event.text || event.bot_id) return false;
  if (event.type === "app_mention") return true;
  if (event.type !== "message" || event.subtype) return false;
  if (event.channel_type === "im") return true;
  return addressesNishadOrCipher(event.text);
}

async function sendSlackMessage(env: WorkerEnv, channelId: string, text: string, threadTs?: string): Promise<unknown> {
  return slackApi(env, "chat.postMessage", {
    channel: channelId,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {})
  });
}

function buildPokeMessage(event: SlackEvent): string {
  return [
    CIPHER_SYSTEM_PROMPT,
    "",
    "A Slack message was received and needs a concise reply.",
    `Slack channel ID: ${event.channel}`,
    `Slack thread timestamp: ${event.thread_ts ?? event.ts}`,
    `Slack message: ${event.text}`,
    "",
    "Answer the user directly. If the connected Slack MCP server is available, use its send_slack_message tool with the channel ID and thread timestamp above to post your final answer into the same Slack thread. Do not expose private schedule or location details."
  ].join("\n");
}

async function processSlackEvent(env: WorkerEnv, event: SlackEvent): Promise<void> {
  if (!isRelevantSlackEvent(event) || !event.channel || !event.ts) return;
  const threadTs = event.thread_ts ?? event.ts;
  try {
    const response = await fetch(POKE_API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.POKE_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: buildPokeMessage(event) })
    });
    if (!response.ok) throw new Error(`Poke API failed with ${response.status}`);
  } catch (error) {
    console.error("Slack event processing failed", error);
    await sendSlackMessage(env, event.channel, "cipher is temporarily unavailable. please try again shortly.", threadTs).catch((replyError) => {
      console.error("Could not post Slack error reply", replyError);
    });
  }
}

async function verifySlackSignature(body: ArrayBuffer, timestamp: string | null, signature: string | null, secret: string): Promise<boolean> {
  if (!timestamp || !signature) return false;
  const timestampSeconds = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(timestampSeconds) || Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > 5 * 60) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${new TextDecoder().decode(body)}`));
  const digest = [...new Uint8Array(signed)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return signature === `v0=${digest}`;
}

function toolText(value: unknown): { content: [{ type: "text"; text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function createMcpServer(env: WorkerEnv): McpServer {
  const server = new McpServer({ name: "slack-bot-poke", version: "1.0.0" });
  const channelIdSchema = z.string().trim().min(1).max(100);

  server.registerTool("get_channel_history", {
    description: "Fetch recent top-level messages from a Slack channel for high-signal summarization.",
    inputSchema: {
      channelId: channelIdSchema.describe("Slack channel ID, for example C0123456789"),
      limit: z.number().int().min(1).max(200).default(50).describe("Number of recent messages to fetch")
    }
  }, async ({ channelId, limit }) => toolText({
    channelId,
    messages: (await fetchRecentMessages(env, channelId, limit)).map(formatMessage)
  }));

  server.registerTool("search_user_mentions", {
    description: "Search recent Slack messages for case-insensitive name, nickname, @mention, or user-ID matches.",
    inputSchema: {
      channelId: channelIdSchema,
      keywords: z.array(z.string().trim().min(1).max(100)).min(1).max(25),
      limit: z.number().int().min(1).max(200).default(100),
      hours: z.number().positive().max(24 * 30).optional()
    }
  }, async ({ channelId, keywords, limit, hours }) => {
    const messages = await fetchRecentMessages(env, channelId, limit, hours);
    const searchKeywords = env.SLACK_USER_ID ? [...keywords, env.SLACK_USER_ID] : keywords;
    const matches = messages.filter((message) => searchKeywords.some((keyword) => containsKeyword(message.text ?? "", keyword)));
    return toolText({ channelId, keywords, scannedCount: messages.length, matchedCount: matches.length, messages: matches.map(formatMessage) });
  });

  server.registerTool("send_slack_message", {
    description: "Post an automated status update or other message to a Slack channel or thread.",
    inputSchema: {
      channelId: channelIdSchema,
      text: z.string().trim().min(1).max(40_000),
      threadTs: z.string().trim().min(1).optional()
    }
  }, async ({ channelId, text, threadTs }) => toolText(await sendSlackMessage(env, channelId, text, threadTs)));

  return server;
}

async function handleMcp(request: Request, env: WorkerEnv): Promise<Response> {
  if (env.MCP_AUTH_TOKEN && request.headers.get("authorization") !== `Bearer ${env.MCP_AUTH_TOKEN}`) {
    return json({ error: "Unauthorized" }, 401);
  }
  const server = createMcpServer(env);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function handleSlackEvents(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const body = await request.arrayBuffer();
  if (!await verifySlackSignature(body, request.headers.get("x-slack-request-timestamp"), request.headers.get("x-slack-signature"), env.SLACK_SIGNING_SECRET)) {
    return new Response("Invalid Slack signature", { status: 401 });
  }
  let payload: SlackEventEnvelope;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as SlackEventEnvelope;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (payload.type === "url_verification") return json({ challenge: payload.challenge });
  if (payload.type === "event_callback" && payload.event) ctx.waitUntil(processSlackEvent(env, payload.event));
  return new Response("", { status: 200 });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    try {
      requireEnv(env);
      const url = new URL(request.url);
      if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
      if (url.pathname === "/health") return cors(json({ ok: true, service: "slack-bot-poke" }));
      if (url.pathname === "/slack/events" && request.method === "POST") return cors(await handleSlackEvents(request, env, ctx));
      if (url.pathname === "/mcp" && ["GET", "POST", "DELETE"].includes(request.method)) return cors(await handleMcp(request, env));
      return cors(json({ error: "Not found" }, 404));
    } catch (error) {
      console.error("Worker request failed", error);
      return cors(json({ error: "Internal server error" }, 500));
    }
  }
};
