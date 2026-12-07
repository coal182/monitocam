export type RecordingStatus = 'running' | 'completed' | 'failed';

/** Plain recording metadata in the exact response field names. */
export interface Recording {
  id: number;
  camera: number;
  camera_name: string | null;
  filename: string;
  path: string;
  status: RecordingStatus;
  error_message: string;
  start_time: string | null;
  end_time: string | null;
  duration: number | null;
  size: number | null;
  has_gif: boolean;
  created_at: string;
  timestamp: string | null;
}

export interface NewRecording {
  camera: number;
  filename: string;
  path: string;
  status?: RecordingStatus;
  error_message?: string;
  start_time?: Date | string | null;
  end_time?: Date | string | null;
  duration?: number | null;
  size?: number | null;
  has_gif?: boolean;
}
