import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

interface Registration {
  channelName: string;
  terminal: vscode.Terminal;
}

interface PersistedEntry {
  terminalPid: number;
  terminalName: string;
  channelName: string;
}

export class SessionRegistry {
  private registrations: Registration[] = [];
  private sessionsDir: string;
  private persistPath: string;
  private watcher: fs.FSWatcher | undefined;
  private disposables: vscode.Disposable[] = [];
  private outputChannel: vscode.OutputChannel;

  constructor(sessionsDir: string, outputChannel: vscode.OutputChannel) {
    this.sessionsDir = sessionsDir;
    this.persistPath = path.join(sessionsDir, 'registrations.json');
    this.outputChannel = outputChannel;
  }

  async start(): Promise<void> {
    await fs.promises.mkdir(this.sessionsDir, { recursive: true });

    // Restore persisted registrations (match by PID)
    await this.restoreRegistrations();

    // Process any pending join files
    await this.processExistingFiles();

    // Watch for new registration files
    this.watcher = fs.watch(this.sessionsDir, (eventType, filename) => {
      if (filename && filename.startsWith('join-')) {
        this.processRegistrationFile(path.join(this.sessionsDir, filename));
      }
    });

    // Clean up when terminals close
    this.disposables.push(
      vscode.window.onDidCloseTerminal(terminal => this.unregisterTerminal(terminal)),
    );
  }

  private async restoreRegistrations(): Promise<void> {
    let entries: PersistedEntry[];
    try {
      const data = await fs.promises.readFile(this.persistPath, 'utf-8');
      entries = JSON.parse(data);
    } catch {
      return;
    }

    if (entries.length === 0) return;

    const terminals = vscode.window.terminals;
    if (terminals.length === 0) return;

    // Build PID and name maps
    const pidMap = new Map<number, vscode.Terminal>();
    const nameMap = new Map<string, vscode.Terminal>();
    const nameCounts = new Map<string, number>();

    for (const terminal of terminals) {
      const pid = await terminal.processId;
      if (pid) pidMap.set(pid, terminal);
      nameCounts.set(terminal.name, (nameCounts.get(terminal.name) ?? 0) + 1);
    }
    for (const terminal of terminals) {
      if (nameCounts.get(terminal.name) === 1) {
        nameMap.set(terminal.name, terminal);
      }
    }

    // Collect unique channel names from entries belonging to this window's PIDs
    // (or from entries whose PIDs are no longer alive — those are ours after reload)
    const myChannels = new Set<string>();
    for (const entry of entries) {
      const byPid = pidMap.get(entry.terminalPid);
      if (byPid) {
        // PID still matches — direct restore
        this.registrations.push({ channelName: entry.channelName, terminal: byPid });
        this.outputChannel.appendLine(
          `[Registry] Restored (PID): "${byPid.name}" -> #${entry.channelName}`,
        );
      } else {
        // PID gone (reload happened) — try name, then fallback to single-terminal auto-assign
        const byName = nameMap.get(entry.terminalName);
        if (byName) {
          this.registrations.push({ channelName: entry.channelName, terminal: byName });
          this.outputChannel.appendLine(
            `[Registry] Restored (name): "${byName.name}" -> #${entry.channelName}`,
          );
        } else {
          myChannels.add(entry.channelName);
        }
      }
    }

    // For unmatched entries: if this window has exactly 1 terminal, auto-assign it
    if (myChannels.size > 0 && terminals.length === 1) {
      const terminal = terminals[0];
      for (const channelName of myChannels) {
        const already = this.registrations.find(
          r => r.terminal === terminal && r.channelName === channelName,
        );
        if (!already) {
          this.registrations.push({ channelName, terminal });
          this.outputChannel.appendLine(
            `[Registry] Restored (auto, single terminal): "${terminal.name}" -> #${channelName}`,
          );
        }
      }
    } else if (myChannels.size > 0) {
      this.outputChannel.appendLine(
        `[Registry] Could not auto-restore channels [${[...myChannels].join(', ')}] — multiple terminals, please rejoin`,
      );
    }

    this.persist();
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
      if (!channelName) {
        return;
      }

      const terminal = vscode.window.activeTerminal;
      if (!terminal) {
        this.outputChannel.appendLine(`[Registry] No active terminal for channel "${channelName}"`);
        return;
      }

      await this.register(channelName, terminal);

      // Remove processed file
      await fs.promises.unlink(filePath).catch(() => {});
    } catch {
      // File might have been removed already
    }
  }

  async register(channelName: string, terminal: vscode.Terminal): Promise<void> {
    const existing = this.registrations.find(
      r => r.terminal === terminal && r.channelName === channelName,
    );
    if (!existing) {
      const pid = await terminal.processId;
      this.registrations.push({ channelName, terminal });
      this.outputChannel.appendLine(
        `[Registry] Terminal "${terminal.name}" (PID ${pid}) registered for #${channelName}`,
      );
      this.persist();
    }
  }

  private unregisterTerminal(terminal: vscode.Terminal): void {
    const before = this.registrations.length;
    this.registrations = this.registrations.filter(r => r.terminal !== terminal);
    if (this.registrations.length < before) {
      this.outputChannel.appendLine(`[Registry] Terminal "${terminal.name}" unregistered`);
      this.persist();
    }
  }

  unregisterActiveTerminal(): boolean {
    const terminal = vscode.window.activeTerminal;
    if (!terminal) {
      return false;
    }
    const before = this.registrations.length;
    this.registrations = this.registrations.filter(r => r.terminal !== terminal);
    if (this.registrations.length < before) {
      this.persist();
      return true;
    }
    return false;
  }

  private persist(): void {
    const promises = this.registrations.map(async r => {
      const pid = await r.terminal.processId;
      return {
        terminalPid: pid ?? 0,
        terminalName: r.terminal.name,
        channelName: r.channelName,
      };
    });

    Promise.all(promises).then(async entries => {
      const myEntries = entries.filter(e => e.terminalPid !== 0);
      const myPids = new Set(myEntries.map(e => e.terminalPid));

      // Merge: keep entries from other VS Code windows (different PIDs)
      let existing: PersistedEntry[] = [];
      try {
        existing = JSON.parse(await fs.promises.readFile(this.persistPath, 'utf-8'));
      } catch { /* no file yet */ }

      const otherEntries = existing.filter(e => !myPids.has(e.terminalPid));
      const merged = [...otherEntries, ...myEntries];

      await fs.promises.writeFile(this.persistPath, JSON.stringify(merged, null, 2)).catch(() => {});
    });
  }

  getTerminals(channelName: string): vscode.Terminal[] {
    return this.registrations
      .filter(r => r.channelName === channelName)
      .map(r => r.terminal);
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
