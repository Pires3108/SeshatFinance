import {
  compositeKey,
  compositeWindow,
  instant,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';

const manualExchangeQuotes: ExportSetReader = async (client, query) => {
  const rows = await client.manualExchangeQuoteVersion.findMany({
    orderBy: [{ quoteId: 'asc' }, { version: 'asc' }],
    take: query.limit,
    where: {
      ownerId: query.ownerId,
      ...compositeWindow<Prisma.ManualExchangeQuoteVersionWhereInput>(
        query,
        (quoteId, version) => ({ quoteId, version: Number(version) }),
        (quoteId, version) => [
          { quoteId: { gt: quoteId } },
          { quoteId, version: { gt: Number(version) } },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.quoteId, row.version),
    ownerId: row.ownerId,
    values: {
      effective_at: instant(row.effectiveAt),
      quote_id: row.quoteId,
      quote_version: row.version,
      rate: row.rate,
      recorded_at: instant(row.recordedAt),
      source: row.source,
      source_currency: row.sourceCurrencyCode,
      target_currency: row.targetCurrencyCode,
    },
  }));
};

export const exchangeQuoteExportReaders = {
  manual_exchange_quotes: manualExchangeQuotes,
};
