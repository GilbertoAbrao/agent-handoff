import * as vscode from 'vscode';
import { getConfig } from './config';
import { DaemonClient } from './daemon-client';
import { PanelProvider } from './panel-provider';
import { checkProtocolOnStartup, installProtocol } from './protocol';
import { SessionRegistry } from './session-registry';
import { TerminalRouter } from './terminal-router';

let client: DaemonClient | undefined;
let registry: SessionRegistry | undefined;
let router: TerminalRouter | undefined;
let panelProvider: PanelProvider;
let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;

export async function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Slack Bridge');
  context.subscriptions.push(outputChannel);

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'slackBridge.status';
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('slackBridge.reconnect', () => connect(context)),
    vscode.commands.registerCommand('slackBridge.status', () => showStatus()),
    vscode.commands.registerCommand('slackBridge.join', () => joinChannel()),
    vscode.commands.registerCommand('slackBridge.leave', () => leaveChannel()),
    vscode.commands.registerCommand('slackBridge.setup', () => installProtocol()),
    vscode.commands.registerCommand('slackBridge.resendContext', () => resendContext()),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('slackBridge')) {
        connect(context);
      }
    }),
  );

  panelProvider = new PanelProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('slackBridge.panel', panelProvider),
  );

  checkProtocolOnStartup();
  await connect(context);
}

async function connect(context: vscode.ExtensionContext): Promise<void> {
  // Tear down existing
  if (client) {
    try { await client.stop(); } catch { /* ignore */ }
    client = undefined;
  }
  if (registry) {
    registry.dispose();
    registry = undefined;
  }

  const config = getConfig();

  if (!config.appToken || !config.botToken) {
    updateStatus('disconnected');
    return;
  }

  // Start session registry
  registry = new SessionRegistry(config.sessionsDir, outputChannel, context.workspaceState);
  await registry.start();

  router = new TerminalRouter(registry, config.routingMode, config.messageFormat);
  client = new DaemonClient(context.extensionPath, router, outputChannel);

  try {
    await client.start(config.appToken, config.botToken, config.ignoreBotMessages);
    updateStatus('connected');
    panelProvider.update(registry, client);
    outputChannel.appendLine('[Extension] Connected to Slack Bridge daemon.');
  } catch (err: any) {
    updateStatus('error');
    vscode.window.showErrorMessage(`Slack Bridge: ${err.message}`);
  }
}

async function joinChannel(): Promise<void> {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showWarningMessage('Slack Bridge: No active terminal.');
    return;
  }

  const channelName = await vscode.window.showInputBox({
    prompt: 'Slack channel name (without #)',
    placeHolder: 'tc-wx-sync',
  });

  if (!channelName) {
    return;
  }

  if (!registry) {
    vscode.window.showErrorMessage('Slack Bridge: Not connected. Configure tokens first.');
    return;
  }

  await registry.register(channelName, terminal);
  if (router) {
    router.sendContext(terminal);
  }
  panelProvider.refresh();
  vscode.window.showInformationMessage(
    `Slack Bridge: Terminal "${terminal.name}" joined #${channelName}`,
  );
}

async function leaveChannel(): Promise<void> {
  if (!registry) {
    return;
  }
  if (registry.unregisterActiveTerminal()) {
    panelProvider.refresh();
    vscode.window.showInformationMessage('Slack Bridge: Terminal left channel.');
  } else {
    vscode.window.showWarningMessage('Slack Bridge: Active terminal is not registered.');
  }
}

function resendContext(): void {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showWarningMessage('Slack Bridge: No active terminal.');
    return;
  }
  if (!router) {
    vscode.window.showErrorMessage('Slack Bridge: Not connected.');
    return;
  }
  router.sendContext(terminal);
  vscode.window.showInformationMessage(`Slack Bridge: Context resent to "${terminal.name}".`);
}

function updateStatus(state: 'connected' | 'disconnected' | 'error'): void {
  const icons = {
    connected: '$(plug) Slack Bridge',
    disconnected: '$(debug-disconnect) Slack Bridge',
    error: '$(error) Slack Bridge',
  };
  statusBarItem.text = icons[state];
  statusBarItem.show();
}

function showStatus(): void {
  const connected = client?.connected ? 'Connected' : 'Disconnected';
  const sessions = registry?.sessionCount ?? 0;
  const channels = registry?.getChannelNames() ?? [];

  vscode.window.showInformationMessage(
    `Slack Bridge: ${connected} | ${sessions} session(s) | Channels: ${channels.map(c => '#' + c).join(', ') || 'none'}`,
  );
}

export function deactivate() {
  client?.stop().catch(() => {});
  registry?.dispose();
}
