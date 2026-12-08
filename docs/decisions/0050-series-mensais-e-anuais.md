# ADR-050 — Séries mensais e anuais

## Status

Aceita para a US-067 (SESHAT-83).

## Contexto

O RF-066 pede saldo, investimentos e gastos por mês ou por ano, com filtros por conta, categoria e período. Pelo CA-018, resultados e totais refletem a seleção. Pelo RNF-043, o gráfico precisa ser compreensível por tecnologia assistiva. Por isso, a web mostra uma tabela com os mesmos dados do gráfico. O diário (ADR-049) já define período civil, fuso por movimentação (ADR-034, RII-012), filtros e ciclo de vida. A visão geral (ADR-047) define o saldo contábil e a posição de investimento. As séries precisam reconciliar com as duas leituras, e não podem criar uma terceira regra.

## Decisão

**Consulta.** `GET /wealth/series` recebe `granularity` (`month` ou `year`), `from` e `to` (datas civis de um período semiaberto `[from, to)`), `accountId` e `categoryId`. As chaves de id podem ser repetidas, com até 50 ids por filtro, como no diário. Um período tem no máximo 36 meses ou 20 anos. Acima disso, a consulta é recusada com 400, sem leitura.

**Buckets.** Cada bucket tem a chave (`YYYY-MM` ou `YYYY`) e o próprio intervalo `[from, to)`. O primeiro e o último bucket são recortados pelo período pedido. Todos os buckets do período aparecem, inclusive os vazios, com zeros. Assim, a tabela fica completa.

**Moedas.** Há uma série por moeda e escala, em ordem de código. Nenhum valor é convertido, e moedas diferentes nunca são somadas (RII-007). Os valores são textos decimais exatos na escala da moeda.

**Receitas e despesas.** `income` e `expense` usam o mesmo predicado SQL do diário (`transaction-journal-sql.ts`). Valem o mesmo titular, o mesmo período civil pelo fuso de cada movimentação, os mesmos `accountId` e `categoryId` (com subcategorias) e o ciclo de vida padrão: ativas e arquivadas, sem lixeira, sem eliminadas e sem movimentações de conta na lixeira. Por isso, em cada bucket, `income` e `expense` são iguais a `inflow` e `outflow` do diário com o mesmo intervalo e os mesmos filtros. `net` é `income - expense`.

**Pagamento de fatura.** O diário inclui o pagamento de fatura nos totais (ADR-049), e a visão temporal o exclui (INV-015). A série segue o diário: `expense` inclui o efeito em conta do pagamento de fatura. A compra no cartão não é uma movimentação de conta (ADR-038). Por isso, sem o pagamento, o gasto no cartão não apareceria na série. A série é um fluxo de caixa por conta, e cada gasto de cartão aparece uma vez, no mês do pagamento. A mesma regra vale para a perna em conta de um aporte ou resgate com conta (ADR-044): ela aparece em `expense` ou `income`, como no diário. Os fluxos de investimento continuam informados à parte.

**Saldo.** `balance` é o saldo contábil no fim do bucket. Ele soma o saldo inicial das contas ativas e arquivadas e todas as movimentações com data civil anterior ao `to` do bucket, com o mesmo ciclo de vida do diário. É a regra do saldo contábil da visão geral (ADR-047, ADR-043), recortada pela data. O filtro de conta limita o saldo. O filtro de categoria não se aplica ao saldo. O saldo inicial não tem data no modelo e conta desde o primeiro bucket. No último bucket, o saldo é igual ao saldo contábil da visão geral das mesmas contas, se não houver movimentações com data posterior ao período.

**Investimentos.** Os investimentos ignoram os filtros de conta e de categoria, porque um investimento não é uma conta nem tem categoria. Entram os investimentos ativos e arquivados e os eventos ativos, sem lixeira, conforme ADR-044.

- `investmentContributions` e `investmentRedemptions` somam os aportes e os resgates registrados com `occurred_on` no bucket. `investmentNetFlow` é a diferença entre eles.
- `investmentPosition` é o valor atual efetivo da ADR-044 no último dia do bucket: o valor informado mais os aportes e a renda reinvestida, menos os resgates, com data posterior à data de referência e até esse dia.
- Só existe o último valor informado de cada investimento. Se um investimento iniciado até o fim do bucket não tem valor informado com data de referência até esse dia, a posição do bucket é `null`, `positionUnavailable` é `true` e `positionMissingCount` conta esses investimentos. A web mostra "posição histórica indisponível".
- Nenhum valor é estimado só pelos fluxos. Um bucket anterior ao início de todos os investimentos tem posição zero.

**Ids de outro titular.** Todo predicado inclui o titular, como na ADR-049. Um id de outro titular não corresponde a nenhuma linha. Receitas, despesas e saldo vêm zerados, como para um id inexistente, e a resposta é 200.

**Snapshot.** Todas as leituras de uma série usam a mesma transação `REPEATABLE READ`, como o diário e a visão geral.

## Consequências

- O trecho SQL do diário passa a ser compartilhado (`packages/database/src/transactions/transaction-journal-sql.ts`). Uma mudança na seleção do diário muda as séries da mesma forma.
- A série de despesa pode diferir dos indicadores da visão temporal, que excluem pagamentos de fatura e pernas de investimento. A diferença é a mesma já registrada na ADR-049.
- Sem histórico de avaliações, a posição de investimento só aparece a partir da data de referência do último valor informado. Guardar o histórico de valores informados fica para outro incremento.
- Testes no PostgreSQL com dois titulares verificam o isolamento, as moedas separadas, as fronteiras de mês em fusos diferentes, a igualdade com os totais do diário em cada bucket, o último saldo igual ao da visão geral e a posição indisponível antes da avaliação.
