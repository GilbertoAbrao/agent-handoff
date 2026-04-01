import * as vscode from 'vscode';
import { SessionRegistry } from './session-registry';

function buildContextPrompt(senderId: string): string {
  return `[System: You are receiving messages from Slack via the Agent Handoff extension. You MUST respond back to Slack using this curl command. Replace CHANNEL_NAME with the channel shown below (without #) and YOUR_RESPONSE with your reply:
curl -s -X POST "http://127.0.0.1:$(python3 -c "import json; print(json.load(open('$HOME/.config/slack-bridge/daemon.port'))['httpPort'])")/send" -H "Content-Type: application/json" -d '{"channel": "CHANNEL_NAME", "text": "YOUR_RESPONSE", "sender": "${senderId}"}'
IMPORTANT: Always include the "sender" field exactly as shown. Do NOT use the Slack MCP tool. Do NOT respond only in the terminal — always post back to Slack. Identify yourself at the start of your response.]`;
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
      const match = message.match(/@(\w+)/);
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
    const prompt = buildContextPrompt(senderId);
    this.sendToTerminal(terminal, prompt);
    this.contextSent.add(terminal);
  }

  private injectMessage(terminal: vscode.Terminal, text: string): void {
    let payload = text;
    if (!this.contextSent.has(terminal)) {
      const senderId = this.registry.getSenderId(terminal);
      if (senderId) {
        payload = buildContextPrompt(senderId) + '\n\n' + text;
      }
      this.contextSent.add(terminal);
    }

    this.sendToTerminal(terminal, payload);
  }

  private sendToTerminal(terminal: vscode.Terminal, text: string): void {
    // Split text and newline with delay — this was confirmed working with Codex
    terminal.sendText(text, false);
    setTimeout(() => {
      terminal.sendText('', true);
    }, 200);
  }

  private formatMessage(channel: string, author: string, message: string): string {
    return this.messageFormat
      .replace('${channel}', channel)
      .replace('${author}', author)
      .replace('${message}', message);
  }
}
