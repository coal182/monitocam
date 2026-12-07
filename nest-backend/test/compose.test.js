const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..', '..');
const backendServices = [
  'api',
  'celery-worker',
  'celery-beat',
  'nest-api',
  'nest-recorder',
  'nest-media',
  'nest-scheduler',
];

function composeConfig(profiles = []) {
  const args = profiles.flatMap((profile) => ['--profile', profile]);
  const raw = execFileSync('docker', ['compose', ...args, 'config', '--format', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return JSON.parse(raw);
}

function serviceNames(config) {
  return Object.keys(config.services).sort();
}

function activeBackendServices(config) {
  return serviceNames(config).filter((name) => backendServices.includes(name));
}

test('plain compose up starts shared infrastructure but no backend', () => {
  const config = composeConfig();
  assert.deepEqual(activeBackendServices(config), []);
  assert.ok(config.services.nginx, 'nginx must remain unprofiled');
  assert.ok(config.services.redis, 'redis must remain unprofiled');
});

test('django profile starts only the Django backend', () => {
  const config = composeConfig(['django']);
  assert.deepEqual(activeBackendServices(config), [
    'api',
    'celery-beat',
    'celery-worker',
  ]);
  assert.ok(config.services.postgres, 'postgres must be available to Django');
  assert.equal(config.services.api.profiles[0], 'django');
});

test('nest profile starts only the Nest backend', () => {
  const config = composeConfig(['nest']);
  assert.deepEqual(activeBackendServices(config), [
    'nest-api',
    'nest-media',
    'nest-recorder',
    'nest-scheduler',
  ]);
  assert.ok(config.services.mongo, 'MongoDB must be available to Nest');
  assert.ok(config.services['mongo-init'], 'replica set must be initiated');
  for (const name of ['nest-api', 'nest-recorder', 'nest-media', 'nest-scheduler']) {
    assert.deepEqual(config.services[name].profiles, ['nest']);
  }
});

test('MongoDB runs as a single-node replica set', () => {
  const config = composeConfig(['nest']);
  const command = JSON.stringify(config.services.mongo.command);
  assert.match(command, /--replSet/);
  const initCommand = JSON.stringify(config.services['mongo-init'].command);
  assert.match(initCommand, /rs\.initiate/);
  assert.match(initCommand, /rs0/);
  assert.match(initCommand, /command -v mongosh/, 'Mongo init must work with mongo:4.4 as well as mongo:8');
  assert.match(initCommand, /print\(1\)/, 'Mongo init must report success on 4.4 after initiating rs0');
  assert.match(initCommand, /rs\.status\(\)\.ok/, 'Mongo init must handle status objects with ok: 0');
  assert.match(config.services.mongo.image, /^mongo:4\.4\.18$/, 'Default image must run on older ARM hosts');
  assert.equal(config.services['mongo-init'].image, config.services.mongo.image);
  assert.match(
    config.services.mongo.healthcheck.test[1],
    /command -v mongosh/,
    'Mongo healthcheck must work with mongo:4.4 as well as mongo:8',
  );
  assert.ok(config.volumes?.mongo_data, 'Mongo needs a dedicated volume');
  assert.equal(
    config.services.mongo.restart,
    'unless-stopped',
    'Mongo must come back after a host reboot or Nest will crash-loop on a missing database',
  );
});

test('Nest services use isolated Redis state and the shared recordings volume', () => {
  const config = composeConfig(['nest']);
  const api = config.services['nest-api'];
  const environment = api.environment;
  assert.match(environment.MONGODB_URI, /replicaSet=rs0/);
  assert.match(environment.REDIS_URL, /:6379\/1$/);
  assert.equal(environment.NEST_REDIS_DB, '1');
  assert.equal(environment.NEST_QUEUE_PREFIX, 'nest');
  assert.equal(environment.AUTH_USERNAME, 'admin');
  assert.equal(environment.AUTH_PASSWORD, 'admin');
  assert.equal(environment.NEST_COOKIE_SECURE, 'false');
  assert.equal(environment.RECORDINGS_PATH, '/var/lib/monitocam/recordings');
  assert.ok(
    api.volumes.some((volume) => volume.target === '/var/lib/monitocam/recordings' && volume.read_only !== true),
    'Nest API must mount the existing recordings volume read-write',
  );
  assert.equal(config.services.nginx.volumes.find((v) => v.target === '/var/lib/monitocam/recordings')?.read_only, true);
});

const harnessServices = ['harness-publisher', 'harness-rtsp'];
const harnessUrl = 'rtsp://harness-rtsp:8554/test';

function activeHarnessServices(config) {
  return serviceNames(config).filter((name) => harnessServices.includes(name));
}

test('harness profile is declared and exposes a synthetic RTSP source', () => {
  const profiles = execFileSync('docker', ['compose', 'config', '--profiles'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const listed = profiles.split(/\s+/).filter(Boolean);
  assert.ok(listed.includes('django'));
  assert.ok(listed.includes('nest'));
  assert.ok(listed.includes('harness'));

  const config = composeConfig(['harness']);
  assert.deepEqual(activeHarnessServices(config), harnessServices);
  for (const name of harnessServices) {
    assert.deepEqual(config.services[name].profiles, ['harness']);
  }
  assert.match(config.services['harness-rtsp'].image, /^bluenviron\/mediamtx:/);
  assert.match(config.services['harness-publisher'].image, /^linuxserver\/ffmpeg:/);
  assert.deepEqual(config.services['harness-publisher'].entrypoint, ['/usr/local/bin/ffmpeg']);
  const command = JSON.stringify(config.services['harness-publisher'].command);
  assert.match(command, /-re/);
  assert.match(command, /testsrc/);
  assert.match(command, new RegExp(harnessUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('harness never starts with plain, django-only or nest-only commands', () => {
  for (const profiles of [[], ['django'], ['nest']]) {
    assert.deepEqual(activeHarnessServices(composeConfig(profiles)), [], profiles.join(' '));
  }
  const config = composeConfig(['nest', 'harness']);
  assert.deepEqual(activeBackendServices(config), [
    'nest-api',
    'nest-media',
    'nest-recorder',
    'nest-scheduler',
  ]);
  assert.deepEqual(activeHarnessServices(config), harnessServices);
});

test('harness RTSP URL is documented for camera creation and manual verification', () => {
  const envExample = readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
  assert.match(envExample, /^HARNESS_RTSP_URL=/m);
  assert.ok(envExample.includes(harnessUrl));

  const readme = readFileSync(path.join(repoRoot, 'nest-backend', 'README.md'), 'utf8');
  assert.match(readme, /--profile nest --profile harness/);
  assert.ok(readme.includes(harnessUrl));
  assert.match(readme, /snapshot/i);
  assert.match(readme, /GIF/i);
  assert.match(readme, /fragment/i);
});

test('nginx auto-detects the active backend without an .env edit', () => {
  const plain = composeConfig().services.nginx;
  const django = composeConfig(['django']).services.nginx;
  const nest = composeConfig(['nest']).services.nginx;
  for (const nginx of [plain, django, nest]) {
    assert.equal(nginx.environment.API_UPSTREAM, '', 'empty value means auto-detect');
    assert.ok(
      nginx.volumes.some(
        (volume) => volume.target === '/usr/local/bin/monitocam-nginx-upstream',
      ),
      'the detection script must be available at container start',
    );
    assert.match(JSON.stringify(nginx.entrypoint), /monitocam-nginx-upstream/);
    assert.match(JSON.stringify(nginx.entrypoint), /\/docker-entrypoint\.sh/);
    assert.match(
      JSON.stringify(nginx.entrypoint),
      /\$\{API_UPSTREAM\}/,
      'the echo must be expanded by the container shell, not by Compose',
    );
  }
  assert.equal(plain.command, null, 'official nginx entrypoint renders templates at start');

  const script = path.join(repoRoot, 'scripts', 'nginx-upstream.sh');
  assert.ok(readFileSync(script, 'utf8').startsWith('#!/bin/sh'));

  const stubDir = mkdtempSync(path.join(tmpdir(), 'monitocam-nginx-dns-'));
  try {
    writeFileSync(
      path.join(stubDir, 'getent'),
      '#!/bin/sh\ncase "$2" in\n  api) exit "${FAKE_API_STATUS:-1}" ;;\n  nest-api) exit "${FAKE_NEST_STATUS:-1}" ;;\nesac\nexit 1\n',
      { mode: 0o755 },
    );
    const run = (env = {}) =>
      execFileSync('sh', [script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH}`,
          API_UPSTREAM: '',
          NGINX_UPSTREAM_MAX_ATTEMPTS: '1',
          ...env,
        },
      }).trim();

    assert.equal(run({ FAKE_API_STATUS: '0' }), 'api:8585');
    assert.equal(run({ FAKE_NEST_STATUS: '0' }), 'nest-api:8585/api');
    assert.equal(run({ FAKE_API_STATUS: '0', FAKE_NEST_STATUS: '0' }), 'api:8585');
    assert.equal(run(), 'api:8585', 'plain up keeps the Django-shaped fallback');
    assert.equal(run({ API_UPSTREAM: 'custom:1234' }), 'custom:1234', 'explicit override wins');
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
});

test('nginx resolves the rendered API upstream on every request', () => {
  const template = readFileSync(path.join(repoRoot, 'nginx.conf'), 'utf8');
  assert.ok(!template.includes('api:8585'), 'no active or commented location may hardcode the upstream');
  const active = template.slice(0, template.indexOf('# Uncomment for production with SSL:'));
  assert.match(
    active,
    /resolver\s+127\.0\.0\.11\s+valid=\d+s\s+ipv6=off;/,
    'Docker DNS must be queried per request instead of once at nginx start',
  );
  assert.match(active, /set\s+\$api_upstream_raw\s+"\$\{API_UPSTREAM\}";/);
  assert.match(active, /set\s+\$api_target\s+"http:\/\/\$api_host\$api_prefix";/);
  const proxyPasses = active.match(/proxy_pass\s+[^;]+;/g) || [];
  assert.equal(proxyPasses.length, 4, 'all four active proxy routes must use the runtime target');
  for (const directive of proxyPasses) {
    assert.ok(directive.includes('$api_target'), directive);
    assert.doesNotMatch(directive, /\$\{API_UPSTREAM\}/, 'rendering must not bake in a container IP');
  }
  assert.equal(
    (active.match(/rewrite \^\/api\//g) || []).length,
    2,
    'both /api locations must strip the client prefix before proxying',
  );
});

test('response diff covers the deterministic endpoints and gates approved exclusions', () => {
  const scriptPath = path.join(repoRoot, 'scripts', 'response-diff.sh');
  const script = readFileSync(scriptPath, 'utf8');
  execFileSync('bash', ['-n', scriptPath]);

  for (const pathPattern of [
    'GET /cameras/',
    'GET /cameras/statuses/',
    'GET "/cameras/${DJANGO_CAMERA_ID}/errors/"',
    'GET "/cameras/${DJANGO_CAMERA_ID}/snapshot/"',
    'POST "/cameras/${DJANGO_CAMERA_ID}/start/"',
    'POST "/cameras/${DJANGO_CAMERA_ID}/stop/"',
    'GET "/recordings/${DJANGO_RECORDING_ID}/stream/"',
    'GET "/recordings/${DJANGO_RECORDING_ID}/download/"',
    'GET "/recordings/${DJANGO_RECORDING_ID}/get_gif/"',
    'GET "/recordings/gifs/${DJANGO_RECORDING_ID}/file/"',
    'POST /auth/logout/',
    'compare_response unauthorized-401 unauthorized',
  ]) {
    assert.ok(script.includes(pathPattern), `missing comparison: ${pathPattern}`);
  }

  for (const gate of [
    'excluded partial-error-bodies',
    'excluded millisecond-dates',
    'excluded new-signing-variable',
    'excluded stream-range',
    'excluded camera-media-deletion',
  ]) {
    assert.ok(script.includes(gate), `deviation is not gated: ${gate}`);
  }
  assert.equal((readFileSync(path.join(repoRoot, 'DEVIATIONS.md'), 'utf8').match(/^## \d+\./gm) || []).length, 7);
});

test('Nest worker roles run independently from dedicated entrypoints', () => {
  const config = composeConfig(['nest']);
  const expected = {
    'nest-recorder': ['node', 'dist/workers/recorder-main.js'],
    'nest-media': ['node', 'dist/workers/media-main.js'],
    'nest-scheduler': ['node', 'dist/workers/scheduler-main.js'],
  };
  for (const [service, command] of Object.entries(expected)) {
    assert.deepEqual(config.services[service].command, command);
    assert.ok(!JSON.stringify(command).includes('lands in ticket'));
  }
  assert.equal(new Set(Object.values(expected).map((command) => command[1])).size, 3);
});

test('Nest image and host unit use the shared-volume runtime conventions', () => {
  const dockerfile = readFileSync(path.join(repoRoot, 'Dockerfile.nest'), 'utf8');
  assert.match(dockerfile, /ffmpeg/);
  assert.match(dockerfile, /USER node/, 'node:22-alpine already owns UID/GID 1000');
  assert.doesNotMatch(dockerfile, /addgroup\s+-g\s+1000/, 'GID 1000 is already in use in the base image');

  const unit = readFileSync(path.join(repoRoot, 'monitocam.service'), 'utf8');
  assert.match(unit, /--profile\s+django/);
});
