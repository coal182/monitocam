import { RecordingStatusEvent } from '../state/state.tokens';

/** Ids currently recording, shared by every camera status snapshot. */
export function recordingIdSet(events: RecordingStatusEvent[]): Set<number> {
  return new Set(events.filter((event) => event.isRecording).map((event) => event.cameraId));
}
