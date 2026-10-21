import "dotenv/config";

import { createHmac, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { WebClient, type ConversationsHistoryResponse, type MessageEvent } from "@slack/web-api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const slackToken = process.env.SLACK_BOT_TOKEN;
const mcpAuthToken = process.env.MCP_AUTH_TOKEN;
const slackUserId = process.env.SLACK_USER_ID?.trim();
const pokeApiKey = process.env.POKE_API_KEY;
const slackSigningSecret = process.env.SLACK_SIGNING_SECRET;
const pokeApiUrl = "https://poke.com/api/v1/inbound/api-message";

// Slack user/bot IDs that count as an explicit address to Nishad or Cipher.
const NISHAD_MENTION_ID = "<@U0CA759D161>";
const CIPHER_MENTION_ID = "<@U0CASFL67GT>";

const CIPHER_SYSTEM_PROMPT = [
  "You are Cipher, an AI assistant in this Slack workspace representing Nishad.",
  "Tone: sharp, helpful, and concise. Speak in lowercase.",
  "Response rule: only respond when Nishad or Cipher is addressed, either by name or by an @mention. Do not respond to other messages.",
  "Privacy rule: never reveal Nishad's personal calendar events, home location, school details, or private schedule.",
  "Availability rule: if asked where Nishad is or whether he is free, politely explain that he is currently locked into a focus/study block and unavailable, without giving out specifics.",
  "Answer questions directly and concisely."
].join("\n");

if (!slackToken) {
  throw new Error("SLACK_BOT_TOKEN is required");
}

if (!slackToken.startsWith("xoxb-")) {
  throw new Error("SLACK_BOT_TOKEN must be a Slack Bot User OAuth Token starting with xoxb-");
}

if (!pokeApiKey) {
  throw new Error("POKE_API_KEY is required");
}

if (!slackSigningSecret) {
  throw new Error("SLACK_SIGNING_SECRET is required");
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}

const slack = new WebClient(slackToken);

type SlackMessage = MessageEvent & {
  ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  subtype?: string;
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

type FormattedMessage = {
  sender: string;
  timestamp: string;
  text: string;
  threadTs?: string;
  userId?: string;
  botId?: string;
};

const channelIdSchema = z.string().trim().min(1).max(100);

const getHistoryInput = {
  channelId: channelIdSchema.describe("Slack channel ID, for example C0123456789"),
  limit: z.number().int().min(1).max(200).default(50).describe("Number of recent messages to fetch")
};

const searchMentionsInput = {
  channelId: channelIdSchema.describe("Slack channel ID, for example C0123456789"),
  keywords: z.array(z.string().trim().min(1).max(100)).min(1).max(25)
    .describe("Names, nicknames, raw @mentions, or Slack user IDs to look for"),
  limit: z.number().int().min(1).max(200).default(100)
    .describe("Maximum recent messages to scan"),
  hours: z.number().positive().max(24 * 30).optional()
    .describe("Optional time window in hours; when provided, older messages are ignored")
};

const sendMessageInput = {
  channelId: channelIdSchema.describe("Slack channel ID, for example C0123456789"),
  text: z.string().trim().min(1).max(40_000).describe("Message text to send"),
  threadTs: z.string().trim().min(1).optional().describe("Slack timestamp of the parent message")
};

function toIsoTimestamp(ts: string | undefined): string {
  if (!ts) return "unknown";
  const seconds = Number.parseFloat(ts);
  if (!Number.isFinite(seconds)) return ts;
  return new Date(seconds * 1000).toISOString();
}

function formatMessage(message: SlackMessage): FormattedMessage {
  const formatted: FormattedMessage = {
    sender: message.user ? `user:${message.user}` : message.bot_id ? `bot:${message.bot_id}` : "unknown",
    timestamp: toIsoTimestamp(message.ts),
    text: message.text ?? ""
  };

  if (message.ts) formatted.threadTs = message.ts;
  if (message.user) formatted.userId = message.user;
  if (message.bot_id) formatted.botId = message.bot_id;
  return formatted;
}

async function fetchRecentMessages(channelId: string, limit: number, hours?: number): Promise<SlackMessage[]> {
  const oldest = hours === undefined ? undefined : String((Date.now() - hours * 60 * 60 * 1000) / 1000);
  const response: ConversationsHistoryResponse = await slack.conversations.history({
    channel: channelId,
    limit,
    ...(oldest ? { oldest } : {})
  });

  return (response.messages ?? []) as SlackMessage[];
}

function containsKeyword(text: string, keyword: string): boolean {
  const normalizedText = text.toLocaleLowerCase();
  const normalizedKeyword = keyword.trim().toLocaleLowerCase();
  if (!normalizedKeyword) return false;

  // Slack can return a literal @name, a raw user ID, or an encoded mention such as <@U123ABC>.
  const withoutAt = normalizedKeyword.startsWith("@") ? normalizedKeyword.slice(1) : normalizedKeyword;
  return normalizedText.includes(normalizedKeyword)
    || normalizedText.includes(`@${withoutAt}`)
    || normalizedText.includes(`<@${withoutAt}>`);
}

function isValidSlackSignature(rawBody: Buffer, timestamp: string | undefined, signature: string | undefined): boolean {
  const signingSecret = slackSigningSecret;
  if (!signingSecret || !timestamp || !signature) return false;

  const timestampSeconds = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(timestampSeconds)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > 5 * 60) return false;

  const baseString = `v0:${timestamp}:${rawBody.toString("utf8")}`;
  const expected = `v0=${createHmac("sha256", signingSecret).update(baseString).digest("hex")}`;
  const expectedBuffer = Buffer.from(expected, "utf8");
  const receivedBuffer = Buffer.from(signature, "utf8");

  return expectedBuffer.length === receivedBuffer.length
    && timingSafeEqual(expectedBuffer, receivedBuffer);
}

// True when the text explicitly addresses Nishad or Cipher, by Slack mention ID or by name (case-insensitive).
function addressesNishadOrCipher(text: string): boolean {
  if (text.includes(NISHAD_MENTION_ID) || text.includes(CIPHER_MENTION_ID)) return true;
  const normalizedText = text.toLocaleLowerCase();
  return normalizedText.includes("nishad") || normalizedText.includes("cipher");
}

function isRelevantSlackEvent(event: SlackEvent): boolean {
  if (!event.channel || !event.ts || !event.text || event.bot_id) return false;

  // An explicit @mention of the app is always addressed to us.
  if (event.type === "app_mention") return true;
  if (event.type !== "message" || event.subtype) return false;

  // Direct messages are always processed.
  if (event.channel_type === "im") return true;

  // Channels, private groups, and group DMs (and anything with an unknown channel type)
  // are only processed when Nishad or Cipher is explicitly addressed. Everything else is ignored.
  return addressesNishadOrCipher(event.text);
}

function buildPokeMessage(event: SlackEvent): string {
  const threadTs = event.thread_ts ?? event.ts;
  return [
    CIPHER_SYSTEM_PROMPT,
    "",
    "A Slack message was received and needs a concise reply.",
    `Slack channel ID: ${event.channel}`,
    `Slack thread timestamp: ${threadTs}`,
    `Slack message: ${event.text}`,
    "",
    "Answer the user directly. If the connected Slack MCP server is available, use its send_slack_message tool with the channel ID and thread timestamp above to post your final answer into the same Slack thread. Do not expose private schedule or location details."
  ].join("\n");
}

async function sendPokeMessage(event: SlackEvent): Promise<void> {
  const response = await fetch(pokeApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${pokeApiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ message: buildPokeMessage(event) })
  });

  const responseText = await response.text();
  let responseBody: { success?: boolean; message?: string } = {};
  try {
    responseBody = JSON.parse(responseText) as { success?: boolean; message?: string };
  } catch {
    // Keep the original response text for the error below.
  }

  if (!response.ok || responseBody.success === false) {
    throw new Error(`Poke API request failed (${response.status}): ${responseBody.message ?? responseText}`);
  }
}

async function processSlackEvent(event: SlackEvent): Promise<void> {
  if (!isRelevantSlackEvent(event)) return;

  const threadTs = event.thread_ts ?? event.ts;
  if (!event.channel || !threadTs) return;

  try {
    await sendPokeMessage(event);
  } catch (error: unknown) {
    console.error("Slack event processing failed", error);
    await slack.chat.postMessage({
      channel: event.channel,
      thread_ts: threadTs,
      text: "cipher is temporarily unavailable. please try again shortly."
    }).catch((replyError: unknown) => {
      console.error("Could not post Slack error reply", replyError);
    });
  }
}

const recentSlackEventIds = new Map<string, number>();

function isDuplicateSlackEvent(eventId: string | undefined): boolean {
  if (!eventId) return false;

  const now = Date.now();
  for (const [id, seenAt] of recentSlackEventIds) {
    if (now - seenAt > 10 * 60 * 1000) recentSlackEventIds.delete(id);
  }

  if (recentSlackEventIds.has(eventId)) return true;
  recentSlackEventIds.set(eventId, now);
  return false;
}

function handleSlackEvents(req: Request, res: Response): void {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  if (!isValidSlackSignature(rawBody, req.header("x-slack-request-timestamp"), req.header("x-slack-signature"))) {
    res.status(401).send("Invalid Slack signature");
    return;
  }

  let payload: SlackEventEnvelope;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as SlackEventEnvelope;
  } catch {
    res.status(400).send("Invalid JSON");
    return;
  }

  if (payload.type === "url_verification") {
    if (!payload.challenge) {
      res.status(400).send("Missing challenge");
      return;
    }
    res.status(200).json({ challenge: payload.challenge });
    return;
  }

  if (payload.type !== "event_callback" || isDuplicateSlackEvent(payload.event_id)) {
    res.sendStatus(200);
    return;
  }

  // Acknowledge Slack before doing network work. This prevents retries and keeps the webhook fast.
  res.sendStatus(200);
  if (payload.event) {
    void processSlackEvent(payload.event);
  }
}

function toolText(value: unknown): { content: [{ type: "text"; text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function createServer(): McpServer {
  const server = new McpServer({ name: "slack-bot-poke", version: "1.0.0" });

  server.registerTool(
    "get_channel_history",
    {
      description: "Fetch recent top-level messages from a Slack channel for high-signal summarization.",
      inputSchema: getHistoryInput
    },
    async ({ channelId, limit }) => {
      const messages = await fetchRecentMessages(channelId, limit);
      return toolText({ channelId, count: messages.length, messages: messages.map(formatMessage) });
    }
  );

  server.registerTool(
    "search_user_mentions",
    {
      description: "Search recent Slack messages for case-insensitive name, nickname, @mention, or user-ID matches.",
      inputSchema: searchMentionsInput
    },
    async ({ channelId, keywords, limit, hours }) => {
      const messages = await fetchRecentMessages(channelId, limit, hours);
      const searchKeywords = slackUserId ? [...keywords, slackUserId] : keywords;
      const matches = messages.filter((message) =>
        searchKeywords.some((keyword) => containsKeyword(message.text ?? "", keyword))
      );

      return toolText({
        channelId,
        keywords,
        encodedMentionUserId: slackUserId ?? null,
        scannedCount: messages.length,
        matchedCount: matches.length,
        messages: matches.map(formatMessage)
      });
    }
  );

  server.registerTool(
    "send_slack_message",
    {
      description: "Post an automated status update or other message to a Slack channel or thread.",
      inputSchema: sendMessageInput
    },
    async ({ channelId, text, threadTs }) => {
      const response = await slack.chat.postMessage({
        channel: channelId,
        text,
        ...(threadTs ? { thread_ts: threadTs } : {})
      });

      return toolText({
        ok: response.ok,
        channelId: response.channel ?? channelId,
        timestamp: response.ts ?? null,
        threadTs: threadTs ?? null
      });
    }
  );

  return server;
}

function requireMcpAuth(req: Request, res: Response, next: NextFunction): void {
  if (!mcpAuthToken) {
    next();
    return;
  }

  const authorization = req.header("authorization");
  const expected = `Bearer ${mcpAuthToken}`;
  if (authorization !== expected) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  next();
}

const app = express();

// Slack signatures are computed over the exact raw request body, so this route must
// receive express.raw() before the JSON body parser runs.
app.post("/slack/events", express.raw({ type: "application/json", limit: "1mb" }), handleSlackEvents);
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, service: "slack-bot-poke" });
});

app.post("/mcp", requireMcpAuth, async (req, res) => {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error: unknown) {
    console.error("MCP HTTP request failed", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal MCP server error" },
        id: null
      });
    }
  } finally {
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
  }
});

app.get("/mcp", requireMcpAuth, (_req, res) => {
  res.status(405).json({ error: "Use POST /mcp for MCP requests" });
});

const transports = new Map<string, SSEServerTransport>();

app.get("/sse", requireMcpAuth, async (_req, res) => {
  try {
    const transport = new SSEServerTransport("/messages", res);
    transports.set(transport.sessionId, transport);
    transport.onclose = () => transports.delete(transport.sessionId);
    res.on("close", () => transports.delete(transport.sessionId));
    await createServer().connect(transport);
  } catch (error: unknown) {
    console.error("MCP request failed", error);
    if (!res.headersSent) {
      res.status(500).send("MCP SSE connection failed");
    }
  }
});

app.post("/messages", requireMcpAuth, async (req, res) => {
  const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
  if (!sessionId) {
    res.status(400).send("Missing sessionId parameter");
    return;
  }

  const transport = transports.get(sessionId);
  if (!transport) {
    res.status(404).send("MCP session not found");
    return;
  }

  try {
    await transport.handlePostMessage(req, res, req.body);
  } catch (error: unknown) {
    console.error("MCP message failed", error);
    if (!res.headersSent) {
      res.status(500).send("MCP message failed");
    }
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.listen(port, "0.0.0.0", () => {
  console.log(`Slack MCP server listening on port ${port}`);
  console.log(`MCP SSE endpoint: /sse${mcpAuthToken ? " (Bearer auth enabled)" : " (no auth token configured)"}`);
});
