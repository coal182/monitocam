import { existsSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

export function siblingGifPath(videoPath: string): string {
  return join(dirname(videoPath), `${basename(videoPath, extname(videoPath))}.gif`);
}

export function removeIfExists(filePath: string): void {
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

/** Remove both the MP4 and its sibling GIF from the shared volume. */
export function removeRecordingFiles(path: string): void {
  removeIfExists(path);
  removeIfExists(siblingGifPath(path));
}
