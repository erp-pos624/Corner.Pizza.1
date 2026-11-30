/**
 * Network printers: ESC/POS straight to port 9100 on the restaurant LAN.
 *
 * Before each ticket the printer is asked for its live state (DLE EOT: offline,
 * cover open, paper out) on the same connection, so a problem is reported
 * with the ticket instead of the ticket silently waiting. Only private
 * addresses are accepted, so a compromised page cannot use the terminal to
 * reach arbitrary hosts. Queues and logging live in manager.ts.
 */
import { Socket, isIP } from 'node:net';
import type { PrinterCheckResult } from '@posshope/shared';
import { parseRealtimeStatus, STATUS_REQUESTS, type RealtimeStatus } from './escpos.js';
import { PrintError } from './manager.js';

/** RFC 1918, link-local and loopback IPv4, or a bare LAN hostname. */
export function isLanTarget(host: string): boolean {
  const value = host.trim();
  if (isIP(value) === 4) {
    const [a = 0, b = 0] = value.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  // Hostnames without a dot (e.g. "KITCHEN-PRN") or *.local / *.lan resolve on the LAN.
  return /^[A-Za-z0-9-]{1,63}$/u.test(value) || /^[A-Za-z0-9.-]+\.(local|lan|home)$/u.test(value);
}

/** A problem the printer reports, in words, or null. */
export function describeRealtime(status: RealtimeStatus): string | null {
  const reasons: string[] = [];
  if (status.coverOpen) reasons.push('cover open');
  if (status.paperOut) reasons.push('out of paper');
  if (status.offline && reasons.length === 0) reasons.push('offline');
  if (status.error) reasons.push('printer error');
  return reasons.length > 0 ? reasons.join(', ') : null;
}

function connectionError(host: string, port: number, error: NodeJS.ErrnoException): PrintError {
  const where = `${host}:${port}`;
  switch (error.code) {
    case 'ECONNREFUSED':
      return new PrintError(
        'PRINT_FAILED',
        `Printer ${where} refused the connection (wrong port, or the printer is busy)`,
      );
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return new PrintError(
        'PRINT_FAILED',
        `Printer ${where} is not reachable on the network (check the cable and IP address)`,
      );
    case 'ENOTFOUND':
      return new PrintError('PRINT_FAILED', `No printer named ${host} on the network`);
    default:
      return new PrintError('PRINT_FAILED', `Printer ${where}: ${error.message}`);
  }
}

interface Connection {
  socket: Socket;
  /** Sends a one-byte status question; null when the printer does not answer. */
  ask: (request: Buffer) => Promise<number | null>;
  close: () => void;
}

async function open(host: string, port: number, signal: AbortSignal): Promise<Connection> {
  if (!isLanTarget(host)) {
    throw new PrintError(
      'INVALID_JOB',
      'Network printers must be on the local network (e.g. 192.168.x.x)',
    );
  }
  const socket = new Socket();
  const close = (): void => {
    socket.destroy();
  };
  signal.addEventListener('abort', close, { once: true });
  await new Promise<void>((resolve, reject) => {
    socket.setTimeout(6000);
    socket.once('timeout', () =>
      reject(new PrintError('TIMEOUT', `Printer ${host}:${port} did not answer`)),
    );
    socket.once('error', (error) => reject(connectionError(host, port, error)));
    socket.connect(port, host, () => resolve());
  });
  let waiting: ((byte: number | null) => void) | null = null;
  socket.on('data', (chunk: Buffer) => {
    const done = waiting;
    waiting = null;
    done?.(chunk[chunk.length - 1] ?? null);
  });
  const ask = (request: Buffer): Promise<number | null> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting = null;
        resolve(null); // many printers do not answer status questions
      }, 700);
      waiting = (byte) => {
        clearTimeout(timer);
        resolve(byte);
      };
      socket.write(request);
    });
  return { socket, ask, close };
}

async function realtime(connection: Connection): Promise<RealtimeStatus & { answered: boolean }> {
  const printer = await connection.ask(STATUS_REQUESTS.printer);
  // A printer that ignores the first question will not answer the others.
  const offlineCause = printer === null ? null : await connection.ask(STATUS_REQUESTS.offlineCause);
  const paper = printer === null ? null : await connection.ask(STATUS_REQUESTS.paper);
  return { ...parseRealtimeStatus({ printer, offlineCause, paper }), answered: printer !== null };
}

/** Sends the ticket; resolves with a warning when the printer reports a problem. */
export async function sendToNetworkPrinter(
  host: string,
  port: number,
  data: Buffer,
  signal: AbortSignal,
): Promise<string | null> {
  const connection = await open(host, port, signal);
  try {
    const status = await realtime(connection);
    await new Promise<void>((resolve, reject) => {
      connection.socket.once('error', (error) => reject(connectionError(host, port, error)));
      connection.socket.end(data, () => resolve());
    });
    const problem = describeRealtime(status);
    return problem
      ? `Printer ${host}:${port} reports: ${problem}. The ticket prints once it is fixed.`
      : null;
  } finally {
    connection.close();
  }
}

/** Connects and asks for the printer's live state, for "Check printers". */
export async function checkNetworkPrinter(host: string, port: number): Promise<PrinterCheckResult> {
  const target = `${host}:${port}`;
  const abort = new AbortController();
  try {
    const connection = await open(host, port, abort.signal);
    try {
      const status = await realtime(connection);
      if (!status.answered) {
        return {
          target,
          state: 'ready',
          summary: 'Connected',
          details: [
            'The printer accepted a connection on the network.',
            'It does not report paper or cover status.',
          ],
        };
      }
      const problem = describeRealtime(status);
      return {
        target,
        state: problem ? 'warning' : 'ready',
        summary: problem ? `Connected — ${problem}` : 'Ready',
        details: [
          'The printer accepted a connection on the network.',
          status.paperNearEnd ? 'Paper is running low.' : 'Paper: OK.',
        ],
      };
    } finally {
      connection.close();
    }
  } catch (error) {
    return {
      target,
      state: 'error',
      summary: 'Not reachable',
      details: [error instanceof Error ? error.message : String(error)],
    };
  }
}
