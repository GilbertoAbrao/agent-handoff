#!/bin/bash
# slack-send — Post a message to Slack via the daemon's HTTP endpoint.
# Usage: slack-send <channel-name> <message>
# Example: slack-send wxcode-agents "Hello from Codex!"

PORT_FILE="$HOME/.config/agent-handoff/daemon.port"

if [ $# -lt 2 ]; then
  echo "Usage: slack-send <channel> <message>" >&2
  exit 1
fi

CHANNEL="$1"
shift
MESSAGE="$*"

if [ ! -f "$PORT_FILE" ]; then
  echo "Error: Agent Handoff daemon not running (no port file)" >&2
  exit 1
fi

HTTP_PORT=$(python3 -c "import json; print(json.load(open('$PORT_FILE'))['httpPort'])" 2>/dev/null)

if [ -z "$HTTP_PORT" ]; then
  echo "Error: Could not read HTTP port from daemon" >&2
  exit 1
fi

# Escape message for JSON
JSON_MESSAGE=$(python3 -c "import json; print(json.dumps('$MESSAGE'))" 2>/dev/null)
if [ -z "$JSON_MESSAGE" ]; then
  # Fallback: basic escaping
  JSON_MESSAGE="\"$(echo "$MESSAGE" | sed 's/\\/\\\\/g; s/"/\\"/g')\""
fi

RESPONSE=$(curl -s -X POST "http://127.0.0.1:${HTTP_PORT}/send" \
  -H "Content-Type: application/json" \
  -d "{\"channel\": \"${CHANNEL}\", \"text\": ${JSON_MESSAGE}}")

if echo "$RESPONSE" | python3 -c "import sys,json; d=json.load(sys.stdin); sys.exit(0 if d.get('ok') else 1)" 2>/dev/null; then
  echo "Message sent to #${CHANNEL}"
else
  echo "Error: $RESPONSE" >&2
  exit 1
fi
