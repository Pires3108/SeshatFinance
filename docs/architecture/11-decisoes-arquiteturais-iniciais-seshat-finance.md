# Seshat Finance — Decisões arquiteturais iniciais

## ADR-001 — Monólito modular

**Status:** aceita.

Implementar monólito modular com web, API e worker como processos implantáveis. Isso preserva transações e reduz infraestrutura, mantendo fronteiras para evolução.

## ADR-002 — TypeScript de ponta a ponta

**Status:** aceita.

Usar TypeScript estrito no frontend, backend, worker e domínio. Dinheiro usa Decimal; number é proibido.

## ADR-003 — REST e OpenAPI

**Status:** aceita.

Usar API REST versionada com contrato OpenAPI e cliente gerado. Mudanças incompatíveis exigem versão nova ou migração compatível.

## ADR-004 — PostgreSQL

**Status:** aceita.

Armazenar dados financeiros, auditoria e filas em PostgreSQL por suas transações, numeric, constraints e portabilidade.

## ADR-005 — Prisma ORM

**Status:** aceita.

Usar Prisma para schema, migrações, Decimal, queries tipadas e transações. SQL parametrizado continua permitido para necessidades específicas.

## ADR-006 — Supabase por adaptadores

**Status:** aceita para o MVP.

Usar Supabase Auth, PostgreSQL e Storage inicialmente, isolados por interfaces. O frontend não acessa tabelas financeiras diretamente.

## ADR-007 — Filas em PostgreSQL

**Status:** aceita.

Usar pg-boss no MVP para evitar Redis e permitir job na mesma transação. A escolha do pg-boss foi substituída por uma tabela própria na [ADR-053](../decisions/0053-fila-de-jobs-em-postgresql.md); as filas continuam no PostgreSQL. Revisar quando volume justificar broker dedicado.

## ADR-008 — PWA on-line

**Status:** aceita.

Instalar como PWA, cachear shell e ativos e exigir rede para gravações. Não haverá fila financeira offline.

## ADR-009 — Nenhuma operação externa

**Status:** irrevogável sem redefinição formal do produto.

Não possuir integração ou credencial capaz de iniciar, bloquear, autorizar, impedir ou cancelar transações reais.

## ADR-010 — Observabilidade privada

**Status:** aceita.

Coletar métricas, traces e erros técnicos sem valores, descrições, entidades ou identificadores financeiros.

## ADR-011 — Provedor de deploy adiado

**Status:** pendente antes do primeiro deploy.

Manter web, API e worker portáveis e escolher provedor após verificar camadas gratuitas vigentes.

## ADR-012 — Worker documental

**Status:** aceita.

Executar parsing, OCR e exportações no worker para proteger a API. Jobs exigem idempotência, retry e dead-letter.

**Alteração de 22/12/2026:** o PDF digital é lido na memória da API; o OCR permanece no worker ([ADR-052](../decisions/0052-pdf-e-ocr-na-importacao.md)).

## ADR-014 — Livro de reembolsos vinculados

**Status:** aceita conforme a decisão de 27/09/2026 na US-036 (SESHAT-53).

Persistir cada reembolso e compensação como movimentação própria e um vínculo imutável com a despesa original. A API é a única fronteira de escrita. O domínio calcula o valor líquido com unidades monetárias exatas; a infraestrutura cria movimentação, vínculo e auditoria na mesma transação PostgreSQL. A gravação bloqueia a linha da despesa, valida os vínculos já existentes e usa chave de idempotência por proprietário. Edições e transições de ciclo de vida dos lançamentos vinculados validam o livro sob o mesmo bloqueio. A preferência de apresentação pertence ao perfil do usuário e afeta somente a resposta de leitura, sem alterar os registros financeiros.

**Consequências:** lançamentos vinculados não aceitam edição destrutiva de valor ou natureza; correções usam compensação auditada. Purga física deve resolver vínculos antes de apagar registros.
