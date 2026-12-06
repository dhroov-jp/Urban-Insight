export function normalizeApiBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl ?? '').replace(/\/+$/, '');
}

export const API_BASE_URL = normalizeApiBaseUrl(import.meta.env?.VITE_API_BASE_URL);
export const SESSION_HEADER = 'X-UrbanInsight-Session-ID';

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

interface PendingRequest {
  controller: AbortController;
  promise: Promise<unknown>;
  consumers: number;
}

const pendingRequests = new Map<string, PendingRequest>();
let anonymousSessionIdProvider: (() => string | null) | null = null;

export function setAnonymousSessionIdProvider(provider: (() => string | null) | null): void {
  anonymousSessionIdProvider = provider;
}

export function getAnonymousSessionId(): string | null {
  return anonymousSessionIdProvider ? anonymousSessionIdProvider() : null;
}

export function apiUrl(path: string, baseUrl = API_BASE_URL): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return `${normalizedBase}${path.startsWith('/') ? path : `/${path}`}`;
}

export function apiRequestKey(path: string, init: RequestInit = {}, baseUrl = API_BASE_URL): string {
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? init.body : '';
  return `${method}:${apiUrl(path, baseUrl)}:${body}`;
}

function abortError(): Error {
  return new DOMException('The request was cancelled.', 'AbortError');
}

function errorMessage(payload: unknown, fallback: string): { message: string; code?: string } {
  if (!payload || typeof payload !== 'object') return { message: fallback };
  const record = payload as Record<string, unknown>;
  const detail = record.detail;
  if (typeof detail === 'string') return { message: detail };
  if (detail && typeof detail === 'object') {
    const detailRecord = detail as Record<string, unknown>;
    if (typeof detailRecord.message === 'string') {
      return {
        message: detailRecord.message,
        code: typeof detailRecord.code === 'string' ? detailRecord.code : undefined,
      };
    }
  }
  return {
    message: typeof record.message === 'string' ? record.message : fallback,
    code: typeof record.code === 'string' ? record.code : undefined,
  };
}

async function parseResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let payload: unknown;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      if (response.ok) throw new ApiRequestError('The API returned an invalid JSON response.', response.status);
      payload = undefined;
    }
  }

  if (!response.ok) {
    const fallback = `API request failed (${response.status}${response.statusText ? ` ${response.statusText}` : ''}).`;
    const { message, code } = errorMessage(payload, fallback);
    throw new ApiRequestError(message, response.status, code);
  }

  return payload as T;
}

async function executeRequest<T>(
  path: string,
  init: RequestInit,
  controller: AbortController,
  timeoutMs: number,
): Promise<T> {
  const url = apiUrl(path);
  let didTimeout = false;
  const timeout = globalThis.setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, { credentials: 'include', ...init, signal: controller.signal });
    return await parseResponse<T>(response);
  } catch (error) {
    if (error instanceof ApiRequestError) throw error;
    if (didTimeout) {
      throw new ApiRequestError(`The API request timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`);
    }
    if (controller.signal.aborted) throw abortError();
    throw new ApiRequestError('Unable to reach the API service. Check your connection or backend configuration.');
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

function releaseRequest(key: string, pending: PendingRequest): void {
  pending.consumers -= 1;
  if (pending.consumers === 0 && pendingRequests.get(key) === pending) {
    pendingRequests.delete(key);
    pending.controller.abort();
  }
}

function waitForRequest<T>(key: string, pending: PendingRequest, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  pending.consumers += 1;

  if (!signal) {
    return pending.promise.then(
      value => {
        releaseRequest(key, pending);
        return value as T;
      },
      error => {
        releaseRequest(key, pending);
        throw error;
      },
    );
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseRequest(key, pending);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });

    pending.promise.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal.aborted) {
          releaseRequest(key, pending);
          reject(abortError());
          return;
        }
        releaseRequest(key, pending);
        resolve(value as T);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal.aborted) {
          releaseRequest(key, pending);
          reject(abortError());
          return;
        }
        releaseRequest(key, pending);
        reject(error);
      },
    );
  });
}

export function requestJson<T>(
  path: string,
  init: RequestInit = {},
  options: { timeoutMs?: number } = {},
): Promise<T> {
  if (init.signal?.aborted) return Promise.reject(abortError());
  const sessionId = getAnonymousSessionId();
  const headers = new Headers(init.headers);
  if (sessionId && !headers.has(SESSION_HEADER)) {
    headers.set(SESSION_HEADER, sessionId);
  }
  const requestInit = { ...init, headers };
  const baseKey = apiRequestKey(path, requestInit);
  const effectiveSession = headers.get(SESSION_HEADER);
  const isMultipart = typeof FormData !== 'undefined' && init.body instanceof FormData;
  const key = isMultipart || init.cache === 'no-store'
    ? `${baseKey}:unique:${crypto.randomUUID()}`
    : effectiveSession
      ? `${baseKey}:session:${effectiveSession}`
      : baseKey;

  let pending = pendingRequests.get(key);
  if (!pending) {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 10_000;
    const created: PendingRequest = {
      controller,
      promise: Promise.resolve(),
      consumers: 0,
    };
    created.promise = executeRequest<T>(path, requestInit, controller, timeoutMs).finally(() => {
      if (pendingRequests.get(key) === created) pendingRequests.delete(key);
    });
    pending = created;
    pendingRequests.set(key, pending);
  }

  return waitForRequest<T>(key, pending, init.signal ?? undefined);
}
