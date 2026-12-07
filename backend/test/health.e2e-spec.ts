import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { DATABASE_PROBE, DatabaseProbe } from '../src/database/database.tokens';

async function appWithProbe(ping: () => Promise<boolean>): Promise<INestApplication> {
  const probe: DatabaseProbe = { ping };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DATABASE_PROBE)
    .useValue(probe)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return app;
}

describe('GET /api/health/', () => {
  it('reports a healthy database with the unchanged response shape', async () => {
    const app = await appWithProbe(async () => true);
    try {
      const response = await request(app.getHttpServer()).get('/api/health/').expect(200);
      expect(response.body).toEqual({
        status: 'healthy',
        service: 'monitocam',
        database: 'ok',
      });
    } finally {
      await app.close();
    }
  });

  it('returns HTTP 200 with a degraded body when MongoDB cannot be pinged', async () => {
    const app = await appWithProbe(async () => false);
    try {
      const response = await request(app.getHttpServer()).get('/api/health/').expect(200);
      expect(response.body).toEqual({
        status: 'degraded',
        service: 'monitocam',
        database: 'error',
      });
    } finally {
      await app.close();
    }
  });

  it('keeps health behind the global /api prefix with a trailing slash', async () => {
    const app = await appWithProbe(async () => true);
    try {
      await request(app.getHttpServer()).get('/health/').expect(404);
    } finally {
      await app.close();
    }
  });
});
