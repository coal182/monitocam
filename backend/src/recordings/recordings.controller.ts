import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { createReadStream, statSync } from 'node:fs';
import { Request, Response } from 'express';
import { Recording } from '../database/domain/recording';
import { CleanupResult, CleanupService } from './cleanup.service';
import {
  GifDeliveryResult,
  GifDeliveryService,
  GifRecordingNotFoundError,
  GENERATING_BODY,
  GIF_NOT_FOUND_DETAIL,
} from './gif-delivery.service';
import {
  RecordingsService,
  RECORDING_NOT_FOUND_DETAIL,
  RecordingFileNotFoundError,
  RecordingNotFoundError,
} from './recordings.service';

function serialize(recording: Recording) {
  return {
    id: recording.id,
    camera: recording.camera,
    camera_name: recording.camera_name,
    filename: recording.filename,
    path: recording.path,
    status: recording.status,
    error_message: recording.error_message,
    start_time: recording.start_time,
    end_time: recording.end_time,
    duration: recording.duration,
    size: recording.size,
    has_gif: recording.has_gif,
    created_at: recording.created_at,
    timestamp: recording.timestamp,
  };
}

function throwNotFound(error: unknown): never {
  if (
    error instanceof RecordingNotFoundError ||
    error instanceof RecordingFileNotFoundError ||
    error instanceof GifRecordingNotFoundError
  ) {
    throw new HttpException({ detail: error.message }, HttpStatus.NOT_FOUND);
  }
  throw error;
}

@Controller('recordings')
export class RecordingsController {
  constructor(
    private readonly recordings: RecordingsService,
    private readonly cleanup: CleanupService,
    private readonly gifs: GifDeliveryService,
  ) {}

  @Get('/')
  async list(@Query('camera_id') cameraId?: string): Promise<Array<ReturnType<typeof serialize>>> {
    const recordings = await this.recordings.findAll(cameraId === undefined ? undefined : Number(cameraId));
    return recordings.map(serialize);
  }

  @Get('gifs/list/')
  async gifList(
    @Req() request: Request,
    @Query() query: Record<string, unknown>,
  ): Promise<{
    count: number;
    next: string | null;
    previous: string | null;
    results: Array<ReturnType<typeof serialize>>;
  }> {
    const cameraId =
      typeof query.camera_id === 'string' ? Number(query.camera_id) : undefined;
    const page = await this.gifs.list({
      cameraId,
      page: typeof query.page === 'string' ? query.page : undefined,
      pageSize: typeof query.page_size === 'string' ? query.page_size : undefined,
      protocol: request.protocol,
      host: request.get('host') ?? 'localhost',
      path: request.path,
      query,
    });
    return { ...page, results: page.results.map(serialize) };
  }

  @Get(':id/')
  async findOne(@Param('id') id: string): Promise<ReturnType<typeof serialize>> {
    try {
      return serialize(await this.recordings.findById(Number(id)));
    } catch (error) {
      return throwNotFound(error);
    }
  }

  @Get(':id/stream/')
  async stream(
    @Param('id') id: string,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    let file!: { recording: Recording; path: string };
    try {
      file = await this.recordings.getFile(Number(id));
    } catch (error) {
      throwNotFound(error);
    }

    const size = statSync(file.path).size;
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (range && (start >= size || end < start)) {
      response
        .status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
        .set('Content-Range', `bytes */${size}`)
        .end();
      return;
    }

    response.status(range ? HttpStatus.PARTIAL_CONTENT : HttpStatus.OK);
    response.set({
      'Content-Type': 'video/mp4',
      'Content-Disposition': `inline; filename="${file.recording.filename}"`,
      'Content-Length': String(range ? end - start + 1 : size),
      'Accept-Ranges': 'bytes',
    });
    if (range) {
      response.set('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    if (size === 0) {
      response.end();
      return;
    }
    createReadStream(file.path, { start, end }).pipe(response);
  }

  @Get(':id/download/')
  async download(@Param('id') id: string, @Res() response: Response): Promise<void> {
    let file!: { recording: Recording; path: string };
    try {
      file = await this.recordings.getFile(Number(id));
    } catch (error) {
      throwNotFound(error);
    }

    response.set({
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="${file.recording.filename}"`,
      'Content-Length': String(statSync(file.path).size),
    });
    createReadStream(file.path).pipe(response);
  }

  @Get(':id/get_gif/')
  async getGif(@Param('id') id: string, @Res() response: Response): Promise<void> {
    await this.sendGif(id, RECORDING_NOT_FOUND_DETAIL, response);
  }

  @Get('gifs/:id/file/')
  async gifFile(@Param('id') id: string, @Res() response: Response): Promise<void> {
    await this.sendGif(id, GIF_NOT_FOUND_DETAIL, response);
  }

  private async sendGif(id: string, missingDetail: string, response: Response): Promise<void> {
    let result!: GifDeliveryResult;
    try {
      result = await this.gifs.prepare(Number(id), missingDetail);
    } catch (error) {
      throwNotFound(error);
    }

    if (result.kind === 'generating') {
      response.status(HttpStatus.OK).json(GENERATING_BODY);
      return;
    }
    if (result.kind === 'redirect') {
      response
        .status(HttpStatus.OK)
        .set('Content-Type', 'image/gif')
        .set('X-Accel-Redirect', result.location)
        .end();
      return;
    }
    response.status(HttpStatus.OK).set({
      'Content-Type': 'image/gif',
      'Content-Disposition': `inline; filename="${result.filename}"`,
      'Content-Length': String(statSync(result.path).size),
    });
    createReadStream(result.path).pipe(response);
  }

  @Delete('cleanup/:days/')
  async cleanupOld(@Param('days') days: string): Promise<CleanupResult> {
    return this.cleanup.cleanup(Number(days));
  }

  @Delete(':id/')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string): Promise<void> {
    try {
      await this.recordings.remove(Number(id));
    } catch (error) {
      throwNotFound(error);
    }
  }
}
