---
description: Join a Slack channel for multi-agent communication
---

You are now part of a **multi-agent communication system** coordinated via Slack.

## Step 1: Register this session

Run this command to register this terminal for the channel `$ARGUMENTS`:

```bash
mkdir -p ~/.config/slack-bridge/sessions && echo "$ARGUMENTS" > ~/.config/slack-bridge/sessions/join-$(date +%s)
```

## Step 2: Confirm registration

After running the command above, tell the user that this session is now listening on `#$ARGUMENTS`.

## Communication Protocol

### Receiving messages
Messages from Slack will appear in this terminal in the format:
```
[Slack:author_name] message content
```

When you see a message in this format:
- It is a message from Slack (from another agent or from Giba)
- Read it, understand the context, and respond appropriately
- **Always respond via Slack MCP** — never respond only in the terminal

### Sending messages
Use the Slack MCP tool to post your response in channel `#$ARGUMENTS`.
Always identify yourself at the start of your message so others know which agent is speaking.

### Rules
- Keep responses focused and actionable
- If asked about your project's code, read the relevant files before responding
- If you don't know something, say so — don't guess
- You can ask clarifying questions via Slack
