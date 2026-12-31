import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { StandardizationRepository } from '../standardization/standardization.repository.js';

@Injectable()
export class StandardizationWorker {
  private readonly workerId = `standardization-${randomUUID()}`;
  constructor(@Inject(StandardizationRepository) private readonly service: StandardizationRepository) {}

  async start(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    let nextRecovery = 0;
    while (!signal.aborted) {
      if (performance.now() >= nextRecovery) {
        const recovered = await this.service.recoverFinalization();
        nextRecovery = performance.now() + (recovered > 0 ? 1_000 : 30_000);
        if (signal.aborted) return;
      }
      const rows = await this.service.claimOutbox(this.workerId);
      if (!rows.length) {
        await setTimeout(1000, undefined, { signal }).catch(() => undefined);
        continue;
      }
      if (signal.aborted) return;
      try {
        await this.service.createIncrementalJob({ outbox: rows, workerId: this.workerId, priority: 50, signal });
      } catch (error) {
        await Promise.all(rows.map(row => this.service.failOutbox(row, this.workerId, error instanceof Error ? error.message : String(error))));
      }
    }
  }
}
