import { Bot } from 'grammy';
import { startDaemon, broadcast, sentMessages, log, getArg } from './daemon-base';

// Parse args
const botToken = getArg('bot-token');

if (!botToken) {
  log('Usage: telegram-daemon --bot-token <token> [--ignore-bot-messages]');
  process.exit(1);
}

const bot = new Bot(botToken);

// Cache chat titles
const chatTitleCache = new Map<number, string>();

function getChatName(chatId: number, title?: string): string {
  if (title) {
    chatTitleCache.set(chatId, title);
    return title;
  }
  return chatTitleCache.get(chatId) || String(chatId);
}

function getAuthorName(from: any): string {
  if (!from) return 'unknown';
  if (from.first_name && from.last_name) return `${from.first_name} ${from.last_name}`;
  if (from.first_name) return from.first_name;
  return from.username || String(from.id);
}

// Track sent message IDs for echo skipping
const sentMessageIds = new Set<number>();

// Message handler
bot.on('message', async (ctx) => {
  const msg = ctx.message;
  const chatId = msg.chat.id;
  const channel = getChatName(chatId, (msg.chat as any).title);
  const author = getAuthorName(msg.from);

  // Skip our own messages (echo)
  if (msg.from?.is_bot && sentMessageIds.has(msg.message_id)) {
    sentMessageIds.delete(msg.message_id);
    return;
  }

  // Skip bot messages if from ourselves
  if (msg.from?.id === bot.botInfo?.id) return;

  let text = msg.text ?? msg.caption ?? '';

  // Handle replies (quoted messages)
  if (msg.reply_to_message) {
    const replied = msg.reply_to_message;
    const repliedAuthor = getAuthorName(replied.from);
    const repliedText = (replied as any).text ?? (replied as any).caption ?? '';
    if (repliedText) {
      text = `> ${repliedAuthor}: ${repliedText.substring(0, 100)}\n${text}`;
    }
  }

  // Handle photos
  if (msg.photo && msg.photo.length > 0) {
    try {
      const largest = msg.photo[msg.photo.length - 1];
      const file = await ctx.api.getFile(largest.file_id);
      const url = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
      text = (text ? text + '\n' : '') + `Attachments: [image] ${url}`;
    } catch {}
  }

  // Handle documents
  if (msg.document) {
    try {
      const file = await ctx.api.getFile(msg.document.file_id);
      const url = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
      text = (text ? text + '\n' : '') + `Attachments: [${msg.document.mime_type || 'file'}] ${url}`;
    } catch {}
  }

  if (!text) return;

  // Check echo skipping via sentMessages (used by /send endpoint)
  // Telegram uses numeric message IDs, so we track by string
  const msgKey = `tg:${chatId}:${msg.message_id}`;
  const skipSender = sentMessages.get(msgKey);
  if (skipSender) {
    sentMessages.delete(msgKey);
    log(`Agent message (sender=${skipSender.substring(0, 8)}): "${text.substring(0, 50)}" -> ${channel}`);
    broadcast({ type: 'message', channel, author, text, skipSender });
    return;
  }

  log(`Message: "${text.substring(0, 50)}" -> ${channel}`);
  broadcast({ type: 'message', channel, author, text });
});

// Edited messages
bot.on('edited_message', async (ctx) => {
  const msg = ctx.editedMessage;
  if (!msg) return;
  const chatId = msg.chat.id;
  const channel = getChatName(chatId, (msg.chat as any).title);
  const author = getAuthorName(msg.from);
  const text = (msg as any).text ?? (msg as any).caption ?? '';
  if (!text) return;

  log(`Edited message: "${text.substring(0, 50)}" -> ${channel}`);
  broadcast({ type: 'message', channel, author, text: `[edited] ${text}` });
});

// Reactions
bot.on('message_reaction', (ctx) => {
  const reaction = ctx.messageReaction;
  if (!reaction) return;
  const chatId = reaction.chat.id;
  const channel = getChatName(chatId, (reaction.chat as any).title);
  const reactor = getAuthorName(reaction.user);

  const newReactions = reaction.new_reaction ?? [];
  for (const r of newReactions) {
    const emoji = (r as any).emoji ?? '?';
    log(`Reaction :${emoji}: by ${reactor} -> ${channel}`);
    broadcast({ type: 'reaction', channel, emoji, reactor, preview: '' });
  }
});

// Start daemon
startDaemon({
  sendMessage: async (channel, text, sender) => {
    const chatId = Number(channel);
    if (isNaN(chatId)) {
      throw new Error(`Invalid Telegram chat ID: ${channel}`);
    }
    const result = await bot.api.sendMessage(chatId, text, { parse_mode: 'Markdown' });

    // Track for echo skipping
    if (sender) {
      const msgKey = `tg:${chatId}:${result.message_id}`;
      sentMessages.set(msgKey, sender);
      setTimeout(() => sentMessages.delete(msgKey), 30000);
    }

    return { ok: true, id: String(result.message_id) };
  },
  onCleanup: () => {
    try { bot.stop(); } catch {}
  },
  startProvider: async () => {
    log('Connecting to Telegram via long polling...');
    // Don't await bot.start() — it runs forever. Use bot.init() + bot.start() non-blocking.
    await bot.init();
    log(`Telegram bot @${bot.botInfo?.username} connected successfully`);
    bot.start({
      allowed_updates: ['message', 'edited_message', 'message_reaction'],
      onStart: () => {},
    });
  },
});
