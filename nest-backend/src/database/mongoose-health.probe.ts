import { Inject, Injectable } from '@nestjs/common';
import { Connection } from 'mongoose';
import { DatabaseProbe, MONGOOSE_CONNECTION } from './database.tokens';

const DEFAULT_MONGODB_URI = 'mongodb://mongo:27017/monitocam?replicaSet=rs0';
const SERVER_SELECTION_TIMEOUT_MS = 2000;

@Injectable()
export class MongooseHealthProbe implements DatabaseProbe {
  private readonly uri: string;

  constructor(@Inject(MONGOOSE_CONNECTION) private readonly connection: Connection) {
    // Ticket 02 moves this to the validated configuration module.
    this.uri = process.env.MONGODB_URI ?? DEFAULT_MONGODB_URI;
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
