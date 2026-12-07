import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { MediaWorkerModule } from './media-worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(MediaWorkerModule);
  app.enableShutdownHooks();
}

void bootstrap();
