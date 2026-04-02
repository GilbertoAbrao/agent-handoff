import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import { TerminalRouter } from './terminal-router';

const PORT_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.port');

interface PortInfo {
  port: number;
  httpPort: number;
  pid: number;
}

export class DaemonClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private retries = 0;
  private maxRetries = 10;
  private _connected = false;
  private stopping = false;
  private appToken = '';
  private botToken = '';
  private ignoreBotMessages = true;

  constructor(
    private extensionPath: string,
    private router: TerminalRouter,
    private outputChannel: vscode.OutputChannel,
  ) {}

  get connected(): boolean {
    return this._connected;
  }

  async start(appToken: string, botToken: string, ignoreBotMessages: boolean): Promise<void> {
    this.appToken = appToken;
    this.botToken = botToken;
    this.ignoreBotMessages = ignoreBotMessages;
    this.stopping = false;
    this.retries = 0;

    const port = await this.ensureDaemon();
    this.connect(port);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this._connected = false;
  }

  async shutdown(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'shutdown' }));
    }
    await this.stop();
  }

  private readPortFile(): PortInfo | null {
    try {
      const data = JSON.parse(fs.readFileSync(PORT_FILE, 'utf-8'));
      return data as PortInfo;
    } catch {
      return null;
    }
  }

  private isDaemonAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private async ensureDaemon(): Promise<number> {
    // Check if daemon is already running
    const info = this.readPortFile();
    if (info && this.isDaemonAlive(info.pid)) {
      this.outputChannel.appendLine(`[Daemon] Found running daemon: PID ${info.pid}, port ${info.port}`);
      return info.port;
    }

    // Spawn daemon
    this.outputChannel.appendLine('[Daemon] Spawning new daemon...');
    const daemonScript = path.join(this.extensionPath, 'dist', 'daemon.js');
    const args = [
      daemonScript,
      '--app-token', this.appToken,
      '--bot-token', this.botToken,
    ];
    if (this.ignoreBotMessages) {
      args.push('--ignore-bot-messages');
    }

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    // Wait for port file
    const port = await this.waitForPortFile(5000);
    if (!port) {
      throw new Error('Daemon failed to start (no port file after 5s)');
    }

    this.outputChannel.appendLine(`[Daemon] Daemon started: port ${port}`);
    return port;
  }

  private async waitForPortFile(timeoutMs: number): Promise<number | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const info = this.readPortFile();
      if (info && this.isDaemonAlive(info.pid)) {
        return info.port;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return null;
  }

  private connect(port: number): void {
    if (this.stopping) return;

    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);

    this.ws.on('open', () => {
      this._connected = true;
      this.retries = 0;
      this.outputChannel.appendLine(`[Daemon] Connected to daemon on port ${port}`);
    });

    this.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'slack_message') {
          this.outputChannel.appendLine(`[Slack] ${msg.author}: "${msg.text}" -> #${msg.channel}${msg.skipSender ? ` (skip:${msg.skipSender.substring(0, 8)})` : ''}`);
          this.router.route(msg.channel, msg.author, msg.text, msg.skipSender);
        } else if (msg.type === 'slack_reaction') {
          const reactionText = `:${msg.emoji}: by ${msg.reactor}${msg.preview ? ` on "${msg.preview}"` : ''}`;
          this.outputChannel.appendLine(`[Reaction] ${reactionText} -> #${msg.channel}`);
          this.router.route(msg.channel, msg.reactor, `[reaction :${msg.emoji}:]${msg.preview ? ` on: "${msg.preview}"` : ''}`);
        }
      } catch {}
    });

    this.ws.on('close', () => {
      this._connected = false;
      if (!this.stopping) {
        this.outputChannel.appendLine('[Daemon] Connection lost, reconnecting...');
        this.scheduleReconnect();
      }
    });

    this.ws.on('error', () => {
      // close event will fire after this
    });
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.retries >= this.maxRetries) {
      if (this.retries >= this.maxRetries) {
        this.outputChannel.appendLine('[Daemon] Max retries reached, giving up');
        vscode.window.showErrorMessage('Agent Handoff: Lost connection to daemon after multiple retries.');
      }
      return;
    }

    this.retries++;
    this.reconnectTimer = setTimeout(async () => {
      try {
        const port = await this.ensureDaemon();
        this.connect(port);
      } catch (err: any) {
        this.outputChannel.appendLine(`[Daemon] Reconnect failed: ${err.message}`);
        this.scheduleReconnect();
      }
    }, 2000);
  }
}
