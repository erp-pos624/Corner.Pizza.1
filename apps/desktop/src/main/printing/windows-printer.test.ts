import { describe, expect, it, vi } from 'vitest';
import {
  SpoolerError,
  SpoolerTimeout,
  type SpoolerAgent,
  type SpoolerJob,
  type SpoolerPrinter,
} from './spooler-agent';
import { createWindowsPrinter } from './windows-printer';

function agent(overrides: Partial<SpoolerAgent> = {}): SpoolerAgent {
  return {
    label: 'test',
    print: vi.fn(async () => 7),
    job: vi.fn(async () => null),
    printer: vi.fn(async (): Promise<SpoolerPrinter> => ({ exists: false, jobs: [] })),
    sleep: vi.fn(async () => undefined),
    warm: vi.fn(async () => undefined),
    rename: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  };
}

const ticket = Buffer.from([0x1b, 0x40]);
const signal = () => new AbortController().signal;
const job = (statusMask: number): SpoolerJob => ({
  id: 7,
  statusMask,
  status: '',
  document: 'Corner POS ticket',
});

describe('Windows printer (raw through the spooler)', () => {
  it('reports success once the job has left the queue', async () => {
    const printAgent = agent();
    const statusAgent = agent({
      job: vi.fn().mockResolvedValueOnce(job(0x08)).mockResolvedValueOnce(null),
    });
    const printer = createWindowsPrinter({
      agentFor: () => printAgent,
      statusAgent,
      pollMs: 1,
      watchMs: 500,
    });
    expect(await printer.send('Kitchen', 'Corner POS ticket', ticket, signal())).toBeNull();
    expect(printAgent.print).toHaveBeenCalledWith('Kitchen', 'Corner POS ticket', ticket);
    expect(statusAgent.job).toHaveBeenCalledWith('Kitchen', 7);
  });

  it('treats a job flagged printed as done', async () => {
    const statusAgent = agent({ job: vi.fn(async () => job(0x80)) });
    const printer = createWindowsPrinter({ agentFor: () => agent(), statusAgent, pollMs: 1 });
    expect(await printer.send('Kitchen', 'x', ticket, signal())).toBeNull();
  });

  it('says why Windows holds the ticket (offline, out of paper)', async () => {
    const statusAgent = agent({ job: vi.fn(async () => job(0x20 | 0x40)) });
    const printer = createWindowsPrinter({ agentFor: () => agent(), statusAgent, pollMs: 1 });
    const warning = await printer.send('Pizza Line', 'x', ticket, signal());
    expect(warning).toMatch(/^"Pizza Line": waiting in the Windows print queue \(.*offline.*\)/u);
    expect(warning).toMatch(/paper/u);
  });

  it('warns when the job is still queued at the end of the watch', async () => {
    const idle = vi.fn(async (): Promise<SpoolerPrinter> => ({
      exists: true,

      jobs: [job(0x08)],
    }));
    const statusAgent = agent({ job: vi.fn(async () => job(0x08)), printer: idle });
    const printer = createWindowsPrinter({
      agentFor: () => agent(),
      statusAgent,
      pollMs: 5,
      watchMs: 30,
    });
    expect(await printer.send('Kitchen', 'x', ticket, signal())).toContain(
      'still waiting in the Windows print queue',
    );
    // A paused printer is named as the reason.
    const paused = agent({
      job: vi.fn(async () => job(0x08)),
      printer: vi.fn(async (): Promise<SpoolerPrinter> => ({
        exists: true,
        spoolerStatus: 0x1,
        jobs: [job(0x08)],
      })),
    });
    const held = createWindowsPrinter({
      agentFor: () => agent(),
      statusAgent: paused,
      pollMs: 5,
      watchMs: 30,
    });
    expect(await held.send('Kitchen', 'x', ticket, signal())).toBe(
      '"Kitchen": waiting in the Windows print queue (paused). It prints once this is fixed.',
    );
    // Check printers does not call a printer with tickets waiting "Ready".
    expect(await printer.check('Kitchen')).toMatchObject({
      state: 'warning',
      summary: '1 ticket(s) waiting in the Windows queue',
    });
  });

  it('maps a missing printer to NOT_INSTALLED and other spooler errors to their reason', async () => {
    const missing = createWindowsPrinter({
      agentFor: () =>
        agent({
          print: vi.fn(async () => {
            throw new SpoolerError('open', 1801, 'error:open:1801');
          }),
        }),
      statusAgent: agent(),
    });
    await expect(missing.send('Bar', 'x', ticket, signal())).rejects.toMatchObject({
      code: 'NOT_INSTALLED',
      message: 'Printer "Bar" is not installed on this computer',
    });

    const rawRefused = createWindowsPrinter({
      agentFor: () =>
        agent({
          print: vi.fn(async () => {
            throw new SpoolerError('start', 1804, 'error:start:1804');
          }),
        }),
      statusAgent: agent(),
    });
    await expect(rawRefused.send('Cashier', 'x', ticket, signal())).rejects.toMatchObject({
      code: 'PRINT_FAILED',
      message: expect.stringContaining('Generic / Text Only'),
    });
  });

  it('describes the printer, its port and stuck jobs when checked', async () => {
    const statusAgent = agent({
      printer: vi.fn(async (): Promise<SpoolerPrinter> => ({
        exists: true,
        name: 'Kitchen',
        portName: 'USB001',
        driverName: 'XP-80C',
        spoolerStatus: 0x80, // offline
        jobs: [job(0x20)],
      })),
    });
    const printer = createWindowsPrinter({ agentFor: () => agent(), statusAgent });
    const check = await printer.check('Kitchen');
    expect(check.state).toBe('error');
    expect(check.summary).toMatch(/^Offline/u);
    expect(check.details[0]).toBe('Port: USB001 · Driver: XP-80C');
    expect(check.details.some((line) => line.startsWith('Job 7') && line.includes('stuck'))).toBe(
      true,
    );

    const ready = createWindowsPrinter({
      agentFor: () => agent(),
      statusAgent: agent({
        printer: vi.fn(async () => ({
          exists: true,
          portName: 'USB002',
          driverName: 'Generic / Text Only',
          jobs: [],
        })),
      }),
    });
    expect(await ready.check('Cashier')).toMatchObject({ state: 'ready', summary: 'Ready' });

    const absent = createWindowsPrinter({ agentFor: () => agent(), statusAgent: agent() });
    expect(await absent.check('Bar')).toMatchObject({
      state: 'error',
      summary: 'Not installed on this computer',
    });
  });

  it('a printer that is slow to take the data: the ticket is in the Windows queue, so the till gets a warning', async () => {
    const slow = createWindowsPrinter({
      agentFor: () =>
        agent({
          print: vi.fn(async () => {
            throw new SpoolerTimeout(
              'started',
              57,
              25_300,
              'The Windows print agent started the print job but the printer has not taken all the data within 25 s',
            );
          }),
        }),
      statusAgent: agent(),
    });
    expect(await slow.send('Kitchen', 'x', ticket, signal())).toBe(
      '"Kitchen": the printer is taking the ticket slowly (Windows job 57, 25 s so far). It prints when the printer takes it; check that it is switched on and connected.',
    );
  });

  it('a print stuck before Windows created the job fails, saying where it stopped', async () => {
    const stuck = createWindowsPrinter({
      agentFor: () =>
        agent({
          print: vi.fn(async () => {
            throw new SpoolerTimeout(
              'begun',
              null,
              25_000,
              'The Windows print agent did not open the printer within 25 s',
            );
          }),
        }),
      statusAgent: agent(),
    });
    await expect(stuck.send('Kitchen', 'x', ticket, signal())).rejects.toMatchObject({
      code: 'PRINT_FAILED',
      message:
        '"Kitchen": The Windows print agent did not open the printer within 25 s. It may still print once the printer responds; check the printer before printing it again.',
    });
  });

  it('each printer uses its own agent', async () => {
    const agents = new Map<string, SpoolerAgent>();
    const agentFor = vi.fn((name: string) => {
      if (!agents.has(name)) agents.set(name, agent());
      return agents.get(name)!;
    });
    const printer = createWindowsPrinter({ agentFor, statusAgent: agent(), pollMs: 1, watchMs: 5 });
    await printer.send('Kitchen', 'x', ticket, signal());
    await printer.send('Cashier', 'x', ticket, signal());
    expect(agentFor.mock.calls.map(([name]) => name)).toEqual(['Kitchen', 'Cashier']);
    expect(agents.get('Kitchen')!.print).toHaveBeenCalledTimes(1);
    expect(agents.get('Cashier')!.print).toHaveBeenCalledTimes(1);
  });

  it('Check printers points out a printer Windows prints to directly (no spooling)', async () => {
    const printer = createWindowsPrinter({
      agentFor: () => agent(),
      statusAgent: agent({
        printer: vi.fn(async (): Promise<SpoolerPrinter> => ({
          exists: true,
          portName: 'USB001',
          driverName: 'POS-80',
          spoolerStatus: 0,
          attributes: 0x2,
          jobs: [],
        })),
      }),
    });
    const check = await printer.check('Kitchen');
    expect(check.state).toBe('ready');
    expect(check.details.some((line) => line.includes('Print directly to the printer'))).toBe(true);
  });
});
