import { describe, expect, it } from 'vitest';

import { groupOfSet, type ExportItem, type ExportSet } from './export-contract';
import {
  acceptedMessage,
  deletionWarning,
  endedMessage,
  failureMessages,
  progressLabel,
  requestErrorMessage,
  selectionSummary,
  sizeLabel,
} from './export-messages';
import { responseFileName } from './save-file';

const running: ExportItem = {
  completedAt: null,
  expiresAt: null,
  failureCode: null,
  format: 'csv',
  id: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
  recordsTotal: 5000,
  recordsWritten: 1200,
  requestedAt: '2026-12-24T12:00:00.000Z',
  selection: {
    from: null,
    sets: Object.keys(groupOfSet) as ExportSet[],
    states: ['active', 'archived'],
    timeZone: 'America/Sao_Paulo',
    toExclusive: null,
  },
  sizeBytes: null,
  status: 'running',
};

describe('export messages', () => {
  it('explains each limit and hides unknown codes', () => {
    expect(requestErrorMessage(409, 'EXPORT_ALREADY_ACTIVE')).toContain(
      'em andamento',
    );
    expect(requestErrorMessage(409, 'EXPORT_FILE_LIMIT')).toContain(
      'limite de arquivos',
    );
    expect(requestErrorMessage(429, 'EXPORT_QUEUE_FULL')).toContain('servidor');
    expect(failureMessages.too_many_records).toContain('200 mil registros');
    expect(requestErrorMessage(503, 'toString')).toBe(requestErrorMessage(503));
  });

  it('describes progress, size and scope', () => {
    expect(progressLabel(running)).toBe('1.200 de 5.000 registros.');
    expect(progressLabel({ ...running, recordsTotal: null })).toBe(
      'Contando os registros.',
    );
    expect([1, 812, 1434, 69_206_016].map(sizeLabel)).toEqual([
      '1 byte',
      '812 bytes',
      '1,4 KB',
      '66 MB',
    ]);
    expect(selectionSummary(running.selection)).toEqual([
      'Todos os tipos de dado',
      'Todo o período',
      'Com arquivados, sem lixeira',
    ]);
    expect(
      selectionSummary({
        ...running.selection,
        accountIds: [running.id],
        from: '2026-12-01',
        sets: ['budgets'],
        states: ['active', 'trashed'],
        toExclusive: '2027-01-01',
      }),
    ).toEqual([
      'Orçamentos',
      'De 01/12/2026 a 31/12/2026',
      '1 conta',
      'Sem arquivados, com lixeira',
    ]);
  });

  it('tells a new export from the answer to an earlier request', () => {
    const { id } = running;
    const done: ExportItem = { ...running, status: 'done' };
    expect(acceptedMessage(id, false, [running])).toMatch(
      /^Exportação pedida/u,
    );
    expect(acceptedMessage(id, true, [running])).toMatch(/^Exportação pedida/u);
    expect(acceptedMessage(id, true, [done])).toContain('já terminou');
    expect(acceptedMessage(id, true, [])).toContain('não está mais na lista');
    expect(acceptedMessage(id, true, null)).toContain('atualizar a lista');
  });

  it('announces only an export that ended since the last read', () => {
    const done: ExportItem = { ...running, status: 'done' };
    expect(endedMessage([running], [running])).toBeNull();
    expect(endedMessage([done], [done])).toBeNull();
    expect(endedMessage([running], [])).toBeNull();
    expect(endedMessage([running], [done])?.kind).toBe('status');
    expect(
      endedMessage(
        [running],
        [{ ...running, failureCode: 'too_many_records', status: 'failed' }],
      ),
    ).toMatchObject({ kind: 'error' });
    expect(deletionWarning(done)).toContain('apagado');
    expect(deletionWarning(running)).toContain('interrompida');
  });

  it('takes only the expected file name from the response', () => {
    const named = (value: string): string =>
      responseFileName(new Headers({ 'content-disposition': value }), 'csv');
    expect(
      named('attachment; filename="seshat-exportacao-2026-12-24.zip"'),
    ).toBe('seshat-exportacao-2026-12-24.zip');
    expect(named('attachment; filename="../outro.exe"')).toBe(
      'seshat-exportacao.zip',
    );
  });
});
