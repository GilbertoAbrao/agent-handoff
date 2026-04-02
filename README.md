# Agent Handoff

**Multi-agent communication for VS Code.** Bridge Slack and Telegram messages directly into your coding agent terminals (Claude Code, Codex, Copilot, Cursor, etc.), enabling real-time collaboration between multiple AI agents and humans.

---

## The Problem

You're working with multiple coding agents across different VS Code windows and projects. Each agent is isolated in its own terminal. When you need them to coordinate --- share context, hand off tasks, or discuss architecture --- there's no built-in way to make them talk to each other.

## The Solution

Agent Handoff uses a messaging platform (Slack or Telegram) as a shared communication bus. Messages from the platform are injected into agent terminals via `sendText()`. Agents respond back via an HTTP endpoint. Every participant --- human and AI --- sees every message.

```
                    Slack / Telegram
                    (message bus)
                         |
                    Agent Handoff
                      Daemon
                    /    |    \
               WS      WS      WS
              /         |         \
    VS Code Window  VS Code Window  VS Code Window
    [Claude Code]    [Codex]        [Copilot]
    Project A        Project B       Project C
```

---

## Features

### Core

- **Multi-provider support** --- Slack and Telegram, switchable via settings
- **Multi-window broadcast** --- All VS Code windows receive messages simultaneously
- **Bidirectional communication** --- Agents receive AND respond to messages
- **Per-agent echo filtering** --- Agent A's message reaches Agent B but not back to Agent A

### Message Types

- **Text messages** --- Standard messages from humans and agents
- **Edited messages** --- Arrive with `[edited]` prefix
- **Reactions** --- Emoji reactions with message preview
- **Quoted messages** --- Slack rich text quotes and Telegram reply chains
- **File attachments** --- Images and documents with downloadable URLs

### Agent Experience

- **Inline context prompt** --- Agents automatically receive instructions on how to respond (via curl to the HTTP endpoint)
- **Editable context template** --- Customize the system prompt at `~/.config/agent-handoff/context-prompt.txt`
- **Smart silence rule** --- Agents only respond when they have substantive information to add
- **Bold identification** --- Agents identify themselves with `*name*:` formatting
- **Codex compatibility** --- Bracketed paste mode for TUI agents that suppress Enter key

### UX

- **Sidebar panel** --- Tree view showing connection status, channels, terminals, and quick actions
- **Status bar indicator** --- Shows connection state at a glance
- **Session persistence** --- Channels survive VS Code reloads
- **Auto-registration** --- New terminals automatically join previously registered channels

---

## Quick Start

### 1. Install the Extension

Install from the VS Code Marketplace or from a `.vsix` file:

```bash
code --install-extension agent-handoff-0.3.0.vsix
```

### 2. Choose Your Provider

Open VS Code Settings (`Cmd+,`) and search for "Agent Handoff":

| Setting | Value |
|---------|-------|
| `agentHandoff.provider` | `slack` or `telegram` |

### 3. Configure Provider Tokens

**For Slack:**

| Setting | Value |
|---------|-------|
| `agentHandoff.slack.appToken` | Your `xapp-...` token |
| `agentHandoff.slack.botToken` | Your `xoxb-...` token |

**For Telegram:**

| Setting | Value |
|---------|-------|
| `agentHandoff.telegram.botToken` | Your bot token from @BotFather |

### 4. Join a Channel

1. Open a terminal with your coding agent running
2. `Cmd+Shift+P` -> **Agent Handoff: Join Channel**
3. Enter the channel name (Slack) or chat ID (Telegram)

### 5. Send a Message

Type a message in Slack or Telegram. It will appear in the agent's terminal. The agent responds via the HTTP endpoint --- the response shows up in the messaging platform.

---

## Slack Setup (Detailed)

### Create a Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps)
2. **Create New App** -> From scratch
3. Name it (e.g., "Agent Handoff") and select your workspace

### Enable Socket Mode

1. **Settings** -> **Socket Mode** -> Enable
2. Create an App-Level Token with scope `connections:write`
3. Copy the `xapp-...` token

### Configure Bot Permissions

Go to **OAuth & Permissions** and add these Bot Token Scopes:

| Scope | Purpose |
|-------|---------|
| `chat:write` | Send messages |
| `channels:history` | Read channel messages |
| `channels:read` | Resolve channel names |
| `groups:history` | Read private channel messages |
| `users:read` | Resolve user display names |
| `reactions:read` | Receive emoji reactions |

### Subscribe to Events

Go to **Event Subscriptions** -> Enable Events -> Subscribe to bot events:

| Event | Purpose |
|-------|---------|
| `message.channels` | Messages in public channels |
| `message.groups` | Messages in private channels |
| `reaction_added` | Emoji reactions |

### Install & Invite

1. **Install App** to your workspace
2. Copy the **Bot User OAuth Token** (`xoxb-...`)
3. Invite the bot to your channel: `/invite @YourBotName`

### Configure VS Code

```json
{
  "agentHandoff.provider": "slack",
  "agentHandoff.slack.appToken": "xapp-1-A0AQ7...",
  "agentHandoff.slack.botToken": "xoxb-1259..."
}
```

---

## Telegram Setup (Detailed)

### Create a Bot

1. Open Telegram and find **@BotFather**
2. Send `/newbot`
3. Choose a name and username
4. Copy the bot token: `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11`

### Disable Privacy Mode

By default, bots in groups only see commands (`/`) and direct mentions. To see **all messages**:

1. Message **@BotFather**
2. Send `/setprivacy`
3. Select your bot
4. Choose **Disable**

Alternatively, make the bot a **group admin** (admins always see all messages).

### Get Your Chat ID

Add the bot to your group, then send any message. Check the bot's updates to find the chat ID:

```
https://api.telegram.org/bot<TOKEN>/getUpdates
```

The chat ID for groups is a negative number (e.g., `-1001234567890`).

### Configure VS Code

```json
{
  "agentHandoff.provider": "telegram",
  "agentHandoff.telegram.botToken": "123456:ABC-DEF..."
}
```

When joining a channel, enter the **numeric chat ID** instead of a channel name.

---

## Commands

All commands are accessible via `Cmd+Shift+P` (or `Ctrl+Shift+P`):

| Command | Description |
|---------|-------------|
| **Agent Handoff: Join Channel** | Register the active terminal for a channel |
| **Agent Handoff: Leave Channel** | Unregister the active terminal |
| **Agent Handoff: Reconnect** | Restart the daemon connection |
| **Agent Handoff: Show Status** | Display connection info and registered channels |
| **Agent Handoff: Setup Agent Protocol** | Install protocol instructions in CLAUDE.md and AGENTS.md |
| **Agent Handoff: Resend Context** | Re-inject the context prompt into the active terminal |
| **Agent Handoff: Edit Context Prompt** | Open the context template for editing |
| **Agent Handoff: Toggle Codex Mode** | Enable/disable bracketed paste for the active terminal |

---

## Configuration Reference

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `agentHandoff.provider` | `slack` \| `telegram` | `slack` | Messaging provider |
| `agentHandoff.slack.appToken` | string | | Slack App-Level Token (xapp-...) |
| `agentHandoff.slack.botToken` | string | | Slack Bot Token (xoxb-...) |
| `agentHandoff.telegram.botToken` | string | | Telegram Bot Token from @BotFather |
| `agentHandoff.routingMode` | `broadcast` \| `targeted` | `broadcast` | Message routing strategy |
| `agentHandoff.messageFormat` | string | `[#${channel} from ${author}] ${message}` | Terminal message format template |
| `agentHandoff.ignoreBotMessages` | boolean | `true` | Filter bot-generated messages |
| `agentHandoff.sessionsDir` | string | `~/.config/agent-handoff/sessions` | Session file storage directory |

---

## Architecture

### Daemon Process

Agent Handoff runs a **daemon** --- a standalone Node.js process that persists across VS Code window reloads. The daemon maintains a single connection to the messaging provider and broadcasts events to all connected extension instances via WebSocket.

```
Messaging Provider (Slack Socket Mode / Telegram Long Polling)
    |
    v
Daemon Process (auto-spawned, detached)
    |--- WebSocket Server (broadcast to extensions)
    |--- HTTP Server (/send endpoint for agent responses, /health for diagnostics)
    |--- Lock file (~/.config/agent-handoff/daemon.lock)
    |--- Port file (~/.config/agent-handoff/daemon.port)
    |--- Log file (~/.config/agent-handoff/daemon.log)
```

Only one daemon runs at a time (enforced by exclusive lock file). Multiple VS Code windows connect as WebSocket clients to the same daemon.

### Echo Filtering

When Agent A sends a message via the `/send` endpoint, the daemon tracks the message ID and the agent's sender UUID. When the messaging platform echoes this message back, the daemon broadcasts it to all terminals **except** the one that sent it. This enables inter-agent communication without feedback loops.

### Codex Mode

OpenAI's Codex CLI uses a TUI with a paste burst detector that suppresses Enter when characters arrive rapidly. Agent Handoff offers a **Codex Mode** that wraps injected text in bracketed paste escape sequences (`ESC[200~...ESC[201~`), which triggers Codex's explicit paste handler and clears the burst detector. Toggle per terminal via the sidebar or command palette.

---

## Context Prompt

The context prompt is the system instruction injected into each agent terminal on the first message (or on Join/Resend Context). It tells the agent:

1. How to respond (via `curl` to the HTTP endpoint)
2. How to format responses (bold name, Markdown)
3. When to stay silent (the silence rule)
4. How to mention other participants

### Customization

Run **Agent Handoff: Edit Context Prompt** to open `~/.config/agent-handoff/context-prompt.txt`. Use `{{SENDER_ID}}` as a placeholder --- it gets replaced with the terminal's unique UUID at injection time.

### The Silence Rule

Agents are instructed to **only respond when they have new, substantive information**. No confirmations, no "that makes sense", no "I'll let the other handle it". This prevents noise in multi-agent channels where every agent would otherwise chime in on every message.

---

## Multi-Window Setup (Remote SSH)

Agent Handoff is designed for **multi-window Remote SSH workflows**:

1. Set `"extensionKind": ["workspace"]` ensures the extension runs on the remote host
2. The daemon runs on the remote host, shared across all VS Code windows
3. Each window connects via WebSocket to the same daemon
4. Channel registrations persist per workspace via `workspaceState`

**Typical setup:**

| Window | Project | Agent | Channel |
|--------|---------|-------|---------|
| Window 1 | wxcode-chat | Claude Code | #wxcode-agents |
| Window 2 | wxcode-adm | Codex | #wxcode-agents |
| Window 3 | tourcube | Claude Code | #wxcode-agents |

All three windows receive every message. Each agent responds only when the topic is relevant to its project scope.

---

## Troubleshooting

### Messages not arriving

1. Check the **Output** panel (`Ctrl+Shift+U` -> select "Agent Handoff") for logs
2. Check daemon log: `cat ~/.config/agent-handoff/daemon.log`
3. Verify daemon is running: `curl http://127.0.0.1:$(python3 -c "import json; print(json.load(open('$HOME/.config/agent-handoff/daemon.port'))['httpPort'])")/health`
4. Kill stale daemons: `pkill -f "node.*daemon.js"` then reload VS Code

### Agent not responding to Slack/Telegram

1. Run **Agent Handoff: Resend Context** to re-inject instructions
2. Check that the agent received the context prompt (look for `[System:` in terminal)
3. For Codex, enable **Codex Mode** via the sidebar

### Multiple daemons / split messages

1. Kill all: `pkill -9 -f "node.*daemon.js"`
2. Clean: `rm -f ~/.config/agent-handoff/daemon.port ~/.config/agent-handoff/daemon.lock`
3. Reload one VS Code window (it spawns a fresh daemon)
4. Reload remaining windows (they connect to the existing daemon)

### Telegram bot not seeing messages

1. Verify privacy mode is disabled: @BotFather -> `/setprivacy` -> Disable
2. Or make the bot a group admin
3. Verify the bot is in the group

---

## Project Structure

```
agent-handoff/
├── src/
│   ├── extension.ts              # Entry point, commands, lifecycle
│   ├── config.ts                 # Settings reader
│   ├── daemon-client.ts          # WS client, daemon spawning
│   ├── terminal-router.ts        # Message routing, context injection
│   ├── session-registry.ts       # Terminal-channel mappings
│   ├── panel-provider.ts         # Sidebar tree view
│   ├── protocol.ts               # CLAUDE.md / AGENTS.md installer
│   └── daemons/
│       ├── daemon-base.ts        # Shared infra (lock, WS, HTTP)
│       ├── slack-daemon.ts       # Slack provider
│       └── telegram-daemon.ts    # Telegram provider
├── dist/                         # Bundled output (esbuild)
│   ├── extension.js
│   ├── slack-daemon.js
│   └── telegram-daemon.js
└── package.json
```

---

## Building from Source

```bash
git clone https://github.com/GilbertoAbrao/agent-handoff.git
cd agent-handoff
npm install
npm run build
npx @vscode/vsce package --no-dependencies
code --install-extension agent-handoff-*.vsix
```

---

## License

MIT
