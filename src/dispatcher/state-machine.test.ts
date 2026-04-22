import { describe, expect, it } from 'vitest';

import { assertTransition } from '../db/notifications.js';

describe('notification state machine', () => {
  it('allows pending -> in_flight -> succeeded', () => {
    expect(() => assertTransition('pending', 'in_flight')).not.toThrow();
    expect(() => assertTransition('in_flight', 'succeeded')).not.toThrow();
  });

  it('allows pending -> in_flight -> retrying and retrying -> in_flight', () => {
    expect(() => assertTransition('pending', 'in_flight')).not.toThrow();
    expect(() => assertTransition('in_flight', 'retrying')).not.toThrow();
    expect(() => assertTransition('retrying', 'in_flight')).not.toThrow();
  });

  it('allows pending -> in_flight -> dead', () => {
    expect(() => assertTransition('pending', 'in_flight')).not.toThrow();
    expect(() => assertTransition('in_flight', 'dead')).not.toThrow();
  });

  it.each([
    ['pending', 'succeeded'],
    ['pending', 'retrying'],
    ['pending', 'dead'],
    ['retrying', 'dead'],
    ['succeeded', 'in_flight'],
    ['dead', 'retrying'],
  ] as const)('rejects illegal transition %s -> %s', (from, to) => {
    expect(() => assertTransition(from, to)).toThrow(`Illegal notification transition: ${from} -> ${to}`);
  });
});
