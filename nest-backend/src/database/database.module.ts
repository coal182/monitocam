import { Module } from '@nestjs/common';
import { createConnection } from 'mongoose';
import { DATABASE_PROBE, MONGOOSE_CONNECTION } from './database.tokens';
import { MongooseHealthProbe } from './mongoose-health.probe';

@Module({
  providers: [
    {
      provide: MONGOOSE_CONNECTION,
      useFactory: () => createConnection(),
    },
    {
      provide: DATABASE_PROBE,
      useClass: MongooseHealthProbe,
    },
  ],
  exports: [MONGOOSE_CONNECTION, DATABASE_PROBE],
})
export class DatabaseModule {}
