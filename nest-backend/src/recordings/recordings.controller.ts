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
  RecordingsService,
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

function notFound(error: unknown): never {
  if (error instanceof RecordingNotFoundError || error instanceof RecordingFileNotFoundError) {
    throw new HttpException({ detail: error.message }, HttpStatus.NOT_FOUND);
  }
  throw error;
}

@Controller('recordings')
export class RecordingsController {
  constructor(
    private readonly recordings: RecordingsService,
    private readonly cleanup: CleanupService,
  ) {}

  @Get('/')
  async list(@Query('camera_id') cameraId?: string): Promise<Array<ReturnType<typeof serialize>>> {
    const recordings = await this.recordings.findAll(cameraId === undefined ? undefined : Number(cameraId));
    return recordings.map(serialize);
  }

  @Get(':id/')
  async findOne(@Param('id') id: string): Promise<ReturnType<typeof serialize>> {
    try {
      return serialize(await this.recordings.findById(Number(id)));
    } catch (error) {
      return notFound(error);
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
      notFound(error);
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
      notFound(error);
    }

    response.set({
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="${file.recording.filename}"`,
      'Content-Length': String(statSync(file.path).size),
    });
    createReadStream(file.path).pipe(response);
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
      notFound(error);
    }
  }
}
