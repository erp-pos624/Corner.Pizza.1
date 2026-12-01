/**
 * The Windows print agent: a small, long-running PowerShell process that
 * hands ESC/POS bytes to the Windows spooler as RAW data and reports printer
 * and queue state.
 *
 * RAW means the spooler passes the bytes to the printer port untouched: the
 * printer driver does not render, scale or page anything. It is the standard
 * way POS software prints to USB thermal printers on Windows (winspool:
 * OpenPrinter -> StartDocPrinter("RAW") -> WritePrinter). Requests are JSON
 * lines on stdin, answers JSON lines on stdout. No Electron imports: it is
 * tested on a real Windows machine in CI (spooler-agent.windows.test.ts).
 *
 * Each printer gets its own agent process (see createAgentPool): a printer
 * that takes data slowly, or that Windows prints to directly (spooling off),
 * can keep WritePrinter busy for a long time, and must not hold up the
 * tickets of the other printers. The agent acknowledges each request when it
 * starts it and reports each step (printer opened, job started, data
 * written), so a timeout says exactly where it got stuck, and everything is
 * written to the agent log.
 */
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const AGENT_VERSION = 2;

export const AGENT_SCRIPT = String.raw`# Corner POS print agent v${AGENT_VERSION}: RAW printing and printer status for the Windows spooler.
param([string]$Assembly = '')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$startup = [Diagnostics.Stopwatch]::StartNew()

$source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class CornerRawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PRINTER_INFO_2 {
    public string pServerName; public string pPrinterName; public string pShareName; public string pPortName;
    public string pDriverName; public string pComment; public string pLocation; public IntPtr pDevMode;
    public string pSepFile; public string pPrintProcessor; public string pDatatype; public string pParameters;
    public IntPtr pSecurityDescriptor; public uint Attributes; public uint Priority; public uint DefaultPriority;
    public uint StartTime; public uint UntilTime; public uint Status; public uint cJobs; public uint AveragePPM;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct SYSTEMTIME {
    public ushort wYear; public ushort wMonth; public ushort wDayOfWeek; public ushort wDay;
    public ushort wHour; public ushort wMinute; public ushort wSecond; public ushort wMilliseconds;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct JOB_INFO_1 {
    public uint JobId; public string pPrinterName; public string pMachineName; public string pUserName;
    public string pDocument; public string pDatatype; public string pStatus; public uint Status;
    public uint Priority; public uint Position; public uint TotalPages; public uint PagesPrinted;
    public SYSTEMTIME Submitted;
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
  [DllImport("winspool.drv", EntryPoint = "EnumJobsW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool EnumJobs(IntPtr printer, int first, int count, int level, IntPtr buffer, int size, out int needed, out int returned);

  public class PrinterState {
    public bool Exists; public int Error; public string Name; public string Port; public string Driver;
    public string Processor; public string Datatype; public long Status; public long Attributes; public int JobCount;
  }
  public class JobState {
    public int Id; public long Status; public string StatusText; public string Document; public int Position;
  }

  public static int Open(string name, out IntPtr handle) {
    if (!OpenPrinter(name, out handle, IntPtr.Zero)) { handle = IntPtr.Zero; return Marshal.GetLastWin32Error(); }
    return 0;
  }
  public static void Close(IntPtr handle) { if (handle != IntPtr.Zero) ClosePrinter(handle); }
  public static int StartDoc(IntPtr handle, string document, out int job) {
    DOCINFO info = new DOCINFO();
    info.pDocName = document;
    info.pDataType = "RAW";
    job = StartDocPrinter(handle, 1, info);
    if (job <= 0) { job = 0; return Marshal.GetLastWin32Error(); }
    if (!StartPagePrinter(handle)) { int error = Marshal.GetLastWin32Error(); EndDocPrinter(handle); return error; }
    return 0;
  }
  public static int Write(IntPtr handle, byte[] data, out int written) {
    if (!WritePrinter(handle, data, data.Length, out written)) return Marshal.GetLastWin32Error();
    return 0;
  }
  public static int Finish(IntPtr handle) {
    bool page = EndPagePrinter(handle);
    int error = page ? 0 : Marshal.GetLastWin32Error();
    if (!EndDocPrinter(handle) && error == 0) error = Marshal.GetLastWin32Error();
    return error;
  }

  public static PrinterState Printer(string name) {
    PrinterState state = new PrinterState();
    IntPtr handle;
    if (!OpenPrinter(name, out handle, IntPtr.Zero)) {
      state.Error = Marshal.GetLastWin32Error();
      state.Exists = state.Error != 1801;
      return state;
    }
    state.Exists = true;
    try {
      int needed;
      GetPrinter(handle, 2, IntPtr.Zero, 0, out needed);
      if (needed <= 0) { state.Error = Marshal.GetLastWin32Error(); return state; }
      IntPtr buffer = Marshal.AllocHGlobal(needed);
      try {
        if (!GetPrinter(handle, 2, buffer, needed, out needed)) { state.Error = Marshal.GetLastWin32Error(); return state; }
        PRINTER_INFO_2 info = (PRINTER_INFO_2)Marshal.PtrToStructure(buffer, typeof(PRINTER_INFO_2));
        state.Name = info.pPrinterName; state.Port = info.pPortName; state.Driver = info.pDriverName;
        state.Processor = info.pPrintProcessor; state.Datatype = info.pDatatype;
        state.Status = info.Status; state.Attributes = info.Attributes; state.JobCount = (int)info.cJobs;
      } finally { Marshal.FreeHGlobal(buffer); }
    } finally { ClosePrinter(handle); }
    return state;
  }

  public static JobState[] Jobs(string name) {
    List<JobState> jobs = new List<JobState>();
    IntPtr handle;
    if (!OpenPrinter(name, out handle, IntPtr.Zero)) return jobs.ToArray();
    try {
      int needed, returned;
      EnumJobs(handle, 0, 255, 1, IntPtr.Zero, 0, out needed, out returned);
      if (needed <= 0) return jobs.ToArray();
      IntPtr buffer = Marshal.AllocHGlobal(needed);
      try {
        if (!EnumJobs(handle, 0, 255, 1, buffer, needed, out needed, out returned)) return jobs.ToArray();
        int size = Marshal.SizeOf(typeof(JOB_INFO_1));
        for (int i = 0; i < returned; i++) {
          JOB_INFO_1 info = (JOB_INFO_1)Marshal.PtrToStructure(new IntPtr(buffer.ToInt64() + (long)i * size), typeof(JOB_INFO_1));
          JobState job = new JobState();
          job.Id = (int)info.JobId; job.Status = info.Status; job.StatusText = info.pStatus;
          job.Document = info.pDocument; job.Position = (int)info.Position;
          jobs.Add(job);
        }
      } finally { Marshal.FreeHGlobal(buffer); }
    } finally { ClosePrinter(handle); }
    return jobs.ToArray();
  }
}
'@

# Compiling the helper takes a few seconds, so it is compiled once and kept
# next to this script; later agents load the compiled file.
$loaded = $false
if ($Assembly -and (Test-Path -LiteralPath $Assembly)) {
  try { Add-Type -LiteralPath $Assembly; $loaded = $true } catch { [Console]::Error.WriteLine("cached helper not loaded: $($_.Exception.Message)") }
}
if (-not $loaded -and $Assembly) {
  try {
    $tmp = "$Assembly.$PID.tmp"
    Add-Type -TypeDefinition $source -OutputAssembly $tmp -OutputType Library
    Add-Type -LiteralPath $tmp
    $loaded = $true
    if (-not (Test-Path -LiteralPath $Assembly)) { Copy-Item -LiteralPath $tmp -Destination $Assembly -ErrorAction SilentlyContinue }
  } catch { [Console]::Error.WriteLine("helper not cached: $($_.Exception.Message)") }
}
if (-not $loaded) { Add-Type -TypeDefinition $source }

function Reply($value) {
  [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

function Job-Json($job) {
  return @{ id = [int]$job.Id; statusMask = [long]$job.Status; status = [string]$job.StatusText; document = [string]$job.Document }
}

Reply @{ ready = $true; version = ${AGENT_VERSION}; pid = $PID; startupMs = $startup.ElapsedMilliseconds; powershell = $PSVersionTable.PSVersion.ToString() }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = $null
  try {
    $request = $line | ConvertFrom-Json
    $id = $request.id
    Reply @{ id = $id; begin = $true }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    switch ($request.op) {
      'print' {
        $data = [Convert]::FromBase64String([string]$request.data)
        $handle = [IntPtr]::Zero
        $error32 = [CornerRawPrint]::Open([string]$request.printer, [ref]$handle)
        if ($error32 -ne 0) {
          Reply @{ id = $id; ok = $false; stage = 'open'; win32 = $error32; ms = $clock.ElapsedMilliseconds }
          break
        }
        try {
          Reply @{ id = $id; progress = 'opened'; ms = $clock.ElapsedMilliseconds }
          $job = 0
          $error32 = [CornerRawPrint]::StartDoc($handle, [string]$request.document, [ref]$job)
          if ($error32 -ne 0) {
            Reply @{ id = $id; ok = $false; stage = 'startdoc'; win32 = $error32; ms = $clock.ElapsedMilliseconds }
            break
          }
          Reply @{ id = $id; progress = 'started'; jobId = $job; ms = $clock.ElapsedMilliseconds }
          $written = 0
          $writeStart = $clock.ElapsedMilliseconds
          $error32 = [CornerRawPrint]::Write($handle, $data, [ref]$written)
          $writeMs = $clock.ElapsedMilliseconds - $writeStart
          Reply @{ id = $id; progress = 'written'; jobId = $job; bytes = $written; writeMs = $writeMs; ms = $clock.ElapsedMilliseconds }
          $endError = [CornerRawPrint]::Finish($handle)
          if ($error32 -ne 0) {
            Reply @{ id = $id; ok = $false; stage = 'write'; win32 = $error32; jobId = $job; ms = $clock.ElapsedMilliseconds }
          } elseif ($written -ne $data.Length) {
            Reply @{ id = $id; ok = $false; stage = 'partial'; win32 = 0; jobId = $job; ms = $clock.ElapsedMilliseconds }
          } else {
            Reply @{ id = $id; ok = $true; jobId = $job; bytes = $written; writeMs = $writeMs; endError = $endError; ms = $clock.ElapsedMilliseconds }
          }
        } finally {
          [CornerRawPrint]::Close($handle)
        }
      }
      'job' {
        $match = @([CornerRawPrint]::Jobs([string]$request.printer) | Where-Object { $_.Id -eq [int]$request.jobId }) | Select-Object -First 1
        if ($match) { Reply @{ id = $id; ok = $true; job = (Job-Json $match); ms = $clock.ElapsedMilliseconds } }
        else { Reply @{ id = $id; ok = $true; job = $null; ms = $clock.ElapsedMilliseconds } }
      }
      'printer' {
        $state = [CornerRawPrint]::Printer([string]$request.printer)
        if (-not $state.Exists) {
          Reply @{ id = $id; ok = $true; printer = @{ exists = $false; win32 = $state.Error; jobs = @() }; ms = $clock.ElapsedMilliseconds }
        } else {
          $jobs = @([CornerRawPrint]::Jobs([string]$request.printer) | ForEach-Object { Job-Json $_ })
          Reply @{ id = $id; ok = $true; ms = $clock.ElapsedMilliseconds; printer = @{
            exists = $true; win32 = $state.Error; name = [string]$state.Name; portName = [string]$state.Port
            driverName = [string]$state.Driver; printProcessor = [string]$state.Processor; datatype = [string]$state.Datatype
            spoolerStatus = [long]$state.Status; attributes = [long]$state.Attributes; jobCount = [int]$state.JobCount; jobs = $jobs
          } }
        }
      }
      'sleep' { Start-Sleep -Milliseconds ([int]$request.ms); Reply @{ id = $id; ok = $true; ms = $clock.ElapsedMilliseconds } }
      default { Reply @{ id = $id; ok = $false; stage = 'request'; message = 'Unknown request' } }
    }
  } catch {
    Reply @{ id = $id; ok = $false; stage = 'agent'; message = $_.Exception.Message }
  }
}
`;

export interface SpoolerJob {
  id: number;
  /** JOB_STATUS_* flags; see describeJob. */
  statusMask: number;
  status: string;
  document: string;
}

export interface SpoolerPrinter {
  exists: boolean;
  /** Win32 error while reading the printer (0 when none). */
  win32?: number;
  name?: string;
  portName?: string;
  driverName?: string;
  printProcessor?: string;
  datatype?: string;
  /** The spooler's own status flags (PRINTER_STATUS_*), -1 when unknown. */
  spoolerStatus?: number;
  /** PRINTER_ATTRIBUTE_* flags: 0x2 prints directly (no spooling), 0x400 "use printer offline". */
  attributes?: number;
  jobCount?: number;
  jobs: SpoolerJob[];
}

export const PRINTER_ATTRIBUTE_DIRECT = 0x2;
export const PRINTER_ATTRIBUTE_WORK_OFFLINE = 0x400;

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

/**
 * A request the agent did not finish in time. `lastStage` is how far it got:
 * "sent" (the agent had not started it: busy with an earlier ticket),
 * "begun", "opened" (printer opened), "started" (Windows job `jobId`
 * created, data being written) or "written".
 */
export class SpoolerTimeout extends SpoolerError {
  constructor(
    readonly lastStage: string,
    readonly jobId: number | null,
    readonly elapsedMs: number,
    message: string,
  ) {
    super('timeout', null, message);
    this.name = 'SpoolerTimeout';
  }
}

export interface PrintProgress {
  stage: string;
  jobId?: number;
  ms?: number;
}

export interface SpoolerAgent {
  readonly label: string;
  /** Sends RAW bytes; resolves with the Windows job id. */
  print(
    printer: string,
    document: string,
    data: Buffer,
    onProgress?: (progress: PrintProgress) => void,
  ): Promise<number>;
  /** The job while it is still in the queue, or null once it has left it. */
  job(printer: string, jobId: number): Promise<SpoolerJob | null>;
  printer(printer: string): Promise<SpoolerPrinter>;
  /** Test hook: keeps the agent busy for `ms`. */
  sleep(ms: number): Promise<void>;
  /** Starts the process now, so the first ticket does not wait for it. */
  warm(): Promise<void>;
  /** Renames the agent in the log (a spare agent given to a printer). */
  rename(label: string): void;
  stop(): void;
}

/** One line of the agent log. */
export type AgentLogger = (event: string, data: Record<string, unknown>) => void;

interface Pending {
  op: string;
  printer: string | null;
  sentAt: number;
  begunAt: number | null;
  stage: string;
  jobId: number | null;
  settled: boolean;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  timeoutMs: number;
  onProgress?: (progress: PrintProgress) => void;
}

export interface AgentOptions {
  /** Folder for the agent script and its compiled helper (the app's data folder). */
  scriptDir: string;
  /** Name in the log, e.g. "print:Kitchen" or "status". */
  label?: string;
  log?: AgentLogger;
  powershell?: string;
  /** Time for the agent to start a request it was sent (default 20 s). */
  beginTimeoutMs?: number;
  /** Time for a print, once started (default 25 s). */
  printTimeoutMs?: number;
  /** Time for a status request, once started (default 10 s). */
  statusTimeoutMs?: number;
  /** Time for the process to start (default 60 s). */
  startTimeoutMs?: number;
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

const STAGE_WORDS: Record<string, string> = {
  sent: 'is still busy with an earlier ticket for this printer',
  begun: 'did not open the printer',
  opened: 'opened the printer but Windows did not start the print job',
  started: 'started the print job but the printer has not taken all the data',
  written: 'sent the data but Windows did not close the print job',
};

export function createSpoolerAgent(options: AgentOptions): SpoolerAgent {
  const spawn = options.spawn ?? nodeSpawn;
  const beginTimeoutMs = options.beginTimeoutMs ?? 20_000;
  const printTimeoutMs = options.printTimeoutMs ?? 25_000;
  const statusTimeoutMs = options.statusTimeoutMs ?? 10_000;
  const startTimeoutMs = options.startTimeoutMs ?? 60_000;
  let label = options.label ?? 'agent';
  const log = (event: string, data: Record<string, unknown> = {}): void => {
    try {
      options.log?.(event, { agent: label, ...data });
    } catch {
      // Logging never gets in the way of printing.
    }
  };
  let child: ChildProcessWithoutNullStreams | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  let stderrTail = '';

  const failAll = (error: Error): void => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(error);
      }
    }
  };

  const timeoutFor = (entry: Pending, id: number) => () => {
    if (entry.settled) return;
    entry.settled = true;
    const elapsedMs = Date.now() - entry.sentAt;
    const seconds = Math.round((entry.begunAt === null ? beginTimeoutMs : entry.timeoutMs) / 1000);
    const words = STAGE_WORDS[entry.stage] ?? 'did not answer';
    const message = `The Windows print agent ${words} within ${seconds} s`;
    log('timeout', {
      id,
      op: entry.op,
      printer: entry.printer,
      stage: entry.stage,
      jobId: entry.jobId,
      elapsedMs,
    });
    // The entry stays so a late answer is still logged.
    entry.reject(new SpoolerTimeout(entry.stage, entry.jobId, elapsedMs, message));
  };

  const onMessage = (message: Record<string, unknown>): void => {
    if (message.ready) return;
    const id = Number(message.id);
    const entry = pending.get(id);
    if (!entry) {
      log('stray-message', { message: JSON.stringify(message).slice(0, 300) });
      return;
    }
    if (message.begin) {
      entry.begunAt = Date.now();
      entry.stage = 'begun';
      log('begin', {
        id,
        op: entry.op,
        printer: entry.printer,
        queuedMs: entry.begunAt - entry.sentAt,
      });
      if (!entry.settled) {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(timeoutFor(entry, id), entry.timeoutMs);
      }
      return;
    }
    if (typeof message.progress === 'string') {
      entry.stage = message.progress;
      if (typeof message.jobId === 'number') entry.jobId = message.jobId;
      log('progress', {
        id,
        printer: entry.printer,
        stage: message.progress,
        jobId: entry.jobId,
        ms: message.ms,
        ...(message.bytes !== undefined ? { bytes: message.bytes, writeMs: message.writeMs } : {}),
      });
      if (!entry.settled)
        entry.onProgress?.({
          stage: message.progress,
          jobId: entry.jobId ?? undefined,
          ms: Number(message.ms),
        });
      return;
    }
    pending.delete(id);
    clearTimeout(entry.timer);
    const summary = {
      id,
      op: entry.op,
      printer: entry.printer,
      ok: message.ok === true,
      totalMs: Date.now() - entry.sentAt,
      agentMs: message.ms,
      ...(message.ok === true
        ? {}
        : { stage: message.stage, win32: message.win32, message: message.message }),
      ...(message.jobId !== undefined ? { jobId: message.jobId } : {}),
      ...(message.writeMs !== undefined ? { writeMs: message.writeMs, bytes: message.bytes } : {}),
    };
    if (entry.settled) {
      log('late-answer', summary);
      return;
    }
    entry.settled = true;
    if (entry.op !== 'job' || message.ok !== true) log('done', summary);
    entry.resolve(message);
  };

  const start = (): Promise<void> => {
    if (ready) return ready;
    ready = (async () => {
      if (process.platform !== 'win32' && !options.spawn) {
        throw new SpoolerError('start', null, 'Windows printers can only be used on Windows');
      }
      await mkdir(options.scriptDir, { recursive: true });
      const script = join(options.scriptDir, `corner-print-agent-v${AGENT_VERSION}.ps1`);
      const assembly = join(options.scriptDir, `corner-print-helper-v${AGENT_VERSION}.dll`);
      // Every agent writes the same text; a busy file (another agent starting) is fine.
      await writeFile(script, AGENT_SCRIPT, 'utf8').catch(() => undefined);
      stderrTail = '';
      const startedAt = Date.now();
      const powershell = options.powershell ?? defaultPowerShell();
      const proc = spawn(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-Assembly',
          assembly,
        ],
        { windowsHide: true, stdio: 'pipe' },
      ) as ChildProcessWithoutNullStreams;
      child = proc;
      log('spawn', { pid: proc.pid ?? null, powershell });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          log('start-timeout', { ms: Date.now() - startedAt, stderr: stderrTail.slice(-500) });
          reject(new SpoolerError('start', null, 'The Windows print agent did not start in time'));
          proc.kill();
        }, startTimeoutMs);
        const lines = createInterface({ input: proc.stdout });
        lines.on('line', (raw) => {
          const line = raw.replace(/^\uFEFF/u, '').trim();
          if (!line.startsWith('{')) {
            if (line) log('stdout', { line: line.slice(0, 300) });
            return;
          }
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(line) as Record<string, unknown>;
          } catch {
            log('stdout', { line: line.slice(0, 300) });
            return;
          }
          if (message.ready) {
            clearTimeout(timer);
            log('ready', {
              ms: Date.now() - startedAt,
              agentPid: message.pid,
              startupMs: message.startupMs,
              version: message.version,
              powershell: message.powershell,
            });
            resolve();
            return;
          }
          onMessage(message);
        });
        const errors = createInterface({ input: proc.stderr });
        errors.on('line', (line) => {
          stderrTail = `${stderrTail}${line}\n`.slice(-2000);
          if (line.trim()) log('stderr', { line: line.slice(0, 500) });
        });
        proc.once('error', (error) => {
          clearTimeout(timer);
          log('spawn-error', { message: error.message });
          reject(
            new SpoolerError(
              'start',
              null,
              `The Windows print agent could not start: ${error.message}`,
            ),
          );
        });
        proc.once('exit', (code, signal) => {
          clearTimeout(timer);
          const detail = stderrTail.trim().split('\n').slice(-3).join(' ').trim();
          log('exit', { code, signal, stderr: detail.slice(0, 500) });
          const error = new SpoolerError(
            'agent',
            null,
            `The Windows print agent stopped (exit code ${code ?? 'unknown'})${detail ? `: ${detail}` : ''}`,
          );
          reject(error);
          failAll(error);
          if (child === proc) {
            child = null;
            ready = null; // the next request starts a new agent
          }
        });
      });
    })();
    ready.catch(() => {
      ready = null;
    });
    return ready;
  };

  const request = async (
    body: Record<string, unknown>,
    timeoutMs: number,
    onProgress?: (progress: PrintProgress) => void,
  ): Promise<Record<string, unknown>> => {
    await start();
    const proc = child;
    if (!proc) throw new SpoolerError('agent', null, 'The Windows print agent is not running');
    const id = nextId++;
    const printer = typeof body.printer === 'string' ? body.printer : null;
    return new Promise((resolve, reject) => {
      const entry: Pending = {
        op: String(body.op),
        printer,
        sentAt: Date.now(),
        begunAt: null,
        stage: 'sent',
        jobId: null,
        settled: false,
        resolve,
        reject,
        timer: setTimeout(() => undefined, 0),
        timeoutMs,
        onProgress,
      };
      clearTimeout(entry.timer);
      entry.timer = setTimeout(timeoutFor(entry, id), beginTimeoutMs);
      pending.set(id, entry);
      if (body.op === 'print') {
        log('request', {
          id,
          op: 'print',
          printer,
          bytes: (body.bytes as number) ?? null,
          waitingInAgent: pending.size - 1,
        });
      }
      const { bytes: _bytes, ...payload } = body;
      proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    });
  };

  const failed = (answer: Record<string, unknown>): SpoolerError => {
    const win32 = typeof answer.win32 === 'number' ? answer.win32 : null;
    const stage = String(answer.stage ?? 'agent');
    return new SpoolerError(stage, win32, String(answer.message ?? describeWin32(stage, win32)));
  };

  return {
    get label() {
      return label;
    },
    async print(printer, document, data, onProgress) {
      const answer = await request(
        { op: 'print', printer, document, data: data.toString('base64'), bytes: data.length },
        printTimeoutMs,
        onProgress,
      );
      if (!answer.ok) throw failed(answer);
      return Number(answer.jobId);
    },
    async job(printer, jobId) {
      const answer = await request({ op: 'job', printer, jobId }, statusTimeoutMs);
      if (!answer.ok) throw failed(answer);
      return (answer.job as SpoolerJob | null) ?? null;
    },
    async printer(printer) {
      const answer = await request({ op: 'printer', printer }, statusTimeoutMs);
      if (!answer.ok) throw failed(answer);
      const state = answer.printer as SpoolerPrinter;
      return { ...state, jobs: normaliseJobs(state.jobs) };
    },
    async sleep(ms) {
      await request({ op: 'sleep', ms }, ms + statusTimeoutMs);
    },
    warm() {
      return start();
    },
    rename(next) {
      log('rename', { to: next });
      label = next;
    },
    stop() {
      log('stop', {});
      child?.kill();
      child = null;
      ready = null;
    },
  };
}

/**
 * One agent process per printer, so a printer that is slow to take data can
 * only delay its own tickets. Spare agents are started ahead of time (the
 * first ticket after the app starts does not wait for PowerShell), and a
 * printer takes a spare when it first prints.
 */
export interface AgentPool {
  forPrinter(printer: string): SpoolerAgent;
  /** Starts `count` spare agents now. */
  prewarm(count: number): void;
  stopAll(): void;
  /** Printers with their own agent, for diagnostics. */
  assigned(): string[];
}

export function createAgentPool(
  create: (label: string) => SpoolerAgent,
  options: { maxAgents?: number } = {},
): AgentPool {
  const maxAgents = options.maxAgents ?? 8;
  const byPrinter = new Map<string, SpoolerAgent>();
  const spares: SpoolerAgent[] = [];
  let spareCount = 0;
  const total = (): number => byPrinter.size + spares.length;

  const addSpare = (): void => {
    if (total() >= maxAgents) return;
    spareCount += 1;
    const agent = create(`print:spare-${spareCount}`);
    spares.push(agent);
    agent.warm().catch(() => undefined); // a failed start is retried on first use
  };

  return {
    forPrinter(printer) {
      const key = printer.trim().toLowerCase();
      const existing = byPrinter.get(key);
      if (existing) return existing;
      let agent = spares.shift();
      if (agent) {
        agent.rename(`print:${printer.trim()}`);
      } else if (total() < maxAgents) {
        agent = create(`print:${printer.trim()}`);
      } else {
        // More printers than agents: share, by name.
        const all = [...byPrinter.values()];
        let hash = 0;
        for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
        return all[hash % all.length]!;
      }
      byPrinter.set(key, agent);
      if (spares.length === 0) addSpare(); // the next new printer gets a warm agent too
      return agent;
    },
    prewarm(count) {
      while (spares.length < count && total() < maxAgents) addSpare();
    },
    stopAll() {
      for (const agent of [...byPrinter.values(), ...spares]) agent.stop();
      byPrinter.clear();
      spares.length = 0;
    },
    assigned() {
      return [...byPrinter.keys()];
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
  if (((printer.attributes ?? 0) & PRINTER_ATTRIBUTE_WORK_OFFLINE) !== 0) {
    reasons.push('set to "Use printer offline" in Windows');
  }
  const flags = printer.spoolerStatus ?? -1;
  if (flags > 0) {
    for (const [flag, reason] of SPOOLER_STATUS) {
      if ((flags & flag) !== 0 && !reasons.includes(reason)) reasons.push(reason);
    }
  }
  return reasons.length > 0 ? reasons.join(', ') : null;
}

/** Whether Windows sends tickets straight to the printer, without spooling them first. */
export function printsDirectly(printer: SpoolerPrinter): boolean {
  return ((printer.attributes ?? 0) & PRINTER_ATTRIBUTE_DIRECT) !== 0;
}
