import { existsSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { Recording } from '../database/domain/recording';
import { RECORDING_REPOSITORY, RecordingRepository } from '../database/repository.tokens';
import { GENERATE_GIF_JOB } from '../state/job-names';
import { JOB_QUEUES, JobQueues } from '../state/state.tokens';
import { siblingGifPath } from './recording-files';

export const GENERATING_BODY = { status: 'generating', message: 'GIF generation started' };
export const GIF_NOT_FOUND_DETAIL = 'Recording not found';
export const INVALID_PAGE_DETAIL = 'Invalid page.';
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export class GifRecordingNotFoundError extends Error {
  constructor(detail: string) {
    super(detail);
  }
}

export type GifDeliveryResult =
  | { kind: 'generating' }
  | { kind: 'redirect'; location: string }
  | { kind: 'file'; path: string; filename: string };

export interface GifListRequest {
  cameraId?: number;
  page?: string;
  pageSize?: string;
  protocol: string;
  host: string;
  path: string;
  query: Record<string, unknown>;
}

export interface GifListPage {
  count: number;
  next: string | null;
  previous: string | null;
  results: Recording[];
}

/** GIF lookup, on-demand generation dispatch and DRF-shaped GIF listing. */
@Injectable()
export class GifDeliveryService {
  constructor(
    @Inject(RECORDING_REPOSITORY) private readonly recordings: RecordingRepository,
    @Inject(JOB_QUEUES) private readonly queues: JobQueues,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async prepare(id: number, missingDetail: string): Promise<GifDeliveryResult> {
    const recording = await this.recordings.findById(id);
    if (!recording) {
      throw new GifRecordingNotFoundError(missingDetail);
    }

    const gifPath = siblingGifPath(recording.path);
    if (!existsSync(gifPath)) {
      await this.queues.enqueue('media', GENERATE_GIF_JOB, { recordingId: recording.id });
      return { kind: 'generating' };
    }

    const internalPath = this.internalPath(gifPath);
    if (internalPath !== null) {
      return { kind: 'redirect', location: `/internal-gifs/${internalPath}` };
    }
    return { kind: 'file', path: gifPath, filename: basename(gifPath) };
  }

  async list(request: GifListRequest): Promise<GifListPage> {
    const recordings = await this.recordings.findAll(request.cameraId);
    const withGifs = recordings.filter((recording) => recording.has_gif);
    const pageSize = this.pageSize(request.pageSize);
    const count = withGifs.length;
    const lastPage = Math.max(1, Math.ceil(count / pageSize));
    const page = this.pageNumber(request.page, lastPage, count);
    const start = (page - 1) * pageSize;

    return {
      count,
      next: page < lastPage ? this.link(request, page + 1) : null,
      previous: page > 1 ? this.link(request, page === 2 ? null : page - 1) : null,
      results: withGifs.slice(start, start + pageSize),
    };
  }

  private internalPath(gifPath: string): string | null {
    const relativePath = relative(resolve(this.config.recordingsPath), resolve(gifPath));
    if (
      relativePath === '' ||
      relativePath === '..' ||
      relativePath.startsWith(`..${sep}`) ||
      isAbsolute(relativePath)
    ) {
      return null;
    }
    return relativePath.split(sep).join('/');
  }

  private pageSize(raw: string | undefined): number {
    if (raw === undefined) {
      return DEFAULT_PAGE_SIZE;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return DEFAULT_PAGE_SIZE;
    }
    return Math.min(parsed, MAX_PAGE_SIZE);
  }

  private pageNumber(raw: string | undefined, lastPage: number, count: number): number {
    if (raw === undefined || raw === '') {
      return 1;
    }
    if (raw === 'last') {
      return lastPage;
    }
    if (!/^\d+$/.test(raw)) {
      this.invalidPage();
    }
    const page = Number(raw);
    if (!Number.isSafeInteger(page) || page < 1 || page > lastPage || (count === 0 && page > 1)) {
      this.invalidPage();
    }
    return page;
  }

  private invalidPage(): never {
    throw new HttpException({ detail: INVALID_PAGE_DETAIL }, HttpStatus.NOT_FOUND);
  }

  /** Replace `page` in place when present, otherwise append it; page 1 drops it. */
  private link(request: GifListRequest, page: number | null): string {
    const params = new URLSearchParams();
    let hadPage = false;
    for (const [key, value] of Object.entries(request.query)) {
      if (key === 'page') {
        hadPage = true;
        if (page !== null) {
          params.append(key, String(page));
        }
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          params.append(key, String(item));
        }
      } else if (value !== undefined) {
        params.append(key, String(value));
      }
    }
    if (page !== null && !hadPage) {
      params.append('page', String(page));
    }
    const query = params.toString();
    return `${request.protocol}://${request.host}${request.path}${query ? `?${query}` : ''}`;
  }
}
