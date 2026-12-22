# ADR-055 — Reversão de lote de importação

## Status

Aceita para a US-080 (SESHAT-96). Complementa a [ADR-051](0051-importacao-estruturada.md). As interpretações marcadas em "Pontos para o product owner" seguem a opção mais conservadora e podem ser revistas.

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

| Relação                                                                | Tipo na API            | Tratamento                                                                                                                                            |
| ---------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `balance_adjustments` da mesma conta, gravado a partir da confirmação  | `reconciliation`       | bloqueia enquanto o lançamento do ajuste estiver fora da lixeira. É a conciliação do produto (US-033): o saldo declarado já contava com os importados |
| `transfers` (origem ou destino)                                        | `transfer`             | bloqueia                                                                                                                                              |
| `refund_links` (despesa ou lançamento)                                 | `refund`               | bloqueia enquanto o lançamento do reembolso ou da compensação estiver fora da lixeira                                                                 |
| `invoice_settlements`                                                  | `card-settlement`      | bloqueia                                                                                                                                              |
| `goal_contribution_sources` com linhas em `goal_contributions`         | `goal-contribution`    | bloqueia; uma distribuição esvaziada pelo titular não bloqueia                                                                                        |
| `investment_events`                                                    | `investment-event`     | bloqueia                                                                                                                                              |
| `forecast_occurrence_resolutions`                                      | `forecast-realization` | bloqueia enquanto não for desfeita                                                                                                                    |
| `transaction_tags`, categoria, subcategoria, centro de custo, entidade | —                      | descritivo; não bloqueia (RN-042)                                                                                                                     |
| `transaction_revisions`, `transaction_idempotency`, `external_id`      | —                      | histórico ou controle técnico; não bloqueia                                                                                                           |
| `import_staged_rows.duplicate_candidate_transaction_id`                | —                      | evidência da comparação, sem chave estrangeira; não bloqueia                                                                                          |

Empréstimos, compras e parcelas de cartão, orçamentos, reservas e cenários não têm relação com `transactions`. Hoje só reembolso, contribuição a meta e ajuste de saldo podem se apoiar em um lançamento importado; os outros criam o próprio lançamento e estão no catálogo por segurança.

**Fronteira entre módulos.** A camada Application define `TransactionDependencySource`. Cada módulo responde pelas próprias tabelas, em `packages/database/src/<módulo>/transaction-dependencies.ts`. O módulo de importação só reúne as respostas.

**Concorrência.** Uma transação `READ COMMITTED`, nesta ordem:

1. reserva a chave de idempotência (ADR-035);
2. muda o lote de `confirmed` para `reversed`, só se a versão for a esperada;
3. trava os lançamentos do lote com `FOR UPDATE`, em ordem de id. Isso conflita com qualquer edição e com o `FOR KEY SHARE` que o PostgreSQL usa ao inserir um vínculo com chave estrangeira;
4. trava a cabeça da cadeia de auditoria do titular (ADR-036). Toda gravação financeira passa por ela, inclusive o ajuste de saldo, que não toca nos lançamentos importados;
5. confere as dependências de novo. Como cada comando lê o que já foi confirmado, um vínculo gravado durante a espera é visto. Havendo algum, tudo é desfeito e a chave continua livre;
6. elimina os lançamentos, grava a auditoria (um evento `eliminated` por lançamento e um `updated` no lote) e guarda a resposta.

Quem chega depois espera e então encontra o lançamento eliminado: reembolso e contribuição são recusados. O ajuste de saldo é `SERIALIZABLE` e falha com conflito, porque o saldo que leu mudou. A ordem (lançamentos, depois auditoria) é a dos demais comandos. Se ainda houver deadlock, a API responde 409 e nada é gravado.

**Reembolso de despesa eliminada.** Um reembolso na lixeira não pode ser restaurado depois que a despesa original foi eliminada: seria um efeito sem origem.

**API.**

- `GET /api/v1/imports/{batchId}/reversal-impact`: lote, contagem por situação, `reversible` e dependências (total exato e até 100 itens com tipo, id do registro dependente e lançamento). `entry` é nulo quando a dependência é da conta toda.
- `POST /api/v1/imports/{batchId}/reverse` com `Idempotency-Key` e `{ "version" }`: devolve o lote, `reversedCount` e `alreadyEliminatedCount`. A repetição com a mesma chave devolve o resultado original por 24 horas.
- Erros: 404 para lote inexistente ou de outro titular; 409 `IMPORT_BATCH_VERSION_CONFLICT` ou conflito de chave; 422 `IMPORT_BATCH_NOT_REVERSIBLE` (não confirmado ou já revertido) e `IMPORT_BATCH_HAS_DEPENDENCIES`. O erro não traz a lista: o cliente lê de novo o impacto.

**Importar o mesmo arquivo de novo.** É permitido. `content_sha256` só compõe a idempotência do upload e não é único. Um novo envio, com outra chave, cria outro lote e outros lançamentos. Lançamentos eliminados não entram na detecção de duplicidades, então não geram suspeita. Repetir o envio com a chave original, em até 24 horas, devolve o lote original.

## Pontos para o product owner

- **Conciliação:** o produto não tem conciliação por lançamento. O ajuste de saldo é o mais próximo, e qualquer ajuste posterior na mesma conta bloqueia, mesmo que a data dele seja anterior à dos lançamentos.
- **Edição financeira:** mudar valor, data ou tipo de um lançamento importado não bloqueia, porque a RN-042 só cita vínculos. A revisão anterior é preservada.
- **`keep_existing` em outro lote:** se outro lote confirmado deixou de importar uma linha por causa de um lançamento deste, a reversão não recria aquela linha e não avisa.

## Consequências

- A reversão não pode ser desfeita. O caminho de volta é importar o arquivo de novo.
- Todo novo módulo que referencie lançamentos precisa ser classificado no catálogo.
- As demais gravações financeiras do titular esperam pela auditoria enquanto um lote grande é revertido.
- Um ajuste de saldo que está na lixeira pode ser restaurado depois da reversão; ele continua sendo um lançamento próprio do titular, sem vínculo com o lote.
