/**
 * Local catalog of pages and tools for the global search (RF-070, ADR-048).
 * Matching runs in the browser: the term never leaves the page for this part.
 */

export type MatchKind = 'exact' | 'prefix' | 'substring';

export type NavigationEntry = Readonly<{
  route: string;
  label: string;
  description: string;
  keywords: readonly string[];
}>;

export type NavigationMatch = NavigationEntry &
  Readonly<{ matchKind: MatchKind }>;

export const SEARCH_TERM_MIN_LENGTH = 2;
export const SEARCH_TERM_MAX_LENGTH = 100;

export const navigationCatalog: readonly NavigationEntry[] = [
  {
    route: '/visao-geral',
    label: 'Visão geral patrimonial',
    description: 'Patrimônio líquido, saldo disponível, investido e dívidas.',
    keywords: ['patrimônio', 'resumo', 'painel', 'início', 'dashboard'],
  },
  {
    route: '/contas',
    label: 'Contas',
    description: 'Contas, saldos e dinheiro guardado.',
    keywords: ['saldo', 'banco', 'carteira', 'reserva', 'arquivadas'],
  },
  {
    route: '/movimentacoes',
    label: 'Movimentações',
    description: 'Receitas e despesas por dia, semana ou mês.',
    keywords: ['receitas', 'despesas', 'extrato', 'lançamentos', 'calendário'],
  },
  {
    route: '/importacoes',
    label: 'Importar extrato',
    description:
      'Arquivos OFX, CSV, JSON, XLSX ou PDF com prévia antes de lançar.',
    keywords: [
      'importação',
      'extrato',
      'planilha',
      'csv',
      'xlsx',
      'ofx',
      'pdf',
    ],
  },
  {
    route: '/exportacoes',
    label: 'Exportar dados',
    description: 'Cópia dos seus registros em CSV ou JSON para baixar.',
    keywords: ['exportação', 'cópia', 'portabilidade', 'baixar', 'csv', 'json'],
  },
  {
    route: '/cartoes',
    label: 'Cartões',
    description: 'Cartões de crédito, compras, parcelas e faturas.',
    keywords: ['cartão de crédito', 'fatura', 'parcelas', 'compras'],
  },
  {
    route: '/emprestimos',
    label: 'Empréstimos',
    description: 'Empréstimos a pagar e a receber.',
    keywords: ['dívida', 'financiamento', 'parcelas', 'juros'],
  },
  {
    route: '/orcamentos',
    label: 'Orçamentos',
    description: 'Limites de gasto por categoria e período.',
    keywords: ['limite', 'gastos', 'categoria', 'planejamento'],
  },
  {
    route: '/previsoes',
    label: 'Previsões',
    description: 'Saldo previsto e pendências.',
    keywords: ['previsão', 'pendências', 'futuro', 'fluxo de caixa'],
  },
  {
    route: '/previsoes/eventos',
    label: 'Eventos futuros',
    description: 'Receitas e despesas previstas uma única vez.',
    keywords: ['previsão', 'agendamento', 'evento'],
  },
  {
    route: '/previsoes/recorrencias',
    label: 'Recorrências',
    description: 'Receitas e despesas que se repetem.',
    keywords: ['previsão', 'assinatura', 'mensal', 'repetição', 'recorrente'],
  },
  {
    route: '/previsoes/cenarios',
    label: 'Cenários',
    description: 'Hipóteses comparadas com a previsão.',
    keywords: ['simulação', 'hipótese', 'comparação', 'previsão'],
  },
  {
    route: '/previsoes/arquivados',
    label: 'Previsões arquivadas',
    description: 'Ocorrências opcionais que saíram da previsão.',
    keywords: ['arquivados', 'ocorrências', 'histórico'],
  },
  {
    route: '/metas',
    label: 'Metas',
    description: 'Objetivos de economia e progresso.',
    keywords: ['objetivo', 'economia', 'poupança', 'progresso'],
  },
  {
    route: '/investimentos',
    label: 'Investimentos',
    description: 'Posições, eventos e valor atual dos investimentos.',
    keywords: ['aplicação', 'renda fixa', 'ações', 'carteira', 'posição'],
  },
  {
    route: '/entidades',
    label: 'Entidades',
    description: 'Pessoas, empresas e instituições das movimentações.',
    keywords: [
      'contrapartes',
      'favorecido',
      'pessoa',
      'empresa',
      'instituição',
    ],
  },
  {
    route: '/notificacoes',
    label: 'Notificações',
    description: 'Avisos sobre saldo, faturas, obrigações e metas.',
    keywords: ['avisos', 'alertas', 'não lidas', 'lembretes'],
  },
  {
    route: '/preferencias',
    label: 'Preferências',
    description: 'Fuso horário, feriados, reembolsos e tipos de notificação.',
    keywords: [
      'configurações',
      'fuso horário',
      'feriados',
      'reembolso',
      'notificações',
    ],
  },
  {
    route: '/seguranca',
    label: 'Segurança',
    description: 'Sessões ativas e encerramento de acesso.',
    keywords: ['sessões', 'sessão', 'dispositivos', 'acesso', 'sair'],
  },
];

/**
 * Case- and diacritic-insensitive form of a text. The result is compared
 * literally: no character has a wildcard or pattern meaning. Spacing is kept
 * as is, like the stored text on the server.
 */
export function foldSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLocaleLowerCase('pt-BR');
}

/**
 * The term as compared: trimmed, with every white space run collapsed to one
 * space, then folded. Mirrors the server (`normalizeSearchTermSpacing()` in
 * the domain): only the term is collapsed, never the catalog text.
 */
export function normalizeSearchTerm(term: string): string {
  return foldSearchText(term.replace(/\s+/gu, ' ').trim());
}

function matchKindOf(text: string, folded: string): MatchKind | null {
  const candidate = foldSearchText(text);
  if (candidate === folded) return 'exact';
  if (candidate.startsWith(folded)) return 'prefix';
  if (candidate.includes(folded)) return 'substring';
  return null;
}

const rank: Readonly<Record<MatchKind, number>> = {
  exact: 0,
  prefix: 1,
  substring: 2,
};

function bestMatch(entry: NavigationEntry, folded: string): MatchKind | null {
  let best: MatchKind | null = null;
  for (const text of [entry.label, ...entry.keywords]) {
    const kind = matchKindOf(text, folded);
    if (kind !== null && (best === null || rank[kind] < rank[best]))
      best = kind;
  }
  return best;
}

/**
 * Catalog entries whose label or keywords contain the term, ordered by
 * exact, prefix and substring match, then by catalog order.
 */
export function searchNavigationCatalog(
  term: string,
  catalog: readonly NavigationEntry[] = navigationCatalog,
): readonly NavigationMatch[] {
  const folded = normalizeSearchTerm(term);
  if (Array.from(folded).length < SEARCH_TERM_MIN_LENGTH) return [];
  return catalog
    .map((entry, index) => ({ entry, index, kind: bestMatch(entry, folded) }))
    .filter(
      (match): match is typeof match & { kind: MatchKind } =>
        match.kind !== null,
    )
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.index - b.index)
    .map(({ entry, kind }) => ({ ...entry, matchKind: kind }));
}
