/**
 * The contract between the UI and the platform it runs on.
 *
 * The React UI never talks to the network, the file system or a printer
 * directly. It calls a `ClientBridge`, and each platform supplies its own
 * implementation:
 *
 *  - desktop: the Electron preload script (IPC to the main process),
 *  - web:     a `fetch`-based bridge running in the browser.
 *
 * This file must stay free of Node, Electron and DOM APIs.
 */

import type { Language } from './i18n.js';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface ApiRequestPayload {
  method: HttpMethod;
  /** Path relative to the versioned API base, e.g. `/orders`. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Admin branch scope, forwarded as the `x-branch-id` header. */
  branchId?: string;
}

export interface ApiErrorShape {
  code: string;
  message: string;
  details?: unknown;
  requestId?: string;
}

export type ApiResponse<T = unknown> =
  | {
      ok: true;
      status: number;
      data: T;
      /** Served from the desktop app's offline copy because the server was unreachable. */
      stale?: boolean;
    }
  | { ok: false; status: number; error: ApiErrorShape };

export type ClientPlatform = 'desktop' | 'web';

export interface AppInfo {
  name: string;
  version: string;
  /** Empty on the web. */
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  apiBaseUrl: string;
  isPackaged: boolean;
  terminalId: string;
  /** Which client is running. Absent on older desktop builds (treat as desktop). */
  client?: ClientPlatform;
}

export interface ServerHealth {
  reachable: boolean;
  status?: string;
  latencyMs?: number;
  error?: string;
}

export interface SessionUser {
  id: string;
  username: string;
  fullName: string;
  role: string;
  isActive: boolean;
  mustChangePassword: boolean;
  branchId?: string | null;
}

export interface LoginPayload {
  username: string;
  password: string;
  /** Response language for server-side validation and error messages. */
  language?: Language;
}

export interface LoginResult {
  user: SessionUser;
  permissions: string[];
  accessTokenExpiresIn: number;
}

export interface ChangePasswordPayload {
  currentPassword: string;
  newPassword: string;
  /** Response language for server-side validation and error messages. */
  language?: Language;
}

export interface SessionState {
  authenticated: boolean;
  user: SessionUser | null;
  permissions: string[];
}

/**
 * Printing the screen the user is looking at through the system print dialog
 * (invoices, kitchen tickets on the KDS). Station tickets never use this:
 * they go through `PrintingBridge.printTicket`.
 */
export interface PrintOptions {
  /** Print CSS backgrounds/graphics. Desktop-only; browsers follow user settings. */
  printBackground?: boolean;
  /** Language for print failure messages. */
  language?: Language;
  /**
   * Exact page size for the OS dialog, so a thermal receipt prints as one
   * receipt-length page instead of splitting across default-size pages.
   * Desktop-only.
   */
  pageSize?: { widthMm: number; heightMm: number };
}

/**
 * Why a print job failed. One set of codes for every printer and route:
 * - NOT_INSTALLED: the Windows printer is not on this computer (another
 *   computer may print it, so stations report it as skipped, not failed).
 * - UNAVAILABLE: this screen cannot print silently (browser).
 * - INVALID_JOB: the job itself is unusable (empty, too large, bad address).
 * - EMPTY_TICKET: the ticket has no content or rendered blank; nothing printed.
 * - TIMEOUT: the printer or driver did not respond in time.
 * - CANCELLED: the user closed the print dialog.
 * - PRINT_FAILED: the driver, spooler or network printer refused the job.
 */
export type PrintErrorCode =
  | 'NOT_INSTALLED'
  | 'UNAVAILABLE'
  | 'INVALID_JOB'
  | 'EMPTY_TICKET'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'PRINT_FAILED';

export type PrintResult =
  /** `warning`: the job was handed to Windows but the printer reports a problem (e.g. offline). */
  | { ok: true; warning?: string }
  | { ok: false; code: PrintErrorCode; cancelled: boolean; error: string };

/** One print job on this computer, newest first in `recentJobs()`. */
export interface PrintLogEntry {
  at: string;
  /** Windows printer name, host:port for a network printer, or "print dialog". */
  target: string;
  kind: 'windows' | 'network' | 'dialog';
  ok: boolean;
  error: string | null;
  warning: string | null;
  /** Time spent waiting behind earlier jobs for the same printer. */
  waitedMs: number;
  /** Time the job itself took. */
  ranMs: number;
}

/** A printer installed on this computer (Windows spooler). */
export interface LocalPrinterInfo {
  name: string;
  displayName: string;
  isDefault: boolean;
  /** What Windows reports is wrong with the printer (e.g. "is offline"), if anything. */
  problem?: string | null;
}

/** Where a station ticket goes. */
export type PrinterTarget =
  /** A printer installed in Windows (USB or a Windows printer port), printed RAW. */
  | { kind: 'windows'; deviceName: string }
  /** A network printer on the restaurant LAN, ESC/POS on port 9100. */
  | { kind: 'network'; host: string; port: number };

/**
 * A station ticket. The desktop app renders the document to a 1-bit image at
 * the printer's 203 dpi and sends it as ESC/POS raster commands, straight to
 * the printer (raw), so no printer driver renders or rescales it.
 */
export interface TicketPrintJob {
  target: PrinterTarget;
  /** Self-contained HTML document (inline styles, data: images only). */
  html: string;
  /** Roll width in millimetres (58 or 80). */
  paperWidthMm: number;
  copies?: number;
}

/** What a printer check found, for the dashboard's "Check printers". */
export interface PrinterCheckResult {
  /** Windows printer name or host:port, as checked. */
  target: string;
  state: 'ready' | 'warning' | 'error';
  /** One line: "Ready", "Offline", "Not installed on this computer"... */
  summary: string;
  /** Exact findings: port, driver, queued jobs and their state, error codes. */
  details: string[];
}

/** Desktop-only printer access; absent in the browser build. */
export interface PrintingBridge {
  /** Printers installed on this computer (Windows spooler). */
  listPrinters(): Promise<LocalPrinterInfo[]>;
  /** Prints a station ticket raw (ESC/POS) on a Windows or network printer. */
  printTicket(job: TicketPrintJob): Promise<PrintResult>;
  /** Checks each printer: installed/reachable, state, queued or stuck jobs. */
  checkPrinters(targets: PrinterTarget[]): Promise<PrinterCheckResult[]>;
  /** Recent print jobs on this computer, newest first. */
  recentJobs(): Promise<PrintLogEntry[]>;
  /** Opens the folder with the print logs (print-log.jsonl, print-agent.log). Older apps lack it. */
  openLogs?(): Promise<{ ok: boolean; path?: string; error?: string }>;
}

/** A cash order the till took offline, waiting to be sent to the server. */
export interface OutboxEntrySummary {
  id: string;
  shortNumber: number;
  createdAt: string;
  total: string;
  cashierName: string | null;
  state: 'PENDING' | 'SYNCED' | 'NEEDS_REVIEW';
  attempts: number;
  lastError: string | null;
  /** The server's order number once synced. */
  serverOrderNumber: string | null;
  /** The server flagged a price, stock or numbering difference. */
  conflicts: boolean;
}

export interface OutboxStatus {
  /** Orders still waiting to sync. */
  pending: number;
  /** Orders the server refused; kept for a manager, never dropped. */
  needsReview: number;
  /** Synced orders the server flagged for review. */
  flagged: number;
  /** Short numbers left for offline orders on this till. */
  numbersLeft: number;
  syncing: boolean;
  lastSyncAt: string | null;
  /** The last sync attempt could not reach the server. */
  offline: boolean;
}

export interface OutboxEnqueueInput {
  idempotencyKey: string;
  shortNumber: number;
  /** The exact `POST /orders` body, including its `offline` block. */
  body: unknown;
  total: string;
  cashierName: string | null;
}

/** Desktop-only offline order queue; absent in the browser build. */
export interface OutboxBridge {
  /** Next short number from this till's leased block, or null if none are left. */
  takeNumber(): Promise<number | null>;
  enqueue(entry: OutboxEnqueueInput): Promise<{ ok: true } | { ok: false; error: string }>;
  list(): Promise<OutboxEntrySummary[]>;
  status(): Promise<OutboxStatus>;
  /** Try to send everything now (e.g. the connection just came back). */
  syncNow(): Promise<OutboxStatus>;
  /** Put an order the server refused back in the queue. */
  retry(id: string): Promise<OutboxStatus>;
  onStatus(listener: (status: OutboxStatus) => void): () => void;
}

export interface ClientBridge {
  appInfo(): Promise<AppInfo>;
  health(): Promise<ServerHealth>;
  auth: {
    login(payload: LoginPayload): Promise<ApiResponse<LoginResult>>;
    changePassword(payload: ChangePasswordPayload): Promise<ApiResponse<LoginResult>>;
    logout(): Promise<void>;
    session(): Promise<SessionState>;
    /** Subscribe to session changes; returns an unsubscribe function. */
    onChange(listener: (state: SessionState) => void): () => void;
  };
  api: {
    request<T = unknown>(payload: ApiRequestPayload): Promise<ApiResponse<T>>;
  };
  /** Prints the current page; print CSS reveals the document to print. */
  print(options?: PrintOptions): Promise<PrintResult>;
  /** Silent and network printing; only the desktop app provides it. */
  printing?: PrintingBridge;
  /** Offline order queue; only the desktop app provides it. */
  outbox?: OutboxBridge;
}
