import type { BackoffPolicy, ErrorKind, RetryDecision } from '../lib/types.js';

function computeExponentialDelayMs(
  attempt: number,
  backoffPolicy: BackoffPolicy,
  baseDelayMs?: number,
): number {
  const initial = baseDelayMs ?? backoffPolicy.initialMs;
  const power = Math.max(0, attempt - 1);
  const computed = Math.round(initial * backoffPolicy.factor ** power);
  return Math.min(computed, backoffPolicy.maxMs);
}

function parseRetryAfterHeader(headerValue?: string): number | undefined {
  if (headerValue === undefined || headerValue.trim() === '') {
    return undefined;
  }

  const asSeconds = Number.parseInt(headerValue, 10);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return asSeconds * 1000;
  }

  const asDate = Date.parse(headerValue);
  if (Number.isNaN(asDate)) {
    return undefined;
  }

  const delayMs = asDate - Date.now();
  return delayMs > 0 ? delayMs : 0;
}

export function decideRetry(
  errorKind: ErrorKind,
  attempt: number,
  maxAttempts: number,
  backoffPolicy: BackoffPolicy,
  retryAfterHeader?: string,
  statusCode?: number,
): RetryDecision {
  if (errorKind === 'succeeded') {
    return { kind: 'succeeded' };
  }

  const retryable =
    errorKind === 'network_timeout' || errorKind === 'dns' || errorKind === '5xx' || errorKind === '429';

  if (!retryable) {
    if (errorKind === '2xx_contract_fail') {
      return { kind: 'dead', reason: 'contract_mismatch' };
    }

    const permanentStatus = statusCode ?? 400;
    return { kind: 'dead', reason: `permanent_${permanentStatus}` };
  }

  if (attempt + 1 > maxAttempts) {
    return { kind: 'dead', reason: 'max_attempts_exceeded' };
  }

  if (errorKind === '429') {
    const retryAfterDelayMs = parseRetryAfterHeader(retryAfterHeader);
    if (retryAfterDelayMs !== undefined) {
      return { kind: 'retry', delayMs: retryAfterDelayMs };
    }
  }

  const baseDelayMs = errorKind === 'dns' ? Math.max(backoffPolicy.initialMs, 5 * 60 * 1000) : undefined;
  return {
    kind: 'retry',
    delayMs: computeExponentialDelayMs(attempt, backoffPolicy, baseDelayMs),
  };
}
