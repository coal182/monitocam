const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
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
  assert.ok(config.volumes?.mongo_data, 'Mongo needs a dedicated volume');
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

test('nginx API upstream comes from one variable with a Django-compatible default', () => {
  const config = composeConfig();
  const nginx = config.services.nginx;
  assert.equal(nginx.environment.API_UPSTREAM, 'api:8585');
  assert.equal(nginx.command, null, 'official nginx entrypoint renders templates at start');
  assert.ok(
    nginx.volumes.some((volume) => volume.target === '/etc/nginx/templates/default.conf.template'),
    'nginx must render the upstream template at container start',
  );

  const template = readFileSync(path.join(repoRoot, 'nginx.conf'), 'utf8');
  assert.ok(!template.includes('api:8585'), 'no active or commented location may hardcode the upstream');
  const active = template.slice(0, template.indexOf('# Uncomment for production with SSL:'));
  const proxyPasses = active.match(/proxy_pass\s+http:\/\/[^;]+;/g) || [];
  assert.equal(proxyPasses.length, 4, 'all four active proxy_pass directives must be templated');
  for (const directive of proxyPasses) {
    assert.match(directive, /\$\{API_UPSTREAM\}/);
  }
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
  assert.match(dockerfile, /-u\s+1000/);

  const unit = readFileSync(path.join(repoRoot, 'monitocam.service'), 'utf8');
  assert.match(unit, /--profile\s+django/);
});
