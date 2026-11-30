# Matriz de rastreabilidade da Sprint 9 — investimentos manuais

**Data:** 30/11/2026.

**História:** US-058 (SESHAT-74).

**Escopo:** RF-051 a RF-055, RN-034 a RN-037 e RN-072 a RN-075, CA-014. Invariantes INV-027, INV-028, INV-029 e INV-049, conforme o ADR-044 e seu adendo de implementação.

## Onde estão os testes

Cada invariante tem testes de propriedade, de exemplo e de integração. Eles falham nestes casos:

- um aporte ou resgate cria ou destrói patrimônio;
- o custo se mistura com o valor atual ou com a renda;
- a custódia fica negativa;
- uma moeda sem cotação entra no total como zero.

**Propriedades (fast-check):** ficam em `packages/domain/src/investments/s09-properties.spec.ts`.

- Usam BRL, USD e JPY, com valores de até 10¹² unidades mínimas.
- Rodam sobre históricos aleatórios de até 25 eventos.
- Nenhum resgate passa da custódia.

**Integração (PostgreSQL):** a suíte é `packages/database/src/finance/s09-invariants.integration.spec.ts`. Ela usa os casos de uso reais e, a cada passo, recalcula por SQL independente:

- **Patrimônio em BRL:**
  - saldos iniciais;
  - mais os lançamentos ativos das contas fora da lixeira;
  - mais o valor efetivo de cada investimento fora da lixeira. Esse valor é o valor informado mais os aportes e a renda reinvestida, menos os resgates, contando só os eventos ativos com data posterior à de referência.
- **Custódia:** soma das quantidades dos aportes menos as dos resgates ativos.

## Matriz

| Requisito / regra                      | Invariante                                                                           | Testes que comprovam                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| RF-053, RN-035, CA-014, US-055, US-057 | INV-027: aporte e resgate não alteram o patrimônio por si                            | Propriedade "aporte ou resgate com conta deixa o patrimônio igual". `s09-invariants`: patrimônio SQL e caso de uso iguais depois de aporte e resgate com conta. A lixeira do evento leva junto o lançamento; a lixeira do investimento tira o saldo investido e a restauração devolve. `prisma-investment-event-repository.integration.spec.ts`: aporte e conta na mesma transação; lançamento fora de receitas e despesas; patrimônio inalterado pelo aporte. Playwright `investments.e2e.ts` (US-055 e US-057).        |
| RF-054, RN-034, RN-072, US-056         | INV-028: valor atual e custo não se confundem                                        | Propriedades: custo entre 0 e os aportes; quantidade igual a aportes menos resgates; mudar o valor informado só move o valor efetivo; renda reinvestida sobe o valor e não o custo; identidade do resultado nominal. `investment-position.spec.ts`: custo médio exato depois de resgate parcial; HALF_UP só no fim; tipo sem quantidade; renda na conta fora do valor; fluxos na data de referência já incluídos. Playwright: valor 1200 sobre aporte de 1000 dá resultado 200 e 20%; um novo aporte mantém o resultado. |
| RN-072, ADR-044                        | Custo arredondado uma única vez (HALF_UP)                                            | Propriedade "custo após dois resgates parciais = arredondamento único de aporte × restante ÷ quantidade". Mutante `investment-cost-rounded-early`.                                                                                                                                                                                                                                                                                                                                                                       |
| RN-073, US-055                         | Custódia nunca negativa                                                              | `s09-invariants`: dois resgates concorrentes de 6 sobre custódia de 10 → um grava, o outro recebe `InvestmentCustodyExceededError`, custódia SQL = 4. Integração de eventos: resgate acima da custódia e resgate retroativo recusados sem efeito parcial; lixeira que quebraria a custódia é recusada.                                                                                                                                                                                                                   |
| RN-074, ADR-044                        | Valor atual informado, versionado e auditado                                         | `investment-position.spec.ts` e `report-investment-current-value.spec.ts`: versão, replay pela chave, data futura, data anterior ao início, outra moeda, investimento arquivado. Integração: auditoria `created`/`updated`, conflito de versão, CHECK `amount >= 0`.                                                                                                                                                                                                                                                     |
| RF-055, RN-037, RN-075, US-057         | INV-029: conversão preserva a origem                                                 | Propriedade "o valor original nunca muda e o total é a soma dos convertidos". `s09-invariants`: cotação EUR→BRL 6,25 dá 1.750,00, e a conta continua gravada em 200,00 EUR. `net-worth.spec.ts`: cotação vigente, não a futura, com id e taxa preservados.                                                                                                                                                                                                                                                               |
| RF-055, ADR-044                        | INV-049: patrimônio sem cotação não é zero                                           | Propriedade "retirar os itens sem cotação não muda o total; `unconvertedCount` igual ao número deles". `s09-invariants`: conta EUR sem cotação fica à parte. Playwright US-057: conta EUR em "Sem conversão" sem mudar o total.                                                                                                                                                                                                                                                                                          |
| ADR-035, RN-072                        | Retry e concorrência não multiplicam efeitos; falha no meio não deixa estado parcial | Replay idêntico de evento e de valor atual. `s09-invariants`: falha forçada depois do lançamento e do evento não deixa evento, lançamento, auditoria nem chave de idempotência.                                                                                                                                                                                                                                                                                                                                          |
| INV-001, INV-002                       | Isolamento por titular e moeda explícita                                             | `s09-invariants`: outro titular recebe `InvestmentNotFoundError` em posição, evento e valor atual, e não vê o investimento no patrimônio. `account-auth.e2e.spec.ts`: 401 anônimo nas rotas de investimentos, eventos, posição, valor atual e patrimônio. A conta de outra moeda é recusada no evento.                                                                                                                                                                                                                   |

## Mutação direcionada

O script `packages/domain/scripts/financial-mutants.mjs` roda no CI com `pnpm --filter @seshat/domain test:mutation`. Ele ganhou dez mutantes da Sprint 9:

| Mutante                                       | Defeito                                                           | Protege |
| --------------------------------------------- | ----------------------------------------------------------------- | ------- |
| `investment-cost-rounded-early`               | arredonda o custo a cada resgate                                  | RN-072  |
| `investment-redemption-cost-not-proportional` | resgate tira o próprio valor do custo, não a fração da quantidade | INV-028 |
| `investment-reinvested-income-in-cost`        | renda reinvestida soma no custo                                   | INV-028 |
| `investment-flows-on-report-date-counted`     | fluxo na data de referência soma de novo                          | RN-074  |
| `investment-paid-out-income-in-value`         | renda paga na conta também sobe o valor                           | INV-028 |
| `investment-fee-in-effective-value`           | taxa posterior reduz o valor efetivo                              | ADR-044 |
| `investment-result-ignores-paid-out-income`   | resultado nominal sem a renda paga na conta                       | ADR-044 |
| `investment-return-over-wrong-base`           | rentabilidade dividida por aportes mais custos                    | ADR-044 |
| `net-worth-unquoted-not-flagged`              | item sem cotação não é apontado à parte                           | INV-049 |
| `net-worth-invested-counted-twice`            | saldo investido contado duas vezes                                | INV-027 |

**Resultado em 30/11/2026:** 10 de 10 mutantes da S09 eliminados, 32 de 32 no total.

## Fronteira operacional

Investimentos, eventos e valor atual são registros declarados pelo titular. Nenhuma operação compra, vende ou move valores em corretora, banco ou serviço externo. Nenhuma cotação é buscada automaticamente. Nenhum deploy de produção faz parte desta sprint.
