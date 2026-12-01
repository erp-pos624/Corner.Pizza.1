import { describe, expect, it, vi } from 'vitest';
import {
  SpoolerError,
  type SpoolerAgent,
  type SpoolerJob,
  type SpoolerPrinter,
} from './spooler-agent';
import { createWindowsPrinter } from './windows-printer';

function agent(overrides: Partial<SpoolerAgent> = {}): SpoolerAgent {
  return {
    print: vi.fn(async () => 7),
    job: vi.fn(async () => null),
    printer: vi.fn(async (): Promise<SpoolerPrinter> => ({ exists: false, jobs: [] })),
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
    const printer = createWindowsPrinter({ printAgent, statusAgent, pollMs: 1, watchMs: 500 });
    expect(await printer.send('Kitchen', 'Corner POS ticket', ticket, signal())).toBeNull();
    expect(printAgent.print).toHaveBeenCalledWith('Kitchen', 'Corner POS ticket', ticket);
    expect(statusAgent.job).toHaveBeenCalledWith('Kitchen', 7);
  });

  it('treats a job flagged printed as done', async () => {
    const statusAgent = agent({ job: vi.fn(async () => job(0x80)) });
    const printer = createWindowsPrinter({ printAgent: agent(), statusAgent, pollMs: 1 });
    expect(await printer.send('Kitchen', 'x', ticket, signal())).toBeNull();
  });

  it('says why Windows holds the ticket (offline, out of paper)', async () => {
    const statusAgent = agent({ job: vi.fn(async () => job(0x20 | 0x40)) });
    const printer = createWindowsPrinter({ printAgent: agent(), statusAgent, pollMs: 1 });
    const warning = await printer.send('Pizza Line', 'x', ticket, signal());
    expect(warning).toMatch(/^"Pizza Line": waiting in the Windows print queue \(.*offline.*\)/u);
    expect(warning).toMatch(/paper/u);
  });

  it('warns when the job is still queued at the end of the watch', async () => {
    const idle = vi.fn(async (): Promise<SpoolerPrinter> => ({
      exists: true,
      printerStatus: 3,
      jobs: [job(0x08)],
    }));
    const statusAgent = agent({ job: vi.fn(async () => job(0x08)), printer: idle });
    const printer = createWindowsPrinter({
      printAgent: agent(),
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
      printAgent: agent(),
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
      printAgent: agent({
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
      printAgent: agent({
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
        printerStatus: 7,
        jobs: [job(0x20)],
      })),
    });
    const printer = createWindowsPrinter({ printAgent: agent(), statusAgent });
    const check = await printer.check('Kitchen');
    expect(check.state).toBe('error');
    expect(check.summary).toMatch(/^Offline/u);
    expect(check.details[0]).toBe('Port: USB001 · Driver: XP-80C');
    expect(check.details.some((line) => line.startsWith('Job 7') && line.includes('stuck'))).toBe(
      true,
    );

    const ready = createWindowsPrinter({
      printAgent: agent(),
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

    const absent = createWindowsPrinter({ printAgent: agent(), statusAgent: agent() });
    expect(await absent.check('Bar')).toMatchObject({
      state: 'error',
      summary: 'Not installed on this computer',
    });
  });
});
