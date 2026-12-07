/**
 * Validated environment for the Nest stack. All stack-specific defaults are
 * Nest-prefixed so accidental reuse of generic state cannot happen silently.
 */
export interface AppConfig {
  jwtSecret: string;
  auth: { username?: string; password?: string };
  redis: {
    url: string;
    db: number;
    statusChannel: string;
    queuePrefix: string;
    keyPrefix: string;
  };
  mongoUri: string;
  recordingsPath: string;
  timeZone: string;
  fragmentDuration: number;
  gifTargetDuration: number;
  gifFps: number;
  cookieSecure: boolean;
  sessionTtlSeconds: number;
}

const SESSION_TTL_SECONDS = 24 * 60 * 60;
const LOCAL_JWT_SECRET = 'nest-local-only-change-me';

function nonEmpty(name: string, value: string | undefined, fallback?: string): string | undefined {
  const resolved = value ?? fallback;
  if (resolved === undefined || resolved.trim() === '') {
    throw new Error(`Invalid configuration: ${name} must not be empty`);
  }
  return resolved;
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer`);
  }
  return parsed;
}

function booleanFlag(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') {
    return fallback;
  }
  if (/^(true|1)$/i.test(value)) {
    return true;
  }
  if (/^(false|0)$/i.test(value)) {
    return false;
  }
  throw new Error(`Invalid configuration: ${name} must be true or false`);
}

function databaseFromRedisUrl(value: string): number | undefined {
  const match = /\/(\d+)(?:\?.*)?$/.exec(new URL(value).pathname);
  return match ? Number(match[1]) : undefined;
}

function redisConnection(env: NodeJS.ProcessEnv, db: number): string {
  const raw = env.REDIS_URL ?? `redis://localhost:6379/${db}`;
  if (env.NEST_REDIS_DB === undefined) {
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('Invalid configuration: REDIS_URL must be a redis:// connection string');
    }
    parsed.pathname = `/${db}`;
    return parsed.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Invalid configuration:')) {
      throw error;
    }
    throw new Error('Invalid configuration: REDIS_URL must be a valid connection string');
  }
}

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const isProduction = env.NODE_ENV === 'production';
  const jwtSecret = nonEmpty(
    'NEST_JWT_SECRET_KEY',
    env.NEST_JWT_SECRET_KEY,
    isProduction ? undefined : LOCAL_JWT_SECRET,
  ) as string;

  let redisDb: number;
  if (env.NEST_REDIS_DB !== undefined) {
    redisDb = Number(env.NEST_REDIS_DB);
    if (!Number.isInteger(redisDb) || redisDb < 0 || redisDb > 15) {
      throw new Error('Invalid configuration: NEST_REDIS_DB must be an integer between 0 and 15');
    }
  } else {
    try {
      redisDb = env.REDIS_URL ? (databaseFromRedisUrl(env.REDIS_URL) ?? 1) : 1;
    } catch {
      throw new Error('Invalid configuration: REDIS_URL must be a valid connection string');
    }
    if (redisDb < 0 || redisDb > 15) {
      throw new Error('Invalid configuration: REDIS_URL database must be between 0 and 15');
    }
  }
  const statusChannel = nonEmpty(
    'NEST_STATUS_CHANNEL',
    env.NEST_STATUS_CHANNEL,
    'monitocam:status:nest',
  ) as string;
  const queuePrefix = nonEmpty('NEST_QUEUE_PREFIX', env.NEST_QUEUE_PREFIX, 'nest') as string;
  const mongoUri = nonEmpty(
    'MONGODB_URI',
    env.MONGODB_URI,
    'mongodb://mongo:27017/monitocam?replicaSet=rs0',
  ) as string;
  if (!/^mongodb(\+srv)?:\/\//.test(mongoUri)) {
    throw new Error('Invalid configuration: MONGODB_URI must be a MongoDB connection string');
  }
  const recordingsPath = nonEmpty(
    'RECORDINGS_PATH',
    env.RECORDINGS_PATH,
    '/var/lib/monitocam/recordings',
  ) as string;
  if (!recordingsPath.startsWith('/')) {
    throw new Error('Invalid configuration: RECORDINGS_PATH must be an absolute path');
  }
  const timeZone = nonEmpty('TIME_ZONE', env.TIME_ZONE, 'Europe/Madrid') as string;
  if (!validTimeZone(timeZone)) {
    throw new Error(`Invalid configuration: TIME_ZONE "${timeZone}" is not a valid time zone`);
  }

  return {
    jwtSecret,
    auth: {
      username: env.AUTH_USERNAME?.trim() ? env.AUTH_USERNAME : undefined,
      password: env.AUTH_PASSWORD?.trim() ? env.AUTH_PASSWORD : undefined,
    },
    redis: {
      url: redisConnection(env, redisDb),
      db: redisDb,
      statusChannel,
      queuePrefix,
      keyPrefix: `${queuePrefix}:recording:`,
    },
    mongoUri,
    recordingsPath,
    timeZone,
    fragmentDuration: positiveInt('FRAGMENT_DURATION', env.FRAGMENT_DURATION, 1800),
    gifTargetDuration: positiveInt('GIF_TARGET_DURATION', env.GIF_TARGET_DURATION, 30),
    gifFps: positiveInt('GIF_FPS', env.GIF_FPS, 24),
    cookieSecure: booleanFlag('NEST_COOKIE_SECURE', env.NEST_COOKIE_SECURE, false),
    sessionTtlSeconds: SESSION_TTL_SECONDS,
  };
}
