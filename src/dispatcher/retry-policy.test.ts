import { describe, expect, it } from 'vitest';

import { decideRetry } from './retry-policy.js';

const backoffPolicy = {
  initialMs: 60_000,
  factor: 5,
  maxMs: 43_200_000,
};

describe('decideRetry', () => {
  it('timeout retries with exponential backoff', () => {
    expect(decideRetry('network_timeout', 1, 6, backoffPolicy)).toEqual({
      kind: 'retry',
      delayMs: 60_000,
    });
  });

  it('dns retries with a longer first backoff', () => {
    expect(decideRetry('dns', 1, 6, backoffPolicy)).toEqual({
      kind: 'retry',
      delayMs: 300_000,
    });
  });

  it('5xx retries with exponential backoff', () => {
    expect(decideRetry('5xx', 2, 6, backoffPolicy)).toEqual({
      kind: 'retry',
      delayMs: 300_000,
    });
  });

  it('429 uses Retry-After when present', () => {
    expect(decideRetry('429', 1, 6, backoffPolicy, '120')).toEqual({
      kind: 'retry',
      delayMs: 120_000,
    });
  });

  it('429 falls back to exponential backoff when Retry-After is absent', () => {
    expect(decideRetry('429', 1, 6, backoffPolicy)).toEqual({
      kind: 'retry',
      delayMs: 60_000,
    });
  });

  it.each([
    [400, 'permanent_400'],
    [401, 'permanent_401'],
    [403, 'permanent_403'],
    [404, 'permanent_404'],
    [422, 'permanent_422'],
  ])('permanent %i becomes dead', (statusCode, reason) => {
    expect(decideRetry('4xx_permanent', 1, 6, backoffPolicy, undefined, statusCode)).toEqual({
      kind: 'dead',
      reason,
    });
  });

  it('2xx contract mismatch becomes dead', () => {
    expect(decideRetry('2xx_contract_fail', 1, 6, backoffPolicy)).toEqual({
      kind: 'dead',
      reason: 'contract_mismatch',
    });
  });

  it('success stays succeeded', () => {
    expect(decideRetry('succeeded', 1, 6, backoffPolicy)).toEqual({
      kind: 'succeeded',
    });
  });

  it.each(['network_timeout', 'dns', '5xx', '429'] as const)(
    'retryable %s becomes dead once attempt reaches max_attempts',
    (kind) => {
      expect(decideRetry(kind, 6, 6, backoffPolicy)).toEqual({
        kind: 'dead',
        reason: 'max_attempts_exceeded',
      });
    },
  );
});
