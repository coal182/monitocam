import { Module } from '@nestjs/common';
import { AppConfigModule } from '../config/config.module';
import { PersistenceModule } from '../database/persistence.module';
import { StateModule } from '../state/state.module';
import { NodeGifService } from './gif.service';
import { NodeProcessSpawner } from './process-spawner';
import { SnapshotDaemon } from './snapshot.service';
import {
  CLOCK,
  DELAY_PROVIDER,
  GIF_SERVICE,
  PROCESS_REGISTRY,
  PROCESS_SPAWNER,
  SNAPSHOT_DAEMON,
  SystemClock,
  TimerDelay,
} from './worker.tokens';
import { InMemoryProcessRegistry } from './worker-runtime';

/** Process seams shared by the recorder, media and scheduler roles. */
@Module({
  imports: [AppConfigModule, PersistenceModule, StateModule],
  providers: [
    { provide: PROCESS_SPAWNER, useClass: NodeProcessSpawner },
    { provide: PROCESS_REGISTRY, useClass: InMemoryProcessRegistry },
    { provide: DELAY_PROVIDER, useClass: TimerDelay },
    { provide: CLOCK, useClass: SystemClock },
    { provide: GIF_SERVICE, useClass: NodeGifService },
    SnapshotDaemon,
    { provide: SNAPSHOT_DAEMON, useExisting: SnapshotDaemon },
  ],
  exports: [
    AppConfigModule,
    PersistenceModule,
    StateModule,
    PROCESS_SPAWNER,
    PROCESS_REGISTRY,
    DELAY_PROVIDER,
    CLOCK,
    GIF_SERVICE,
    SNAPSHOT_DAEMON,
  ],
})
export class WorkerInfrastructureModule {}
