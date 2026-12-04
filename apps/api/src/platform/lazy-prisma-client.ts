import { AsyncLocalStorage } from 'node:async_hooks';

import { createPrismaClient, type PrismaReadClient } from '@seshat/database';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';

@Injectable()
export class LazyPrismaClient implements OnApplicationShutdown {
  private client: ReturnType<typeof createPrismaClient> | undefined;
  private readonly snapshot = new AsyncLocalStorage<PrismaReadClient>();

  public get readSnapshot(): PrismaReadClient | undefined {
    return this.snapshot.getStore();
  }

  public withReadSnapshot<T>(work: () => Promise<T>): Promise<T> {
    return this.get().$transaction(
      async (client) => {
        await client.$executeRaw`SET TRANSACTION READ ONLY`;
        return this.snapshot.run(client, work);
      },
      { isolationLevel: 'RepeatableRead', timeout: 15_000 },
    );
  }

  public get(): ReturnType<typeof createPrismaClient> {
    if (this.client !== undefined) return this.client;
    const connectionString = process.env.DATABASE_URL;
    if (connectionString === undefined || connectionString.length === 0) {
      throw new Error('DATABASE_URL is required for persistence.');
    }
    this.client = createPrismaClient(connectionString);
    return this.client;
  }

  public async onApplicationShutdown(): Promise<void> {
    await this.client?.$disconnect();
  }
}
