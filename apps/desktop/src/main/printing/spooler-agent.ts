/**
 * The Windows print agent: a small, long-running PowerShell process that
 * hands ESC/POS bytes to the Windows spooler as RAW data and reports printer
 * and queue state.
 *
 * RAW means the spooler passes the bytes to the printer port untouched: the
 * printer driver does not render, scale or page anything. It is the standard
 * way POS software prints to USB thermal printers on Windows (winspool:
 * OpenPrinter -> StartDocPrinter("RAW") -> WritePrinter). The agent needs no
 * native module and starts with the app; requests are JSON lines on stdin,
 * answers JSON lines on stdout. No Electron imports: it is tested on a real
 * Windows machine in CI (spooler-agent.windows.test.ts).
 */
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const AGENT_VERSION = 1;

export const AGENT_SCRIPT = String.raw`# Corner POS print agent v${AGENT_VERSION}: RAW printing and printer status for the Windows spooler.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CornerRawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr printer);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern int StartDocPrinter(IntPtr printer, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFO info);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr printer, byte[] bytes, int count, out int written);
  [DllImport("winspool.drv", EntryPoint = "GetPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool GetPrinter(IntPtr printer, int level, IntPtr buffer, int size, out int needed);

  /** The spooler's own status flags (PRINTER_INFO_6.dwStatus), or -1. */
  public static long Status(string name) {
    IntPtr printer;
    if (!OpenPrinter(name, out printer, IntPtr.Zero)) return -1;
    IntPtr buffer = Marshal.AllocHGlobal(16);
    try {
      int needed;
      if (!GetPrinter(printer, 6, buffer, 16, out needed)) return -1;
      return (long)(uint)Marshal.ReadInt32(buffer);
    } finally {
      Marshal.FreeHGlobal(buffer);
      ClosePrinter(printer);
    }
  }

  public static string Print(string name, string document, byte[] data) {
    IntPtr printer;
    if (!OpenPrinter(name, out printer, IntPtr.Zero)) return "error:open:" + Marshal.GetLastWin32Error();
    try {
      DOCINFO info = new DOCINFO();
      info.pDocName = document;
      info.pDataType = "RAW";
      int job = StartDocPrinter(printer, 1, info);
      if (job <= 0) return "error:startdoc:" + Marshal.GetLastWin32Error();
      int written = 0;
      int error = 0;
      bool ok = false;
      if (StartPagePrinter(printer)) {
        ok = WritePrinter(printer, data, data.Length, out written);
        if (!ok) error = Marshal.GetLastWin32Error();
        EndPagePrinter(printer);
      } else {
        error = Marshal.GetLastWin32Error();
      }
      EndDocPrinter(printer);
      if (!ok) return "error:write:" + error;
      if (written != data.Length) return "error:partial:0";
      return "ok:" + job;
    } finally {
      ClosePrinter(printer);
    }
  }
}
'@

function Reply($value) {
  [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

function Get-Jobs([string]$name) {
  $prefix = $name + ', '
  return @(Get-CimInstance -ClassName Win32_PrintJob | Where-Object { $_.Name.StartsWith($prefix) } | ForEach-Object {
    @{ id = [int]$_.JobId; statusMask = [int]$_.StatusMask; status = [string]$_.JobStatus; document = [string]$_.Document }
  })
}

function Get-PrinterState([string]$name) {
  $printer = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $name } | Select-Object -First 1
  if (-not $printer) { return @{ exists = $false; jobs = @() } }
  return @{
    exists = $true
    name = [string]$printer.Name
    portName = [string]$printer.PortName
    driverName = [string]$printer.DriverName
    printerStatus = [int]$printer.PrinterStatus
    workOffline = [bool]$printer.WorkOffline
    detectedErrorState = [int]$printer.DetectedErrorState
    status = [string]$printer.Status
    spoolerStatus = [long][CornerRawPrint]::Status($name)
    jobs = @(Get-Jobs $name)
  }
}

Reply @{ ready = $true; version = ${AGENT_VERSION} }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = $null
  try {
    $request = $line | ConvertFrom-Json
    $id = $request.id
    switch ($request.op) {
      'print' {
        $result = [CornerRawPrint]::Print([string]$request.printer, [string]$request.document, [Convert]::FromBase64String([string]$request.data))
        if ($result.StartsWith('ok:')) {
          Reply @{ id = $id; ok = $true; jobId = [int]$result.Substring(3) }
        } else {
          $parts = $result.Split(':')
          Reply @{ id = $id; ok = $false; stage = $parts[1]; win32 = [int]$parts[2] }
        }
      }
      'job' {
        $target = [string]$request.printer + ', ' + [string]$request.jobId
        $job = Get-CimInstance -ClassName Win32_PrintJob | Where-Object { $_.Name -eq $target } | Select-Object -First 1
        if ($job) {
          Reply @{ id = $id; ok = $true; job = @{ id = [int]$job.JobId; statusMask = [int]$job.StatusMask; status = [string]$job.JobStatus; document = [string]$job.Document } }
        } else {
          Reply @{ id = $id; ok = $true; job = $null }
        }
      }
      'printer' { Reply @{ id = $id; ok = $true; printer = (Get-PrinterState ([string]$request.printer)) } }
      default { Reply @{ id = $id; ok = $false; stage = 'request'; message = 'Unknown request' } }
    }
  } catch {
    Reply @{ id = $id; ok = $false; stage = 'agent'; message = $_.Exception.Message }
  }
}
`;

/** A job in the Windows print queue (Win32_PrintJob). */
export interface SpoolerJob {
  id: number;
  /** JOB_STATUS_* flags; see describeJob. */
  statusMask: number;
  status: string;
  document: string;
}

/** A printer as Windows reports it (Win32_Printer), with its queued jobs. */
export interface SpoolerPrinter {
  exists: boolean;
  name?: string;
  portName?: string;
  driverName?: string;
  /** 3 idle, 4 printing, 5 warming up, 6 stopped, 7 offline. */
  printerStatus?: number;
  workOffline?: boolean;
  /** 4 no paper, 7 door open, 8 jammed, 9 offline, 10 service requested... */
  detectedErrorState?: number;
  status?: string;
  /** The spooler's own status flags (PRINTER_INFO_6), -1 when unknown. */
  spoolerStatus?: number;
  jobs: SpoolerJob[];
}

/** PRINTER_STATUS_* flags the till explains. */
const SPOOLER_STATUS: Array<[number, string]> = [
  [0x1, 'paused'],
  [0x2, 'error'],
  [0x8, 'paper jam'],
  [0x10, 'out of paper'],
  [0x80, 'offline'],
  [0x1000, 'not available'],
  [0x100000, 'needs attention'],
  [0x400000, 'cover open'],
  [0x200000, 'out of memory'],
];

/** A failed agent request: where it failed and the Windows error code. */
export class SpoolerError extends Error {
  constructor(
    readonly stage: string,
    readonly win32: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'SpoolerError';
  }
}

export interface SpoolerAgent {
  /** Sends RAW bytes; resolves with the Windows job id. */
  print(printer: string, document: string, data: Buffer): Promise<number>;
  /** The job while it is still in the queue, or null once it has left it. */
  job(printer: string, jobId: number): Promise<SpoolerJob | null>;
  printer(printer: string): Promise<SpoolerPrinter>;
  stop(): void;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AgentOptions {
  /** Folder for the agent script (the app's data folder). */
  scriptDir: string;
  powershell?: string;
  timeoutMs?: number;
  spawn?: typeof nodeSpawn;
}

export function defaultPowerShell(): string {
  return join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/**
 * PowerShell turns a list of one into the item itself and an empty list into
 * `{}` (or null); keep only real jobs.
 */
export function normaliseJobs(jobs: unknown): SpoolerJob[] {
  const list: unknown[] = Array.isArray(jobs) ? jobs : jobs ? [jobs] : [];
  return list.filter(
    (job): job is SpoolerJob =>
      typeof job === 'object' && job !== null && typeof (job as SpoolerJob).id === 'number',
  );
}

export function createSpoolerAgent(options: AgentOptions): SpoolerAgent {
  const spawn = options.spawn ?? nodeSpawn;
  const timeoutMs = options.timeoutMs ?? 30_000;
  let child: ChildProcessWithoutNullStreams | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  let stderr = '';

  const failAll = (error: Error): void => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      pending.delete(id);
    }
  };

  const start = (): Promise<void> => {
    if (ready) return ready;
    ready = (async () => {
      if (process.platform !== 'win32' && !options.spawn) {
        throw new SpoolerError('start', null, 'Windows printers can only be used on Windows');
      }
      await mkdir(options.scriptDir, { recursive: true });
      const script = join(options.scriptDir, `corner-print-agent-v${AGENT_VERSION}.ps1`);
      await writeFile(script, AGENT_SCRIPT, 'utf8');
      stderr = '';
      const proc = spawn(
        options.powershell ?? defaultPowerShell(),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        { windowsHide: true, stdio: 'pipe' },
      ) as ChildProcessWithoutNullStreams;
      child = proc;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new SpoolerError('start', null, 'The Windows print agent did not start in time'),
            ),
          45_000,
        );
        const lines = createInterface({ input: proc.stdout });
        lines.on('line', (raw) => {
          const line = raw.replace(/^\uFEFF/u, '').trim();
          if (!line.startsWith('{')) return;
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          if (message.ready) {
            clearTimeout(timer);
            resolve();
            return;
          }
          const id = Number(message.id);
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          clearTimeout(entry.timer);
          entry.resolve(message);
        });
        proc.stderr.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString('utf8')).slice(-2000);
        });
        proc.once('error', (error) => {
          clearTimeout(timer);
          reject(
            new SpoolerError(
              'start',
              null,
              `The Windows print agent could not start: ${error.message}`,
            ),
          );
        });
        proc.once('exit', (code) => {
          clearTimeout(timer);
          const detail = stderr.trim().split('\n').slice(-3).join(' ').trim();
          const error = new SpoolerError(
            'agent',
            null,
            `The Windows print agent stopped (exit code ${code ?? 'unknown'})${detail ? `: ${detail}` : ''}`,
          );
          reject(error);
          failAll(error);
          child = null;
          ready = null; // the next request starts a new agent
        });
      });
    })();
    ready.catch(() => {
      ready = null;
    });
    return ready;
  };

  const request = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    await start();
    const proc = child;
    if (!proc) throw new SpoolerError('agent', null, 'The Windows print agent is not running');
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new SpoolerError('agent', null, 'The Windows print agent did not answer in time'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  };

  const failed = (answer: Record<string, unknown>): SpoolerError => {
    const win32 = typeof answer.win32 === 'number' ? answer.win32 : null;
    const stage = String(answer.stage ?? 'agent');
    return new SpoolerError(stage, win32, String(answer.message ?? describeWin32(stage, win32)));
  };

  return {
    async print(printer, document, data) {
      const answer = await request({
        op: 'print',
        printer,
        document,
        data: data.toString('base64'),
      });
      if (!answer.ok) throw failed(answer);
      return Number(answer.jobId);
    },
    async job(printer, jobId) {
      const answer = await request({ op: 'job', printer, jobId });
      if (!answer.ok) throw failed(answer);
      return (answer.job as SpoolerJob | null) ?? null;
    },
    async printer(printer) {
      const answer = await request({ op: 'printer', printer });
      if (!answer.ok) throw failed(answer);
      const state = answer.printer as SpoolerPrinter;
      return {
        ...state,
        jobs: normaliseJobs(state.jobs),
      };
    },
    stop() {
      child?.kill();
      child = null;
      ready = null;
    },
  };
}

/** A Windows error from the spooler, in words. */
export function describeWin32(stage: string, win32: number | null): string {
  switch (win32) {
    case 1801:
      return 'Windows has no printer with this name';
    case 1804:
      return 'The printer driver does not accept raw data. Use the printer maker\'s driver or Windows\' "Generic / Text Only" driver';
    case 5:
      return 'Windows refused access to the printer';
    case 1722:
    case 1797:
      return 'The Windows print spooler is not running';
    case 1168:
      return 'The printer port was not found (is the printer connected?)';
    case 31:
    case 1167:
      return 'The printer is not connected or not switched on';
    case 1460:
      return 'The printer did not respond in time';
    default:
      if (stage === 'partial') return 'Windows accepted only part of the ticket';
      return win32
        ? `Windows error ${win32} while ${stage === 'open' ? 'opening the printer' : 'printing'}`
        : 'Printing failed';
  }
}

/** JOB_STATUS_* flags that keep a job from printing, in words. */
const BLOCKING_JOB_FLAGS: ReadonlyArray<[mask: number, text: string]> = [
  [0x20, 'printer offline'],
  [0x40, 'out of paper'],
  [0x02, 'printer error'],
  [0x200, 'printer driver problem'],
  [0x400, 'printer needs attention'],
  [0x01, 'job paused'],
];

/** Why a queued job is not printing, or null when nothing is wrong with it. */
export function describeJob(job: SpoolerJob): string | null {
  const reasons = BLOCKING_JOB_FLAGS.filter(([mask]) => (job.statusMask & mask) !== 0).map(
    ([, text]) => text,
  );
  return reasons.length > 0 ? reasons.join(', ') : null;
}

/** What is wrong with a printer as Windows reports it, or null when ready. */
export function describePrinter(printer: SpoolerPrinter): string | null {
  if (!printer.exists) return 'not installed on this computer';
  const reasons: string[] = [];
  if (printer.workOffline) reasons.push('set to "Use printer offline" in Windows');
  if (printer.printerStatus === 7) reasons.push('offline');
  if (printer.printerStatus === 6) reasons.push('stopped');
  const errors: Record<number, string> = {
    3: 'low on paper',
    4: 'out of paper',
    7: 'cover open',
    8: 'paper jam',
    9: 'offline',
    10: 'needs service',
  };
  const error = printer.detectedErrorState ? errors[printer.detectedErrorState] : undefined;
  if (error && !reasons.includes(error)) reasons.push(error);
  const flags = printer.spoolerStatus ?? -1;
  if (flags > 0) {
    for (const [flag, reason] of SPOOLER_STATUS) {
      if ((flags & flag) !== 0 && !reasons.includes(reason)) reasons.push(reason);
    }
  }
  return reasons.length > 0 ? reasons.join(', ') : null;
}
