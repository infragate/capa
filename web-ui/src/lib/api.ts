export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

declare global {
  interface Window {
    __CAPA_AUTH_TOKEN__?: string;
  }
}

export function apiAuthHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const token = typeof window !== 'undefined' ? window.__CAPA_AUTH_TOKEN__ : undefined;
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

/** What a save would start running, for the user to confirm (server 409). */
export interface SurfaceConfirmation {
  fingerprint: string;
  /** The executable surface, one item per line (same text `capa install` prints). */
  surface: string;
}

/** Header the server reads to accept a confirmed executable surface. */
export const CONFIRM_SURFACE_HEADER = 'X-Capa-Confirm-Surface';

type SurfaceConfirmer = (confirmation: SurfaceConfirmation) => Promise<boolean>;
let confirmSurface: SurfaceConfirmer | null = null;

/** Register the dialog that asks before a save runs new commands. */
export function setSurfaceConfirmer(fn: SurfaceConfirmer | null): void {
  confirmSurface = fn;
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const headers = apiAuthHeaders(options?.headers);
  let res = await fetch(url, { ...options, headers });
  if (res.status === 409 && confirmSurface) {
    const body = await res.clone().json().catch(() => null);
    if (body?.needsConfirmation && typeof body.fingerprint === 'string') {
      const ok = await confirmSurface({ fingerprint: body.fingerprint, surface: String(body.surface ?? '') });
      if (!ok) throw new ApiError(409, 'Not saved: the change needs confirmation.');
      headers.set(CONFIRM_SURFACE_HEADER, body.fingerprint);
      res = await fetch(url, { ...options, headers });
    }
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    // Surface server-supplied { error: "..." } messages when present.
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.error === 'string') {
        throw new ApiError(res.status, parsed.error);
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
    }
    throw new ApiError(res.status, text);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  return res.json();
}

export const api = {
  get: <T>(url: string) => request<T>(url),

  post: <T>(url: string, body?: unknown) =>
    request<T>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),

  put: <T>(url: string, body?: unknown) =>
    request<T>(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),

  patch: <T>(url: string, body?: unknown) =>
    request<T>(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),

  delete: <T>(url: string) =>
    request<T>(url, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    }),
};
