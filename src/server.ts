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

if (!slackToken) {
  throw new Error("SLACK_BOT_TOKEN is required");
}

if (!slackToken.startsWith("xoxb-")) {
  throw new Error("SLACK_BOT_TOKEN must be a Slack Bot User OAuth Token starting with xoxb-");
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
