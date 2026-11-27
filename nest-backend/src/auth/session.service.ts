import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';

export interface SessionClaims {
  user_id: number;
  username: string;
}

const TOKEN_TYPE = 'access';
const USER_ID = 1;

/** Stateless fixed-lifetime HS256 Session. No refresh token is issued or consumed. */
@Injectable()
export class SessionService {
  private readonly secret: string;
  private readonly ttlSeconds: number;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.secret = config.jwtSecret;
    this.ttlSeconds = config.sessionTtlSeconds;
  }

  sign(username: string): string {
    const issuedAt = Math.floor(Date.now() / 1000);
    const payload = {
      token_type: TOKEN_TYPE,
      exp: issuedAt + this.ttlSeconds,
      iat: issuedAt,
      jti: randomBytes(16).toString('hex'),
      user_id: USER_ID,
      username,
    };
    return jwt.sign(payload, this.secret, { algorithm: 'HS256' });
  }

  verify(token: string): SessionClaims | null {
    let decoded: JwtPayload | string;
    try {
      decoded = jwt.verify(token, this.secret, { algorithms: ['HS256'] });
    } catch {
      return null;
    }
    if (typeof decoded !== 'object') {
      return null;
    }
    const issuedAt = decoded.iat;
    const expiresAt = decoded.exp;
    if (
      decoded.token_type !== TOKEN_TYPE ||
      decoded.user_id !== USER_ID ||
      typeof decoded.username !== 'string' ||
      typeof decoded.jti !== 'string' ||
      !/^[0-9a-f]{32}$/.test(decoded.jti) ||
      !Number.isInteger(issuedAt) ||
      !Number.isInteger(expiresAt) ||
      (issuedAt as number) > Math.floor(Date.now() / 1000) ||
      (expiresAt as number) - (issuedAt as number) !== this.ttlSeconds
    ) {
      return null;
    }
    return { user_id: decoded.user_id, username: decoded.username };
  }
}
