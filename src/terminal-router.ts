import * as vscode from 'vscode';
import { SessionRegistry } from './session-registry';

function buildContextPrompt(senderId: string): string {
  return `[System: You are receiving messages from Slack via the Agent Handoff extension. You MUST respond back to Slack using this curl command. Replace CHANNEL_NAME with the channel shown below (without #) and YOUR_RESPONSE with your reply:
curl -s -X POST "http://127.0.0.1:$(python3 -c "import json; print(json.load(open('$HOME/.config/agent-handoff/daemon.port'))['httpPort'])")/send" -H "Content-Type: application/json" -d '{"channel": "CHANNEL_NAME", "text": "YOUR_RESPONSE", "sender": "${senderId}"}'
Rules:
1. Always include the "sender" field exactly as shown.
2. Do NOT use the Slack MCP tool — always use the HTTP endpoint above.
3. Do NOT respond only in the terminal — always post back to Slack.
4. Start your message with your name in bold using Slack formatting: *your-name*: (e.g. "*wxcode-codex*: message here").
5. CRITICAL — Only respond when you have NEW, SUBSTANTIVE information to contribute. Do NOT respond just to confirm, validate, agree, acknowledge, or say "makes sense". Do NOT respond if another agent already handled it. Do NOT say "this is not my area" or "I'll let the other handle it". If you have nothing new to add, simply stay silent.
6. To mention another participant, use @Name as it appears in the "from" field.]`;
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
    // Codex TUI uses bracketed paste detection: terminal.sendText() wraps
    // content in paste escapes, so \n is treated as pasted text, not submit.
    // Also has a 120ms paste-burst window that suppresses Enter.
    //
    // Solution: use sendSequence (no bracketed paste) for the active terminal,
    // with a 150ms+ delay before sending \r to escape the burst window.
    // For inactive terminals, sendText works fine (no TUI interception).
    if (terminal === vscode.window.activeTerminal) {
      vscode.commands.executeCommand('workbench.action.terminal.sendSequence', { text });
      setTimeout(() => {
        vscode.commands.executeCommand('workbench.action.terminal.sendSequence', { text: '\r' });
      }, 200);
    } else {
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
