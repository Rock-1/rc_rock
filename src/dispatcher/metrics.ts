import type { QueueDepthSnapshot, TaskStatus } from '../lib/types.js';

function key(parts: Record<string, string>): string {
  return Object.entries(parts)
    .map(([label, value]) => `${label}=${value}`)
    .sort()
    .join('|');
}

function labels(parts: Record<string, string>): string {
  const entries = Object.entries(parts).sort(([a], [b]) => a.localeCompare(b));
  return entries.map(([label, value]) => `${label}="${value}"`).join(',');
}

type DurationEntry = {
  sumSeconds: number;
  count: number;
};

const DURATION_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, Number.POSITIVE_INFINITY] as const;

export class MetricsRegistry {
  private readonly notificationCounters = new Map<string, number>();
  private readonly notificationLabels = new Map<string, { provider: string; status: TaskStatus }>();
  private readonly dispatchDurations = new Map<string, DurationEntry>();
  private readonly dispatchLabels = new Map<string, { provider: string }>();
  private readonly durationBuckets = new Map<string, number>();
  private readonly durationBucketLabels = new Map<string, { provider: string; le: string }>();
  private readonly httpStatusCounters = new Map<string, number>();
  private readonly httpStatusLabels = new Map<string, { provider: string; status: string }>();
  private readonly providerSoftPaused = new Map<string, number>();

  incrementNotification(provider: string, status: TaskStatus): void {
    const metricKey = key({ provider, status });
    this.notificationCounters.set(metricKey, (this.notificationCounters.get(metricKey) ?? 0) + 1);
    this.notificationLabels.set(metricKey, { provider, status });
  }

  recordDispatchDuration(provider: string, durationMs: number): void {
    const metricKey = key({ provider });
    const current = this.dispatchDurations.get(metricKey) ?? { sumSeconds: 0, count: 0 };
    const durationSeconds = durationMs / 1000;
    current.sumSeconds += durationSeconds;
    current.count += 1;
    this.dispatchDurations.set(metricKey, current);
    this.dispatchLabels.set(metricKey, { provider });

    for (const bucket of DURATION_BUCKETS) {
      if (durationSeconds <= bucket) {
        const bucketLabel = Number.isFinite(bucket) ? String(bucket) : '+Inf';
        const bucketKey = key({ provider, le: bucketLabel });
        this.durationBuckets.set(bucketKey, (this.durationBuckets.get(bucketKey) ?? 0) + 1);
        this.durationBucketLabels.set(bucketKey, { provider, le: bucketLabel });
      }
    }
  }

  incrementHttpStatus(provider: string, status: number): void {
    const metricKey = key({ provider, status: String(status) });
    this.httpStatusCounters.set(metricKey, (this.httpStatusCounters.get(metricKey) ?? 0) + 1);
    this.httpStatusLabels.set(metricKey, { provider, status: String(status) });
  }

  setProviderSoftPaused(provider: string, paused: boolean): void {
    this.providerSoftPaused.set(provider, paused ? 1 : 0);
  }

  async render(
    queueDepthLoader: () => Promise<QueueDepthSnapshot[]>,
  ): Promise<string> {
    const queueDepth = await queueDepthLoader();
    const lines = [
      '# HELP rc_rock_notifications_total Total notification state transitions',
      '# TYPE rc_rock_notifications_total counter',
      ...this.renderNotificationCounters(),
      '# HELP rc_rock_http_status Provider HTTP response counts',
      '# TYPE rc_rock_http_status counter',
      ...this.renderHttpStatusCounters(),
      '# HELP rc_rock_dispatch_duration_seconds_bucket Dispatch duration histogram buckets',
      '# TYPE rc_rock_dispatch_duration_seconds_bucket histogram',
      ...this.renderDispatchBuckets(),
      '# HELP rc_rock_dispatch_duration_seconds_sum Total dispatch duration in seconds',
      '# TYPE rc_rock_dispatch_duration_seconds_sum counter',
      ...this.renderDispatchDuration('sum'),
      '# HELP rc_rock_dispatch_duration_seconds_count Total dispatch count',
      '# TYPE rc_rock_dispatch_duration_seconds_count counter',
      ...this.renderDispatchDuration('count'),
      '# HELP rc_rock_provider_soft_paused Provider soft pause state',
      '# TYPE rc_rock_provider_soft_paused gauge',
      ...this.renderSoftPaused(),
      '# HELP rc_rock_queue_depth Notifications queued by provider and status',
      '# TYPE rc_rock_queue_depth gauge',
      ...queueDepth.map(
        (entry) =>
          `rc_rock_queue_depth{${labels({
            provider: entry.providerId,
            status: entry.status,
          })}} ${entry.count}`,
      ),
    ];

    return `${lines.join('\n')}\n`;
  }

  private renderNotificationCounters(): string[] {
    return [...this.notificationCounters.entries()].map(([metricKey, value]) => {
      const metricLabels = this.notificationLabels.get(metricKey);
      if (metricLabels === undefined) {
        return `rc_rock_notifications_total ${value}`;
      }
      return `rc_rock_notifications_total{${labels(metricLabels)}} ${value}`;
    });
  }

  private renderDispatchDuration(kind: 'sum' | 'count'): string[] {
    return [...this.dispatchDurations.entries()].map(([metricKey, value]) => {
      const metricLabels = this.dispatchLabels.get(metricKey);
      const labelString = metricLabels ? `{${labels(metricLabels)}}` : '';
      const metricValue = kind === 'sum' ? value.sumSeconds : value.count;
      return `rc_rock_dispatch_duration_seconds_${kind}${labelString} ${metricValue}`;
    });
  }

  private renderDispatchBuckets(): string[] {
    return [...this.durationBuckets.entries()].map(([metricKey, value]) => {
      const metricLabels = this.durationBucketLabels.get(metricKey);
      const labelString = metricLabels ? `{${labels(metricLabels)}}` : '';
      return `rc_rock_dispatch_duration_seconds_bucket${labelString} ${value}`;
    });
  }

  private renderHttpStatusCounters(): string[] {
    return [...this.httpStatusCounters.entries()].map(([metricKey, value]) => {
      const metricLabels = this.httpStatusLabels.get(metricKey);
      if (metricLabels === undefined) {
        return `rc_rock_http_status ${value}`;
      }
      return `rc_rock_http_status{${labels(metricLabels)}} ${value}`;
    });
  }

  private renderSoftPaused(): string[] {
    return [...this.providerSoftPaused.entries()].map(
      ([provider, value]) => `rc_rock_provider_soft_paused{provider="${provider}"} ${value}`,
    );
  }
}

export const metricsRegistry = new MetricsRegistry();
