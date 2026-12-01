import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkNetworkPrinter, isLanTarget, sendToNetworkPrinter } from './network-driver';

const DLE = 0x10;
const EOT = 0x04;

/**
 * A pretend thermal printer on 127.0.0.1: answers DLE EOT n with the byte
 * `answers[n]` (or stays silent) and keeps every byte it receives.
 */
async function fakePrinter(answers: Partial<Record<1 | 2 | 4, number>> | null): Promise<{
  port: number;
  received: () => Buffer;
  server: Server;
}> {
  const chunks: Buffer[] = [];
  const server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (!answers) return;
      for (let i = 0; i + 2 < chunk.length; i += 1) {
        if (chunk[i] === DLE && chunk[i + 1] === EOT) {
          const answer = answers[chunk[i + 2] as 1 | 2 | 4];
          if (answer !== undefined) socket.write(Buffer.from([answer]));
        }
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return {
    port: (server.address() as AddressInfo).port,
    received: () => Buffer.concat(chunks),
    server,
  };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

const READY = { 1: 0x12, 2: 0x12, 4: 0x12 } as const;
const ticket = Buffer.from([
  0x1b, 0x40, 0x1d, 0x76, 0x30, 0x00, 1, 0, 1, 0, 0xff, 0x1d, 0x56, 0x42, 0x00,
]);
const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 50 && !check(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
};

describe('network printer', () => {
  it('asks for the live status, then sends the ticket bytes unchanged', async () => {
    const printer = await fakePrinter(READY);
    const warning = await sendToNetworkPrinter(
      '127.0.0.1',
      printer.port,
      ticket,
      new AbortController().signal,
    );
    expect(warning).toBeNull();
    await waitFor(() => printer.received().length >= 9 + ticket.length);
    const bytes = printer.received();
    expect([...bytes.subarray(0, 9)]).toEqual([DLE, EOT, 1, DLE, EOT, 2, DLE, EOT, 4]);
    expect(bytes.subarray(9).equals(ticket)).toBe(true);
  });

  it('warns when the printer reports its cover open or no paper', async () => {
    const printer = await fakePrinter({ 1: 0x1a, 2: 0x16, 4: 0x72 });
    const warning = await sendToNetworkPrinter(
      '127.0.0.1',
      printer.port,
      ticket,
      new AbortController().signal,
    );
    expect(warning).toContain('cover open');
    expect(warning).toContain('out of paper');
  });

  it('still prints on a printer that never answers status questions', async () => {
    const printer = await fakePrinter(null);
    const warning = await sendToNetworkPrinter(
      '127.0.0.1',
      printer.port,
      ticket,
      new AbortController().signal,
    );
    expect(warning).toBeNull();
    await waitFor(() => printer.received().length >= 3 + ticket.length);
    expect(printer.received().subarray(3).equals(ticket)).toBe(true);
  });

  it('explains a refused connection', async () => {
    const printer = await fakePrinter(READY);
    const { port } = printer;
    await new Promise((resolve) => printer.server.close(resolve));
    servers.length = 0;
    await expect(
      sendToNetworkPrinter('127.0.0.1', port, ticket, new AbortController().signal),
    ).rejects.toMatchObject({
      code: 'PRINT_FAILED',
      message: expect.stringContaining('refused the connection'),
    });
  });

  it('refuses addresses outside the local network', async () => {
    expect(isLanTarget('192.168.1.50')).toBe(true);
    expect(isLanTarget('KITCHEN-PRN')).toBe(true);
    expect(isLanTarget('8.8.8.8')).toBe(false);
    expect(isLanTarget('printer.example.com')).toBe(false);
    await expect(
      sendToNetworkPrinter('8.8.8.8', 9100, ticket, new AbortController().signal),
    ).rejects.toMatchObject({
      code: 'INVALID_JOB',
    });
  });

  it('checks a printer without printing anything', async () => {
    const ready = await fakePrinter(READY);
    expect(await checkNetworkPrinter('127.0.0.1', ready.port)).toMatchObject({
      state: 'ready',
      summary: 'Ready',
    });

    const lowPaper = await fakePrinter({ 1: 0x12, 2: 0x12, 4: 0x1e });
    const low = await checkNetworkPrinter('127.0.0.1', lowPaper.port);
    expect(low.state).toBe('ready');
    expect(low.details).toContain('Paper is running low.');

    const coverOpen = await fakePrinter({ 1: 0x1a, 2: 0x16, 4: 0x12 });
    expect(await checkNetworkPrinter('127.0.0.1', coverOpen.port)).toMatchObject({
      state: 'warning',
      summary: 'Connected — cover open',
    });

    const gone = coverOpen.port;
    await new Promise((resolve) => coverOpen.server.close(resolve));
    servers.splice(servers.indexOf(coverOpen.server), 1);
    expect(await checkNetworkPrinter('127.0.0.1', gone)).toMatchObject({
      state: 'error',
      summary: 'Not reachable',
    });
  });
});
