import { Schema } from 'mongoose';

export const CAMERA_COLLECTION = 'cameras';
export const RECORDING_COLLECTION = 'recordings';
export const COUNTER_COLLECTION = 'counters';

/** Internal ObjectId plus a unique numeric id from the counter collection. */
export const cameraSchema = new Schema(
  {
    id: { type: Number, required: true, unique: true },
    name: { type: String, required: true, maxlength: 100, trim: true },
    rtsp_url: {
      type: String,
      required: true,
      maxlength: 500,
      trim: true,
      validate: {
        validator: (value: string) => value.startsWith('rtsp://'),
        message: 'URL must start with rtsp://',
      },
    },
    enabled: { type: Boolean, default: true, required: true },
    created_at: { type: Date, default: () => new Date(), required: true },
  },
  { collection: CAMERA_COLLECTION, versionKey: false },
);
cameraSchema.index({ created_at: -1 });

/**
 * The camera is a numeric reference only. Camera names are resolved at read
 * time in the repository, so a rename is reflected immediately.
 */
export const recordingSchema = new Schema(
  {
    id: { type: Number, required: true, unique: true },
    camera: { type: Number, required: true },
    filename: { type: String, required: true, maxlength: 255 },
    path: { type: String, required: true, maxlength: 500 },
    status: {
      type: String,
      required: true,
      enum: { values: ['running', 'completed', 'failed'], message: 'Invalid recording status' },
      default: 'running',
    },
    error_message: { type: String, default: '' },
    start_time: { type: Date, default: null },
    end_time: { type: Date, default: null },
    duration: { type: Number, default: null },
    size: { type: Number, default: null },
    has_gif: { type: Boolean, default: false },
    created_at: { type: Date, default: () => new Date(), required: true },
  },
  { collection: RECORDING_COLLECTION, versionKey: false },
);
recordingSchema.index({ camera: 1 });
recordingSchema.index({ created_at: -1 });
recordingSchema.index({ camera: 1, created_at: -1 });

export const counterSchema = new Schema(
  {
    _id: { type: String, required: true },
    value: { type: Number, required: true, default: 0 },
  },
  { collection: COUNTER_COLLECTION, versionKey: false },
);
