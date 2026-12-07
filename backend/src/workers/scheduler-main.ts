import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { MaintenanceWorkerModule } from './maintenance-worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(MaintenanceWorkerModule);
  app.enableShutdownHooks();
}

void bootstrap();
