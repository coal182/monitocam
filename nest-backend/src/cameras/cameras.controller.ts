import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Post } from '@nestjs/common';
import { CameraValidationError, CameraWithStatus, CameraService } from './camera.service';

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
  constructor(private readonly cameras: CameraService) {}

  @Get('/')
  async list(): Promise<Array<ReturnType<typeof serialize>>> {
    const cameras = await this.cameras.findAll();
    return cameras.map(serialize);
  }

  @Post('/')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() body: { name?: string; rtsp_url?: string; enabled?: boolean }): Promise<ReturnType<typeof serialize>> {
    try {
      return serialize(
        await this.cameras.create({
          name: body?.name as string,
          rtsp_url: body?.rtsp_url as string,
          enabled: body?.enabled,
        }),
      );
    } catch (error) {
      if (error instanceof CameraValidationError) {
        throw new HttpException({ [error.field]: [error.message] }, HttpStatus.BAD_REQUEST);
      }
      throw error;
    }
  }
}
