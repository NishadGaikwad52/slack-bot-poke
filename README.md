# Slack Bot Poke MCP server

Lightweight Node.js/TypeScript MCP server for connecting Poke to Slack. It exposes recent channel history, keyword/mention search, and message posting over standard MCP Streamable HTTP at `/mcp`, plus the older HTTP+SSE transport at `/sse` and `/messages` for compatibility.

## Tools

- `get_channel_history({ channelId, limit? })` returns recent messages with `sender`, ISO `timestamp`, and `text`. `limit` defaults to 50 and is capped at 200.
- `search_user_mentions({ channelId, keywords, limit?, hours? })` scans recent messages case-insensitively for any keyword, including literal `@name` text. `limit` defaults to 100; `hours` can narrow the time window.
- `send_slack_message({ channelId, text, threadTs? })` posts a channel message or a thread reply.

History tools read top-level messages returned by Slack's `conversations.history` API. Thread replies are not expanded automatically.

Slack's API may represent a real user mention as `<@U123ABC>` rather than `@Nishad`. With the minimal scopes below, pass the Slack user ID as an additional keyword when you need to match that encoded form. Literal `@Nishad`, `Nishad`, `nishad`, and nicknames are matched directly.

## Local setup

Requires Node.js 18 or newer.

```sh
npm install
copy .env.example .env
npm run dev
```

The server listens on `http://localhost:3000` by default. Build and run the production output with:

```sh
npm run build
npm start
```

Required environment variables:

```text
SLACK_BOT_TOKEN=xoxb-...
SLACK_SIGNING_SECRET=...
POKE_API_KEY=...
```

Optional variables:

```text
PORT=3000
SLACK_USER_ID=U0123456789
MCP_AUTH_TOKEN=a-long-random-value
```

Set `SLACK_USER_ID` to automatically match Slack's encoded `<@U...>` mention form in addition to the supplied keywords. You can find a user's ID from their Slack profile or Slack's member-management UI.

When `MCP_AUTH_TOKEN` is set, send `Authorization: Bearer <value>` to `/mcp`, `/sse`, and `/messages`. The `/health` endpoint remains public for Render and uptime checks.

## Slack app setup

Create a Slack app at [api.slack.com/apps](https://api.slack.com/apps), add a bot user, and add these **Bot Token Scopes**:

- `channels:history` — read messages in public channels the bot can access
- `groups:history` — read messages in private channels the bot can access
- `im:history` — receive relevant direct-message events
- `mpim:history` — receive relevant group-DM events
- `app_mentions:read` — receive `app_mention` events
- `channels:read` — resolve/list public channel metadata when needed
- `chat:write` — post messages and thread replies

For the Slack app manifest editor, this is the minimal manifest body:

```json
{
  "display_information": { "name": "Poke" },
  "features": { "bot_user": { "display_name": "Poke", "always_online": false } },
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "channels:history",
        "groups:history",
        "im:history",
        "mpim:history",
        "channels:read",
        "chat:write"
      ]
    }
  },
  "settings": {
    "socket_mode_enabled": false,
    "token_rotation_enabled": false
  }
}
```

Install or reinstall the app after changing scopes, then copy the `xoxb-...` Bot User OAuth Token into `SLACK_BOT_TOKEN`. Invite the bot to each project channel (`/invite @Poke`); private channels require an explicit invite.

The server uses Slack channel IDs such as `C0123456789`, not channel names.

### Slack Events API

In the Slack app, open **Event Subscriptions**, enable events, and set the Request URL to:

```text
https://<your-render-service>.onrender.com/slack/events
```

Subscribe to these **Bot Events**:

- `app_mention`
- `message.channels`
- `message.groups`
- `message.im`
- `message.mpim`

Copy the app's **Signing Secret** from **Basic Information** into `SLACK_SIGNING_SECRET`. The webhook verifies Slack's HMAC signature, answers URL verification challenges, acknowledges event callbacks immediately, and processes valid events asynchronously. Bot-authored messages are ignored to prevent loops.

### Poke Kitchen API

Create a V2 API key in Poke Kitchen and set it as `POKE_API_KEY`. The webhook sends the incoming Slack context to Poke with the Cipher privacy prompt. Poke's inbound API acknowledges delivery rather than returning the generated assistant reply, so the prompt asks Poke to use the connected Slack MCP `send_slack_message` tool to post the final answer back into the original thread. The server posts a short processing acknowledgement through Slack while that happens.

## Render deployment

This repository includes `render.yaml`. In Render, create a new Web Service from the repository and set:

- Build command: `npm ci && npm run build`
- Start command: `npm start`
- Health check path: `/health`
- Secrets: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `POKE_API_KEY`
- Recommended secret: `MCP_AUTH_TOKEN`

Render supplies `PORT`; the server also defaults to port 3000 for local use. After deployment, configure Poke with:

```text
https://<your-render-service>.onrender.com/mcp
```

If `MCP_AUTH_TOKEN` is enabled, configure the same bearer token in Poke's MCP connection settings.

## MCP connection example

Configure modern MCP clients, including Poke, with the standard endpoint:

```text
https://<your-render-service>.onrender.com/mcp
```

The legacy-compatible SSE endpoint remains available if a client specifically asks for it:

```sh
curl -N https://<your-render-service>.onrender.com/sse \
  -H "Authorization: Bearer <MCP_AUTH_TOKEN>" \
  -H "Accept: text/event-stream"
```

## Scope and safety notes

The server does not summarize or auto-post on its own; it gives the connected AI agent the tools needed to do that. Keep `send_slack_message` behind `MCP_AUTH_TOKEN`, use a dedicated Slack bot, and only invite it to the project channels that Poke should monitor.

## Cloudflare Workers deployment

The repository includes `src/worker.ts` and `wrangler.jsonc` for Cloudflare Workers. The Worker uses standard MCP Streamable HTTP at `/mcp`, keeps `/health` public, and handles Slack events at `/slack/events`. It does not need a keepalive pinger.

Set `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, and `POKE_API_KEY` as Worker secrets. Set `MCP_AUTH_TOKEN` and `SLACK_USER_ID` when applicable, then deploy with `npm run worker:deploy`.
