import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const PORT_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.port');
const LOCK_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.lock');
const LOG_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.log');
const PORT_DIR = path.dirname(PORT_FILE);

// Shared sent messages tracker for echo skipping
export const sentMessages = new Map<string, string>();

export function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  fs.appendFileSync(LOG_FILE, line);
}

export function getArg(name: string): string {
  const args = process.argv.slice(2);
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
}

export function hasFlag(name: string): boolean {
  return process.argv.slice(2).includes(`--${name}`);
}

export interface DaemonConfig {
  sendMessage: (channel: string, text: string, sender?: string) => Promise<{ ok: boolean; id?: string }>;
  onCleanup: () => void;
  startProvider: () => Promise<void>;
}

export function startDaemon(config: DaemonConfig): void {
  // Acquire exclusive lock
  fs.mkdirSync(PORT_DIR, { recursive: true });
  try {
    const fd = fs.openSync(LOCK_FILE, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch {
    try {
      const lockPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf-8').trim(), 10);
      process.kill(lockPid, 0);
      log(`Daemon already running (PID ${lockPid}), exiting`);
      process.exit(0);
    } catch {
      fs.writeFileSync(LOCK_FILE, String(process.pid));
    }
  }

  // Check port file for existing daemon
  try {
    const existing = JSON.parse(fs.readFileSync(PORT_FILE, 'utf-8'));
    try {
      process.kill(existing.pid, 0);
      if (existing.pid !== process.pid) {
        log(`Daemon already running (PID ${existing.pid}, port ${existing.port})`);
        try { fs.unlinkSync(LOCK_FILE); } catch {}
        process.exit(0);
      }
    } catch { /* PID dead */ }
  } catch { /* no port file */ }

  // WS server for broadcasting to extension instances
  const wss = new WebSocketServer({ port: 0 });

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'status', connected: true }));
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'shutdown') {
          cleanup();
          process.exit(0);
        }
      } catch {}
    });
  });

  // HTTP server for outbound messages (agent -> provider)
  const httpServer = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'POST' && req.url === '/send') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', async () => {
        try {
          const msg = JSON.parse(body);
          const { channel, text, sender } = msg;

          if (!channel || !text) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing channel or text' }));
            return;
          }

          const result = await config.sendMessage(channel, text, sender);

          log(`HTTP send (sender=${(sender || 'unknown').substring(0, 8)}): "${text.substring(0, 50)}" -> #${channel}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, id: result.id }));
        } catch (err: any) {
          log(`HTTP send error: ${err.message}`);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, clients: wss.clients.size }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  // Port file writing
  let wsReady = false;
  let httpReady = false;
  function maybeWritePort(): void {
    if (!wsReady || !httpReady) return;
    const wsAddr = wss.address();
    const httpAddr = httpServer.address();
    if (!wsAddr || typeof wsAddr === 'string') return;
    if (!httpAddr || typeof httpAddr === 'string') return;
    fs.mkdirSync(PORT_DIR, { recursive: true });
    const tmpFile = PORT_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify({
      port: wsAddr.port,
      httpPort: httpAddr.port,
      pid: process.pid,
    }));
    fs.renameSync(tmpFile, PORT_FILE);
    log(`Daemon started: PID ${process.pid}, WS port ${wsAddr.port}, HTTP port ${httpAddr.port}`);
  }

  wss.on('listening', () => { wsReady = true; maybeWritePort(); });
  httpServer.on('listening', () => { httpReady = true; maybeWritePort(); });
  httpServer.listen(0);

  function cleanup(): void {
    try { fs.unlinkSync(PORT_FILE); } catch {}
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    config.onCleanup();
    try { wss.close(); } catch {}
    try { httpServer.close(); } catch {}
  }

  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('exit', () => {
    try { fs.unlinkSync(PORT_FILE); } catch {}
    try { fs.unlinkSync(LOCK_FILE); } catch {}
  });

  // Broadcast helper — attached to wss
  (global as any).__broadcast = (data: object) => {
    const msg = JSON.stringify(data);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  };

  // Start provider
  (async () => {
    try {
      await config.startProvider();
      broadcast({ type: 'status', connected: true });
    } catch (err: any) {
      log(`Provider connection FAILED: ${err.message}`);
      cleanup();
      process.exit(1);
    }
  })();
}

export function broadcast(data: object): void {
  const fn = (global as any).__broadcast;
  if (fn) fn(data);
}
