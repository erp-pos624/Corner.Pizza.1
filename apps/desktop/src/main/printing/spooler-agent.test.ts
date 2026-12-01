import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createSpoolerAgent,
  normaliseJobs,
  describeJob,
  describePrinter,
  describeWin32,
  SpoolerError,
  type AgentOptions,
} from './spooler-agent';

/** A fake PowerShell agent: answers each JSON request with `answer`. */
function fakeSpawn(answer: (request: Record<string, unknown>) => Record<string, unknown> | null) {
  const started: Array<{ kill: () => void }> = [];
  const spawn = (() => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
    };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => proc.emit('exit', 1);
    let buffer = '';
    proc.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = buffer.slice(newline + 1);
        const reply = answer(request);
        if (reply) proc.stdout.write(`${JSON.stringify({ id: request.id, ...reply })}\n`);
        newline = buffer.indexOf('\n');
      }
    });
    // A BOM and a stray line before the handshake are ignored.
    setTimeout(() => proc.stdout.write('﻿loading\n{"ready":true,"version":1}\n'), 1);
    started.push(proc);
    return proc;
  }) as unknown as AgentOptions['spawn'];
  return { spawn, started };
}

const scriptDir = mkdtempSync(join(tmpdir(), 'agent-'));

describe('createSpoolerAgent', () => {
  it('sends RAW bytes as base64 and returns the Windows job id', async () => {
    let seen: Record<string, unknown> | null = null;
    const { spawn } = fakeSpawn((request) => {
      seen = request;
      return { ok: true, jobId: 42 };
    });
    const agent = createSpoolerAgent({ scriptDir, spawn });
    await expect(agent.print('Pizza Line', 'Ticket', Buffer.from([0x1b, 0x40]))).resolves.toBe(42);
    expect(seen).toMatchObject({
      op: 'print',
      printer: 'Pizza Line',
      document: 'Ticket',
      data: 'G0A=',
    });
  });

  it('turns a Windows error into a SpoolerError with its code and words', async () => {
    const { spawn } = fakeSpawn(() => ({ ok: false, stage: 'open', win32: 1801 }));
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
    const { spawn } = fakeSpawn((request) =>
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
    const { spawn, started } = fakeSpawn(() => {
      calls += 1;
      return calls === 1 ? null : { ok: true, jobId: 7 };
    });
    const agent = createSpoolerAgent({ scriptDir, spawn });
    const first = agent.print('Cashier', 'Ticket', Buffer.from([1]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    started[0]!.kill();
    await expect(first).rejects.toThrow(/print agent stopped/u);
    await expect(agent.print('Cashier', 'Ticket', Buffer.from([1]))).resolves.toBe(7);
    expect(started).toHaveLength(2);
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

  it('says what is wrong with a printer', () => {
    expect(describePrinter({ exists: false, jobs: [] })).toBe('not installed on this computer');
    expect(
      describePrinter({
        exists: true,
        workOffline: true,
        printerStatus: 7,
        detectedErrorState: 4,
        jobs: [],
      }),
    ).toBe('set to "Use printer offline" in Windows, offline, out of paper');
    expect(
      describePrinter({ exists: true, printerStatus: 3, detectedErrorState: 2, jobs: [] }),
    ).toBeNull();
    // The spooler's own flags: paused, paper out; -1 means unknown.
    expect(describePrinter({ exists: true, printerStatus: 3, spoolerStatus: 0x11, jobs: [] })).toBe(
      'paused, out of paper',
    );
    expect(
      describePrinter({ exists: true, printerStatus: 3, spoolerStatus: -1, jobs: [] }),
    ).toBeNull();
  });

  it('drops the empty object PowerShell sends for an empty queue', () => {
    expect(normaliseJobs({})).toEqual([]);
    expect(normaliseJobs(null)).toEqual([]);
    expect(normaliseJobs([{}, { id: 4, statusMask: 0, status: '', document: '' }])).toEqual([
      { id: 4, statusMask: 0, status: '', document: '' },
    ]);
  });
});
