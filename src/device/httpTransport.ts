import { logger } from '@/logging/logger';

import type { QueryParams } from './esp32Protocol';
import { DeviceError } from './types';

const SOURCE = 'http';

/** The slice of `fetch` this transport uses, so tests can supply their own. */
export interface HttpResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal },
) => Promise<HttpResponseLike>;

export interface HttpTransportOptions {
  /** Origin of the device API, e.g. `http://192.168.4.1`. */
  baseUrl: string;
  timeoutMs: number;
  /** Defaults to the platform `fetch`. */
  fetch?: FetchLike;
}

export interface RequestOptions {
  params?: QueryParams;
  /** Skip the start/completion entries for routine requests. Failures are always logged. */
  quiet?: boolean;
}

const trimSlashes = (baseUrl: string) => baseUrl.replace(/\/+$/, '');

/** `/api/control?fan=70&pump=1` — the part of a request worth logging. */
export function buildEndpoint(path: string, params?: QueryParams): string {
  const query = Object.entries(params ?? {})
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
  return query ? `${path}?${query}` : path;
}

export const buildUrl = (baseUrl: string, path: string, params?: QueryParams) =>
  `${trimSlashes(baseUrl)}${buildEndpoint(path, params)}`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The one place the app performs device HTTP. Every request is a GET that must answer with
 * JSON inside the timeout; anything else becomes a `DeviceError`. Nothing is ever substituted
 * for a failed response.
 */
export class HttpTransport {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private requestCount = 0;

  constructor(options: HttpTransportOptions) {
    this.baseUrl = trimSlashes(options.baseUrl);
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  }

  /** Resolves with the parsed JSON body. The caller still has to validate its shape. */
  async getJson(path: string, options: RequestOptions = {}): Promise<unknown> {
    const { params, quiet = false } = options;
    const id = ++this.requestCount;
    const endpoint = buildEndpoint(path, params);
    const startedAt = Date.now();
    if (!quiet) logger.debug(SOURCE, 'Request started', { id, method: 'GET', endpoint });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const fail = (error: DeviceError, status?: number) => {
      logger.error(SOURCE, 'Request failed', {
        id,
        endpoint,
        code: error.code,
        status,
        detail: error.detail,
        durationMs: Date.now() - startedAt,
      });
      return error;
    };

    try {
      let response: HttpResponseLike;
      let text: string;
      try {
        response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        text = await response.text();
      } catch (error) {
        if (timedOut) {
          throw fail(new DeviceError('TIMEOUT', "The cooler didn't respond in time.", `no answer in ${this.timeoutMs} ms`));
        }
        throw fail(new DeviceError('UNREACHABLE', "Couldn't reach the cooler.", messageOf(error)));
      }

      if (!response.ok) {
        throw fail(
          new DeviceError('HTTP_ERROR', 'The cooler reported an error.', `HTTP ${response.status}: ${text.slice(0, 120)}`),
          response.status,
        );
      }

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw fail(
          new DeviceError(
            'MALFORMED_RESPONSE',
            'The cooler sent a response this app does not understand.',
            `invalid JSON: ${text.slice(0, 120)}`,
          ),
          response.status,
        );
      }

      if (!quiet) {
        logger.debug(SOURCE, 'Request completed', {
          id,
          endpoint,
          status: response.status,
          durationMs: Date.now() - startedAt,
        });
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}
