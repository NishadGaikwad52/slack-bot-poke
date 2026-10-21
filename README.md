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

Required environment variable:

```text
SLACK_BOT_TOKEN=xoxb-...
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
- `channels:read` — resolve/list public channel metadata when needed
- `chat:write` — post messages and thread replies

For the Slack app manifest editor, this is the minimal manifest body:

```json
{
  "display_information": { "name": "Poke" },
  "features": { "bot_user": { "display_name": "Poke", "always_online": false } },
  "oauth_config": {
    "scopes": {
      "bot": ["channels:history", "groups:history", "channels:read", "chat:write"]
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

## Render deployment

This repository includes `render.yaml`. In Render, create a new Web Service from the repository and set:

- Build command: `npm ci && npm run build`
- Start command: `npm start`
- Health check path: `/health`
- Secret: `SLACK_BOT_TOKEN`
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
