import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { PersistenceModule } from '../database/persistence.module';
import { CleanupDaysMiddleware } from './cleanup-days.middleware';
import { CleanupService } from './cleanup.service';
import { RecordingsController } from './recordings.controller';
import { RecordingsService } from './recordings.service';

@Module({
  imports: [PersistenceModule],
  controllers: [RecordingsController],
  providers: [RecordingsService, CleanupService],
  exports: [RecordingsService, CleanupService],
})
export class RecordingsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CleanupDaysMiddleware).forRoutes('recordings/cleanup/:days');
  }
}
