import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { startDaemon, broadcast, sentMessages, log, getArg, hasFlag } from './daemon-base';

// Parse args
const appToken = getArg('app-token');
const botToken = getArg('bot-token');

if (!appToken || !botToken) {
  log('Usage: slack-daemon --app-token <xapp-...> --bot-token <xoxb-...> [--ignore-bot-messages]');
  process.exit(1);
}

// Slack clients
const socketClient = new SocketModeClient({ appToken });
const webClient = new WebClient(botToken);

// Caches
const userCache = new Map<string, string>();
const channelCache = new Map<string, string>();
const channelIdCache = new Map<string, string>();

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
  } catch (err) {
    log(`resolveChannelName error for ${channelId}: ${err}`);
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

function buildMessageText(event: any): string {
  let text = event.text ?? '';
  const quoted = extractQuotedText(event.blocks);
  if (quoted && !text.includes(quoted.replace(/^> /gm, ''))) {
    text = quoted + '\n' + text;
  }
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

// Event handler
socketClient.on('slack_event', async ({ body, ack }: any) => {
  if (ack) await ack();

  const event = body?.event;
  if (!event) return;

  // Reactions
  if (event.type === 'reaction_added') {
    const channel = await resolveChannelName(event.item?.channel);
    if (!channel) return;
    const reactor = await resolveUserName(event.user);
    const emoji = event.reaction ?? '?';
    let preview = '';
    try {
      const result = await webClient.conversations.history({
        channel: event.item.channel, latest: event.item.ts, inclusive: true, limit: 1,
      });
      const msg = result.messages?.[0];
      if (msg) {
        preview = (msg.text ?? '').substring(0, 60);
        if ((msg.text ?? '').length > 60) preview += '...';
      }
    } catch {}
    log(`Reaction :${emoji}: by ${reactor} -> #${channel}`);
    broadcast({ type: 'reaction', channel, emoji, reactor, preview });
    return;
  }

  if (event.type !== 'message') return;

  // Edited messages
  if (event.subtype === 'message_changed') {
    const edited = event.message;
    if (!edited || edited.bot_id) return;
    const channel = await resolveChannelName(event.channel);
    if (!channel) return;
    const editedText = buildMessageText(edited);
    const author = await resolveUserName(edited.user);
    log(`Edited message: "${editedText.substring(0, 50)}" -> #${channel}`);
    broadcast({ type: 'message', channel, author, text: `[edited] ${editedText}` });
    return;
  }

  if (event.subtype && event.subtype !== 'file_share') return;

  const channel = await resolveChannelName(event.channel);
  if (!channel) return;

  const messageText = buildMessageText(event);

  // Echo skipping
  const skipSender = sentMessages.get(event.ts);
  if (skipSender) {
    sentMessages.delete(event.ts);
    const author = event.bot_id ? 'agent' : await resolveUserName(event.user);
    log(`Agent message (sender=${skipSender.substring(0, 8)}): "${messageText.substring(0, 50)}" -> #${channel}`);
    broadcast({ type: 'message', channel, author, text: messageText, skipSender });
    return;
  }

  if (event.bot_id) return;

  const author = await resolveUserName(event.user);
  log(`Human message: "${messageText.substring(0, 50)}" -> #${channel}`);
  broadcast({ type: 'message', channel, author, text: messageText });
});

// Start daemon
startDaemon({
  sendMessage: async (channel, text, sender) => {
    const channelId = channelIdCache.get(channel) || `#${channel}`;
    const result = await webClient.chat.postMessage({ channel: channelId, text });
    if (sender && result.ts) {
      sentMessages.set(result.ts, sender);
      setTimeout(() => sentMessages.delete(result.ts!), 30000);
    }
    return { ok: true, id: result.ts };
  },
  onCleanup: () => {
    try { socketClient.disconnect(); } catch {}
  },
  startProvider: async () => {
    log('Connecting to Slack Socket Mode...');
    await socketClient.start();
    log('Socket Mode connected successfully');
  },
});
