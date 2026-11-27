import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Patch,
  Res,
} from '@nestjs/common';
import { readFile } from 'fs/promises';
import { Response } from 'express';
import { join } from 'path';
import { positiveId } from '../common/positive-id';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { CameraValidationError, CameraWithStatus, CameraService } from './camera.service';

const CAMERA_NOT_FOUND = { detail: 'No Camera matches the given query.' };
const SNAPSHOT_NOT_FOUND = { detail: 'No snapshot available' };

type CameraBody = { name?: string; rtsp_url?: string; enabled?: boolean };

function requireId(value: string): number {
  const id = positiveId(value);
  if (id === null) {
    throw new HttpException(CAMERA_NOT_FOUND, HttpStatus.NOT_FOUND);
  }
  return id;
}

function requireValue<T>(value: T | null): T {
  if (value === null) {
    throw new HttpException(CAMERA_NOT_FOUND, HttpStatus.NOT_FOUND);
  }
  return value;
}

function rethrowValidation(error: unknown): never {
  if (error instanceof CameraValidationError) {
    throw new HttpException({ [error.field]: [error.message] }, HttpStatus.BAD_REQUEST);
  }
  throw error;
}

function serialize(camera: CameraWithStatus) {
  return {
    id: camera.id,
    name: camera.name,
    rtsp_url: camera.rtsp_url,
    enabled: camera.enabled,
    status: camera.status,
    created_at: camera.created_at,
  };
}

@Controller('cameras')
export class CamerasController {
  constructor(
    private readonly cameras: CameraService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('/')
  async list(): Promise<Array<ReturnType<typeof serialize>>> {
    const cameras = await this.cameras.findAll();
    return cameras.map(serialize);
  }

  @Post('/')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() body: CameraBody): Promise<ReturnType<typeof serialize>> {
    try {
      return serialize(
        await this.cameras.create({
          name: body?.name as string,
          rtsp_url: body?.rtsp_url as string,
          enabled: body?.enabled,
        }),
      );
    } catch (error) {
      rethrowValidation(error);
    }
  }

  @Put(':id/')
  async replace(@Param('id') id: string, @Body() body: CameraBody): Promise<ReturnType<typeof serialize>> {
    return this.applyUpdate(id, body);
  }

  @Patch(':id/')
  async update(@Param('id') id: string, @Body() body: CameraBody): Promise<ReturnType<typeof serialize>> {
    return this.applyUpdate(id, body);
  }

  private async applyUpdate(id: string, body: CameraBody): Promise<ReturnType<typeof serialize>> {
    try {
      return serialize(
        requireValue(
          await this.cameras.update(requireId(id), {
            name: body?.name,
            rtsp_url: body?.rtsp_url,
            enabled: body?.enabled,
          }),
        ),
      );
    } catch (error) {
      rethrowValidation(error);
    }
  }

  @Post(':id/start/')
  @HttpCode(HttpStatus.OK)
  async start(@Param('id') id: string) {
    const cameraIdValue = requireValue(await this.cameras.enqueueStart(requireId(id)));
    return { status: 'recording', camera_id: cameraIdValue };
  }

  @Post(':id/stop/')
  @HttpCode(HttpStatus.OK)
  async stop(@Param('id') id: string) {
    const cameraIdValue = requireValue(await this.cameras.enqueueStop(requireId(id)));
    return { status: 'stopped', camera_id: cameraIdValue };
  }

  @Delete(':id/')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string): Promise<void> {
    const deleted = await this.cameras.remove(requireId(id));
    if (!deleted) {
      throw new HttpException(CAMERA_NOT_FOUND, HttpStatus.NOT_FOUND);
    }
  }

  @Get('statuses/')
  async statuses() {
    return this.cameras.statusesForAll();
  }

  @Get(':id/status/')
  async status(@Param('id') id: string) {
    return requireValue(await this.cameras.statusFor(requireId(id)));
  }

  @Get(':id/errors/')
  async errors(@Param('id') id: string) {
    return requireValue(await this.cameras.errorsFor(requireId(id)));
  }

  @Get(':id/snapshot/')
  async snapshot(@Param('id') id: string, @Res() response: Response): Promise<void> {
    const numericId = requireValue(await this.cameras.findById(requireId(id))).id;
    const snapshotPath = join(
      this.config.recordingsPath,
      `camera_${numericId}`,
      'snapshot.jpg',
    );
    try {
      const jpeg = await readFile(snapshotPath);
      response.setHeader('Content-Type', 'image/jpeg');
      response.send(jpeg);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new HttpException(SNAPSHOT_NOT_FOUND, HttpStatus.NOT_FOUND);
      }
      throw error;
    }
  }

  @Get(':id/')
  async findOne(@Param('id') id: string): Promise<ReturnType<typeof serialize>> {
    return serialize(requireValue(await this.cameras.findById(requireId(id))));
  }
}
