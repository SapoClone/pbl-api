import { Injectable } from '@nestjs/common';
import { lookup as dnsLookup } from 'node:dns';
import type { IncomingHttpHeaders } from 'node:http';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import {
  readWooCommerceConfig,
  type WooCommerceProviderConfig,
} from '../../config/integration.config';
import {
  IntegrationDomainError,
  IntegrationDomainErrorCode,
} from '../../domain/integration-domain';

export interface WooCommerceCredentials {
  consumerKey: string;
  consumerSecret: string;
}

export interface WooCommerceReply {
  status: number;
  headers: IncomingHttpHeaders;
  body: unknown;
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** True for an address a public store can never have: loopback, private, link-local (cloud metadata), CGNAT, unspecified. */
export function isNonPublicAddress(address: string): boolean {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const ip = mapped ? mapped[1] : address.toLowerCase();
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (isIP(ip) === 6) {
    return (
      ip === '::' ||
      ip === '::1' ||
      /^f[cd]/.test(ip) ||
      /^fe[89ab]/.test(ip) ||
      ip.startsWith('ff')
    );
  }
  return true;
}

/**
 * The store URL is typed by a tenant and this service then calls it, so it is checked: https only, no credentials in
 * the URL, no query, and the host must resolve to a public address (checked again when the socket connects).
 * Returns the canonical base: lowercase origin plus any sub-folder WordPress lives in, without a trailing slash and
 * without a pasted `/wp-admin` or `/wp-json` tail.
 */
export function normalizeSiteUrl(
  input: string,
  config: Pick<
    WooCommerceProviderConfig,
    'allowInsecureHttp'
  > = readWooCommerceConfig(),
): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new IntegrationDomainError(
      IntegrationDomainErrorCode.VALIDATION_ERROR,
      'siteUrl is not a valid URL',
      422,
    );
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(config.allowInsecureHttp && url.protocol === 'http:')) {
    throw new IntegrationDomainError(
      IntegrationDomainErrorCode.VALIDATION_ERROR,
      'siteUrl must use https:// (WooCommerce keys are only safe over TLS)',
      422,
    );
  }
  if (url.username || url.password) {
    throw new IntegrationDomainError(
      IntegrationDomainErrorCode.VALIDATION_ERROR,
      'siteUrl must not contain credentials',
      422,
    );
  }
  const path = url.pathname
    .replace(/\/(wp-admin|wp-json|wp-login\.php)(\/.*)?$/i, '')
    .replace(/\/+$/, '');
  return `${url.protocol}//${url.host.toLowerCase()}${path}`;
}

@Injectable()
export class WooCommerceHttpClient {
  readonly config: WooCommerceProviderConfig = readWooCommerceConfig();

  /** A WooCommerce REST call with Basic auth. Redirects are not followed and the connection is checked against private ranges. */
  request(params: {
    siteBase: string;
    credentials: WooCommerceCredentials;
    path: string;
    method?: 'GET' | 'POST' | 'DELETE' | 'PUT';
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  }): Promise<WooCommerceReply> {
    const url = new URL(`${params.siteBase}${params.path}`);
    // Node skips `lookup` for an IP literal, so check it here
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (
      !this.config.allowPrivateHosts &&
      isIP(literal) !== 0 &&
      isNonPublicAddress(literal)
    ) {
      return Promise.reject(
        new IntegrationDomainError(
          IntegrationDomainErrorCode.VALIDATION_ERROR,
          `siteUrl host ${url.hostname} is a non-public address`,
          422,
        ),
      );
    }
    for (const [key, value] of Object.entries(params.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const payload =
      params.body === undefined ? undefined : JSON.stringify(params.body);
    const auth = Buffer.from(
      `${params.credentials.consumerKey}:${params.credentials.consumerSecret}`,
    ).toString('base64');
    const transport = url.protocol === 'https:' ? https : http;

    return new Promise<WooCommerceReply>((resolve, reject) => {
      const req = transport.request(
        url,
        {
          method: params.method ?? 'GET',
          timeout: this.config.httpTimeoutMs,
          lookup: this.guardedLookup,
          headers: {
            Authorization: `Basic ${auth}`,
            Accept: 'application/json',
            'User-Agent': 'pbl-integration/1.0',
            ...(payload
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              req.destroy(new Error('WooCommerce response is too large'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              // not JSON (an HTML error page): the caller reads the status
            }
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body,
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (error) => {
        reject(
          error instanceof IntegrationDomainError
            ? error
            : new IntegrationDomainError(
                IntegrationDomainErrorCode.PROVIDER_UNAVAILABLE,
                `WooCommerce store ${url.host} is unreachable: ${error.message}`,
                503,
              ),
        );
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  /** Same as `request` but a refusal becomes a domain error the API layer can answer with */
  async requestOk(
    params: Parameters<WooCommerceHttpClient['request']>[0],
  ): Promise<WooCommerceReply> {
    const reply = await this.request(params);
    if (reply.status >= 200 && reply.status < 300) return reply;
    if (reply.status === 401 || reply.status === 403) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.CHANNEL_AUTHORIZATION_FAILED,
        'WooCommerce rejected the consumer key and secret (they need Read/Write access)',
        401,
      );
    }
    if (reply.status === 404) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.PROVIDER_UNAVAILABLE,
        `WooCommerce REST API not found at ${params.siteBase}${params.path} (is WooCommerce active and are pretty permalinks on?)`,
        503,
      );
    }
    if (reply.status === 429) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.PROVIDER_RATE_LIMITED,
        'WooCommerce store answered 429 Too Many Requests',
        429,
      );
    }
    throw new IntegrationDomainError(
      IntegrationDomainErrorCode.PROVIDER_UNAVAILABLE,
      `WooCommerce store answered HTTP ${reply.status}`,
      503,
    );
  }

  /** Resolves the host and refuses a non-public address, at connect time so a DNS answer cannot change in between */
  private readonly guardedLookup = (
    hostname: string,
    options: { all?: boolean } | undefined,
    callback: (
      error: Error | null,
      address?: string | { address: string; family: number }[],
      family?: number,
    ) => void,
  ): void => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) return callback(error);
      if (
        !this.config.allowPrivateHosts &&
        addresses.some((a) => isNonPublicAddress(a.address))
      ) {
        return callback(
          new IntegrationDomainError(
            IntegrationDomainErrorCode.VALIDATION_ERROR,
            `siteUrl host ${hostname} resolves to a non-public address`,
            422,
          ),
        );
      }
      if (options?.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}
