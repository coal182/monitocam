import { AppConfig } from '../src/config/config.tokens';
import { createMongoModels, ensureMongoIndexes, MongoModels } from '../src/database/mongo/models';
import { MongooseCameraRepository } from '../src/database/mongo/mongoose-camera.repository';
import { MongooseCounterRepository } from '../src/database/mongo/mongoose-counter.repository';
import { MongooseRecordingRepository } from '../src/database/mongo/mongoose-recording.repository';
import { Connection, createConnection } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const explicitUri = process.env.MONGO_TEST_URI;
const useMemoryServer = process.env.MONGO_TEST_MEMORY === '1';
// The replica-set seam is opt-in: set MONGO_TEST_URI to a replica-set connection
// string, or MONGO_TEST_MEMORY=1 to try mongodb-memory-server. No local mongod
// is needed for ordinary tests.
const describeReplicaSet = explicitUri || useMemoryServer ? describe : describe.skip;

const config = { timeZone: 'Europe/Madrid' } as AppConfig;

describeReplicaSet('Mongo repository seam', () => {
  let memory: MongoMemoryReplSet | undefined;
  let connection: Connection;
  let models: MongoModels;
  let counter: MongooseCounterRepository;
  let cameras: MongooseCameraRepository;
  let recordings: MongooseRecordingRepository;

  beforeAll(async () => {
    let uri = explicitUri;
    if (!uri && useMemoryServer) {
      memory = await MongoMemoryReplSet.create({
        replSet: { count: 1 },
        binary: { version: process.env.MONGOMS_VERSION ?? '8.0.4' },
      });
      uri = memory.getUri('monitocam-ticket03');
    }
    if (!uri) {
      throw new Error('Replica-set seam is disabled');
    }
    connection = createConnection();
    await connection.openUri(uri, { serverSelectionTimeoutMS: 5000 });
    models = createMongoModels(connection);
  }, 120_000);

  afterAll(async () => {
    await connection?.close();
    await memory?.stop();
  });

  beforeEach(async () => {
    await connection.dropDatabase();
    await ensureMongoIndexes(connection);
    counter = new MongooseCounterRepository(models.counter);
    cameras = new MongooseCameraRepository(models.camera, models.recording, counter, connection, config);
    recordings = new MongooseRecordingRepository(models.recording, models.camera, counter, config, connection);
  });

  it('ensures the numeric-id, camera and created_at indexes on an empty database', async () => {
    const cameraIndexes = await connection.collection('cameras').indexes();
    const recordingIndexes = await connection.collection('recordings').indexes();

    expect(cameraIndexes.find((index) => index.name === 'id_1')).toMatchObject({ unique: true });
    expect(cameraIndexes.some((index) => 'created_at' in index.key)).toBe(true);
    expect(recordingIndexes.find((index) => index.name === 'id_1')).toMatchObject({ unique: true });
    expect(recordingIndexes.some((index) => index.key.camera === 1)).toBe(true);
    expect(recordingIndexes.some((index) => 'created_at' in index.key)).toBe(true);
    expect(await models.camera.countDocuments()).toBe(0);
    expect(await models.recording.countDocuments()).toBe(0);
  });

  it('allocates distinct monotonic numeric ids under concurrent load', async () => {
    const ids = await Promise.all(Array.from({ length: 24 }, () => counter.next('cameras')));

    expect([...ids].sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, index) => index + 1));
    expect(await counter.next('recordings')).toBe(1);
  });

  it('rejects a duplicate numeric id through the unique index', async () => {
    const camera = await cameras.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: true });

    await expect(
      models.camera.create({
        id: camera.id,
        name: 'Duplicate',
        rtsp_url: 'rtsp://camera.local/duplicate',
        enabled: true,
        created_at: new Date(),
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('validates camera names, URLs and recording statuses at the schema boundary', async () => {
    await expect(
      models.camera.create({ id: 1, name: 'x'.repeat(101), rtsp_url: 'rtsp://camera.local', created_at: new Date() }),
    ).rejects.toThrow();
    await expect(
      models.camera.create({ id: 2, name: 'Front Door', rtsp_url: 'http://camera.local', created_at: new Date() }),
    ).rejects.toThrow();
    await expect(
      models.camera.create({ id: 3, name: 'a'.repeat(500), rtsp_url: `rtsp://${'x'.repeat(494)}`, created_at: new Date() }),
    ).rejects.toThrow();
    await expect(
      models.camera.create({ id: 4, name: 'Front Door', rtsp_url: 'rtsp://camera.local', created_at: new Date() }),
    ).resolves.toMatchObject({ enabled: true });
    await expect(
      models.recording.create({
        id: 1,
        camera: 1,
        filename: 'a.mp4',
        path: '/tmp/a.mp4',
        status: 'unknown',
        created_at: new Date(),
      }),
    ).rejects.toThrow();
  });

  it('returns plain objects and keeps failed fragments with a local derived timestamp', async () => {
    const camera = await cameras.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: true });
    expect(Object.getPrototypeOf(camera)).toBe(Object.prototype);

    const failed = await recordings.create({
      camera: camera.id,
      filename: 'failed.mp4',
      path: '/tmp/camera_1/failed.mp4',
      status: 'failed',
      error_message: 'Connection refused',
      start_time: new Date('2026-11-27T20:37:14.886Z'),
    });

    expect(Object.getPrototypeOf(failed)).toBe(Object.prototype);
    expect(failed).toMatchObject({
      camera: 1,
      camera_name: 'Front Door',
      status: 'failed',
      error_message: 'Connection refused',
      start_time: '2026-11-27T20:37:14.886Z',
      timestamp: '2026-11-27T21:37:14.886+01:00',
      has_gif: false,
    });
    expect(models.recording.schema.path('camera_name')).toBeUndefined();
  });

  it('resolves the current camera name after a rename without denormalizing it', async () => {
    const camera = await cameras.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: true });
    const recording = await recordings.create({
      camera: camera.id,
      filename: 'fragment.mp4',
      path: '/tmp/camera_1/fragment.mp4',
      status: 'completed',
    });

    await cameras.save({ ...camera, name: 'Renamed Door' });

    await expect(recordings.findById(recording.id)).resolves.toMatchObject({
      camera: camera.id,
      camera_name: 'Renamed Door',
    });
    await expect(recordings.findAll(camera.id)).resolves.toEqual([
      expect.objectContaining({ camera_name: 'Renamed Door' }),
    ]);
  });

  it('selects and deletes older recordings inside one transaction', async () => {
    const camera = await cameras.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: true });
    const older = await recordings.create({
      camera: camera.id,
      filename: 'older.mp4',
      path: '/tmp/camera_1/older.mp4',
      status: 'completed',
    });
    await recordings.create({
      camera: camera.id,
      filename: 'newer.mp4',
      path: '/tmp/camera_1/newer.mp4',
      status: 'completed',
    });
    await models.recording.updateOne(
      { id: older.id },
      { $set: { created_at: new Date('2000-01-01T00:00:00.000Z') } },
    );

    const deleted = await recordings.withTransaction(async (transaction) => {
      const matches = await transaction.findOlderThan(new Date('2020-01-01T00:00:00.000Z'));
      return transaction.deleteMany(matches.map((item) => item.id));
    });

    expect(deleted).toBe(1);
    await expect(recordings.findById(older.id)).resolves.toBeNull();
    expect(await models.recording.countDocuments()).toBe(1);
  });

  it('rolls back recording deletion when transaction work fails', async () => {
    const camera = await cameras.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: true });
    await recordings.create({
      camera: camera.id,
      filename: 'kept.mp4',
      path: '/tmp/camera_1/kept.mp4',
      status: 'completed',
    });

    await expect(
      recordings.withTransaction(async () => {
        throw new Error('abort cleanup');
      }),
    ).rejects.toThrow('abort cleanup');
    expect(await models.recording.countDocuments()).toBe(1);
  });

  it('deletes a camera and its recordings in one transaction', async () => {
    const camera = await cameras.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: true });
    const first = await recordings.create({
      camera: camera.id,
      filename: 'first.mp4',
      path: '/tmp/camera_1/first.mp4',
      status: 'completed',
    });
    const second = await recordings.create({
      camera: camera.id,
      filename: 'second.mp4',
      path: '/tmp/camera_1/second.mp4',
      status: 'failed',
      error_message: 'Connection refused',
    });

    const result = await cameras.deleteWithRecordings(camera.id);

    expect(result.deleted).toBe(true);
    expect(result.recordings.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    await expect(cameras.findById(camera.id)).resolves.toBeNull();
    await expect(recordings.findAll(camera.id)).resolves.toEqual([]);
  });
});
