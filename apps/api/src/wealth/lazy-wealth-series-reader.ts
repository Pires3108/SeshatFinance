import type {
  WealthSeriesQuery,
  WealthSeriesRead,
  WealthSeriesReader,
} from '@seshat/application';
import { PrismaWealthSeriesReader } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyWealthSeriesReader implements WealthSeriesReader {
  private reader: PrismaWealthSeriesReader | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public readSeries(query: WealthSeriesQuery): Promise<WealthSeriesRead> {
    this.reader ??= new PrismaWealthSeriesReader(this.prisma.get());
    return this.reader.readSeries(query);
  }
}
