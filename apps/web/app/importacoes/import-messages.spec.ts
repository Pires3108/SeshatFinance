import { describe, expect, it } from 'vitest';

import {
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
      'O arquivo não é de um tipo aceito (OFX, CSV, JSON ou XLSX) ou o conteúdo não corresponde à extensão.',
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
