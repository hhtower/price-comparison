import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { StandardizationWorker } from '../workers/standardization.worker.js';

@Module({
  imports: [AiModule],
  providers: [StandardizationWorker],
  exports: [StandardizationWorker],
})
export class StandardizationModule {}
