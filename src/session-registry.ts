import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

interface Registration {
  channelName: string;
  terminal: vscode.Terminal;
  senderId: string;
  bracketedPaste: boolean;
  agentName?: string;
}

export class SessionRegistry {
  private registrations: Registration[] = [];
  private sessionsDir: string;
  private watcher: fs.FSWatcher | undefined;
  private disposables: vscode.Disposable[] = [];
  private outputChannel: vscode.OutputChannel;
  private workspaceState: vscode.Memento;

  constructor(sessionsDir: string, outputChannel: vscode.OutputChannel, workspaceState: vscode.Memento) {
    this.sessionsDir = sessionsDir;
    this.outputChannel = outputChannel;
    this.workspaceState = workspaceState;
  }

  async start(): Promise<void> {
    await fs.promises.mkdir(this.sessionsDir, { recursive: true });

    // Restore from workspaceState
    this.restoreRegistrations();

    // Watch for join files (from skills/external tools)
    await this.processExistingFiles();
    this.watcher = fs.watch(this.sessionsDir, (eventType, filename) => {
      if (filename && filename.startsWith('join-')) {
        this.processRegistrationFile(path.join(this.sessionsDir, filename));
      }
    });

    // Clean up when terminals close
    this.disposables.push(
      vscode.window.onDidCloseTerminal(terminal => this.unregisterTerminal(terminal)),
    );

    // Auto-register new terminals for saved channels (e.g. after agent restart)
    this.disposables.push(
      vscode.window.onDidOpenTerminal(terminal => this.autoRegisterIfNeeded(terminal)),
    );
  }

  private restoreRegistrations(): void {
    const channels: string[] = this.workspaceState.get('agentHandoff.channels', []);
    if (channels.length === 0) return;

    const terminals = vscode.window.terminals;
    if (terminals.length === 0) {
      this.outputChannel.appendLine(
        `[Registry] Channels to restore: [${channels.join(', ')}] but no terminals available`,
      );
      return;
    }

    // Auto-register the first terminal for each saved channel
    const terminal = terminals[0];
    for (const channelName of channels) {
      const senderId = crypto.randomUUID();
      this.registrations.push({ channelName, terminal, senderId, bracketedPaste: false });
      this.outputChannel.appendLine(
        `[Registry] Auto-restored: "${terminal.name}" -> #${channelName} (sender: ${senderId.substring(0, 8)})`,
      );
    }
  }

  private async processExistingFiles(): Promise<void> {
    try {
      const files = await fs.promises.readdir(this.sessionsDir);
      for (const file of files) {
        if (file.startsWith('join-')) {
          await this.processRegistrationFile(path.join(this.sessionsDir, file));
        }
      }
    } catch {
      // Directory might not exist yet
    }
  }

  private async processRegistrationFile(filePath: string): Promise<void> {
    try {
      const content = await fs.promises.readFile(filePath, 'utf-8');
      const channelName = content.trim();
      if (!channelName) return;

      const terminal = vscode.window.activeTerminal;
      if (!terminal) {
        this.outputChannel.appendLine(`[Registry] No active terminal for channel "${channelName}"`);
        return;
      }

      await this.register(channelName, terminal);
      await fs.promises.unlink(filePath).catch(() => {});
    } catch {
      // File might have been removed already
    }
  }

  async register(channelName: string, terminal: vscode.Terminal, agentName?: string): Promise<void> {
    const existing = this.registrations.find(
      r => r.terminal === terminal && r.channelName === channelName,
    );
    if (!existing) {
      const senderId = crypto.randomUUID();
      this.registrations.push({ channelName, terminal, senderId, bracketedPaste: false, agentName });
      this.outputChannel.appendLine(
        `[Registry] Terminal "${terminal.name}" registered for #${channelName} (sender: ${senderId.substring(0, 8)}, agent: ${agentName ?? 'unnamed'})`,
      );
      this.persistChannels();
    }
  }

  private autoRegisterIfNeeded(terminal: vscode.Terminal): void {
    const channels: string[] = this.workspaceState.get('agentHandoff.channels', []);
    if (channels.length === 0) return;

    if (this.registrations.length === 0) {
      for (const channelName of channels) {
        const senderId = crypto.randomUUID();
        this.registrations.push({ channelName, terminal, senderId, bracketedPaste: false });
        this.outputChannel.appendLine(
          `[Registry] Auto-registered new terminal: "${terminal.name}" -> #${channelName} (sender: ${senderId.substring(0, 8)})`,
        );
      }
    }
  }

  private unregisterTerminal(terminal: vscode.Terminal): void {
    const before = this.registrations.length;
    this.registrations = this.registrations.filter(r => r.terminal !== terminal);
    if (this.registrations.length < before) {
      this.outputChannel.appendLine(`[Registry] Terminal "${terminal.name}" unregistered`);
      this.persistChannels();
    }
  }

  unregisterActiveTerminal(): boolean {
    const terminal = vscode.window.activeTerminal;
    if (!terminal) return false;
    const before = this.registrations.length;
    this.registrations = this.registrations.filter(r => r.terminal !== terminal);
    if (this.registrations.length < before) {
      this.persistChannels();
      return true;
    }
    return false;
  }

  private persistChannels(): void {
    const channels = [...new Set(this.registrations.map(r => r.channelName))];
    this.workspaceState.update('agentHandoff.channels', channels);
  }

  getTerminals(channelName: string, excludeSender?: string): vscode.Terminal[] {
    return this.registrations
      .filter(r => r.channelName === channelName && (!excludeSender || r.senderId !== excludeSender))
      .map(r => r.terminal);
  }

  getSenderId(terminal: vscode.Terminal): string | undefined {
    return this.registrations.find(r => r.terminal === terminal)?.senderId;
  }

  getChannelName(terminal: vscode.Terminal): string | undefined {
    return this.registrations.find(r => r.terminal === terminal)?.channelName;
  }

  getAgentName(terminal: vscode.Terminal): string | undefined {
    return this.registrations.find(r => r.terminal === terminal)?.agentName;
  }

  setAgentName(terminal: vscode.Terminal, agentName: string): void {
    const reg = this.registrations.find(r => r.terminal === terminal);
    if (reg) reg.agentName = agentName;
  }

  usesBracketedPaste(terminal: vscode.Terminal): boolean {
    return this.registrations.find(r => r.terminal === terminal)?.bracketedPaste ?? false;
  }

  toggleBracketedPaste(terminal: vscode.Terminal): boolean | undefined {
    const reg = this.registrations.find(r => r.terminal === terminal);
    if (!reg) return undefined;
    reg.bracketedPaste = !reg.bracketedPaste;
    return reg.bracketedPaste;
  }

  getChannelNames(): string[] {
    return [...new Set(this.registrations.map(r => r.channelName))];
  }

  get sessionCount(): number {
    return this.registrations.length;
  }

  dispose(): void {
    this.watcher?.close();
    this.disposables.forEach(d => d.dispose());
  }
}
