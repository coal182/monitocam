import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { DATABASE_PROBE } from '../src/database/database.tokens';

const AUTH_ENV_KEYS = [
  'AUTH_USERNAME',
  'AUTH_PASSWORD',
  'NEST_JWT_SECRET_KEY',
  'NEST_COOKIE_SECURE',
] as const;

type AuthEnvKey = (typeof AUTH_ENV_KEYS)[number];

const originalEnv = new Map<AuthEnvKey, string | undefined>(
  AUTH_ENV_KEYS.map((key) => [key, process.env[key]]),
);

function setAuthEnv(overrides: Partial<Record<AuthEnvKey, string>> = {}): void {
  process.env.AUTH_USERNAME = 'testuser';
  process.env.AUTH_PASSWORD = 'testpass';
  process.env.NEST_JWT_SECRET_KEY = 'nest-test-signing-key';
  process.env.NEST_COOKIE_SECURE = 'false';
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
}

afterAll(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

async function createApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DATABASE_PROBE)
    .useValue({ ping: async () => true })
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return app;
}

describe('POST /api/auth/login/', () => {
  it('accepts the Angular form-encoded body and returns the unchanged payload', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const response = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'testpass' })
        .expect(200);

      expect(Object.keys(response.body)).toEqual(['access_token', 'token_type', 'username']);
      expect(response.body.token_type).toBe('bearer');
      expect(response.body.username).toBe('testuser');
      expect(typeof response.body.access_token).toBe('string');
    } finally {
      await app.close();
    }
  });

  it('sets the compact DRF-style body and an HttpOnly cookie without Secure locally', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const response = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'testpass' })
        .expect(200);

      expect(response.headers['content-type']).toBe('application/json');
      expect(response.text).toBe(JSON.stringify(response.body));
      const cookies = response.headers['set-cookie'] as unknown as string[] | undefined;
      expect(cookies).toHaveLength(1);
      expect(cookies?.[0]).toMatch(/^access_token=[^;]+;/);
      expect(cookies?.[0]).toContain('; Max-Age=86400');
      expect(cookies?.[0]).toContain('; Path=/');
      expect(cookies?.[0]).toContain('; HttpOnly');
      expect(cookies?.[0]).toContain('; SameSite=Lax');
      expect(cookies?.[0]).not.toContain('; Secure');
    } finally {
      await app.close();
    }
  });

  it('rejects invalid credentials with the unchanged DRF-style 401', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const response = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'wrong' })
        .expect(401);

      expect(response.text).toBe('{"detail":"Invalid credentials"}');
      expect(response.headers['content-type']).toBe('application/json');
      expect(response.headers['www-authenticate']).toBe('Bearer realm="api"');
    } finally {
      await app.close();
    }
  });

  it('reports missing and blank credentials with the serializer error bodies', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const missing = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({})
        .expect(400);
      expect(missing.body).toEqual({
        username: ['This field is required.'],
        password: ['This field is required.'],
      });

      const blank = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({ username: '', password: '' })
        .expect(400);
      expect(blank.body).toEqual({
        username: ['This field may not be blank.'],
        password: ['This field may not be blank.'],
      });
    } finally {
      await app.close();
    }
  });

  it('makes the cookie Secure when NEST_COOKIE_SECURE is enabled', async () => {
    setAuthEnv({ NEST_COOKIE_SECURE: 'true' });
    const app = await createApp();
    try {
      const response = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'testpass' })
        .expect(200);
      expect((response.headers['set-cookie'] as unknown as string[])[0]).toContain('; Secure');
    } finally {
      await app.close();
    }
  });
});

describe('Session-protected endpoints', () => {
  it('accepts the login cookie on /auth/me/ and returns only the username', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const agent = request.agent(app.getHttpServer());
      const login = await agent
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'testpass' })
        .expect(200);

      const me = await agent.get('/api/auth/me/').expect(200);
      expect(me.text).toBe('{"username":"testuser"}');
      expect(me.headers['content-type']).toBe('application/json');
      expect(login.body.access_token).not.toBe('');
    } finally {
      await app.close();
    }
  });

  it('returns the unchanged 401 for unauthenticated protected calls', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const response = await request(app.getHttpServer()).get('/api/auth/me/').expect(401);
      expect(response.text).toBe('{"detail":"Authentication credentials were not provided."}');
      expect(response.headers['content-type']).toBe('application/json');
      expect(response.headers['www-authenticate']).toBe('Bearer realm="api"');
    } finally {
      await app.close();
    }
  });

  it('clears the cookie on logout and then rejects the protected call', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const agent = request.agent(app.getHttpServer());
      await agent
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'testpass' })
        .expect(200);

      const logout = await agent.post('/api/auth/logout/').expect(200);
      expect(logout.text).toBe('{"message":"Logged out"}');
      const cookie = (logout.headers['set-cookie'] as unknown as string[])[0];
      expect(cookie).toMatch(/^access_token=/);
      expect(cookie).toContain('Max-Age=0');
      expect(cookie).toContain('Path=/');
      expect(cookie).toContain('SameSite=Lax');
      expect(cookie).not.toContain('HttpOnly');

      await agent.get('/api/auth/me/').expect(401);
    } finally {
      await app.close();
    }
  });
});

describe('Session token contract', () => {
  async function loginToken(app: INestApplication): Promise<string> {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login/')
      .type('form')
      .send({ username: 'testuser', password: 'testpass' })
      .expect(200);
    return response.body.access_token as string;
  }

  it('mints an HS256 token with fixed 24-hour claims and no refresh cookie', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const response = await request(app.getHttpServer())
        .post('/api/auth/login/')
        .type('form')
        .send({ username: 'testuser', password: 'testpass' })
        .expect(200);
      const token = response.body.access_token as string;
      const claims = jwt.verify(token, 'nest-test-signing-key', { algorithms: ['HS256'] });
      expect(typeof claims).toBe('object');
      const payload = claims as Record<string, unknown>;
      expect(payload.token_type).toBe('access');
      expect(payload.user_id).toBe(1);
      expect(payload.username).toBe('testuser');
      expect(payload.jti).toMatch(/^[0-9a-f]{32}$/);
      expect(typeof payload.iat).toBe('number');
      expect((payload.exp as number) - (payload.iat as number)).toBe(86400);
      expect(response.headers['set-cookie']).toHaveLength(1);
      expect(JSON.stringify(response.headers['set-cookie'])).not.toContain('refresh_token');
    } finally {
      await app.close();
    }
  });

  it('accepts a Bearer token when no Session cookie is present', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const token = await loginToken(app);
      const response = await request(app.getHttpServer())
        .get('/api/auth/me/')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(response.text).toBe('{"username":"testuser"}');
    } finally {
      await app.close();
    }
  });

  it('lets an invalid cookie block an otherwise valid Bearer token', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const token = await loginToken(app);
      const response = await request(app.getHttpServer())
        .get('/api/auth/me/')
        .set('Cookie', 'access_token=garbage')
        .set('Authorization', `Bearer ${token}`)
        .expect(401);
      expect(response.text).toBe('{"detail":"Authentication credentials were not provided."}');
    } finally {
      await app.close();
    }
  });

  it('rejects malformed, expired, wrong-secret and wrongly-cased tokens alike', async () => {
    setAuthEnv();
    const app = await createApp();
    try {
      const token = await loginToken(app);
      const now = Math.floor(Date.now() / 1000);
      const expired = jwt.sign(
        {
          token_type: 'access',
          iat: now - 90000,
          exp: now - 3600,
          jti: 'a'.repeat(32),
          user_id: 1,
          username: 'testuser',
        },
        'nest-test-signing-key',
        { algorithm: 'HS256' },
      );
      const foreignToken = jwt.sign(
        {
          token_type: 'access',
          iat: now,
          exp: now + 86400,
          jti: 'b'.repeat(32),
          user_id: 1,
          username: 'testuser',
        },
        'legacy-insecure-change-me-in-production',
        { algorithm: 'HS256' },
      );
      const future = jwt.sign(
        {
          token_type: 'access',
          iat: now + 3600,
          exp: now + 3600 + 86400,
          jti: 'c'.repeat(32),
          user_id: 1,
          username: 'testuser',
        },
        'nest-test-signing-key',
        { algorithm: 'HS256' },
      );
      for (const candidate of [token.slice(0, -2) + 'xx', expired, future, foreignToken]) {
        const response = await request(app.getHttpServer())
          .get('/api/auth/me/')
          .set('Authorization', `Bearer ${candidate}`)
          .expect(401);
        expect(response.text).toBe('{"detail":"Authentication credentials were not provided."}');
        expect(response.headers['www-authenticate']).toBe('Bearer realm="api"');
      }
      await request(app.getHttpServer())
        .get('/api/auth/me/')
        .set('Authorization', `bearer ${token}`)
        .expect(401);
    } finally {
      await app.close();
    }
  });
});
