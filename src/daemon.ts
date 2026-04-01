import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const PORT_FILE = path.join(os.homedir(), '.config', 'slack-bridge', 'daemon.port');
const LOG_FILE = path.join(os.homedir(), '.config', 'slack-bridge', 'daemon.log');
const PORT_DIR = path.dirname(PORT_FILE);

function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  fs.appendFileSync(LOG_FILE, line);
}

// Parse args
const args = process.argv.slice(2);
function getArg(name: string): string {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
}

const appToken = getArg('app-token');
const botToken = getArg('bot-token');
const ignoreBotMessages = args.includes('--ignore-bot-messages');

if (!appToken || !botToken) {
  log('Usage: daemon --app-token <xapp-...> --bot-token <xoxb-...> [--ignore-bot-messages]');
  process.exit(1);
}

// Check if another daemon is already running
try {
  const existing = JSON.parse(fs.readFileSync(PORT_FILE, 'utf-8'));
  try {
    process.kill(existing.pid, 0); // Check if alive
    log(`Daemon already running (PID ${existing.pid}, port ${existing.port})`);
    process.exit(0);
  } catch {
    // PID is dead, we can take over
  }
} catch {
  // No port file, proceed
}

// Caches
const userCache = new Map<string, string>();
const channelCache = new Map<string, string>();       // channelId -> name
const channelIdCache = new Map<string, string>();     // name -> channelId

// Slack clients
const socketClient = new SocketModeClient({ appToken });
const webClient = new WebClient(botToken);

// WS server
const wss = new WebSocketServer({ port: 0 });

function broadcast(data: object): void {
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  }
}

async function resolveChannelName(channelId: string): Promise<string | undefined> {
  const cached = channelCache.get(channelId);
  if (cached) return cached;
  try {
    const result = await webClient.conversations.info({ channel: channelId });
    const name = (result.channel as any)?.name;
    if (name) {
      channelCache.set(channelId, name);
      channelIdCache.set(name, channelId);
    }
    return name;
  } catch {
    return undefined;
  }
}

async function resolveChannelId(channelName: string): Promise<string | undefined> {
  const cached = channelIdCache.get(channelName);
  if (cached) return cached;
  try {
    // List channels the bot has joined
    let cursor: string | undefined;
    do {
      const result = await webClient.users.conversations({
        types: 'public_channel,private_channel',
        limit: 200,
        cursor,
      });
      for (const ch of (result.channels ?? [])) {
        if (ch.name && ch.id) {
          channelIdCache.set(ch.name, ch.id);
          channelCache.set(ch.id, ch.name);
        }
        if (ch.name === channelName && ch.id) return ch.id;
      }
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);
    return undefined;
  } catch (err) {
    log(`resolveChannelId error: ${err}`);
    return undefined;
  }
}

async function resolveUserName(userId: string): Promise<string> {
  if (!userId) return 'unknown';
  const cached = userCache.get(userId);
  if (cached) return cached;
  try {
    const result = await webClient.users.info({ user: userId });
    const name = (result.user as any)?.real_name || (result.user as any)?.name || userId;
    userCache.set(userId, name);
    return name;
  } catch {
    return userId;
  }
}

// Handle Slack events
socketClient.on('slack_event', async ({ body, ack }: any) => {
  if (ack) await ack();

  const event = body?.event;
  if (!event || event.type !== 'message') return;
  if (event.subtype) return;
  if (ignoreBotMessages && event.bot_id) return;

  // Log all fields for debugging echo detection
  const debugFields = { bot_id: event.bot_id, app_id: event.app_id, bot_profile: !!event.bot_profile, metadata: !!event.metadata, client_msg_id: event.client_msg_id };
  log(`event fields: ${JSON.stringify(debugFields)}, text preview: "${(event.text || '').substring(0, 50)}"`);

  if (event.app_id) return;

  const channel = await resolveChannelName(event.channel);
  if (!channel) return;

  const author = await resolveUserName(event.user);

  broadcast({
    type: 'slack_message',
    channel,
    author,
    text: event.text ?? '',
  });
});

// Handle WS client messages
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

// HTTP server for outbound messages (agent -> Slack)
const httpServer = http.createServer(async (req, res) => {
  // CORS headers for local requests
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
        const { channel, text } = msg;

        if (!channel || !text) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing channel or text' }));
          return;
        }

        // Try cache first, then use channel name directly
        // (chat.postMessage accepts both IDs and #channel-name)
        const channelId = channelIdCache.get(channel) || `#${channel}`;

        const result = await webClient.chat.postMessage({
          channel: channelId,
          text,
        });

        log(`HTTP send: "${text.substring(0, 50)}" -> #${channel}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ts: result.ts }));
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

httpServer.listen(0); // OS picks a port

// Write port file
function writePortFile(): void {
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

function cleanup(): void {
  try { fs.unlinkSync(PORT_FILE); } catch {}
  try { socketClient.disconnect(); } catch {}
  try { wss.close(); } catch {}
  try { httpServer.close(); } catch {}
}

// Lifecycle
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('exit', () => { try { fs.unlinkSync(PORT_FILE); } catch {} });

// Start
(async () => {
  let wsReady = false;
  let httpReady = false;
  const maybeWritePort = () => { if (wsReady && httpReady) writePortFile(); };

  wss.on('listening', () => { wsReady = true; maybeWritePort(); });
  httpServer.on('listening', () => { httpReady = true; maybeWritePort(); });

  await socketClient.start();
  broadcast({ type: 'status', connected: true });
})();
