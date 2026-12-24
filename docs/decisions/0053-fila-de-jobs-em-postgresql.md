# ADR-053 — Fila de jobs em PostgreSQL

## Status

Aceita. Substitui a escolha do pg-boss na ADR-007 (doc 11); a decisão de manter as filas no PostgreSQL continua valendo.

## Contexto

As próximas histórias precisam de processamento em segundo plano: OCR (US-078), exportações assíncronas (US-085), notificações (US-086 e US-087) e e-mail de step-up (US-090). A US-081 testa novas tentativas e dead-letter. Os docs 09 (§9) e 10 (§9 e §10) pedem jobs idempotentes, tentativas limitadas, backoff, dead-letter, payload validado no worker e criação do job na mesma transação do caso de uso (outbox).

Restrições do projeto: migrações do Prisma como único dono do schema, relógio e identificadores injetados, nenhuma dependência de produção sem justificativa e nenhum valor, descrição, token, conteúdo de arquivo ou e-mail em jobs, logs e erros.

## Decisão

**Tabela própria.** A fila é a tabela `background_jobs`, criada por migração do Prisma, com `FOR UPDATE SKIP LOCKED`. Não há broker nem dependência nova.

**Tipos de job.** `defineJob` declara o tipo (`import.ocr`), os campos do payload e a política de tentativas. Um campo só pode ser um identificador (UUID em minúsculas) ou um código de uma lista fixa. O payload é validado ao criar o job e de novo no worker; campo a mais ou a menos é recusado. A chave de deduplicação aceita apenas UUIDs, códigos em kebab-case, datas civis e versões (`v1`). O banco repete os limites de formato e tamanho.

**Mudança de payload.** Qualquer mudança nos campos ou nos códigos aceitos exige um tipo novo, com sufixo de versão (`import.ocr.v2`). O worker com o novo handler é implantado antes do produtor, e o handler anterior só é removido quando não houver mais jobs do tipo antigo. A deduplicação é por tipo: a mesma chave nas versões 1 e 2 cria dois jobs, então a troca de produtor não deve reenfileirar efeitos já pedidos.

**Enfileiramento transacional.** `JobFactory` cria o job validado na aplicação. O repositório da história o grava com `enqueueBackgroundJob(transaction, job)`, na mesma transação da escrita de negócio: os dois são confirmados ou desfeitos juntos. Sem escrita de negócio, usa-se a porta `JobProducer`.

**Deduplicação.** `(kind, dedupe_key)` é único enquanto o job estiver retido. Repetir devolve o job existente, inclusive o concluído ou morto. A mesma chave com outro titular ou payload falha com `JobDedupeConflictError` e desfaz a transação. Depois da retenção a chave volta a ficar livre: um efeito que nunca pode se repetir precisa de unicidade na própria tabela de negócio.

**Estados.** `pending → running → succeeded`; a falha volta para `pending` com atraso ou vai para `dead`. A tentativa é contada na reserva do job. Padrões, ajustáveis por tipo: 5 tentativas, atraso de 30 s que dobra até 1 h, sem jitter, e 10 min por execução (`timeoutMs`). `timeoutMs` precisa ser maior que `transactionTimeoutMs`, a transação mais longa do handler com a espera incluída (padrão de 7 s, como no Prisma); `defineJob` recusa o contrário. O handler deve usar esse mesmo limite na transação.

**Agendamento e prazo.** `availableAt` adia a primeira execução. Um tipo pode ter prazo absoluto (`deadlineMs`), contado da criação do job e que inclui esperas e novas tentativas. No prazo, o worker aborta o handler, e o job vai para `dead` com `deadline_exceeded`; ele não executa nem volta à fila depois disso. Uma nova tentativa que passaria do prazo também leva a `dead` com `deadline_exceeded`. O prazo não substitui a conferência feita pelo próprio efeito: o OCR ainda verifica a validade dos bytes na transação final (ADR-052). Como um job pode morrer sem que o handler rode, por prazo ou queda do worker, a limpeza periódica da ADR-052 precisa também encerrar o lote.

**Lease.** Cada reserva grava um token novo e um prazo de 60 s, renovado a cada 20 s, inclusive enquanto o resultado é gravado. Concluir, falhar, renovar ou devolver exige o token atual e o prazo ainda válido; quem perdeu o lease não altera nada. Um lease vencido devolve o job à fila sem atraso, ou o leva a `dead` se as tentativas acabaram. Reserva, renovação, vencimento e atraso das tentativas usam o relógio do banco, igual para todos os workers; os testes injetam um relógio. Se a gravação do resultado falhar, o worker tenta de novo a cada 1 s, sem repetir o handler, até perder o lease ou por no máximo 60 s.

**Banco sem resposta.** O laço do worker usa conexões próprias, com limite de 5 s para conectar, 10 s por comando no servidor e 12 s de espera pela resposta. Sem isso, um comando preso em reservar, renovar, recuperar ou concluir pararia o worker sem prazo. A soma fica abaixo dos 20 s entre renovações. As rotinas de hora em hora e os handlers usam outras conexões, sem esses limites. O limite no servidor é um parâmetro de conexão: um pooler que o recuse, como algumas configurações do PgBouncer, exigiria defini-lo no papel do banco.

**Handler que ignora o aborto.** JavaScript não consegue interromper um handler em execução. Depois do aborto por tempo, prazo ou lease perdido, o worker espera o handler terminar, continua renovando o lease enquanto o tiver e não reserva outro job; só então grava o resultado. Se o handler não terminar em 60 s, o processo registra `job_unresponsive` e encerra com código 1. O lease vence e outra instância retoma o job. Encerrar foi preferido a responder "não saudável" em `/health`: o encerramento mata o handler antes de o lease vencer e não depende de o provedor consultar o endpoint. O repositório ainda não define supervisor nem provedor para o worker; a implantação **precisa** reiniciar o processo quando ele sai com erro.

**Entrega.** É "pelo menos uma vez". Uma nova tentativa nunca começa enquanto a anterior ainda roda com o lease válido. A sobreposição só é possível se o lease se perder com o handler rodando, por exemplo com o banco inacessível ou a thread principal bloqueada por mais de 60 s. Por isso, handlers devem ser idempotentes e obedecer ao `AbortSignal`. Concluir o job na mesma transação do efeito não é possível nesta entrega, porque o handler não recebe o lease.

**Erros.** Só códigos são gravados. O handler declara o motivo com `JobFailedError(code, { retryable })`; qualquer outro erro vira `unexpected_error`. Payload inválido não chega ao handler e segue as tentativas normais com `invalid_payload`, porque durante uma implantação outro worker pode reconhecê-lo.

**Dead-letter.** Jobs `dead` são visíveis ao titular por `ListOwnedDeadJobsUseCase`, por tipo em `SummarizeJobQueueUseCase` e por evento no log. `RequeueOwnedDeadJobUseCase` devolve o job à fila com novas tentativas, somente para o titular; job de outro titular ou de sistema responde como inexistente. Não há endpoint HTTP nesta entrega.

**Observação.** A cada hora, o worker registra por tipo as quantidades pendente, em execução e morta e a idade do job vencido mais antigo.

**Retenção.** O worker apaga, de hora em hora, jobs concluídos há mais de 7 dias e mortos há mais de 30.

**Worker.** `JobWorker` executa um job por vez e consulta a fila a cada 2 s. Concorrência por tipo se obtém com outra instância e outro registro de handlers. Sem handlers registrados, como nesta entrega, ele não consulta o banco. No encerramento, para de reservar, espera até 10 s, aborta o handler e devolve o job sem contar a tentativa. O encerramento inteiro leva no máximo 20 s; depois disso o processo sai com código 1 e o lease vence sozinho. A plataforma precisa conceder pelo menos 30 s entre `SIGTERM` e `SIGKILL`.

**Requisitos para as histórias consumidoras.**

- **Isolamento:** jobs demorados usam outra instância de `JobWorker`, com registro próprio, para que exportações não atrasem e-mail nem OCR. Instâncias no mesmo processo são encerradas juntas quando uma delas tem um handler travado. A saída forçada também consome uma tentativa de cada job em execução nas outras instâncias desse processo: a tentativa é contada na reserva, e o lease vence sem devolução. Se era a última, o job vai para `dead`.
- **CPU:** trabalho intenso, como o OCR, roda fora da thread principal (`worker_threads` ou processo filho). Se bloquear a thread, o lease não é renovado, e os limites de tempo e o encerramento não funcionam. Isso também permite terminar o trabalho no aborto.
- **Serialização:** `enqueueBackgroundJob` não repete a transação. Quem usa isolamento `REPEATABLE READ` ou `SERIALIZABLE` repete a transação inteira em erro de serialização.
- **Agendamento recorrente:** ainda não existe. A limpeza dos bytes do OCR (ADR-052) precisa de temporizador próprio, na API e no worker.

## Consequências

- O schema, o relógio e as regras de privacidade da fila seguem os mesmos controles do resto do projeto, e a fila pode ser testada com relógio controlado.
- O projeto mantém o código da fila. Agendamento recorrente, prioridade e `LISTEN/NOTIFY` não existem; a latência de um job é de até 2 s.
- `availableAt` e o prazo absoluto são calculados com o relógio de quem cria o job. Uma diferença para o relógio do banco só adianta ou atrasa esses instantes.
- O worker depende de uma plataforma que o reinicie após falha e conceda 30 s no encerramento.
- Um tipo de job sem handler em nenhum worker fica em `pending`. O resumo expõe a data do mais antigo.
- Falhas simultâneas voltam juntas, por não haver jitter. Rever se um provedor externo limitar requisições.
- Rever a decisão se o volume exigir um broker dedicado ou se agendamentos recorrentes forem necessários.

## Alternativas consideradas

- **pg-boss 12.43.** Oferece enfileiramento com transação do Prisma, lease, dead-letter e agendamento. Não foi escolhido porque cria e versiona o próprio schema fora das migrações do Prisma; grava por padrão o erro serializado do handler, o que exigiria filtrar cada falha para não guardar mensagens; e traz quatro dependências, entre elas `pg` 8.23, diferente do 8.16.3 fixado no projeto. As regras de payload, autorização e códigos de erro ainda precisariam ser escritas em volta dele.
- **Broker externo (Redis, SQS).** Não permite enfileirar na mesma transação e acrescenta infraestrutura.
- **Tabela de outbox separada da fila.** Exigiria um processo a mais para copiar mensagens dentro do mesmo banco, sem ganho.

## Referências e rastreabilidade

- ADR-007, ADR-012 (doc 11), ADR-030, ADR-031, ADR-035, ADR-051, ADR-052 e ADR-054; docs 09 (§9) e 10 (§9, §10 e §13).
- Histórias que dependem da fila: US-078, US-081, US-085, US-086, US-087 e US-090.
- Código: `packages/application/src/jobs`, `packages/database/src/jobs`, `apps/worker/src/jobs` e migração `20261222155000_create_background_jobs`.
- Verificação: `jobs.spec.ts` (regras), `prisma-job-queue.integration.spec.ts` (concorrência, lease, backoff, deduplicação, outbox e retenção em PostgreSQL), `job-worker.spec.ts` (execução, limites e encerramento) e `job-worker.integration.spec.ts` (renovação e retomada com PostgreSQL).
