import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { RecordingWorkerModule } from './recording-worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(RecordingWorkerModule);
  app.enableShutdownHooks();
}

void bootstrap();
