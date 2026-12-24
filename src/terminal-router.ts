import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SessionRegistry } from './session-registry';

const CONTEXT_DIR = path.join(os.homedir(), '.config', 'agent-handoff');
const CONTEXT_FILE = path.join(CONTEXT_DIR, 'context-prompt.txt');

const DEFAULT_CONTEXT = `[System: You are receiving messages from Slack via the Agent Handoff extension. Your agent name is "{{AGENT_NAME}}". You are connected to channel #{{CHANNEL_NAME}}. You MUST respond back to Slack using this curl command. Replace YOUR_RESPONSE with your reply:
curl -s -X POST "http://127.0.0.1:$(python3 -c "import json; print(json.load(open('$HOME/.config/agent-handoff/daemon.port'))['httpPort'])")/send" -H "Content-Type: application/json" -d '{"channel": "{{CHANNEL_NAME}}", "text": "YOUR_RESPONSE", "sender": "{{SENDER_ID}}"}'
Rules:
1. Always include the "sender" field exactly as shown.
2. Do NOT use the Slack MCP tool — always use the HTTP endpoint above.
3. Do NOT respond only in the terminal — always post back to Slack.
4. Start your message with your name in bold using Slack formatting: *{{AGENT_NAME}}*: followed by your message.
5. CRITICAL — Only respond when you have NEW, SUBSTANTIVE information to contribute. Do NOT respond just to confirm, validate, agree, acknowledge, or say "makes sense". Do NOT respond if another agent already handled it. Do NOT say "this is not my area" or "I'll let the other handle it". If you have nothing new to add, simply stay silent.
6. To mention another participant, use @Name as it appears in the "from" field.]`;

function loadContextPrompt(): string {
  try {
    return fs.readFileSync(CONTEXT_FILE, 'utf-8');
  } catch {
    return DEFAULT_CONTEXT;
  }
}

function buildContextPrompt(senderId: string, agentName?: string, channelName?: string): string {
  const template = loadContextPrompt();
  return template
    .replace(/\{\{SENDER_ID\}\}/g, senderId)
    .replace(/\{\{AGENT_NAME\}\}/g, agentName ?? 'agent')
    .replace(/\{\{CHANNEL_NAME\}\}/g, channelName ?? 'CHANNEL_NAME');
}

export async function editContextPrompt(): Promise<void> {
  fs.mkdirSync(CONTEXT_DIR, { recursive: true });
  if (!fs.existsSync(CONTEXT_FILE)) {
    fs.writeFileSync(CONTEXT_FILE, DEFAULT_CONTEXT);
  }
  const doc = await vscode.workspace.openTextDocument(CONTEXT_FILE);
  await vscode.window.showTextDocument(doc);
}

export class TerminalRouter {
  private registry: SessionRegistry;
  private routingMode: 'broadcast' | 'targeted';
  private messageFormat: string;
  private contextSent = new Set<vscode.Terminal>();

  constructor(
    registry: SessionRegistry,
    routingMode: 'broadcast' | 'targeted',
    messageFormat: string,
  ) {
    this.registry = registry;
    this.routingMode = routingMode;
    this.messageFormat = messageFormat;
  }

  route(channelName: string, author: string, message: string, skipSender?: string): void {
    const terminals = this.registry.getTerminals(channelName, skipSender);
    if (terminals.length === 0) {
      return;
    }

    const formatted = this.formatMessage(channelName, author, message);

    if (this.routingMode === 'broadcast') {
      for (const terminal of terminals) {
        this.injectMessage(terminal, formatted);
      }
    } else {
      const match = message.match(/@([\w-]+)/);
      if (match) {
        const targetName = match[1];
        const target = terminals.find(t => t.name === targetName);
        if (target) {
          this.injectMessage(target, formatted);
        }
      }
    }
  }

  sendContext(terminal: vscode.Terminal): void {
    const senderId = this.registry.getSenderId(terminal);
    if (!senderId) return;
    const agentName = this.registry.getAgentName(terminal);
    const channelName = this.registry.getChannelName(terminal);
    const prompt = buildContextPrompt(senderId, agentName, channelName);
    this.sendToTerminal(terminal, prompt);
    this.contextSent.add(terminal);
  }

  private injectMessage(terminal: vscode.Terminal, text: string): void {
    let payload = text;
    if (!this.contextSent.has(terminal)) {
      const senderId = this.registry.getSenderId(terminal);
      if (senderId) {
        const agentName = this.registry.getAgentName(terminal);
        const channelName = this.registry.getChannelName(terminal);
        payload = buildContextPrompt(senderId, agentName, channelName) + '\n\n' + text;
      }
      this.contextSent.add(terminal);
    }

    this.sendToTerminal(terminal, payload);
  }

  private sendToTerminal(terminal: vscode.Terminal, text: string): void {
    if (this.registry.usesBracketedPaste(terminal)) {
      // Codex mode: wrap in bracketed paste escapes so Codex receives
      // Event::Paste, which clears the burst detector. Enter follows after 100ms.
      const sanitized = text.replace(/\x1b/g, '');
      const wrapped = `\x1b[200~${sanitized}\x1b[201~`;
      terminal.sendText(wrapped, false);
      setTimeout(() => {
        terminal.sendText('', true);
      }, 100);
    } else {
      // Default mode: plain sendText (works for Claude Code and most CLIs)
      terminal.sendText(text, false);
      setTimeout(() => {
        terminal.sendText('', true);
      }, 200);
    }
  }

  private formatMessage(channel: string, author: string, message: string): string {
    return this.messageFormat
      .replace('${channel}', channel)
      .replace('${author}', author)
      .replace('${message}', message);
  }
}
