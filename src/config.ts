import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';

export type Provider = 'slack' | 'telegram';

export interface AgentHandoffConfig {
  provider: Provider;
  // Slack
  slackAppToken: string;
  slackBotToken: string;
  // Telegram
  telegramBotToken: string;
  // Generic
  routingMode: 'broadcast' | 'targeted';
  messageFormat: string;
  ignoreBotMessages: boolean;
  sessionsDir: string;
}

export function getConfig(): AgentHandoffConfig {
  const config = vscode.workspace.getConfiguration('agentHandoff');
  const defaultDir = path.join(os.homedir(), '.config', 'agent-handoff', 'sessions');
  const provider = config.get('provider', 'slack') as Provider;

  return {
    provider,
    // Slack: nested keys with fallback to old flat keys
    slackAppToken: config.get('slack.appToken', '') || config.get('appToken', ''),
    slackBotToken: config.get('slack.botToken', '') || config.get('botToken', ''),
    // Telegram
    telegramBotToken: config.get('telegram.botToken', ''),
    // Generic
    routingMode: config.get('routingMode', 'broadcast') as 'broadcast' | 'targeted',
    messageFormat: config.get('messageFormat', '[#${channel} from ${author}] ${message}'),
    ignoreBotMessages: config.get('ignoreBotMessages', true),
    sessionsDir: config.get('sessionsDir', '') || defaultDir,
  };
}
