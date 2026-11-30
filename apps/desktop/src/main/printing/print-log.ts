/**
 * A record of every print job on this computer (stations and the print dialog): which printer, how
 * long it waited behind other jobs, how long it took and how it ended. The
 * last jobs are kept in memory for the dashboard's printer page, and every
 * job is appended to `print-log.jsonl` in the app's data folder so a missed
 * ticket can be traced afterwards. Logging never gets in the way of printing.
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { PrintLogEntry } from '@posshope/shared';

const KEEP_IN_MEMORY = 100;
const MAX_FILE_BYTES = 1_000_000;

export interface PrintLog {
  record(entry: Omit<PrintLogEntry, 'at'>): void;
  recent(): PrintLogEntry[];
}

export function createPrintLog(filePath: string | null): PrintLog {
  const entries: PrintLogEntry[] = [];
  let writing: Promise<void> = Promise.resolve();

  const write = async (line: string): Promise<void> => {
    if (!filePath) return;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      const size = await stat(filePath)
        .then((info) => info.size)
        .catch(() => 0);
      if (size > MAX_FILE_BYTES) await rename(filePath, `${filePath}.1`).catch(() => undefined);
      await appendFile(filePath, `${line}\n`, 'utf8');
    } catch {
      // A full disk or locked file must never stop a ticket from printing.
    }
  };

  return {
    record(entry) {
      const full: PrintLogEntry = { at: new Date().toISOString(), ...entry };
      entries.unshift(full);
      if (entries.length > KEEP_IN_MEMORY) entries.length = KEEP_IN_MEMORY;
      const line = JSON.stringify(full);
      writing = writing.then(() => write(line));
      if (!full.ok) console.warn(`[print] ${full.target}: ${full.error}`);
      else if (full.warning) console.warn(`[print] ${full.target}: ${full.warning}`);
    },
    recent() {
      return entries.map((entry) => ({ ...entry }));
    },
  };
}
