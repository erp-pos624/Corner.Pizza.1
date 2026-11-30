/**
 * Network printers: streams ESC/POS bytes to port 9100 on the restaurant LAN.
 * Only private addresses are accepted, so a compromised page cannot use the
 * terminal to reach arbitrary hosts. Queues and logging live in manager.ts.
 */
import { Socket, isIP } from 'node:net';
import { PrintError, type NetworkDriver } from './manager.js';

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

export const networkDriver: NetworkDriver = {
  send(host, port, data, copies, signal) {
    if (!isLanTarget(host)) {
      return Promise.reject(
        new PrintError(
          'INVALID_JOB',
          'Network printers must be on the local network (e.g. 192.168.x.x)',
        ),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const socket = new Socket();
      let settled = false;
      const finish = (error?: PrintError): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        socket.destroy();
        if (error) reject(error);
        else resolve();
      };
      const onAbort = (): void =>
        finish(new PrintError('TIMEOUT', `Printer ${host}:${port} did not answer`));
      signal.addEventListener('abort', onAbort, { once: true });
      socket.setTimeout(6000);
      socket.once('timeout', () =>
        finish(new PrintError('TIMEOUT', `Printer ${host}:${port} did not answer`)),
      );
      socket.once('error', (error) =>
        finish(new PrintError('PRINT_FAILED', `Printer ${host}:${port}: ${error.message}`)),
      );
      // All copies go over one connection, back to back.
      socket.connect(port, host, () => {
        socket.end(Buffer.concat(Array.from({ length: copies }, () => data)), () => finish());
      });
    });
  },
};
