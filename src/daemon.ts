import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const PORT_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.port');
const LOCK_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.lock');
const LOG_FILE = path.join(os.homedir(), '.config', 'agent-handoff', 'daemon.log');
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

// Acquire exclusive lock to prevent multiple daemons
fs.mkdirSync(PORT_DIR, { recursive: true });
let lockFd: number;
try {
  lockFd = fs.openSync(LOCK_FILE, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
  fs.writeSync(lockFd, String(process.pid));
  fs.closeSync(lockFd);
} catch {
  // Lock file exists — check if the holder is alive
  try {
    const lockPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf-8').trim(), 10);
    process.kill(lockPid, 0); // throws if dead
    log(`Daemon already running (PID ${lockPid}), exiting`);
    process.exit(0);
  } catch {
    // Holder is dead — take over the lock
    fs.writeFileSync(LOCK_FILE, String(process.pid));
  }
}

// Also check port file for a running daemon
try {
  const existing = JSON.parse(fs.readFileSync(PORT_FILE, 'utf-8'));
  try {
    process.kill(existing.pid, 0);
    if (existing.pid !== process.pid) {
      log(`Daemon already running (PID ${existing.pid}, port ${existing.port})`);
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      process.exit(0);
    }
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
    log(`resolveChannelName result for ${channelId}: ok=${result.ok}, channel.name=${(result.channel as any)?.name}`);
    const name = (result.channel as any)?.name;
    if (name) {
      channelCache.set(channelId, name);
      channelIdCache.set(name, channelId);
    }
    return name;
  } catch (err) {
    log(`resolveChannelName error for ${channelId}: ${err}`);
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

// Track messages sent via /send to identify sender for echo skipping
// Maps message ts -> sender ID
const sentMessages = new Map<string, string>();

// Extract quoted text from Slack rich_text blocks
function extractQuotedText(blocks: any[]): string {
  if (!blocks || !Array.isArray(blocks)) return '';
  const quotes: string[] = [];
  for (const block of blocks) {
    if (block.type !== 'rich_text') continue;
    for (const element of (block.elements ?? [])) {
      if (element.type === 'rich_text_quote') {
        const quoteText = (element.elements ?? [])
          .map((e: any) => e.text || '')
          .join('');
        if (quoteText) quotes.push(quoteText);
      }
    }
  }
  return quotes.length > 0 ? quotes.map(q => `> ${q}`).join('\n') : '';
}

// Extract full message text including quoted blocks and file attachments
function buildMessageText(event: any): string {
  let text = event.text ?? '';

  // Add quoted text from rich_text blocks (message citations)
  const quoted = extractQuotedText(event.blocks);
  if (quoted && !text.includes(quoted.replace(/^> /gm, ''))) {
    text = quoted + '\n' + text;
  }

  // Add file URLs
  if (event.files && Array.isArray(event.files)) {
    const fileUrls = event.files
      .map((f: any) => `[${f.mimetype || 'file'}] ${f.url_private || f.permalink || ''}`)
      .filter((s: string) => s.includes('http'));
    if (fileUrls.length > 0) {
      text = (text ? text + '\n' : '') + 'Attachments: ' + fileUrls.join(' | ');
    }
  }

  return text;
}

// Handle Slack message events
socketClient.on('slack_event', async ({ body, ack }: any) => {
  if (ack) await ack();

  const event = body?.event;
  if (!event) return;

  log(`Event type: ${event.type}`);

  // Handle reactions
  if (event.type === 'reaction_added') {
    const channel = await resolveChannelName(event.item?.channel);
    if (!channel) return;

    const reactor = await resolveUserName(event.user);
    const emoji = event.reaction ?? '?';

    // Try to get a preview of the reacted message
    let preview = '';
    try {
      const result = await webClient.conversations.history({
        channel: event.item.channel,
        latest: event.item.ts,
        inclusive: true,
        limit: 1,
      });
      const msg = result.messages?.[0];
      if (msg) {
        preview = (msg.text ?? '').substring(0, 60);
        if ((msg.text ?? '').length > 60) preview += '...';
      }
    } catch { /* ignore */ }

    log(`Reaction :${emoji}: by ${reactor} -> #${channel}`);
    broadcast({
      type: 'slack_reaction',
      channel,
      emoji,
      reactor,
      preview,
    });
    return;
  }

  // Handle messages
  if (event.type !== 'message') return;

  // Handle message edits
  if (event.subtype === 'message_changed') {
    const edited = event.message;
    if (!edited) return;
    // Skip bot edits
    if (edited.bot_id) return;

    const channel = await resolveChannelName(event.channel);
    if (!channel) return;

    const editedText = buildMessageText(edited);
    const author = await resolveUserName(edited.user);
    log(`Edited message: "${editedText.substring(0, 50)}" -> #${channel}`);

    broadcast({
      type: 'slack_message',
      channel,
      author,
      text: `[edited] ${editedText}`,
    });
    return;
  }

  // Allow file_share (images/files) but skip other subtypes (channel_join, bot_message, etc.)
  if (event.subtype && event.subtype !== 'file_share') return;

  const channel = await resolveChannelName(event.channel);
  if (!channel) return;

  const messageText = buildMessageText(event);

  // Check if this is a message we sent via /send
  const skipSender = sentMessages.get(event.ts);
  if (skipSender) {
    sentMessages.delete(event.ts);
    const author = event.bot_id ? 'agent' : await resolveUserName(event.user);
    log(`Agent message (sender=${skipSender.substring(0, 8)}): "${messageText.substring(0, 50)}" -> #${channel}`);
    broadcast({
      type: 'slack_message',
      channel,
      author,
      text: messageText,
      skipSender,
    });
    return;
  }

  // External message (human or unknown bot)
  if (event.bot_id) return;

  const author = await resolveUserName(event.user);
  log(`Human message: "${messageText.substring(0, 50)}" -> #${channel}`);

  broadcast({
    type: 'slack_message',
    channel,
    author,
    text: messageText,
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
        const { channel, text, sender } = msg;

        if (!channel || !text) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing channel or text' }));
          return;
        }

        // Try cache first, then use channel name directly
        const channelId = channelIdCache.get(channel) || `#${channel}`;

        const result = await webClient.chat.postMessage({
          channel: channelId,
          text,
        });

        // Track sender so echo goes to other agents, not back to sender
        if (sender && result.ts) {
          sentMessages.set(result.ts, sender);
          // Clean up after 30s to prevent memory leak
          setTimeout(() => sentMessages.delete(result.ts!), 30000);
        }

        log(`HTTP send (sender=${(sender || 'unknown').substring(0, 8)}): "${text.substring(0, 50)}" -> #${channel}`);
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

// Write port file (called when both servers are ready)
let wsReady = false;
let httpReady = false;
function maybeWritePort(): void { if (wsReady && httpReady) writePortFile(); }

wss.on('listening', () => { wsReady = true; maybeWritePort(); });
httpServer.on('listening', () => { httpReady = true; maybeWritePort(); });

httpServer.listen(0); // OS picks a port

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
  try { fs.unlinkSync(LOCK_FILE); } catch {}
  try { socketClient.disconnect(); } catch {}
  try { wss.close(); } catch {}
  try { httpServer.close(); } catch {}
}

// Lifecycle
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('exit', () => { try { fs.unlinkSync(PORT_FILE); } catch {} try { fs.unlinkSync(LOCK_FILE); } catch {} });

// Start
(async () => {
  try {
    log('Connecting to Slack Socket Mode...');
    await socketClient.start();
    log('Socket Mode connected successfully');
    broadcast({ type: 'status', connected: true });
  } catch (err: any) {
    log(`Socket Mode connection FAILED: ${err.message}`);
    cleanup();
    process.exit(1);
  }
})();
