import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';

export interface AgentHandoffConfig {
  appToken: string;
  botToken: string;
  routingMode: 'broadcast' | 'targeted';
  messageFormat: string;
  ignoreBotMessages: boolean;
  sessionsDir: string;
}

export function getConfig(): AgentHandoffConfig {
  const config = vscode.workspace.getConfiguration('agentHandoff');
  const defaultDir = path.join(os.homedir(), '.config', 'agent-handoff', 'sessions');
  return {
    appToken: config.get('appToken', ''),
    botToken: config.get('botToken', ''),
    routingMode: config.get('routingMode', 'broadcast') as 'broadcast' | 'targeted',
    messageFormat: config.get('messageFormat', '[Slack:#${channel} from ${author}] ${message}'),
    ignoreBotMessages: config.get('ignoreBotMessages', true),
    sessionsDir: config.get('sessionsDir', '') || defaultDir,
  };
}
