/**
 * The IPC contract between the Electron main process and the renderer.
 *
 * This file is imported by main and preload, so it must stay free of Node and
 * DOM APIs. Channel names are the single source of truth for the preload
 * whitelist — nothing else is ever exposed to the renderer.
 *
 * The request/response shapes are the platform-neutral `ClientBridge` contract
 * from `@posshope/shared`, which the web client implements with `fetch`.
 */

import type { ClientBridge } from '@posshope/shared';

export const IPC = {
  appInfo: 'app:info',
  appHealth: 'app:health',
  authLogin: 'auth:login',
  authLogout: 'auth:logout',
  authSession: 'auth:session',
  authChangePassword: 'auth:change-password',
  /** Main -> renderer push when the session changes (e.g. refresh, revocation). */
  authChanged: 'auth:changed',
  apiRequest: 'api:request',
  /** Renderer -> main: print the current window. */
  appPrint: 'app:print',
  /** Renderer -> main: installed Windows printers. */
  printersList: 'printers:list',
  /** Renderer -> main: a station ticket, printed raw (ESC/POS) on a Windows or network printer. */
  printersPrintTicket: 'printers:print-ticket',
  /** Renderer -> main: state, queue and stuck jobs of each printer (diagnostics). */
  printersCheck: 'printers:check',
  /** Renderer -> main: recent print jobs on this computer (diagnostics). */
  printersRecentJobs: 'printers:recent-jobs',
  /** Renderer -> main: opens the folder with the print logs. */
  printersOpenLogs: 'printers:open-logs',
  /** Offline order queue (see main/outbox.ts). */
  outboxTakeNumber: 'outbox:take-number',
  outboxEnqueue: 'outbox:enqueue',
  outboxList: 'outbox:list',
  outboxStatus: 'outbox:status',
  outboxSyncNow: 'outbox:sync-now',
  outboxRetry: 'outbox:retry',
  /** Main -> renderer push whenever the queue changes. */
  outboxChanged: 'outbox:changed',
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];

export type {
  ApiErrorShape,
  ApiRequestPayload,
  ApiResponse,
  AppInfo,
  ChangePasswordPayload,
  HttpMethod,
  LocalPrinterInfo,
  LoginPayload,
  LoginResult,
  OutboxEnqueueInput,
  OutboxEntrySummary,
  OutboxStatus,
  PrintLogEntry,
  PrintOptions,
  PrintResult,
  PrinterCheckResult,
  PrinterTarget,
  ServerHealth,
  TicketPrintJob,
  SessionState,
  SessionUser,
} from '@posshope/shared';

/** Shape mounted on `window.posshope` by the preload bridge. */
export type PosshopeBridge = ClientBridge;
