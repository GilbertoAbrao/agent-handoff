import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';

const PROTOCOL_MARKER = '## Slack Bridge — Multi-Agent Communication';

const PROTOCOL_BLOCK = `
## Slack Bridge — Multi-Agent Communication

You may receive messages from Slack injected into this terminal by the Agent Handoff extension. These messages appear in the format:

\`\`\`
[Slack:#channel-name from Author Name] message content
\`\`\`

When you receive a message in this format:
- It is a real message from Slack — treat it as a request from another agent or from the user
- **You MUST respond back to Slack** using one of these methods (in order of preference):
  1. **Slack MCP tool** (\`slack_post_message\`) — if available in your environment
  2. **HTTP endpoint** — post via curl to the local daemon:
     \`\`\`bash
     curl -s -X POST http://127.0.0.1:$(cat ~/.config/slack-bridge/daemon.port | python3 -c "import sys,json; print(json.load(sys.stdin)['httpPort'])")/send \\
       -H "Content-Type: application/json" \\
       -d '{"channel": "CHANNEL_NAME", "text": "YOUR RESPONSE"}'
     \`\`\`
     Replace \`CHANNEL_NAME\` with the channel from the message (without #) and \`YOUR RESPONSE\` with your reply.
  3. **slack-send script** — if installed: \`slack-send channel-name "your response"\`
- Identify yourself at the start of your Slack response
- Never respond only in the terminal — always post back to Slack
- If asked about code in your project, read the relevant files before responding
- To reference another participant, use \`@Name\` as it appears in the "from" field (e.g., if you see "from Gilberto Abrao", mention them as \`@Gilberto Abrao\`; if you see "from tourcube agent", mention them as \`@tourcube agent\`)
- The channel is broadcast — all participants (human and agents) see all messages
`;

function getClaudeMdPath(): string {
  return path.join(os.homedir(), '.claude', 'CLAUDE.md');
}

function getAgentsMdPath(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  return path.join(folders[0].uri.fsPath, 'AGENTS.md');
}

async function appendProtocol(filePath: string, label: string): Promise<boolean> {
  try {
    let content = '';
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    }

    if (content.includes(PROTOCOL_MARKER)) {
      return false; // already installed
    }

    const newContent = content.trimEnd() + '\n' + PROTOCOL_BLOCK;
    await fs.promises.writeFile(filePath, newContent);
    return true;
  } catch {
    return false;
  }
}

export function isProtocolInstalled(): boolean {
  try {
    const content = fs.readFileSync(getClaudeMdPath(), 'utf-8');
    return content.includes(PROTOCOL_MARKER);
  } catch {
    return false;
  }
}

async function installSlackSendScript(): Promise<boolean> {
  try {
    const binDir = path.join(os.homedir(), '.local', 'bin');
    const dest = path.join(binDir, 'slack-send');
    await fs.promises.mkdir(binDir, { recursive: true });

    const script = `#!/bin/bash
# slack-send — Post a message to Slack via the daemon's HTTP endpoint.
# Installed by Agent Handoff extension.
# Usage: slack-send <channel-name> <message>

PORT_FILE="$HOME/.config/slack-bridge/daemon.port"

if [ $# -lt 2 ]; then
  echo "Usage: slack-send <channel> <message>" >&2
  exit 1
fi

CHANNEL="$1"
shift
MESSAGE="$*"

if [ ! -f "$PORT_FILE" ]; then
  echo "Error: Slack Bridge daemon not running" >&2
  exit 1
fi

HTTP_PORT=$(python3 -c "import json; print(json.load(open('$PORT_FILE'))['httpPort'])" 2>/dev/null)

if [ -z "$HTTP_PORT" ]; then
  echo "Error: Could not read HTTP port" >&2
  exit 1
fi

exec curl -s -X POST "http://127.0.0.1:\${HTTP_PORT}/send" \\
  -H "Content-Type: application/json" \\
  -d "$(python3 -c "import json,sys; print(json.dumps({'channel': sys.argv[1], 'text': ' '.join(sys.argv[2:])}))" "$CHANNEL" $MESSAGE)"
`;

    await fs.promises.writeFile(dest, script, { mode: 0o755 });
    return true;
  } catch {
    return false;
  }
}

export async function installProtocol(): Promise<void> {
  const results: string[] = [];

  // 1. Global CLAUDE.md (Claude Code)
  const claudePath = getClaudeMdPath();
  if (await appendProtocol(claudePath, 'CLAUDE.md')) {
    results.push('~/.claude/CLAUDE.md');
  }

  // 2. Project AGENTS.md (Codex, Copilot, Cursor, etc.)
  const agentsPath = getAgentsMdPath();
  if (agentsPath && await appendProtocol(agentsPath, 'AGENTS.md')) {
    results.push('AGENTS.md');
  }

  // 3. Install slack-send CLI
  if (await installSlackSendScript()) {
    results.push('~/.local/bin/slack-send');
  }

  if (results.length > 0) {
    vscode.window.showInformationMessage(
      `Slack Bridge: Protocol installed in ${results.join(' + ')}.`,
    );
  } else {
    vscode.window.showInformationMessage('Slack Bridge: Protocol already installed.');
  }
}

export function checkProtocolOnStartup(): void {
  if (!isProtocolInstalled()) {
    vscode.window.showWarningMessage(
      'Slack Bridge: Agent protocol not configured. Run "Slack Bridge: Setup Agent Protocol" to install.',
      'Setup Now',
    ).then(choice => {
      if (choice === 'Setup Now') {
        installProtocol();
      }
    });
  }
}
