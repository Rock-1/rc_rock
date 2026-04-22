import { request } from 'undici';

import { classifyCaughtError } from '../lib/errors.js';
import type { HttpResponsePreview } from '../lib/types.js';

const BODY_PREVIEW_BYTES = 2048;
type UndiciRequestOptions = NonNullable<Parameters<typeof request>[1]>;

function normalizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const entries = Object.entries(headers).flatMap(([key, value]) => {
    if (value === undefined) {
      return [];
    }
    if (Array.isArray(value)) {
      return [[key.toLowerCase(), value.join(', ')]];
    }
    return [[key.toLowerCase(), value]];
  });

  return Object.fromEntries(entries);
}

export async function dispatchHttpRequest(params: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}): Promise<HttpResponsePreview> {
  try {
    const response = await request(params.url, {
      method: params.method as UndiciRequestOptions['method'],
      headers: params.headers,
      body: params.body,
      signal: AbortSignal.timeout(params.timeoutMs),
      headersTimeout: params.timeoutMs,
      bodyTimeout: params.timeoutMs,
    });

    const bodyText = await response.body.text();
    return {
      status: response.statusCode,
      headers: normalizeHeaders(response.headers),
      bodyPreview: bodyText.slice(0, BODY_PREVIEW_BYTES),
    };
  } catch (error) {
    throw classifyCaughtError(error);
  }
}
