import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { AuthModule } from './auth/auth.module';
import { CamerasModule } from './cameras/cameras.module';
import { DatabaseModule } from './database/database.module';
import { HealthModule } from './health/health.module';
import { StateModule } from './state/state.module';

@Module({
  imports: [AppConfigModule, DatabaseModule, StateModule, HealthModule, AuthModule, CamerasModule],
})
export class AppModule {}
