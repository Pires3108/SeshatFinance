# ADR-055 — Reversão de lote de importação

## Status

Parte técnica aceita para a US-080 (SESHAT-96); complementa a [ADR-051](0051-importacao-estruturada.md). As regras de produto listadas em "Decisões em aberto" aguardam o product owner: o código implementa a proposta, e as mudanças nas RF e RN ligadas a elas estão marcadas como pendentes de confirmação.

## Contexto

O RF-080 e as RN-041 a RN-043 pedem que o titular desfaça uma importação confirmada por engano: todas as movimentações do lote saem dos saldos, ou nenhuma sai (INV-033). Um vínculo financeiro criado depois da importação impede a reversão até ser resolvido (INV-034). O lote, os identificadores e a auditoria permanecem (INV-032, RN-043).

Outros módulos gravam vínculos ao mesmo tempo. Conferir as dependências antes de gravar não basta: um reembolso confirmado entre a conferência e a gravação passaria despercebido.

A reversão só reorganiza registros. Nada é desfeito fora do Seshat Finance.

## Decisão

**Estado do lote.** `confirmed → reversed`, terminal, com `reversed_at`. `confirmed_at` é mantido. O PostgreSQL confere as duas datas contra o estado.

**Efeito nos lançamentos.** Em um único `UPDATE`, todos os lançamentos restantes do lote passam ao estado terminal de eliminação que já existe (RII-026, opção b): `lifecycle = 'trashed'` e `eliminated_at` preenchido. Nenhuma linha é apagada; `import_batch_id`, `external_id`, id e revisões ficam. Saldo, patrimônio, orçamentos, metas, painéis e previsões são calculados a partir dos lançamentos e já ignoram os que estão na lixeira ou eliminados, então nada mais precisa ser recalculado.

| Situação do lançamento na reversão | Tratamento                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| Ativo                              | sai dos saldos                                                                                |
| Arquivado                          | sai dos saldos (arquivado ainda contava); `archived_at` é mantido                             |
| Na lixeira                         | deixa de ser restaurável; `trashed_at` é mantido. Senão, voltaria sozinho a um lote revertido |
| Já eliminado                       | não é tocado; é contado à parte, e seus vínculos antigos não bloqueiam                        |

**Catálogo de dependências.** Levantado de todas as chaves estrangeiras que apontam para `transactions`. Um teste de integração compara essa lista com o catálogo e falha quando uma migração cria uma referência não classificada.

| Relação                                                                | Tipo na API            | Tratamento                                                                                                                                                          |
| ---------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `balance_adjustments` da mesma conta, gravado a partir da confirmação  | `reconciliation`       | bloqueia enquanto o lançamento do ajuste estiver fora da lixeira. É a conciliação do produto (US-033): o saldo declarado já contava com os importados               |
| `transfers` (origem ou destino)                                        | `transfer`             | bloqueia                                                                                                                                                            |
| `refund_links` (despesa ou lançamento)                                 | `refund`               | bloqueia enquanto o lançamento do reembolso ou da compensação estiver fora da lixeira                                                                               |
| `invoice_settlements`                                                  | `card-settlement`      | bloqueia                                                                                                                                                            |
| `goal_contribution_sources` com linhas em `goal_contributions`         | `goal-contribution`    | bloqueia enquanto o lançamento estiver fora da lixeira. Na lixeira, a contribuição já conta zero e continua assim. Distribuição esvaziada pelo titular não bloqueia |
| `investment_events`                                                    | `investment-event`     | bloqueia                                                                                                                                                            |
| `forecast_occurrence_resolutions`                                      | `forecast-realization` | bloqueia enquanto não for desfeita                                                                                                                                  |
| `transaction_tags`, categoria, subcategoria, centro de custo, entidade | —                      | descritivo; não bloqueia (RN-042)                                                                                                                                   |
| `transaction_revisions`, `transaction_idempotency`, `external_id`      | —                      | histórico ou controle técnico; não bloqueia                                                                                                                         |
| `import_staged_rows.duplicate_candidate_transaction_id`                | —                      | evidência da comparação, sem chave estrangeira; não bloqueia                                                                                                        |

Empréstimos, compras e parcelas de cartão, orçamentos, reservas e cenários não têm relação com `transactions`. Hoje só reembolso, contribuição a meta e ajuste de saldo podem se apoiar em um lançamento importado; os outros criam o próprio lançamento e estão no catálogo por segurança.

**Fronteira entre módulos.** A camada Application define `TransactionDependencySource`. Cada módulo responde pelas próprias tabelas, em `packages/database/src/<módulo>/transaction-dependencies.ts`. O módulo de importação só reúne as respostas.

**Concorrência.** Uma transação `READ COMMITTED`, nesta ordem:

1. reserva a chave de idempotência (ADR-035);
2. muda o lote de `confirmed` para `reversed`, só se a versão for a esperada;
3. trava os lançamentos do lote com `FOR UPDATE`. Isso conflita com qualquer edição e com o `FOR KEY SHARE` que o PostgreSQL usa ao inserir um vínculo com chave estrangeira. Daí em diante, nenhum vínculo desses lançamentos muda;
4. confere as dependências de novo e elimina os lançamentos;
5. trava a cabeça da cadeia de auditoria do titular (ADR-036), por onde passa toda gravação financeira, e confere outra vez os ajustes de saldo. Eles se apoiam na conta e não tocam nos lançamentos importados, por isso o passo 3 não os segura;
6. grava a auditoria (um evento `eliminated` por lançamento e um `updated` no lote) e guarda a resposta.

Havendo dependência no passo 4 ou 5, tudo é desfeito e a chave continua livre. Quem chega depois espera e encontra o lançamento eliminado: reembolso, contribuição, tag e classificação são recusados. O ajuste de saldo é `SERIALIZABLE` e falha com conflito. Ele é tentado mais uma vez, porque qualquer gravação do titular causa esse conflito na auditoria; se o saldo lido mudou mesmo, é recusado.

**Deadlock.** Quem trava vários lançamentos segue a ordem de id: a reversão, a confirmação de importação (candidatos a duplicidade) e a mudança de fuso que reinterpreta os lançamentos. Os lançamentos vêm sempre antes da auditoria. A ordem reduz o risco, mas não o elimina: outras combinações ainda são possíveis. Quando o PostgreSQL escolhe uma transação como vítima, a API responde 409, e a transação não grava nada.

**Espera de outros comandos.** A cabeça da cadeia era regravada a cada evento, e o tempo crescia com o quadrado do lote (5,7 s no CI para 10 000 lançamentos). Agora ela avança uma vez por comando `INSERT`, com a mesma sequência, os mesmos hashes e a mesma trava. Um lote de 10 000 lançamentos segura a auditoria do titular por 3,0 s no CI (reversão inteira: 4,2 s). O teste falha acima de 5 s, que é o limite das demais transações. Quem passar desse limite recebe 503, e aquela transação não grava nada. `Retry-After` só acompanha leituras e pedidos com `Idempotency-Key`: um pedido sem chave pode ter confirmado outra transação antes. A regra vale para toda a API e só para deadlock, falha de serialização e tempo esgotado; os demais erros continuam 500.

**Implantação da migração.** O Prisma envia cada comando da migração separadamente, sem transação. Por isso o script abre a sua com `BEGIN` e `COMMIT`: ele desiste após 5 s de espera por uma trava, em vez de enfileirar as gravações financeiras atrás dele. Se isso ocorrer, nada fica aplicado, mas a migração consta como iniciada e não concluída, e o Prisma recusa novas migrações (P3009). A mensagem do Prisma não mostra a causa: ele tenta anotar o erro na mesma conexão, ainda dentro da transação abortada, e exibe só `current transaction is aborted`, sem preencher `logs` em `_prisma_migrations`. O motivo (`canceling statement due to lock timeout`) fica no log do PostgreSQL; confira-o antes de recuperar, porque qualquer outro erro no script aparece com a mesma mensagem. Para recuperar, execute em `packages/database` o comando `prisma migrate resolve --rolled-back 20261222120000_import_batch_reversal --config prisma7.config.ts` e depois repita `prisma migrate deploy --config prisma7.config.ts`. Prefira um momento sem importação em andamento. Um teste percorre esse caminho.

**Reembolso de despesa eliminada.** Um reembolso na lixeira não pode ser restaurado depois que a despesa original foi eliminada: seria um efeito sem origem.

**API.**

- `GET /api/v1/imports/{batchId}/reversal-impact`: lote, contagem por situação, `reversible` e dependências (total exato e até 100 itens com tipo, id do registro dependente e lançamento). `entry` é nulo quando a dependência é da conta toda. Em ajuste de saldo e reembolso, `dependentEntry` traz o id e a data civil do lançamento que o titular precisa tratar.
- `POST /api/v1/imports/{batchId}/reverse` com `Idempotency-Key` e `{ "version" }`: devolve o lote, `reversedCount` e `alreadyEliminatedCount`. A repetição com a mesma chave devolve o resultado original por 24 horas.
- Erros: 404 para lote inexistente ou de outro titular; 409 `IMPORT_BATCH_VERSION_CONFLICT` ou conflito de chave; 422 `IMPORT_BATCH_NOT_REVERSIBLE` (não confirmado ou já revertido) e `IMPORT_BATCH_HAS_DEPENDENCIES`. O erro não traz a lista: o cliente lê de novo o impacto.

**Importar o mesmo arquivo de novo.** É permitido. `content_sha256` só compõe a idempotência do upload e não é único. Um novo envio, com outra chave, cria outro lote e outros lançamentos. Lançamentos eliminados não entram na detecção de duplicidades, então não geram suspeita. Repetir o envio com a chave original, em até 24 horas, devolve o lote original.

## Decisões em aberto

Aguardam o product owner. A coluna do meio é o comportamento atual, tratado como proposta.

| Tema                                  | Proposta implementada                                                                                      | Por que precisa de decisão                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Conciliação                           | qualquer ajuste de saldo posterior na mesma conta bloqueia, seja qual for a data dele                      | a RN-042 fala em conciliação, e o produto só tem o ajuste de saldo por conta               |
| Edição de valor ou data               | não bloqueia; a revisão anterior é preservada                                                              | a RN-042 só libera a edição descritiva e não cita a financeira                             |
| Linha pulada em outro lote            | se outro lote usou `keep_existing` por causa de um lançamento deste, a linha não é recriada e não há aviso | o fato pode sumir dos dois lotes                                                           |
| Reversão sem volta                    | é definitiva; o caminho de volta é importar o arquivo de novo                                              | a RN-046 promete exclusão reversível por 30 dias                                           |
| Lançamentos que já estavam na lixeira | perdem o prazo de restauração que restava                                                                  | a mesma RN-046                                                                             |
| Confirmação                           | basta a versão do lote e a chave de idempotência                                                           | a RII-026 exige digitar o identificador para eliminar um único item; aqui podem ser 10 000 |
| `external_id`                         | é identificador de origem, não a "referência externa" da RN-042; não bloqueia                              | se bloqueasse, quase nenhum lote OFX seria reversível                                      |
| Resolver uma dependência              | mover o reembolso ou o ajuste para a lixeira basta                                                         | os dois podem ficar na lixeira por tempo indeterminado, e a RII-014 fala em compensação    |

## Consequências e limites conhecidos

- Um ajuste de saldo ainda pode receber 409 sem que o saldo tenha mudado, se duas gravações seguidas do titular coincidirem com as duas tentativas.
- Todo novo módulo que referencie lançamentos precisa ser classificado no catálogo.
- Um reembolso que está na lixeira quando a despesa é eliminada fica preso nela: não pode ser restaurado nem eliminado, porque a RII-026 exclui itens com reembolso. Ele não afeta saldos.
- Um ajuste de saldo na lixeira pode ser restaurado depois da reversão. Ele volta a contar com o valor calculado sobre o saldo antigo.
- "Posterior à importação" compara o relógio dos pedidos: `created_at` do ajuste com `confirmed_at` do lote. Se o ajuste começou antes da confirmação, mas leu o saldo depois dela, ele não bloqueia. A janela é a duração desse pedido mais a diferença entre os relógios das instâncias. A sequência da auditoria resolveria isso, mas faria o módulo de ajustes depender dos eventos de importação.
