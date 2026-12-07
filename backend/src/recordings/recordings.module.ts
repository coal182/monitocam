import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { PersistenceModule } from '../database/persistence.module';
import { StateModule } from '../state/state.module';
import { CleanupDaysMiddleware } from './cleanup-days.middleware';
import { CleanupService } from './cleanup.service';
import { GifDeliveryService } from './gif-delivery.service';
import { GifIdMiddleware } from './gif-id.middleware';
import { RecordingsController } from './recordings.controller';
import { RecordingsService } from './recordings.service';

@Module({
  imports: [PersistenceModule, StateModule],
  controllers: [RecordingsController],
  providers: [RecordingsService, GifDeliveryService, CleanupService],
  exports: [RecordingsService, GifDeliveryService, CleanupService],
})
export class RecordingsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CleanupDaysMiddleware).forRoutes('recordings/cleanup/:days');
    consumer.apply(GifIdMiddleware).forRoutes('recordings/gifs/:id/file');
  }
}
