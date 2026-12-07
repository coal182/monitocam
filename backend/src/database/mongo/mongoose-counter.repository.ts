import { Inject, Injectable } from '@nestjs/common';
import { Model } from 'mongoose';
import { CounterRepository } from '../repository.tokens';
import { CounterDocument } from './models';
import { COUNTER_MODEL } from './mongo.tokens';

const MAX_RETRIES = 3;

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: number }).code === 11000
  );
}

@Injectable()
export class MongooseCounterRepository implements CounterRepository {
  constructor(@Inject(COUNTER_MODEL) private readonly model: Model<CounterDocument>) {}

  /** Atomic $inc with upsert; concurrent first allocations may race on _id. */
  async next(scope: string): Promise<number> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
      try {
        const counter = await this.model
          .findOneAndUpdate({ _id: scope }, { $inc: { value: 1 } }, { upsert: true, new: true })
          .exec();
        if (!counter) {
          throw new Error(`Counter allocation failed for ${scope}`);
        }
        return counter.value;
      } catch (error) {
        if (isDuplicateKeyError(error) && attempt < MAX_RETRIES - 1) {
          continue;
        }
        throw error;
      }
    }
    throw new Error(`Counter allocation failed for ${scope}`);
  }
}
