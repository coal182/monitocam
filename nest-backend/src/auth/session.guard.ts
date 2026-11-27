import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { IS_PUBLIC_KEY } from './public.decorator';
import { SessionService } from './session.service';

export interface SessionUser {
  user_id: number;
  username: string;
}

type SessionRequest = Request & { cookies?: Record<string, string>; user?: SessionUser };

const UNAUTHORIZED_BODY = { detail: 'Authentication credentials were not provided.' };

function bearerToken(header: string | undefined): string | undefined {
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}

/** Default guard for every route except @Public(); cookie takes precedence over Bearer. */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<SessionRequest>();
    const response = context.switchToHttp().getResponse<Response>();
    const cookieToken = request.cookies?.access_token;
    const token = cookieToken ? cookieToken : bearerToken(request.headers.authorization);
    const claims = token ? this.sessions.verify(token) : null;
    if (!claims) {
      response.setHeader('WWW-Authenticate', 'Bearer realm="api"');
      throw new HttpException(UNAUTHORIZED_BODY, HttpStatus.UNAUTHORIZED);
    }

    request.user = {
      user_id: claims.user_id,
      username: this.config.auth.username ?? claims.username,
    };
    return true;
  }
}
