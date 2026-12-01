import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  createAgentPool,
  createSpoolerAgent,
  describeJob,
  describePrinter,
  describeWin32,
  normaliseJobs,
  printsDirectly,
  SpoolerError,
  SpoolerTimeout,
  type AgentOptions,
  type SpoolerAgent,
} from './spooler-agent';

type Send = (message: Record<string, unknown>) => void;
/** Handles one request like the real agent: it may send progress, then its answer. */
type Handler = (
  request: Record<string, unknown>,
  send: Send,
) => Promise<Record<string, unknown> | null>;

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A fake PowerShell agent that works like the real one: one request at a
 * time, in order; it acknowledges each request when it starts it.
 */
function fakeSpawn(handler: Handler) {
  const started: Array<EventEmitter & { kill: () => void; stderr: PassThrough }> = [];
  const spawn = (() => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
      pid: number;
    };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.pid = 4242;
    let alive = true;
    proc.kill = () => {
      alive = false;
      proc.emit('exit', 1, null);
    };
    let buffer = '';
    let chain: Promise<void> = Promise.resolve();
    proc.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = buffer.slice(newline + 1);
        chain = chain.then(async () => {
          if (!alive) return;
          const send: Send = (message) => {
            if (alive) proc.stdout.write(`${JSON.stringify({ id: request.id, ...message })}\n`);
          };
          send({ begin: true });
          const reply = await handler(request, send);
          if (reply) send(reply);
        });
        newline = buffer.indexOf('\n');
      }
    });
    // A BOM and a stray line before the handshake are ignored.
    setTimeout(
      () => proc.stdout.write('﻿loading\n{"ready":true,"version":2,"pid":4242,"startupMs":900}\n'),
      1,
    );
    started.push(proc);
    return proc;
  }) as unknown as AgentOptions['spawn'];
  return { spawn, started };
}

const scriptDir = mkdtempSync(join(tmpdir(), 'agent-'));

function logged() {
  const events: Array<{ event: string } & Record<string, unknown>> = [];
  const log = (event: string, data: Record<string, unknown>) => events.push({ event, ...data });
  return { events, log, names: () => events.map((entry) => entry.event) };
}

/** A successful RAW print, step by step, like the real agent. */
const printOk =
  (jobId: number, writeMs = 0): Handler =>
  async (request, send) => {
    if (request.op !== 'print') return { ok: true, job: null };
    send({ progress: 'opened', ms: 1 });
    send({ progress: 'started', jobId, ms: 2 });
    if (writeMs) await tick(writeMs);
    send({ progress: 'written', jobId, bytes: 2, writeMs, ms: 3 + writeMs });
    return { ok: true, jobId, bytes: 2, writeMs, ms: 4 + writeMs };
  };

describe('createSpoolerAgent', () => {
  it('sends RAW bytes as base64, reports each step and returns the Windows job id', async () => {
    let seen: Record<string, unknown> | null = null;
    const { spawn } = fakeSpawn(async (request, send) => {
      seen = request;
      return printOk(42)(request, send);
    });
    const log = logged();
    const steps: string[] = [];
    const agent = createSpoolerAgent({ scriptDir, spawn, label: 'print:Pizza Line', log: log.log });
    await expect(
      agent.print('Pizza Line', 'Ticket', Buffer.from([0x1b, 0x40]), (progress) =>
        steps.push(progress.stage),
      ),
    ).resolves.toBe(42);
    expect(seen).toMatchObject({
      op: 'print',
      printer: 'Pizza Line',
      document: 'Ticket',
      data: 'G0A=',
    });
    expect(seen).not.toHaveProperty('bytes');
    expect(steps).toEqual(['opened', 'started', 'written']);
    // Stray output before the handshake is kept in the log too.
    expect(log.names()).toEqual([
      'spawn',
      'stdout',
      'ready',
      'request',
      'begin',
      'progress',
      'progress',
      'progress',
      'done',
    ]);
    expect(log.events.every((entry) => entry.agent === 'print:Pizza Line')).toBe(true);
    expect(log.events.find((entry) => entry.event === 'request')).toMatchObject({
      bytes: 2,
      printer: 'Pizza Line',
    });
    expect(log.events.find((entry) => entry.event === 'ready')).toMatchObject({
      agentPid: 4242,
      startupMs: 900,
    });
    expect(log.events.at(-1)).toMatchObject({ ok: true, jobId: 42 });
  });

  it('turns a Windows error into a SpoolerError with its code and words', async () => {
    const { spawn } = fakeSpawn(async () => ({ ok: false, stage: 'open', win32: 1801 }));
    const agent = createSpoolerAgent({ scriptDir, spawn });
    const error = await agent
      .print('Upstairs', 'Ticket', Buffer.from([1]))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SpoolerError);
    expect(error).toMatchObject({
      stage: 'open',
      win32: 1801,
      message: 'Windows has no printer with this name',
    });
  });

  it('reports a job that has left the queue as null, and normalises a single queued job', async () => {
    const { spawn } = fakeSpawn(async (request) =>
      request.op === 'job'
        ? { ok: true, job: null }
        : {
            ok: true,
            printer: {
              exists: true,
              name: 'Kitchen',
              jobs: { id: 3, statusMask: 32, status: 'Offline', document: 'T' },
            },
          },
    );
    const agent = createSpoolerAgent({ scriptDir, spawn });
    await expect(agent.job('Kitchen', 3)).resolves.toBeNull();
    await expect(agent.printer('Kitchen')).resolves.toMatchObject({
      jobs: [{ id: 3, statusMask: 32 }],
    });
  });

  it('fails the waiting request when the agent stops, and starts a new agent for the next one', async () => {
    let calls = 0;
    const { spawn, started } = fakeSpawn(async (request, send) => {
      calls += 1;
      if (calls === 1) return new Promise(() => undefined); // stuck until killed
      return printOk(7)(request, send);
    });
    const log = logged();
    const agent = createSpoolerAgent({ scriptDir, spawn, log: log.log });
    const first = agent.print('Cashier', 'Ticket', Buffer.from([1]));
    await tick(20);
    started[0]!.stderr.write('Add-Type : something went wrong\n');
    await tick(5);
    started[0]!.kill();
    await expect(first).rejects.toThrow(
      /print agent stopped \(exit code 1\): Add-Type : something went wrong/u,
    );
    await expect(agent.print('Cashier', 'Ticket', Buffer.from([1]))).resolves.toBe(7);
    expect(started).toHaveLength(2);
    // PowerShell errors are logged as they happen, not only when it exits.
    expect(log.events.find((entry) => entry.event === 'stderr')).toMatchObject({
      line: 'Add-Type : something went wrong',
    });
    expect(log.events.find((entry) => entry.event === 'exit')).toMatchObject({ code: 1 });
  });

  it('a print that Windows started but the printer is slow to take times out with the job id; the late answer is logged', async () => {
    const { spawn } = fakeSpawn(printOk(57, 120));
    const log = logged();
    const agent = createSpoolerAgent({ scriptDir, spawn, log: log.log, printTimeoutMs: 40 });
    const error = (await agent
      .print('Kitchen', 'Ticket', Buffer.from([1]))
      .catch((caught: unknown) => caught)) as SpoolerTimeout;
    expect(error).toBeInstanceOf(SpoolerTimeout);
    expect(error).toMatchObject({ lastStage: 'started', jobId: 57 });
    expect(error.message).toBe(
      'The Windows print agent started the print job but the printer has not taken all the data within 0 s',
    );
    await tick(150);
    expect(log.names()).toContain('timeout');
    expect(log.events.find((entry) => entry.event === 'late-answer')).toMatchObject({
      ok: true,
      jobId: 57,
      printer: 'Kitchen',
    });
  });

  it('times the print from when the agent starts it, not while an earlier request runs', async () => {
    // The agent is busy for 60 ms with a status question; the print itself is quick.
    const { spawn } = fakeSpawn(async (request, send) => {
      if (request.op === 'sleep') {
        await tick(60);
        return { ok: true };
      }
      return printOk(9)(request, send);
    });
    const agent = createSpoolerAgent({ scriptDir, spawn, printTimeoutMs: 40, beginTimeoutMs: 500 });
    const busy = agent.sleep(60);
    await expect(agent.print('Kitchen', 'Ticket', Buffer.from([1]))).resolves.toBe(9);
    await busy;
  });

  it('says the agent is still busy when it does not start a request in time', async () => {
    const { spawn } = fakeSpawn(async (request, send) => {
      if (request.op === 'sleep') {
        await tick(200);
        return { ok: true };
      }
      return printOk(9)(request, send);
    });
    const agent = createSpoolerAgent({ scriptDir, spawn, beginTimeoutMs: 50 });
    void agent.sleep(200).catch(() => undefined);
    const error = await agent
      .print('Kitchen', 'Ticket', Buffer.from([1]))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ lastStage: 'sent', jobId: null });
    expect((error as Error).message).toMatch(/still busy with an earlier ticket for this printer/u);
  });
});

describe('createAgentPool', () => {
  function fakeAgent(label: string, delays: Record<string, number>, calls: string[]): SpoolerAgent {
    let name = label;
    return {
      get label() {
        return name;
      },
      print: async (printer) => {
        calls.push(`${name}:${printer}`);
        await tick(delays[printer] ?? 1);
        return 1;
      },
      job: async () => null,
      printer: async () => ({ exists: true, jobs: [] }),
      sleep: async () => undefined,
      warm: vi.fn(async () => undefined),
      rename: (next) => {
        name = next;
      },
      stop: vi.fn(),
    };
  }

  it('gives each printer its own agent, so a slow printer cannot hold up the others', async () => {
    const calls: string[] = [];
    const created: SpoolerAgent[] = [];
    const pool = createAgentPool((label) => {
      const agent = fakeAgent(label, { Kitchen: 300 }, calls);
      created.push(agent);
      return agent;
    });
    const started = Date.now();
    const kitchen = pool.forPrinter('Kitchen').print('Kitchen', 'T', Buffer.alloc(1));
    const finished: Record<string, number> = {};
    await Promise.all(
      ['Pizza Line', 'Cashier'].map(async (printer) => {
        await pool.forPrinter(printer).print(printer, 'T', Buffer.alloc(1));
        finished[printer] = Date.now() - started;
      }),
    );
    expect(finished['Pizza Line']).toBeLessThan(100);
    expect(finished.Cashier).toBeLessThan(100);
    await kitchen;
    expect(
      new Set([
        pool.forPrinter('Kitchen'),
        pool.forPrinter('Pizza Line'),
        pool.forPrinter('Cashier'),
      ]).size,
    ).toBe(3);
    expect(pool.forPrinter(' kitchen ')).toBe(pool.forPrinter('Kitchen'));
    expect(pool.assigned().sort()).toEqual(['cashier', 'kitchen', 'pizza line']);
  });

  it('starts spare agents ahead of time and hands them to printers', () => {
    const created: SpoolerAgent[] = [];
    const pool = createAgentPool((label) => {
      const agent = fakeAgent(label, {}, []);
      created.push(agent);
      return agent;
    });
    pool.prewarm(3);
    expect(created).toHaveLength(3);
    expect(
      created.every((agent) => (agent.warm as ReturnType<typeof vi.fn>).mock.calls.length === 1),
    ).toBe(true);
    const cashier = pool.forPrinter('Cashier');
    expect(cashier).toBe(created[0]);
    expect(cashier.label).toBe('print:Cashier');
    pool.forPrinter('Pizza Line');
    pool.forPrinter('Kitchen');
    // The spares are used up: a new warm spare is started for the next printer.
    expect(created).toHaveLength(4);
    expect(created[3]!.label).toBe('print:spare-4');
    pool.stopAll();
    expect(
      created.every((agent) => (agent.stop as ReturnType<typeof vi.fn>).mock.calls.length === 1),
    ).toBe(true);
  });

  it('shares agents by name beyond the limit', () => {
    const pool = createAgentPool((label) => fakeAgent(label, {}, []), { maxAgents: 2 });
    const a = pool.forPrinter('A');
    const b = pool.forPrinter('B');
    const c = pool.forPrinter('C');
    expect([a, b]).toContain(c);
  });
});

describe('descriptions', () => {
  it('names the Windows errors a till runs into', () => {
    expect(describeWin32('startdoc', 1804)).toMatch(/does not accept raw data/u);
    expect(describeWin32('open', 1722)).toMatch(/spooler is not running/u);
    expect(describeWin32('write', 9999)).toBe('Windows error 9999 while printing');
  });

  it('says why a queued job is not printing', () => {
    expect(describeJob({ id: 1, statusMask: 0x20 | 0x40, status: '', document: '' })).toBe(
      'printer offline, out of paper',
    );
    expect(describeJob({ id: 1, statusMask: 0x10, status: 'Printing', document: '' })).toBeNull();
  });

  it('says what is wrong with a printer, from the spooler status and attributes', () => {
    expect(describePrinter({ exists: false, jobs: [] })).toBe('not installed on this computer');
    expect(
      describePrinter({ exists: true, attributes: 0x400, spoolerStatus: 0x80 | 0x10, jobs: [] }),
    ).toBe('set to "Use printer offline" in Windows, out of paper, offline');
    expect(describePrinter({ exists: true, spoolerStatus: 0x1, jobs: [] })).toBe('paused');
    expect(
      describePrinter({ exists: true, spoolerStatus: 0, attributes: 0x2, jobs: [] }),
    ).toBeNull();
    expect(describePrinter({ exists: true, spoolerStatus: -1, jobs: [] })).toBeNull();
    expect(printsDirectly({ exists: true, attributes: 0x2 | 0x40, jobs: [] })).toBe(true);
    expect(printsDirectly({ exists: true, attributes: 0x40, jobs: [] })).toBe(false);
  });

  it('drops the empty object PowerShell sends for an empty queue', () => {
    expect(normaliseJobs({})).toEqual([]);
    expect(normaliseJobs(null)).toEqual([]);
    expect(normaliseJobs([{}, { id: 4, statusMask: 0, status: '', document: '' }])).toEqual([
      { id: 4, statusMask: 0, status: '', document: '' },
    ]);
  });
});
