import * as vscode from 'vscode';
import { SessionRegistry } from './session-registry';
import { DaemonClient } from './daemon-client';

type PanelItem = StatusItem | ChannelItem | SessionItem | ActionItem;

class StatusItem extends vscode.TreeItem {
  constructor(label: string, description: string, icon: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'status';
  }
}

class ChannelItem extends vscode.TreeItem {
  constructor(public readonly channelName: string, sessionCount: number) {
    super(`#${channelName}`, vscode.TreeItemCollapsibleState.Expanded);
    this.description = `${sessionCount} terminal(s)`;
    this.iconPath = new vscode.ThemeIcon('comment-discussion');
    this.contextValue = 'channel';
  }
}

class SessionItem extends vscode.TreeItem {
  constructor(terminalName: string, channelName: string, codexMode: boolean, agentName?: string) {
    const label = agentName ? `${agentName} (${terminalName})` : terminalName;
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = codexMode ? `-> #${channelName} [codex]` : `-> #${channelName}`;
    this.iconPath = new vscode.ThemeIcon(codexMode ? 'zap' : 'terminal');
    this.contextValue = 'session';
  }
}

class ActionItem extends vscode.TreeItem {
  constructor(label: string, commandId: string, icon: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = { command: commandId, title: label };
    this.contextValue = 'action';
  }
}

export class PanelProvider implements vscode.TreeDataProvider<PanelItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<PanelItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private registry: SessionRegistry | undefined;
  private client: DaemonClient | undefined;

  update(registry?: SessionRegistry, client?: DaemonClient): void {
    this.registry = registry;
    this.client = client;
    this.refresh();
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: PanelItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: PanelItem): PanelItem[] {
    if (!element) {
      return this.getRootItems();
    }
    if (element instanceof ChannelItem) {
      return this.getSessionsForChannel(element.channelName);
    }
    return [];
  }

  private getRootItems(): PanelItem[] {
    const items: PanelItem[] = [];

    // Connection status
    const connected = this.client?.connected ?? false;
    const provider = this.client?.activeProvider ?? 'slack';
    items.push(new StatusItem(
      'Daemon',
      connected ? `Connected (${provider})` : 'Disconnected',
      connected ? 'plug' : 'debug-disconnect',
    ));

    // Channels & sessions
    const channels = this.registry?.getChannelNames() ?? [];
    if (channels.length === 0) {
      items.push(new StatusItem('No channels', 'Use Join Channel to add', 'info'));
    } else {
      for (const ch of channels) {
        const terminals = this.registry!.getTerminals(ch);
        items.push(new ChannelItem(ch, terminals.length));
      }
    }

    // Quick actions
    items.push(new ActionItem('Join Channel...', 'agentHandoff.join', 'add'));
    items.push(new ActionItem('Setup Protocol', 'agentHandoff.setup', 'gear'));
    items.push(new ActionItem('Resend Context', 'agentHandoff.resendContext', 'refresh'));
    items.push(new ActionItem('Edit Context Prompt', 'agentHandoff.editContext', 'edit'));
    items.push(new ActionItem('Toggle Codex Mode', 'agentHandoff.toggleCodexMode', 'zap'));

    return items;
  }

  private getSessionsForChannel(channelName: string): PanelItem[] {
    const terminals = this.registry?.getTerminals(channelName) ?? [];
    return terminals.map(t => new SessionItem(
      t.name,
      channelName,
      this.registry?.usesBracketedPaste(t) ?? false,
      this.registry?.getAgentName(t),
    ));
  }
}
