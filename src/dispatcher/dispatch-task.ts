import { classifyCaughtError, classifyHttpResult } from '../lib/errors.js';
import { logger, redactByPaths } from '../lib/logger.js';
import type { DispatchError, Notification, Provider } from '../lib/types.js';
import { markDead, markRetrying, markSucceeded } from '../db/notifications.js';
import { dispatchHttpRequest } from './http-client.js';
import type { ProviderCircuit } from './circuit.js';
import { metricsRegistry } from './metrics.js';
import { decideRetry } from './retry-policy.js';
import { renderBody, renderHeaders, renderUrl } from './template.js';

function buildLastError(error: DispatchError): Record<string, unknown> {
  return {
    error_class: error.kind,
    message: error.message,
    status: error.statusCode ?? null,
    headers: error.headers ?? null,
    body_preview: error.bodyPreview ?? null,
    reason: error.reason ?? null,
  };
}

export async function dispatchTask(params: {
  notification: Notification;
  provider: Provider;
  circuit: ProviderCircuit;
}): Promise<void> {
  const startedAt = Date.now();
  const url = renderUrl(params.provider, params.notification.payload);
  const headers = renderHeaders(params.provider, params.notification.payload);
  headers['Idempotency-Key'] = params.notification.idempotencyKey;
  headers['X-Trace-Id'] = params.notification.traceId;

  const body = renderBody(params.provider, params.notification.payload);
  let classifiedError: DispatchError;

  try {
    const response = await dispatchHttpRequest({
      method: params.provider.method,
      url,
      headers,
      body,
      timeoutMs: params.provider.timeoutMs,
    });
    metricsRegistry.incrementHttpStatus(params.provider.id, response.status);
    classifiedError = classifyHttpResult(response, true);
  } catch (error) {
    classifiedError = classifyCaughtError(error);
  }

  try {
    const decision = decideRetry(
      classifiedError.kind,
      params.notification.attempts,
      params.provider.maxAttempts,
      params.provider.backoffPolicy,
      classifiedError.retryAfterHeader,
      classifiedError.statusCode,
    );

    if (decision.kind === 'succeeded') {
      await markSucceeded(params.notification.id);
      params.circuit.recordSuccess(params.provider.id);
      return;
    }

    if (decision.kind === 'retry') {
      await markRetrying(
        params.notification.id,
        new Date(Date.now() + decision.delayMs),
        buildLastError(classifiedError),
      );
    } else {
      await markDead(params.notification.id, buildLastError(classifiedError));
      logger.error({
        trace_id: params.notification.traceId,
        idempotency_key: params.notification.idempotencyKey,
        provider_id: params.provider.id,
        alert_severity:
          classifiedError.statusCode === 401 || classifiedError.statusCode === 403 ? 'P1' : 'P2',
        reason: classifiedError.reason ?? 'max_attempts_exceeded',
      }, 'notification_dead_lettered');
    }

    if (classifiedError.kind !== '429') {
      params.circuit.recordFailure(params.provider.id, classifiedError.kind);
    }
  } finally {
    const durationMs = Date.now() - startedAt;
    metricsRegistry.recordDispatchDuration(params.provider.id, durationMs);
    logger.info({
      trace_id: params.notification.traceId,
      idempotency_key: params.notification.idempotencyKey,
      provider_id: params.provider.id,
      attempt: params.notification.attempts,
      result: classifiedError?.kind ?? 'succeeded',
      status_code: classifiedError?.statusCode ?? null,
      duration_ms: durationMs,
      url,
      payload: redactByPaths(params.notification.payload, params.provider.logRedactPaths),
    });
  }
}
