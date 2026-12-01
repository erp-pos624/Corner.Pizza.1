/**
 * The print agent log: every step of every Windows print agent (started,
 * request, printer opened, job started, data written, done, timeout, late
 * answer, PowerShell errors, exit), one JSON line each, in
 * `logs/print-agent.log` in the app's data folder. It is what to look at when
 * a ticket did not print: it shows which printer, which step and how long.
 * Kept to about 2 MB (one older file). Logging never gets in the way of
 * printing.
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_FILE_BYTES = 2_000_000;

export interface AgentLog {
  write(event: string, data: Record<string, unknown>): void;
  /** Resolves when everything written so far is on disk (tests). */
  flush(): Promise<void>;
}

export function createAgentLog(filePath: string | null): AgentLog {
  let writing: Promise<void> = Promise.resolve();
  let checkedAt = 0;

  const append = async (line: string): Promise<void> => {
    if (!filePath) return;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      if (Date.now() - checkedAt > 10_000) {
        checkedAt = Date.now();
        const size = await stat(filePath)
          .then((info) => info.size)
          .catch(() => 0);
        if (size > MAX_FILE_BYTES) await rename(filePath, `${filePath}.1`).catch(() => undefined);
      }
      await appendFile(filePath, `${line}\n`, 'utf8');
    } catch {
      // A full disk or locked file must never stop a ticket from printing.
    }
  };

  return {
    write(event, data) {
      const line = JSON.stringify({ at: new Date().toISOString(), event, ...data });
      writing = writing.then(() => append(line));
      if (
        event === 'timeout' ||
        event === 'exit' ||
        event === 'stderr' ||
        event === 'start-timeout'
      ) {
        console.warn(`[print-agent] ${line}`);
      }
    },
    flush() {
      return writing;
    },
  };
}
