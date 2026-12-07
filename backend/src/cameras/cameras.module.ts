import { Module } from '@nestjs/common';
import { PersistenceModule } from '../database/persistence.module';
import { StateModule } from '../state/state.module';
import { CameraService } from './camera.service';
import { CameraEventsController } from './camera-events.controller';
import { CamerasController } from './cameras.controller';

@Module({
  imports: [PersistenceModule, StateModule],
  controllers: [CameraEventsController, CamerasController],
  providers: [CameraService],
  exports: [CameraService],
})
export class CamerasModule {}
