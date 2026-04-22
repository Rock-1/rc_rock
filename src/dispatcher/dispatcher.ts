import type { Provider } from '../lib/types.js';
import { listEnabledProviders } from '../db/providers.js';
import { PostgresTaskQueue } from '../db/queue.js';
import { metricsRegistry } from './metrics.js';
import { dispatchTask } from './dispatch-task.js';
import { ProviderCircuit } from './circuit.js';

type ProviderSemaphore = {
  inFlight: number;
  max: number;
};

export class Dispatcher {
  private readonly taskQueue = new PostgresTaskQueue();
  private readonly circuit = new ProviderCircuit();
  private readonly semaphores = new Map<string, ProviderSemaphore>();
  private readonly activeTasks = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  private cyclePromise: Promise<void> | undefined;

  constructor(
    private readonly pollIntervalMs: number,
    private readonly batchSize: number,
  ) {}

  start(): void {
    this.scheduleNext(0);
  }

  async stop(gracePeriodMs = 10_000): Promise<void> {
    this.stopping = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    await this.cyclePromise;
    const deadline = Date.now() + gracePeriodMs;
    while (this.activeTasks.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.activeTasks]),
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopping) {
      return;
    }

    this.timer = setTimeout(() => {
      this.cyclePromise = this.runCycle()
        .catch(() => undefined)
        .finally(() => {
          this.cyclePromise = undefined;
          this.scheduleNext(this.pollIntervalMs);
        });
    }, delayMs);
  }

  private async runCycle(): Promise<void> {
    const providers = await listEnabledProviders();
    const now = new Date();

    for (const provider of providers) {
      const semaphore = this.semaphores.get(provider.id) ?? {
        inFlight: 0,
        max: provider.concurrency,
      };
      semaphore.max = provider.concurrency;
      this.semaphores.set(provider.id, semaphore);

      const paused = this.circuit.isPaused(provider.id, now);
      metricsRegistry.setProviderSoftPaused(provider.id, paused);
      if (paused) {
        continue;
      }

      const availableSlots = this.availableSlots(provider, semaphore, now);
      if (availableSlots <= 0) {
        continue;
      }

      const tasks = await this.taskQueue.dequeueBatch(
        provider.id,
        Math.min(availableSlots, this.batchSize),
      );

      for (const notification of tasks) {
        semaphore.inFlight += 1;
        const taskPromise = dispatchTask({
          notification,
          provider,
          circuit: this.circuit,
        }).finally(() => {
          semaphore.inFlight -= 1;
          this.activeTasks.delete(taskPromise);
          metricsRegistry.setProviderSoftPaused(
            provider.id,
            this.circuit.isPaused(provider.id, new Date()),
          );
        });
        this.activeTasks.add(taskPromise);
      }
    }
  }

  private availableSlots(
    provider: Provider,
    semaphore: ProviderSemaphore,
    now: Date,
  ): number {
    if (this.circuit.shouldProbeSingleTask(provider.id, now)) {
      return semaphore.inFlight === 0 ? 1 : 0;
    }

    return Math.max(0, semaphore.max - semaphore.inFlight);
  }
}
