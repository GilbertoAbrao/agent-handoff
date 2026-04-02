import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import { TerminalRouter } from './terminal-router';
import { Provider } from './config';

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
  private provider: Provider = 'slack';
  private providerArgs: string[] = [];

  constructor(
    private extensionPath: string,
    private router: TerminalRouter,
    private outputChannel: vscode.OutputChannel,
  ) {}

  get connected(): boolean {
    return this._connected;
  }

  get activeProvider(): Provider {
    return this.provider;
  }

  async start(provider: Provider, providerArgs: string[]): Promise<void> {
    this.provider = provider;
    this.providerArgs = providerArgs;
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
    const info = this.readPortFile();
    if (info && this.isDaemonAlive(info.pid)) {
      this.outputChannel.appendLine(`[Daemon] Found running daemon: PID ${info.pid}, port ${info.port}`);
      return info.port;
    }

    this.outputChannel.appendLine(`[Daemon] Spawning ${this.provider} daemon...`);
    const daemonScript = path.join(this.extensionPath, 'dist', `${this.provider}-daemon.js`);
    const child = spawn(process.execPath, [daemonScript, ...this.providerArgs], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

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
    const providerLabel = this.provider.charAt(0).toUpperCase() + this.provider.slice(1);

    this.ws.on('open', () => {
      this._connected = true;
      this.retries = 0;
      this.outputChannel.appendLine(`[Daemon] Connected to daemon on port ${port}`);
    });

    this.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'message') {
          this.outputChannel.appendLine(`[${providerLabel}] ${msg.author}: "${msg.text}" -> #${msg.channel}${msg.skipSender ? ` (skip:${msg.skipSender.substring(0, 8)})` : ''}`);
          this.router.route(msg.channel, msg.author, msg.text, msg.skipSender);
        } else if (msg.type === 'reaction') {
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

    this.ws.on('error', () => {});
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
