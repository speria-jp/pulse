import type { Config } from "./config.js";

// Thin HTTP client for the consumer API.
// stdout is reserved for data, so diagnostics go to stderr.

export type ApiResponse<T = unknown> =
  | {
      ok: true;
      status: number;
      data: T;
    }
  | {
      ok: false;
      status: number;
      error: { code: string; message: string };
    };

// Event IDs reach here from the command line (`pulse ack <id>`), so they are
// interpolated into a URL path, not built from it. Without encoding, an id
// containing `/`, `?`, or `#` silently addresses a different endpoint than the one
// the method name promises.
const segment = (value: string): string => encodeURIComponent(value);

export const createApiClient = (config: Config) => {
  const base = config.endpoint.replace(/\/$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.credential}`,
    "Content-Type": "application/json",
  };

  const request = async <T = unknown>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      extraHeaders?: Record<string, string>;
      params?: Record<string, string>;
      /** Target inbox; defaults to the config's inbox (cli.md §4.3) */
      inbox?: string;
    },
  ): Promise<ApiResponse<T>> => {
    let url = `${base}${path}`;
    const search = new URLSearchParams(
      Object.entries({
        inbox: options?.inbox ?? config.inbox,
        ...options?.params,
      }).filter(([, v]) => v !== undefined),
    );
    const qs = search.toString();
    if (qs) url += `?${qs}`;

    const res = await fetch(url, {
      method,
      headers: { ...headers, ...options?.extraHeaders },
      body: options?.body ? JSON.stringify(options.body) : undefined,
    });

    // Parse via text so empty bodies (204 or void responses from older Workers) don't crash
    const text = await res.text();
    let data: T;
    try {
      // try-ok: non-JSON responses are converted to status-based errors below
      data = (text ? JSON.parse(text) : {}) as T;
    } catch {
      if (res.ok) {
        throw new Error(`API response is not JSON (${res.status}): ${text.slice(0, 200)}`);
      }
      data = { code: "internal", message: `HTTP ${res.status}: ${text.slice(0, 200)}` } as T;
    }

    if (res.ok) {
      return { ok: true, status: res.status, data };
    }

    return {
      ok: false,
      status: res.status,
      error: data as unknown as { code: string; message: string },
    };
  };

  return {
    listAvailable: (max?: number, inbox?: string) =>
      request("GET", "/events", {
        params: max !== undefined ? { max: String(max) } : {},
        ...(inbox !== undefined ? { inbox } : {}),
      }),

    claim: (eventId: string, leaseDuration?: number) =>
      request("POST", `/events/${segment(eventId)}/claim`, {
        body: leaseDuration ? { lease_duration_seconds: leaseDuration } : {},
      }),

    claimNext: (max?: number, leaseDuration?: number) =>
      request("POST", "/events/claim-next", {
        body: { max, lease_duration_seconds: leaseDuration },
      }),

    ack: (eventId: string, leaseId: string) =>
      request("POST", `/events/${segment(eventId)}/ack`, {
        extraHeaders: { "X-Lease-Id": leaseId },
      }),

    retry: (eventId: string, leaseId: string, delaySeconds?: number) =>
      request("POST", `/events/${segment(eventId)}/retry`, {
        extraHeaders: { "X-Lease-Id": leaseId },
        body: delaySeconds !== undefined ? { delay_seconds: delaySeconds } : {},
      }),

    // Metadata only, and looked up by key — filtering a peek window could only ever
    // find the oldest N events (api.md §3).
    getEvent: (eventId: string, inbox?: string) =>
      request("GET", `/events/${segment(eventId)}`, inbox !== undefined ? { inbox } : {}),

    peek: (max?: number, status?: string, inbox?: string) =>
      request("GET", "/events/peek", {
        params: {
          ...(max !== undefined ? { max: String(max) } : {}),
          ...(status ? { status } : {}),
        },
        ...(inbox !== undefined ? { inbox } : {}),
      }),
  };
};

export type ApiClient = ReturnType<typeof createApiClient>;
