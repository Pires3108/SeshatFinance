import { describe, expect, it } from 'vitest';

import type { ImportBankTemplate } from './import-contract';
import {
  balanceCheckMessage,
  bankTemplateMessage,
  directionMessage,
  documentNotices,
  invoiceMessage,
  failureMessage,
  importErrorMessage,
  rowErrorMessage,
  statusLabel,
} from './import-messages';

describe('import error messages', () => {
  it.each([
    ['IMPORT_FILE_TOO_LARGE', 413, 'O arquivo excede o limite de 5 MB.'],
    [
      'IMPORT_UNSUPPORTED_FILE',
      415,
      'O arquivo não é de um tipo aceito (OFX, CSV, JSON, XLSX ou PDF) ou o conteúdo não corresponde à extensão.',
    ],
    [
      'IMPORT_TOO_MANY_ROWS',
      422,
      'O arquivo tem mais de 10.000 linhas. Divida-o em arquivos menores.',
    ],
    [
      'IMPORT_FORMAT_UNAVAILABLE',
      422,
      'Este formato de importação ainda não está disponível.',
    ],
    [
      'IMPORT_TEMPLATE_FORMAT_MISMATCH',
      422,
      'O modelo escolhido é de outro formato de arquivo. Escolha um modelo do mesmo formato.',
    ],
    [
      'IMPORT_TEMPLATE_NAME_TAKEN',
      409,
      'Já existe um modelo com este nome. Escolha outro nome.',
    ],
    [
      'IMPORT_TEMPLATE_VERSION_CONFLICT',
      409,
      'O modelo foi alterado em outra sessão. Recarregue a página e tente de novo.',
    ],
  ])('maps %s to its pt-BR message', (code, status, message) => {
    expect(importErrorMessage('upload', status, code)).toBe(message);
  });

  it('falls back to the status for an unknown or missing code', () => {
    expect(importErrorMessage('upload', 413, 'SOMETHING_ELSE')).toBe(
      'O arquivo excede o limite de 5 MB.',
    );
    expect(importErrorMessage('upload', 404)).toBe(
      'A conta ou o modelo escolhido não foi encontrado. Atualize a página e escolha de novo.',
    );
    expect(importErrorMessage('upload', 409)).toBe(
      'Este envio já está em andamento. Aguarde um instante e tente novamente.',
    );
    expect(importErrorMessage('template', 409)).toBe(
      'Este modelo conflita com outro. Recarregue a página e tente de novo.',
    );
    expect(importErrorMessage('inspect', 503)).toBe(
      'Não foi possível analisar o arquivo. Tente novamente.',
    );
  });

  it('never echoes a code it does not know', () => {
    const message = importErrorMessage('inspect', 500, '<b>raw</b>');
    expect(message).not.toContain('raw');
  });
});

describe('bank template messages (US-079)', () => {
  const template: ImportBankTemplate = {
    balanceCheck: { result: 'matched', rows: [] },
    confidence: 'high',
    evidence: ['institution_name', 'day_headings'],
    status: 'applied',
    template: 'nubank-account',
    version: 1,
  };

  it('names the template used and what identified it', () => {
    expect(bankTemplateMessage(template)).toBe(
      'Modelo usado: Nubank, conta (versão 1). Reconhecido por: nome da instituição, títulos de cada dia.',
    );
    expect(
      bankTemplateMessage({ ...template, confidence: 'medium' }),
    ).toContain('O arquivo não traz o nome da instituição');
  });

  it('warns that a changed layout went to the generic reader', () => {
    expect(
      bankTemplateMessage({ ...template, status: 'layout_changed' }),
    ).toContain('Foi usada a leitura genérica');
    expect(bankTemplateMessage({ ...template, status: 'refused' })).toContain(
      'não foi usado, como você escolheu',
    );
  });

  it('says where the printed balances stop matching', () => {
    const check = (
      result: ImportBankTemplate['balanceCheck']['result'],
      rows: number[] = [],
    ): string | null =>
      balanceCheckMessage({ ...template, balanceCheck: { result, rows } });
    expect(check('unavailable')).toBeNull();
    expect(check('matched')).toContain('conferem');
    expect(check('mismatched')).toContain('não conferem com o que foi lido.');
    expect(check('mismatched', [3])).toContain('na linha 3 da prévia');
    expect(
      check(
        'mismatched',
        Array.from({ length: 11 }, (_, index) => index + 1),
      ),
    ).toContain('nas linhas 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 e outras da prévia');
  });

  it('warns that card purchases are not compared with an invoice', () => {
    expect(invoiceMessage(template)).toBeNull();
    for (const status of ['applied', 'layout_changed', 'refused'] as const) {
      expect(
        invoiceMessage({ ...template, status, template: 'nubank-card' }),
      ).toContain('registradas em Cartões não são comparadas');
    }
  });

  it('tells that a kind column settles the direction of a CSV like an invoice', () => {
    expect(directionMessage(template)).toBeNull();
    expect(
      directionMessage({ ...template, template: 'nubank-card' }),
    ).toContain('mapeie-a em “Tipo”');
  });

  it('asks for a card account and for excluding the payment', () => {
    expect(failureMessage('card_account_required')).toContain(
      'conta do tipo cartão de crédito',
    );
    expect(
      rowErrorMessage(
        { action: 'exclude_row', code: 'card_payment', field: 'kind' },
        true,
      ),
    ).toContain('Exclua a linha.');
  });
});

describe('batch and row messages', () => {
  it('explains each failure code', () => {
    expect(failureMessage('unknown_columns')).toBe(
      'As colunas do arquivo não correspondem ao mapeamento. Ajuste o mapeamento e envie de novo.',
    );
    expect(failureMessage('no_rows')).toBe(
      'O arquivo não tem linhas para importar.',
    );
    expect(failureMessage('not-a-code')).toBe('A importação falhou.');
    expect(failureMessage(null)).toBe('A importação falhou.');
  });

  it('groups the PDF pages to check by reason (ADR-052)', () => {
    expect(
      documentNotices({
        notices: [
          { page: 2, reason: 'no_rows' },
          { page: 3, reason: 'images' },
          { page: 4, reason: 'no_rows' },
          { page: 5, reason: 'unreadable' },
          { page: 6, reason: 'no_rows' },
          { page: 6, reason: 'slanted_text' },
          { lines: [3, 5, 9], page: 6, reason: 'summary_lines' },
          { lines: [12], page: 6, reason: 'unmatched_lines' },
        ],
        pageCount: 6,
      }),
    ).toEqual([
      'Página 5: não foi possível ler.',
      'Páginas 2, 4 e 6: nenhum lançamento foi reconhecido.',
      'Página 3: tem imagens que podem esconder lançamentos.',
      'Página 6: tem texto inclinado ou na vertical, que não foi lido.',
      'Página 6: 1 linha que pode ser um lançamento não foi importada (linha 12, contando do topo).',
      'Página 6: 3 linhas com nome de saldo ou total não foram importadas (linhas 3, 5 e 9, contando do topo).',
    ]);
    expect(documentNotices({ notices: [], pageCount: 1 })).toEqual([]);
    const lines = Array.from({ length: 12 }, (_, index) => index + 1);
    expect(
      documentNotices({
        notices: [{ lines, page: 1, reason: 'unmatched_lines' }],
        pageCount: 1,
      })[0],
    ).toContain('(linhas 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 e mais 2, contando');
  });

  it('tells how to settle a currency the statement does not state', () => {
    const error = {
      action: 'confirm_currency',
      code: 'ambiguous_currency',
      field: 'currency',
    } as const;
    expect(rowErrorMessage(error, true)).toBe(
      'Moeda: o extrato não informa a moeda. Se o valor está na moeda da conta, use “Corrigir” e salve; senão, exclua a linha.',
    );
  });

  it('labels the statuses', () => {
    expect(statusLabel('preview')).toBe('Prévia pronta');
    expect(statusLabel('failed')).toBe('Falhou');
  });

  it('describes a row error by field, reason and action', () => {
    expect(
      rowErrorMessage({
        action: 'fix_format',
        code: 'invalid_date',
        field: 'date',
      }),
    ).toBe('Data: data inválida. Corrija o formato no arquivo.');
    expect(
      rowErrorMessage({
        action: 'replace_formula_with_value',
        code: 'formula_cell',
        field: 'amount',
      }),
    ).toBe('Valor: célula com fórmula. Substitua a fórmula pelo valor.');
  });
});
