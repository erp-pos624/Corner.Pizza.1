import type {
  ApiErrorShape,
  ApiRequestPayload,
  ApiResponse,
  ChangePasswordPayload,
  LoginPayload,
  LoginResult,
  ServerHealth,
  SessionState,
} from '../shared/ipc.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { permissionsForRole } from '@posshope/shared';
import type { SessionStore } from './session.js';

/**
 * Reads the register needs to keep selling without a connection. Their last
 * good answer is kept on disk and served (marked `stale`) while offline.
 * Printer settings are only ever read and copied here, never changed.
 */
const OFFLINE_READS = new Set(['/menu/catalog', '/settings', '/printers', '/tables']);

type RefreshOutcome = 'ok' | 'rejected' | 'unreachable';

interface RawSessionResponse {
  user: LoginResult['user'];
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresIn: number;
  permissions: string[];
}

/**
 * The only component that talks to the API server.
 *
 * Runs in the Electron **main** process so that:
 *  - access tokens never enter the renderer's memory,
 *  - there is no CORS surface in production,
 *  - a single place enforces token refresh, timeouts and error normalisation.
 */
export class ApiClient {
  constructor(
    private readonly sessions: SessionStore,
    private readonly baseUrl: string,
    private readonly terminalId: string,
    private readonly onSessionChanged: (state: SessionState) => void,
    /** Folder for the offline copies of `OFFLINE_READS`; omit to disable. */
    private readonly cacheDir: string | null = null,
  ) {
    if (cacheDir && !existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true });
  }

  private cacheFile(payload: ApiRequestPayload): string | null {
    if (!this.cacheDir || payload.method !== 'GET' || !OFFLINE_READS.has(payload.path)) return null;
    const query = Object.entries(payload.query ?? {})
      .filter(([, value]) => value !== undefined && value !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify([payload.path, query, payload.branchId ?? null]);
    return join(this.cacheDir, `${createHash('sha1').update(key).digest('hex')}.json`);
  }

  private saveOffline(file: string, data: unknown): void {
    try {
      const temp = `${file}.tmp`;
      writeFileSync(temp, JSON.stringify({ savedAt: new Date().toISOString(), data }), 'utf8');
      renameSync(temp, file);
    } catch {
      // A missing offline copy only matters during an outage.
    }
  }

  private readOffline<T>(file: string): T | undefined {
    try {
      if (!existsSync(file)) return undefined;
      return (JSON.parse(readFileSync(file, 'utf8')) as { data: T }).data;
    } catch {
      return undefined;
    }
  }

  get apiBaseUrl(): string {
    return this.baseUrl;
  }

  private async raw(
    path: string,
    init: RequestInit & { timeoutMs?: number } = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? 15_000);
    try {
      return await fetch(`${this.baseUrl}${path}`, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async parse<T>(response: Response, language?: string): Promise<ApiResponse<T>> {
    const text = await response.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: { code: 'INVALID_JSON', message: text.slice(0, 300) } };
      }
    }

    if (response.ok) {
      return { ok: true, status: response.status, data: body as T };
    }

    const shape = (body as { error?: ApiErrorShape } | undefined)?.error;
    return {
      ok: false,
      status: response.status,
      error: {
        code: shape?.code ?? `HTTP_${response.status}`,
        message:
          shape?.message ??
          response.statusText ??
          (language === 'ar' ? 'طلب غير ناجح' : 'Request failed'),
        ...(shape?.details !== undefined ? { details: shape.details } : {}),
        ...(shape?.requestId ? { requestId: shape.requestId } : {}),
      },
    };
  }

  async health(): Promise<ServerHealth> {
    const started = Date.now();
    try {
      const response = await this.raw('/readyz', { method: 'GET', timeoutMs: 4_000 });
      const body = (await response.json()) as { status?: string };
      return {
        reachable: true,
        status: body.status ?? 'unknown',
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        reachable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private adoptSession(data: RawSessionResponse): void {
    this.sessions.set({
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      user: data.user,
      permissions: data.permissions,
      accessTokenExpiresAt: Date.now() + data.accessTokenExpiresIn * 1000,
    });
    this.onSessionChanged(this.sessionState());
  }

  async login(payload: LoginPayload): Promise<ApiResponse<LoginResult>> {
    const language = payload.language ?? 'en';
    const response = await this.raw(`/api/v1/auth/login?lang=${language}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-terminal-id': this.terminalId,
        'x-language': language,
      },
      body: JSON.stringify({ username: payload.username, password: payload.password }),
    });

    const parsed = await this.parse<RawSessionResponse>(response, language);
    if (!parsed.ok) return parsed;

    const data = parsed.data!;
    this.adoptSession(data);

    return {
      ok: true,
      status: parsed.status,
      data: {
        user: data.user,
        permissions: data.permissions,
        accessTokenExpiresIn: data.accessTokenExpiresIn,
      },
    };
  }

  async changePassword(payload: ChangePasswordPayload): Promise<ApiResponse<LoginResult>> {
    const language = payload.language ?? 'en';
    if (!this.sessions.get()) {
      return {
        ok: false,
        status: 401,
        error: {
          code: 'UNAUTHENTICATED',
          message: language === 'ar' ? 'يجب تسجيل الدخول للمتابعة' : 'Please sign in to continue',
        },
      };
    }
    if (this.sessions.isExpired() && !(await this.refresh())) {
      return {
        ok: false,
        status: 401,
        error: {
          code: 'UNAUTHENTICATED',
          message:
            language === 'ar'
              ? 'انتهت الجلسة، يرجى تسجيل الدخول مرة أخرى'
              : 'Session expired, please sign in again',
        },
      };
    }

    const session = this.sessions.get();
    if (!session) {
      return {
        ok: false,
        status: 401,
        error: {
          code: 'UNAUTHENTICATED',
          message: language === 'ar' ? 'يجب تسجيل الدخول للمتابعة' : 'Please sign in to continue',
        },
      };
    }

    const response = await this.raw(`/api/v1/auth/change-password?lang=${language}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
        'x-terminal-id': this.terminalId,
        'x-language': language,
      },
      body: JSON.stringify({
        currentPassword: payload.currentPassword,
        newPassword: payload.newPassword,
      }),
    });

    const parsed = await this.parse<RawSessionResponse>(response, language);
    if (!parsed.ok) return parsed;

    const data = parsed.data!;
    this.adoptSession(data);

    return {
      ok: true,
      status: parsed.status,
      data: {
        user: data.user,
        permissions: data.permissions,
        accessTokenExpiresIn: data.accessTokenExpiresIn,
      },
    };
  }

  async logout(): Promise<void> {
    const session = this.sessions.get();
    if (session) {
      try {
        await this.raw('/api/v1/auth/logout', {
          method: 'POST',
          headers: { authorization: `Bearer ${session.accessToken}` },
          timeoutMs: 5_000,
        });
      } catch {
        // Logging out locally must succeed even if the server is unreachable.
      }
    }
    this.sessions.clear();
    this.onSessionChanged(this.sessionState());
  }

  sessionState(): SessionState {
    const session = this.sessions.get();
    return {
      authenticated: session !== null,
      user: session?.user ?? null,
      permissions: session?.permissions ?? [],
    };
  }

  /** Attempts a silent token refresh. Returns true when a new token is available. */
  private async refresh(): Promise<boolean> {
    return (await this.refreshOutcome()) === 'ok';
  }

  /** Like `refresh`, but tells a rejected token apart from an unreachable server. */
  private async refreshOutcome(): Promise<RefreshOutcome> {
    const session = this.sessions.get();
    if (!session) return 'rejected';

    try {
      const response = await this.raw('/api/v1/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
        timeoutMs: 8_000,
      });
      if (response.status >= 500) return 'unreachable';
      const parsed = await this.parse<RawSessionResponse>(response);
      if (!parsed.ok) {
        this.sessions.clear();
        this.onSessionChanged(this.sessionState());
        return 'rejected';
      }
      const data = parsed.data!;
      this.adoptSession(data);
      return 'ok';
    } catch {
      return 'unreachable';
    }
  }

  /**
   * Authenticated request. For the register's offline reads, a network
   * failure returns the last good answer (marked `stale`) instead of an error.
   */
  async request<T>(payload: ApiRequestPayload): Promise<ApiResponse<T>> {
    const file = this.cacheFile(payload);
    if (!file) return this.requestOnline<T>(payload);
    try {
      const response = await this.requestOnline<T>(payload);
      if (response.ok) this.saveOffline(file, response.data);
      return response;
    } catch (error) {
      const cached = this.readOffline<T>(file);
      if (cached === undefined) throw error;
      return { ok: true, status: 200, data: cached, stale: true };
    }
  }

  /** Authenticated request with a single transparent refresh-and-retry. */
  private async requestOnline<T>(payload: ApiRequestPayload): Promise<ApiResponse<T>> {
    const language = payload.query?.lang === 'ar' ? 'ar' : 'en';
    if (!this.sessions.get()) {
      return {
        ok: false,
        status: 401,
        error: {
          code: 'UNAUTHENTICATED',
          message: language === 'ar' ? 'يجب تسجيل الدخول' : 'Please sign in to continue',
        },
      };
    }

    if (this.sessions.isExpired()) {
      await this.refresh();
    }

    const send = async (): Promise<Response> => {
      const session = this.sessions.get();
      const url = new URL(`${this.baseUrl}/api/v1${payload.path}`);
      for (const [key, value] of Object.entries(payload.query ?? {})) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }

      return this.raw(url.pathname + url.search, {
        method: payload.method,
        headers: {
          'content-type': 'application/json',
          ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
          'x-terminal-id': this.terminalId,
          ...(payload.branchId ? { 'x-branch-id': payload.branchId } : {}),
        },
        ...(payload.body !== undefined ? { body: JSON.stringify(payload.body) } : {}),
      });
    };

    let response = await send();
    if (response.status === 401) {
      const refreshed = await this.refresh();
      if (refreshed) response = await send();
    }

    return this.parse<T>(response, language);
  }

  /** Restores a persisted refresh token at startup. */
  async restore(): Promise<boolean> {
    const persisted = this.sessions.loadPersisted();
    if (!persisted?.refreshToken) return false;

    this.sessions.set({
      accessToken: '',
      refreshToken: persisted.refreshToken,
      user: persisted.user
        ? { ...persisted.user, mustChangePassword: persisted.user.mustChangePassword ?? true }
        : {
            id: '',
            username: '',
            fullName: '',
            role: 'CASHIER',
            isActive: true,
            mustChangePassword: true,
          },
      permissions: [],
      accessTokenExpiresAt: 0,
    });

    const outcome = await this.refreshOutcome();
    if (outcome === 'ok') return true;
    // Offline at start-up: keep the signed-in cashier so the till can still
    // take cash orders. The token is refreshed as soon as the server answers;
    // a rejected token still signs the till out.
    const current = this.sessions.get();
    if (outcome === 'unreachable' && persisted.user && current && !current.user.mustChangePassword) {
      this.sessions.set({
        ...current,
        permissions: permissionsForRole(current.user.role as Parameters<typeof permissionsForRole>[0]),
      });
      return true;
    }
    this.sessions.clear();
    return false;
  }
}
