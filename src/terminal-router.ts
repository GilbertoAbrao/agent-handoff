import * as vscode from 'vscode';
import { SessionRegistry } from './session-registry';

export class TerminalRouter {
  private registry: SessionRegistry;
  private routingMode: 'broadcast' | 'targeted';
  private messageFormat: string;

  constructor(
    registry: SessionRegistry,
    routingMode: 'broadcast' | 'targeted',
    messageFormat: string,
  ) {
    this.registry = registry;
    this.routingMode = routingMode;
    this.messageFormat = messageFormat;
  }

  route(channelName: string, author: string, message: string): void {
    const terminals = this.registry.getTerminals(channelName);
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

  private injectMessage(terminal: vscode.Terminal, text: string): void {
    // Send text + CR in a single write, then follow up with \n after a short delay.
    // Some TUIs (like Codex) may not process \r or \n if sent separately.
    terminal.sendText(text, false);
    setTimeout(() => {
      terminal.sendText('', true); // sends just \n (default addNewLine=true with empty string)
    }, 150);
  }

  private formatMessage(channel: string, author: string, message: string): string {
    return this.messageFormat
      .replace('${channel}', channel)
      .replace('${author}', author)
      .replace('${message}', message);
  }
}
