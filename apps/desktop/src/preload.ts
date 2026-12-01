import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from './shared/ipc.js';
import type {
  ApiRequestPayload,
  ApiResponse,
  AppInfo,
  ChangePasswordPayload,
  LocalPrinterInfo,
  LoginPayload,
  OutboxEnqueueInput,
  OutboxEntrySummary,
  OutboxStatus,
  PosshopeBridge,
  PrintLogEntry,
  PrintOptions,
  PrintResult,
  PrinterCheckResult,
  PrinterTarget,
  ServerHealth,
  SessionState,
  TicketPrintJob,
} from './shared/ipc.js';

/**
 * The preload bridge — the renderer's ONLY route to the outside world.
 *
 * - `contextIsolation` is enabled, so this file shares no JavaScript context
 *   with the page; only the frozen object below crosses the boundary.
 * - Every call is bound to an explicit channel from `IPC`; the renderer cannot
 *   invoke arbitrary channels, read files, or spawn processes.
 */
const bridge: PosshopeBridge = {
  appInfo: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.appInfo),
  health: (): Promise<ServerHealth> => ipcRenderer.invoke(IPC.appHealth),
  auth: {
    login: (payload: LoginPayload) => ipcRenderer.invoke(IPC.authLogin, payload),
    changePassword: (payload: ChangePasswordPayload) =>
      ipcRenderer.invoke(IPC.authChangePassword, payload),
    logout: (): Promise<void> => ipcRenderer.invoke(IPC.authLogout),
    session: (): Promise<SessionState> => ipcRenderer.invoke(IPC.authSession),
    onChange: (listener: (state: SessionState) => void): (() => void) => {
      const handler = (_event: unknown, state: SessionState) => listener(state);
      ipcRenderer.on(IPC.authChanged, handler);
      return () => {
        ipcRenderer.removeListener(IPC.authChanged, handler);
      };
    },
  },
  api: {
    request: <T = unknown>(payload: ApiRequestPayload): Promise<ApiResponse<T>> =>
      ipcRenderer.invoke(IPC.apiRequest, payload) as Promise<ApiResponse<T>>,
  },
  print: (options?: PrintOptions): Promise<PrintResult> =>
    ipcRenderer.invoke(IPC.appPrint, options) as Promise<PrintResult>,
  printing: {
    listPrinters: (): Promise<LocalPrinterInfo[]> => ipcRenderer.invoke(IPC.printersList),
    printTicket: (job: TicketPrintJob): Promise<PrintResult> =>
      ipcRenderer.invoke(IPC.printersPrintTicket, job) as Promise<PrintResult>,
    checkPrinters: (targets: PrinterTarget[]): Promise<PrinterCheckResult[]> =>
      ipcRenderer.invoke(IPC.printersCheck, targets) as Promise<PrinterCheckResult[]>,
    recentJobs: (): Promise<PrintLogEntry[]> =>
      ipcRenderer.invoke(IPC.printersRecentJobs) as Promise<PrintLogEntry[]>,
    openLogs: (): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.printersOpenLogs) as Promise<{
        ok: boolean;
        path?: string;
        error?: string;
      }>,
  },
  outbox: {
    takeNumber: (): Promise<number | null> => ipcRenderer.invoke(IPC.outboxTakeNumber),
    enqueue: (entry: OutboxEnqueueInput) => ipcRenderer.invoke(IPC.outboxEnqueue, entry),
    list: (): Promise<OutboxEntrySummary[]> => ipcRenderer.invoke(IPC.outboxList),
    status: (): Promise<OutboxStatus> => ipcRenderer.invoke(IPC.outboxStatus),
    syncNow: (): Promise<OutboxStatus> => ipcRenderer.invoke(IPC.outboxSyncNow),
    retry: (id: string): Promise<OutboxStatus> => ipcRenderer.invoke(IPC.outboxRetry, id),
    onStatus: (listener: (status: OutboxStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: OutboxStatus) => listener(status);
      ipcRenderer.on(IPC.outboxChanged, handler);
      return () => {
        ipcRenderer.removeListener(IPC.outboxChanged, handler);
      };
    },
  },
};

contextBridge.exposeInMainWorld('posshope', Object.freeze(bridge));
