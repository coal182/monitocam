import { Inject, Injectable } from '@nestjs/common';
import { Connection } from 'mongoose';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { DatabaseProbe, MONGOOSE_CONNECTION } from './database.tokens';

const SERVER_SELECTION_TIMEOUT_MS = 2000;

@Injectable()
export class MongooseHealthProbe implements DatabaseProbe {
  private readonly uri: string;

  constructor(
    @Inject(MONGOOSE_CONNECTION) private readonly connection: Connection,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.uri = config.mongoUri;
    this.connection.on('error', () => undefined);
  }

  async ping(): Promise<boolean> {
    try {
      if (this.connection.readyState === 0) {
        await this.connection.openUri(this.uri, {
          serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS,
        });
      } else if (this.connection.readyState === 2) {
        await this.connection.asPromise();
      }

      const db = this.connection.db;
      if (!db) {
        return false;
      }
      await db.admin().ping();
      return true;
    } catch {
      return false;
    }
  }
}
