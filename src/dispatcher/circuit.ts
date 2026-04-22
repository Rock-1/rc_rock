import type { ErrorKind } from '../lib/types.js';
import { logger } from '../lib/logger.js';

const FAILURE_THRESHOLD = 5;
const SOFT_PAUSE_MS = 120_000;

type ProviderCircuitState = {
  consecutiveFailures: number;
  softPauseUntil: number | null;
};

export class ProviderCircuit {
  private readonly states = new Map<string, ProviderCircuitState>();

  recordSuccess(providerId: string): void {
    this.states.set(providerId, {
      consecutiveFailures: 0,
      softPauseUntil: null,
    });
  }

  recordFailure(providerId: string, kind: ErrorKind): void {
    if (kind === '429') {
      return;
    }

    const current = this.getState(providerId);
    const consecutiveFailures = current.consecutiveFailures + 1;
    const enteringSoftPause =
      consecutiveFailures >= FAILURE_THRESHOLD
      && (current.softPauseUntil === null || current.softPauseUntil <= Date.now());
    const softPauseUntil =
      consecutiveFailures >= FAILURE_THRESHOLD ? Date.now() + SOFT_PAUSE_MS : current.softPauseUntil;

    this.states.set(providerId, {
      consecutiveFailures,
      softPauseUntil,
    });

    if (enteringSoftPause && softPauseUntil !== null) {
      logger.warn({
        provider_id: providerId,
        alert_severity: 'P2',
        consecutive_failures: consecutiveFailures,
        soft_pause_until: new Date(softPauseUntil).toISOString(),
      }, 'provider_soft_paused');
    }
  }

  isPaused(providerId: string, now: Date): boolean {
    const state = this.getState(providerId);
    return state.softPauseUntil !== null && state.softPauseUntil > now.getTime();
  }

  shouldProbeSingleTask(providerId: string, now: Date): boolean {
    const state = this.getState(providerId);
    return state.softPauseUntil !== null && state.softPauseUntil <= now.getTime();
  }

  getState(providerId: string): ProviderCircuitState {
    return this.states.get(providerId) ?? {
      consecutiveFailures: 0,
      softPauseUntil: null,
    };
  }

  softPausedGauge(providerId: string, now: Date): 0 | 1 {
    return this.isPaused(providerId, now) ? 1 : 0;
  }
}
