import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { Public } from './public.decorator';
import { SessionUser } from './session.guard';
import { SessionService } from './session.service';

interface LoginBody {
  username?: unknown;
  password?: unknown;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly sessions: SessionService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('login/')
  @HttpCode(HttpStatus.OK)
  @Public()
  login(@Body() body: LoginBody, @Res({ passthrough: true }) response: Response) {
    const errors: Record<string, string[]> = {};
    for (const field of ['username', 'password'] as const) {
      const value = body?.[field];
      if (value === undefined) {
        errors[field] = ['This field is required.'];
      } else if (typeof value !== 'string' || value.trim() === '') {
        errors[field] = ['This field may not be blank.'];
      }
    }
    if (Object.keys(errors).length > 0) {
      throw new HttpException(errors, HttpStatus.BAD_REQUEST);
    }
    const username = body.username as string;
    const password = body.password as string;
    if (
      !this.config.auth.username ||
      !this.config.auth.password ||
      username !== this.config.auth.username ||
      password !== this.config.auth.password
    ) {
      response.setHeader('WWW-Authenticate', 'Bearer realm="api"');
      throw new HttpException({ detail: 'Invalid credentials' }, HttpStatus.UNAUTHORIZED);
    }

    const accessToken = this.sessions.sign(username);
    response.cookie('access_token', accessToken, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: this.config.sessionTtlSeconds * 1000,
      path: '/',
      secure: this.config.cookieSecure,
    });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      username,
    };
  }

  @Post('logout/')
  @HttpCode(HttpStatus.OK)
  @Public()
  logout(@Res({ passthrough: true }) response: Response) {
    const secure = this.config.cookieSecure ? '; Secure' : '';
    response.setHeader(
      'Set-Cookie',
      `access_token=""; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax${secure}`,
    );
    return { message: 'Logged out' };
  }

  @Get('me/')
  me(@Req() request: Request & { user?: SessionUser }) {
    return { username: request.user?.username };
  }
}
