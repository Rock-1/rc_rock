export type TaskStatus =
  | 'pending'
  | 'in_flight'
  | 'succeeded'
  | 'failed'
  | 'retrying'
  | 'dead';

export type ErrorKind =
  | 'network_timeout'
  | 'dns'
  | '5xx'
  | '429'
  | '4xx_permanent'
  | '2xx_contract_fail'
  | 'succeeded';

export type BackoffPolicy = {
  initialMs: number;
  factor: number;
  maxMs: number;
};

export type Notification = {
  id: number;
  idempotencyKey: string;
  sourceSystem: string;
  providerId: string;
  payload: Record<string, unknown>;
  status: TaskStatus;
  attempts: number;
  nextRetryAt: Date;
  lastError: Record<string, unknown> | null;
  traceId: string;
  createdAt: Date;
  firstAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  completedAt: Date | null;
};

export type Provider = {
  id: string;
  enabled: boolean;
  urlTemplate: string;
  method: string;
  headerTemplate: Record<string, string>;
  resolvedHeaders: Record<string, string>;
  bodyTemplate: string | null;
  timeoutMs: number;
  concurrency: number;
  maxAttempts: number;
  backoffPolicy: BackoffPolicy;
  logRedactPaths: string[];
  customAdapter: string | null;
};

export type RetryDecision =
  | { kind: 'succeeded' }
  | { kind: 'retry'; delayMs: number }
  | { kind: 'dead'; reason: string };

export type HttpResponsePreview = {
  status: number;
  headers: Record<string, string>;
  bodyPreview: string;
};

export type QueueDepthSnapshot = {
  providerId: string;
  status: TaskStatus;
  count: number;
};

export class DispatchError extends Error {
  readonly kind: ErrorKind;
  readonly statusCode?: number;
  readonly headers?: Record<string, string>;
  readonly bodyPreview?: string;
  readonly retryAfterHeader?: string;
  readonly reason?: string;

  constructor(params: {
    kind: ErrorKind;
    message: string;
    statusCode?: number;
    headers?: Record<string, string>;
    bodyPreview?: string;
    retryAfterHeader?: string;
    reason?: string;
    cause?: unknown;
  }) {
    super(params.message, params.cause ? { cause: params.cause } : undefined);
    this.name = 'DispatchError';
    this.kind = params.kind;
    this.statusCode = params.statusCode;
    this.headers = params.headers;
    this.bodyPreview = params.bodyPreview;
    this.retryAfterHeader = params.retryAfterHeader;
    this.reason = params.reason;
  }
}
