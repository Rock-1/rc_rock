import { DispatchError, type ErrorKind, type HttpResponsePreview } from './types.js';

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function asError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(String(error));
}

function getErrorCode(error: Error): string | undefined {
  const withCode = error as Error & { code?: string; cause?: unknown };
  if (typeof withCode.code === 'string') {
    return withCode.code;
  }
  if (withCode.cause instanceof Error) {
    return getErrorCode(withCode.cause);
  }
  return undefined;
}

export function classifyCaughtError(error: unknown): DispatchError {
  if (error instanceof DispatchError) {
    return error;
  }

  const original = asError(error);
  const code = getErrorCode(original);

  if (code !== undefined && DNS_CODES.has(code)) {
    return new DispatchError({
      kind: 'dns',
      message: original.message,
      cause: error,
    });
  }

  if (
    code !== undefined && TIMEOUT_CODES.has(code)
      || original.name === 'AbortError'
      || original.name === 'TimeoutError'
  ) {
    return new DispatchError({
      kind: 'network_timeout',
      message: original.message,
      cause: error,
    });
  }

  return new DispatchError({
    kind: 'network_timeout',
    message: original.message,
    cause: error,
  });
}

export function classifyHttpResult(
  response: HttpResponsePreview,
  contractPassed = response.status >= 200 && response.status < 300,
): DispatchError {
  const retryAfterHeader = response.headers['retry-after'];
  const statusCode = response.status;

  if (statusCode >= 200 && statusCode < 300) {
    if (contractPassed) {
      return new DispatchError({
        kind: 'succeeded',
        message: 'Dispatch succeeded',
        statusCode,
        headers: response.headers,
        bodyPreview: response.bodyPreview,
      });
    }

    return new DispatchError({
      kind: '2xx_contract_fail',
      message: 'Provider returned 2xx but failed contract',
      statusCode,
      headers: response.headers,
      bodyPreview: response.bodyPreview,
      reason: 'contract_mismatch',
    });
  }

  if (statusCode === 429) {
    return new DispatchError({
      kind: '429',
      message: 'Provider rate limited the request',
      statusCode,
      headers: response.headers,
      bodyPreview: response.bodyPreview,
      retryAfterHeader,
    });
  }

  if (statusCode >= 500) {
    return new DispatchError({
      kind: '5xx',
      message: `Provider returned ${statusCode}`,
      statusCode,
      headers: response.headers,
      bodyPreview: response.bodyPreview,
    });
  }

  if (statusCode >= 400) {
    return new DispatchError({
      kind: '4xx_permanent',
      message: `Provider returned ${statusCode}`,
      statusCode,
      headers: response.headers,
      bodyPreview: response.bodyPreview,
      reason: `permanent_${statusCode}`,
    });
  }

  return new DispatchError({
    kind: 'network_timeout',
    message: `Unexpected provider response status: ${statusCode}`,
    statusCode,
    headers: response.headers,
    bodyPreview: response.bodyPreview,
  });
}

export function errorKind(error: DispatchError): ErrorKind {
  return error.kind;
}
