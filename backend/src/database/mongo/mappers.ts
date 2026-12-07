import { ClientSession, Model } from 'mongoose';
import { Camera } from '../domain/camera';
import { Recording } from '../domain/recording';
import { formatLocalTimestamp, formatUtcTimestamp } from '../timestamps';
import { CameraDocument, RecordingDocument } from './models';

export function mapCameraDocument(document: CameraDocument): Camera {
  return {
    id: document.id,
    name: document.name,
    rtsp_url: document.rtsp_url,
    enabled: document.enabled,
    created_at: formatUtcTimestamp(document.created_at),
  };
}

/**
 * Resolve names by numeric camera id in the persistence adapter. More than one
 * match for an id is a data-integrity error; no match yields a null name.
 */
export async function resolveCameraNames(
  model: Model<CameraDocument>,
  cameraIds: number[],
  session?: ClientSession | null,
): Promise<Map<number, string>> {
  const uniqueIds = [...new Set(cameraIds)];
  if (uniqueIds.length === 0) {
    return new Map();
  }
  const query = model.find({ id: { $in: uniqueIds } }).select('id name');
  if (session) {
    query.session(session);
  }
  const documents = await query.exec();
  const names = new Map<number, string>();
  for (const document of documents) {
    if (names.has(document.id)) {
      throw new Error(`Multiple cameras found for numeric id ${document.id}`);
    }
    names.set(document.id, document.name);
  }
  return names;
}

export function mapRecordingDocument(
  document: RecordingDocument,
  cameraName: string | undefined,
  timeZone: string,
): Recording {
  const startTime = document.start_time instanceof Date ? document.start_time : null;
  return {
    id: document.id,
    camera: document.camera,
    camera_name: cameraName ?? null,
    filename: document.filename,
    path: document.path,
    status: document.status,
    error_message: document.error_message ?? '',
    start_time: startTime ? formatUtcTimestamp(startTime) : null,
    end_time: document.end_time instanceof Date ? formatUtcTimestamp(document.end_time) : null,
    duration: document.duration ?? null,
    size: document.size ?? null,
    has_gif: document.has_gif ?? false,
    created_at: formatUtcTimestamp(document.created_at),
    timestamp: startTime ? formatLocalTimestamp(startTime, timeZone) : null,
  };
}
