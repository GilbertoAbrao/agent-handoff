import * as vscode from 'vscode';
import { getConfig } from './config';
import { DaemonClient } from './daemon-client';
import { PanelProvider } from './panel-provider';
import { checkProtocolOnStartup, installProtocol } from './protocol';
import { SessionRegistry } from './session-registry';
import { TerminalRouter, editContextPrompt } from './terminal-router';

let client: DaemonClient | undefined;
let registry: SessionRegistry | undefined;
let router: TerminalRouter | undefined;
let panelProvider: PanelProvider;
let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;

export async function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Agent Handoff');
  context.subscriptions.push(outputChannel);

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'agentHandoff.status';
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('agentHandoff.reconnect', () => connect(context)),
    vscode.commands.registerCommand('agentHandoff.status', () => showStatus()),
    vscode.commands.registerCommand('agentHandoff.join', () => joinChannel()),
    vscode.commands.registerCommand('agentHandoff.leave', () => leaveChannel()),
    vscode.commands.registerCommand('agentHandoff.setup', () => installProtocol()),
    vscode.commands.registerCommand('agentHandoff.resendContext', () => resendContext()),
    vscode.commands.registerCommand('agentHandoff.editContext', () => editContextPrompt()),
    vscode.commands.registerCommand('agentHandoff.toggleCodexMode', () => toggleCodexMode()),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('agentHandoff')) {
        connect(context);
      }
    }),
  );

  panelProvider = new PanelProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('agentHandoff.panel', panelProvider),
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

  // Build provider-specific args
  let providerArgs: string[];
  if (config.provider === 'telegram') {
    if (!config.telegramBotToken) { updateStatus('disconnected'); return; }
    providerArgs = ['--bot-token', config.telegramBotToken];
  } else {
    if (!config.slackAppToken || !config.slackBotToken) { updateStatus('disconnected'); return; }
    providerArgs = ['--app-token', config.slackAppToken, '--bot-token', config.slackBotToken];
  }
  if (config.ignoreBotMessages) providerArgs.push('--ignore-bot-messages');

  // Start session registry
  registry = new SessionRegistry(config.sessionsDir, outputChannel, context.workspaceState);
  await registry.start();

  router = new TerminalRouter(registry, config.routingMode, config.messageFormat);
  client = new DaemonClient(context.extensionPath, router, outputChannel);

  try {
    await client.start(config.provider, providerArgs);
    updateStatus('connected');
    panelProvider.update(registry, client);
    outputChannel.appendLine(`[Extension] Connected to Agent Handoff daemon (${config.provider}).`);
  } catch (err: any) {
    updateStatus('error');
    vscode.window.showErrorMessage(`Agent Handoff: ${err.message}`);
  }
}

async function joinChannel(): Promise<void> {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showWarningMessage('Agent Handoff: No active terminal.');
    return;
  }

  const config = getConfig();
  const isTelegram = config.provider === 'telegram';
  const channelName = await vscode.window.showInputBox({
    prompt: isTelegram ? 'Telegram chat ID (e.g. -1001234567890)' : 'Slack channel name (without #)',
    placeHolder: isTelegram ? '-1001234567890' : 'tc-wx-sync',
  });

  if (!channelName) {
    return;
  }

  const agentName = await vscode.window.showInputBox({
    prompt: 'Agent name (how this agent identifies itself in the channel)',
    placeHolder: 'e.g. wxcode-codex, my-agent',
    value: terminal.name,
  });

  if (!agentName) {
    return;
  }

  if (!registry) {
    vscode.window.showErrorMessage('Agent Handoff: Not connected. Configure tokens first.');
    return;
  }

  await registry.register(channelName, terminal, agentName);
  if (router) {
    router.sendContext(terminal);
  }
  panelProvider.refresh();
  vscode.window.showInformationMessage(
    `Agent Handoff: Terminal "${terminal.name}" joined #${channelName} as "${agentName}"`,
  );
}

async function leaveChannel(): Promise<void> {
  if (!registry) {
    return;
  }
  if (registry.unregisterActiveTerminal()) {
    panelProvider.refresh();
    vscode.window.showInformationMessage('Agent Handoff: Terminal left channel.');
  } else {
    vscode.window.showWarningMessage('Agent Handoff: Active terminal is not registered.');
  }
}

async function resendContext(): Promise<void> {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showWarningMessage('Agent Handoff: No active terminal.');
    return;
  }
  if (!router || !registry) {
    vscode.window.showErrorMessage('Agent Handoff: Not connected.');
    return;
  }

  const currentName = registry.getAgentName(terminal);
  const agentName = await vscode.window.showInputBox({
    prompt: 'Agent name (how this agent identifies itself in the channel)',
    placeHolder: 'e.g. wxcode-codex, my-agent',
    value: currentName ?? terminal.name,
  });

  if (!agentName) {
    return;
  }

  registry.setAgentName(terminal, agentName);
  router.sendContext(terminal);
  vscode.window.showInformationMessage(`Agent Handoff: Context resent to "${terminal.name}" as "${agentName}".`);
}

function toggleCodexMode(): void {
  const terminal = vscode.window.activeTerminal;
  if (!terminal || !registry) {
    vscode.window.showWarningMessage('Agent Handoff: No active registered terminal.');
    return;
  }
  const enabled = registry.toggleBracketedPaste(terminal);
  if (enabled === undefined) {
    vscode.window.showWarningMessage('Agent Handoff: Terminal not registered.');
    return;
  }
  panelProvider.refresh();
  vscode.window.showInformationMessage(
    `Agent Handoff: Codex mode ${enabled ? 'ON' : 'OFF'} for "${terminal.name}"`,
  );
}

function updateStatus(state: 'connected' | 'disconnected' | 'error'): void {
  const icons = {
    connected: '$(plug) Agent Handoff',
    disconnected: '$(debug-disconnect) Agent Handoff',
    error: '$(error) Agent Handoff',
  };
  statusBarItem.text = icons[state];
  statusBarItem.show();
}

function showStatus(): void {
  const connected = client?.connected ? 'Connected' : 'Disconnected';
  const sessions = registry?.sessionCount ?? 0;
  const channels = registry?.getChannelNames() ?? [];

  vscode.window.showInformationMessage(
    `Agent Handoff: ${connected} | ${sessions} session(s) | Channels: ${channels.map(c => '#' + c).join(', ') || 'none'}`,
  );
}

export function deactivate() {
  client?.stop().catch(() => {});
  registry?.dispose();
}
