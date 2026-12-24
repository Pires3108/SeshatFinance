import type {
  ImportBankTemplate,
  ImportDocument,
  ImportFailureCode,
  ImportRowError,
  ImportStatus,
} from './import-contract';

/**
 * pt-BR copy for the import screens (US-073, US-074). Messages are keyed by status
 * and public code only: server text is never shown.
 */

const codeMessages: Readonly<Record<string, string>> = {
  IMPORT_FILE_TOO_LARGE: 'O arquivo excede o limite de 5 MB.',
  IMPORT_FORMAT_UNAVAILABLE:
    'Este formato de importação ainda não está disponível.',
  IMPORT_READER_BUSY:
    'Há arquivos sendo lidos agora. Espere a leitura em andamento e tente de novo; o mesmo envio não será duplicado.',
  IMPORT_TEMPLATE_FORMAT_MISMATCH:
    'O modelo escolhido é de outro formato de arquivo. Escolha um modelo do mesmo formato.',
  IMPORT_TEMPLATE_NAME_TAKEN:
    'Já existe um modelo com este nome. Escolha outro nome.',
  IMPORT_TEMPLATE_VERSION_CONFLICT:
    'O modelo foi alterado em outra sessão. Recarregue a página e tente de novo.',
  IMPORT_TOO_MANY_ROWS:
    'O arquivo tem mais de 10.000 linhas. Divida-o em arquivos menores.',
  IMPORT_UNSUPPORTED_FILE:
    'O arquivo não é de um tipo aceito (OFX, CSV, JSON, XLSX ou PDF) ou o conteúdo não corresponde à extensão.',
};

export type ImportAction = 'inspect' | 'upload' | 'template';

const fallbacks: Readonly<Record<ImportAction, string>> = {
  inspect: 'Não foi possível analisar o arquivo. Tente novamente.',
  template: 'Não foi possível salvar o modelo. Tente novamente.',
  upload:
    'Não foi possível enviar o arquivo. Tente novamente; o mesmo envio não será duplicado.',
};

/** The message for a failed call, from the allow-listed code or status. */
export function importErrorMessage(
  action: ImportAction,
  status: number,
  code?: string,
): string {
  if (code !== undefined) {
    const message = codeMessages[code];
    if (message !== undefined) return message;
  }
  if (status === 413) return codeMessages.IMPORT_FILE_TOO_LARGE ?? '';
  if (status === 415) return codeMessages.IMPORT_UNSUPPORTED_FILE ?? '';
  if (status === 400)
    return action === 'template'
      ? 'Informe um nome de até 80 caracteres e um mapeamento válido.'
      : 'O envio é inválido. Confira o arquivo e o mapeamento.';
  if (status === 404)
    return action === 'upload'
      ? 'A conta ou o modelo escolhido não foi encontrado. Atualize a página e escolha de novo.'
      : 'Registro não encontrado.';
  if (status === 409)
    return action === 'template'
      ? 'Este modelo conflita com outro. Recarregue a página e tente de novo.'
      : 'Este envio já está em andamento. Aguarde um instante e tente novamente.';
  if (status === 422) return 'O arquivo não pode ser importado.';
  if (status === 429)
    return 'Muitas tentativas seguidas. Aguarde um pouco e tente novamente.';
  return fallbacks[action];
}

const failureMessages: Readonly<Record<ImportFailureCode, string>> = {
  card_account_required:
    'Este arquivo é uma fatura de cartão. Descarte e envie de novo escolhendo uma conta do tipo cartão de crédito: em outra conta, as compras e o pagamento da fatura contariam a mesma despesa duas vezes.',
  no_extractable_text:
    'Este PDF só tem imagens, como um documento escaneado. Baixe no banco o extrato em PDF digital ou em outro formato.',
  no_rows: 'O arquivo não tem linhas para importar.',
  password_protected:
    'O PDF está protegido por senha. Baixe ou salve uma cópia sem senha e envie de novo.',
  resource_limit_exceeded:
    'O PDF é grande ou complexo demais para ser lido. Envie um período menor.',
  unknown_columns:
    'As colunas do arquivo não correspondem ao mapeamento. Ajuste o mapeamento e envie de novo.',
  unreadable_content: 'Não foi possível ler o conteúdo do arquivo.',
  unrecognized_layout: 'O layout do arquivo não foi reconhecido.',
  unsafe_content:
    'O arquivo tem conteúdo não permitido, como macros ou objetos incorporados.',
  unsupported_version: 'A versão deste arquivo não é suportada.',
};

export function failureMessage(code: string | null): string {
  if (code === null) return 'A importação falhou.';
  return (
    (failureMessages as Readonly<Record<string, string>>)[code] ??
    'A importação falhou.'
  );
}

const noticeReasons = {
  images: [
    'tem imagens que podem esconder lançamentos',
    'têm imagens que podem esconder lançamentos',
  ],
  no_rows: [
    'nenhum lançamento foi reconhecido',
    'nenhum lançamento foi reconhecido',
  ],
  slanted_text: [
    'tem texto inclinado ou na vertical, que não foi lido',
    'têm texto inclinado ou na vertical, que não foi lido',
  ],
  unreadable: ['não foi possível ler', 'não foi possível ler'],
} as const satisfies Readonly<
  Partial<
    Record<
      ImportDocument['notices'][number]['reason'],
      readonly [string, string]
    >
  >
>;

/** By page: which lines were left out, so the holder can look for them. */
const lineNoticeReasons = {
  summary_lines: [
    'linha com nome de saldo ou total não foi importada',
    'linhas com nome de saldo ou total não foram importadas',
  ],
  unmatched_lines: [
    'linha que pode ser um lançamento não foi importada',
    'linhas que podem ser lançamentos não foram importadas',
  ],
} as const;

const MAX_LISTED_LINES = 10;

const templateNames: Readonly<Record<ImportBankTemplate['template'], string>> =
  {
    'inter-account': 'Inter, conta corrente',
    'mercado-pago-account': 'Mercado Pago, conta',
    'nubank-account': 'Nubank, conta',
    'nubank-card': 'Nubank, fatura do cartão',
  };

const evidenceLabels: Readonly<
  Record<ImportBankTemplate['evidence'][number], string>
> = {
  column_titles: 'títulos das colunas',
  day_headings: 'títulos de cada dia',
  document_title: 'título do extrato',
  header_fields: 'campos do cabeçalho',
  institution_name: 'nome da instituição',
  statement_type: 'tipo do extrato',
  value_format: 'formato dos valores',
};

/** "Nubank, conta (versão 1)". */
export function bankTemplateName(template: ImportBankTemplate): string {
  return `${templateNames[template.template]} (versão ${String(template.version)})`;
}

/** Which bank template was found, why, and whether it read the file. */
export function bankTemplateMessage(template: ImportBankTemplate): string {
  const name = bankTemplateName(template);
  if (template.status === 'refused')
    return `O modelo ${name} foi reconhecido, mas não foi usado, como você escolheu.`;
  if (template.status === 'layout_changed')
    return `O arquivo parece ser de ${templateNames[template.template]}, mas o layout não é o que o modelo conhece. Foi usada a leitura genérica: confira cada linha, principalmente se é receita ou despesa.`;
  const signs = template.evidence
    .map((sign) => evidenceLabels[sign])
    .join(', ');
  return `Modelo usado: ${name}. Reconhecido por: ${signs}.${
    template.confidence === 'medium'
      ? ' O arquivo não traz o nome da instituição: se ele for de outra, não use este modelo.'
      : ''
  }`;
}

/** An invoice: what the search for duplicates does not reach (ADR-057). */
export function invoiceMessage(template: ImportBankTemplate): string | null {
  return template.template === 'nubank-card'
    ? 'As compras já registradas em Cartões não são comparadas com esta fatura. Antes de confirmar, confira se alguma linha repete uma delas e exclua a repetida.'
    : null;
}

/** Step 2, for a CSV like an invoice that its template will not read. */
export function directionMessage(template: ImportBankTemplate): string | null {
  return template.template === 'nubank-card'
    ? 'Cada linha pedirá se é receita ou despesa. Para evitar isso, se o arquivo tiver uma coluna de tipo, mapeie-a em “Tipo” (valores aceitos: despesa ou receita, débito ou crédito, expense ou income, debit ou credit, D ou C).'
    : null;
}

/** What the printed balances say; null when there was nothing to compare. */
export function balanceCheckMessage(
  template: ImportBankTemplate,
): string | null {
  const { result, rows } = template.balanceCheck;
  if (result === 'unavailable') return null;
  if (result === 'matched')
    return 'Os saldos e totais impressos conferem com as linhas lidas.';
  const listed = rows.slice(0, MAX_LISTED_LINES).map(String).join(', ');
  const more = rows.length > MAX_LISTED_LINES ? ' e outras' : '';
  const where =
    rows.length === 0
      ? ''
      : ` ${rows.length === 1 ? 'na linha' : 'nas linhas'} ${listed}${more} da prévia`;
  return `Os saldos ou totais impressos não conferem com o que foi lido${where}. Pode faltar um lançamento ou haver um valor errado: confira com o extrato.`;
}

/** "linhas 3, 5 e 9, contando do topo", never what is printed on them. */
function linePositions(lines: readonly number[]): string {
  const listed = lines.slice(0, MAX_LISTED_LINES).map(String);
  const more = lines.length - listed.length;
  const last = more > 0 ? `mais ${String(more)}` : listed.pop();
  return lines.length === 1
    ? `linha ${String(last)}, contando do topo`
    : `linhas ${listed.join(', ')} e ${String(last)}, contando do topo`;
}

/**
 * "Páginas 2 e 5: nenhum lançamento foi reconhecido.", one per reason, then
 * the lines left out of each page.
 */
export function documentNotices(document: ImportDocument): readonly string[] {
  const pageNotices = (
    ['unreadable', 'no_rows', 'images', 'slanted_text'] as const
  ).flatMap((reason) => {
    const pages = document.notices
      .filter((notice) => notice.reason === reason)
      .map(({ page }) => String(page));
    const last = pages.at(-1);
    if (last === undefined) return [];
    const [one, many] = noticeReasons[reason];
    return pages.length === 1
      ? [`Página ${last}: ${one}.`]
      : [`Páginas ${pages.slice(0, -1).join(', ')} e ${last}: ${many}.`];
  });
  const lineNotices = (['unmatched_lines', 'summary_lines'] as const).flatMap(
    (reason) =>
      document.notices.flatMap((notice) => {
        if (notice.reason !== reason || notice.lines === undefined) return [];
        const [one, many] = lineNoticeReasons[reason];
        return [
          `Página ${String(notice.page)}: ${String(notice.lines.length)} ${notice.lines.length === 1 ? one : many} (${linePositions(notice.lines)}).`,
        ];
      }),
  );
  return [...pageNotices, ...lineNotices];
}

const statusLabels: Readonly<Record<ImportStatus, string>> = {
  confirmed: 'Confirmada',
  discarded: 'Descartada',
  failed: 'Falhou',
  preview: 'Prévia pronta',
  received: 'Recebida',
  validating: 'Em validação',
};

export function statusLabel(status: ImportStatus): string {
  return statusLabels[status];
}

const rowFieldLabels: Readonly<Record<string, string>> = {
  amount: 'Valor',
  counterpartyName: 'Contraparte',
  currency: 'Moeda',
  date: 'Data',
  description: 'Descrição',
  externalId: 'Identificador externo',
  kind: 'Tipo',
  row: 'Linha',
};

const rowCodeMessages: Readonly<Record<string, string>> = {
  ambiguous_amount: 'não está claro qual é o valor',
  ambiguous_currency: 'o extrato não informa a moeda',
  ambiguous_date: 'o extrato não informa a data completa',
  ambiguous_sign: 'o extrato não informa se é entrada ou saída',
  amount_must_be_string: 'valor numérico sem formato de texto',
  card_credit: 'crédito na fatura, que pode ser um estorno; não é uma compra',
  card_entry_unclear:
    'pode ser total, parcela ou ajuste, que o modelo da fatura não conhece',
  card_payment: 'pagamento da fatura, que não é receita nem despesa',
  conflicting_amount: 'débito e crédito preenchidos ao mesmo tempo',
  conflicting_kind: 'o tipo contradiz o sinal do valor',
  counterparty_name_too_long: 'nome muito longo',
  currency_mismatch: 'moeda diferente da conta',
  description_too_long: 'texto muito longo',
  external_id_too_long: 'identificador muito longo',
  formula_cell: 'célula com fórmula',
  invalid_amount: 'valor inválido',
  invalid_counterparty_name: 'nome inválido',
  invalid_date: 'data inválida',
  invalid_description: 'descrição inválida',
  invalid_external_id: 'identificador inválido',
  invalid_kind: 'tipo não reconhecido',
  invalid_row: 'linha ilegível',
  missing_amount: 'valor ausente',
  missing_date: 'data ausente',
  missing_description: 'descrição ausente',
  missing_kind: 'tipo ausente',
  zero_amount: 'valor igual a zero',
};

const rowActionMessages: Readonly<Record<string, string>> = {
  confirm_currency:
    'Confira se o valor está na moeda da conta e exclua a linha se não estiver.',
  choose_matching_account: 'Importe na conta da mesma moeda.',
  exclude_row: 'Exclua a linha.',
  fix_format: 'Corrija o formato no arquivo.',
  fix_value: 'Corrija o valor no arquivo.',
  keep_single_amount: 'Mantenha só débito ou só crédito.',
  provide_value: 'Preencha o campo no arquivo.',
  quote_amount: 'Grave o valor como texto no arquivo.',
  replace_formula_with_value: 'Substitua a fórmula pelo valor.',
  shorten_text: 'Encurte o texto no arquivo.',
};

/** Fields the review step can correct in place (US-074). */
const editableFields = new Set([
  'amount',
  'counterpartyName',
  'date',
  'description',
  'kind',
]);

/**
 * "Data: data inválida. Corrija o formato no arquivo." While the batch is
 * still in review, a field the preview can correct points at "Corrigir".
 */
export function rowErrorMessage(
  error: ImportRowError,
  editable = false,
): string {
  const field = rowFieldLabels[error.field] ?? 'Linha';
  const reason = rowCodeMessages[error.code] ?? 'problema não identificado';
  const action =
    editable && error.code === 'ambiguous_currency'
      ? 'Se o valor está na moeda da conta, use “Corrigir” e salve; senão, exclua a linha.'
      : editable &&
          editableFields.has(error.field) &&
          error.action !== 'exclude_row'
        ? 'Use “Corrigir” nesta linha.'
        : rowActionMessages[error.action];
  return `${field}: ${reason}.${action === undefined ? '' : ` ${action}`}`;
}
