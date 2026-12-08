# ADR-049 — Filtros e ordenações combináveis

## Status

Aceita para a US-069 (SESHAT-85).

## Contexto

O RF-071 e o CA-018 exigem ordenar por data ou valor e combinar filtros por período, conta, tipo, categoria, entidade, dívida, parcela e assinatura, com totais que reflitam a seleção. A listagem existente (`GET /transactions`) recebe instantes, devolve uma lista sem página nem totais e é mantida por compatibilidade. A RII-007 já decidiu a ordem por valor entre moedas, e a RII-012 com a ADR-034 definem que cada movimentação é situada no calendário pelo fuso registrado nela.

## Decisão

**Diário.** `GET /transactions/journal` é a consulta combinável de movimentações do titular. A resposta tem `items`, `nextCursor` e `totals`, além do eco de `from`, `to`, `sort`, `direction` e `limit`. `GET /transactions` não muda.

**Período.** `from` e `to` são datas civis de um período semiaberto `[from, to)`. Cada linha entra no período pela data civil do próprio `time_zone` (ADR-034). A consulta usa uma janela de instantes ampliada em um dia de cada lado e depois filtra pela data civil. Cada item informa `civilDate` e `timeZone`.

**Filtros.** Os filtros se combinam com E. Vários ids do mesmo filtro (`accountId`, `categoryId`, `counterpartyId`, `costCenterId`, `tagId`, com a chave repetida) se combinam com OU. O limite é de 50 ids por filtro.

- Categoria inclui as próprias movimentações e as das suas subcategorias.
- Entidade é o `counterparty_id`. Texto livre não é filtrável.
- Dívida (`debt`) é o efeito em conta de um pagamento de fatura declarado. Hoje é o único vínculo entre o diário e uma dívida, porque eventos de empréstimo não geram movimentação.
- Parcela (`installment`) é o pagamento de uma fatura cujo ciclo tem uma parcela de cartão. Valem as mesmas regras de composição do ciclo (ADR-042): uma parcela removida por antecipação ou renegociação não revertida não conta.
- Assinatura (`subscription`) é a realização declarada de uma recorrência marcada como assinatura.

**Ciclo de vida.** Sem filtro, entram as movimentações ativas e arquivadas (INV-010). A lixeira só aparece com `lifecycle=trashed` (RN-005, INV-009). Uma movimentação de conta na lixeira é tratada como lixeira, como na pesquisa (ADR-048), e o item indica `accountTrashed`.

**Ids de outro titular.** Todo predicado inclui o titular. Um id que não pertence ao titular não corresponde a nenhuma linha: a página e os totais vêm vazios, como para um id inexistente. A resposta é sempre 200 e não distingue os dois casos. Não há consulta prévia de existência.

**Ordenação.** `sort=date` (padrão) ordena pelo instante e depois pelo id. `sort=amount` agrupa pela moeda, com o código em ordem ascendente (colação `C`) e depois a escala. Dentro do grupo, ordena pelo valor com sinal (receita positiva, despesa negativa) e depois pelo id. `direction` (padrão `asc`) vale para o instante, para o valor e para o id, nunca para a moeda (RII-007).

**Cursor.** O cursor é de chave (keyset), opaco e estrito. Ele carrega a ordenação, a direção e a posição: o instante com microssegundos, ou moeda, escala e valor com sinal em unidades mínimas, mais o id. Um cursor de outra ordenação, malformado ou não canônico é recusado com 400. O cursor não concede acesso: a consulta continua restrita ao titular autenticado. A página padrão tem 50 itens e a máxima, 200.

**Totais.** Os totais são calculados por moeda e escala sobre todo o conjunto filtrado, sem o cursor e sem o limite. Por isso não mudam entre as páginas. A página e os totais são lidos no mesmo snapshot `REPEATABLE READ`. Os totais trazem `inflow` (receitas), `outflow` (despesas), `net` (`inflow - outflow`) e `count`, como textos decimais exatos. Moedas diferentes nunca são somadas. O total é o fluxo das linhas listadas, inclusive pagamentos de fatura, e por isso pode diferir dos indicadores de receita e despesa da visão temporal, que excluem esses pagamentos (INV-015).

**Marcador de assinatura.** A versão da recorrência ganha o termo `subscription` (padrão `false`), editável por nova versão a partir de uma data, como os demais termos (ADR-045). Ao confirmar uma ocorrência, o valor da versão confirmada é gravado em `transactions.is_subscription`. Uma correção posterior da regra não reescreve o histórico. A migração inclui o preenchimento a partir das resoluções existentes. Ele não altera nada hoje, porque nenhuma versão anterior estava marcada.

**Cartão e empréstimos.** Os filtros de dívida e parcela também existem nos contextos próprios, com totais separados dos do diário, pois uma compra ou um empréstimo não é uma movimentação de conta:

- `GET /credit-cards/:cardId/purchases` e `GET /credit-cards/:cardId/purchases/totals` aceitam `cycleClosesOn`, `cycleFrom`/`cycleTo`, `installment`, `invoiceStatus` (`open`/`closed`; um ciclo sem fatura está aberto) e `settlementDeclared`. A lista continua limitada a 500 itens, e os totais cobrem toda a seleção.
- Os filtros de ciclo (`cycleClosesOn`, `cycleFrom`/`cycleTo`, `invoiceStatus` e `settlementDeclared`) olham os ciclos em que a compra é cobrada, com as regras de composição da ADR-042. Uma compra sem plano é cobrada no próprio ciclo. Uma compra parcelada é cobrada no ciclo de cada parcela não removida e no ciclo de cada antecipação não revertida. A compra entra quando um desses ciclos atende a todos os filtros de ciclo. Assim, uma compra em 10x aparece no filtro de um ciclo posterior em que ainda tem parcela.
- Sem filtro de ciclo, o total soma o valor de cada compra. Com filtro de ciclo, soma as cobranças dessas compras nos ciclos selecionados (parcelas e antecipações). Por isso o total de um ciclo é igual à composição da fatura desse ciclo. Em ambos os casos, `count` é o número de compras.
- A regra "parcela não removida" é um único trecho de SQL do módulo de cartões (`card-installment-sql.ts`), usado pela composição da fatura, pelos filtros de compra e pelo filtro de parcela do diário.
- `GET /loans` e `GET /loans/totals` aceitam `status`, `direction`, `counterpartyId`, `contractedFrom`/`contractedTo`, `installment` (mais de uma parcela) e `paymentDeclared` (`paidTotal` diferente de zero). Sem filtro, a lista continua limitada aos 200 empréstimos mais recentes. Com filtro, a lista inclui todos os empréstimos que atendem aos critérios. Os totais sempre cobrem toda a seleção, e a tela informa isso. Os totais trazem `principal`, `total`, `paidTotal` e `pending` por moeda.

Um cartão de outro titular continua respondendo 404, como antes.

## Consequências

- A web passa a usar `/transactions/journal` para filtros combinados e paginação. As listas antigas continuam disponíveis.
- O diário lê, apenas para filtrar, tabelas do módulo de cartões (`invoice_settlements`, `card_installments` e `card_installment_plan_changes`). A escrita continua restrita ao módulo de origem.
- A conversão de fuso usa a base de fusos do PostgreSQL. Uma diferença de versão entre essa base e a do Node pode deslocar um item na fronteira de um dia, em fusos que mudaram de regra.
- A ordenação por valor com sinal não usa índice. Um índice `(owner_id, occurred_at, id)` atende a varredura por período.
- Testes no PostgreSQL com dois titulares verificam a interseção dos filtros, os totais iguais à soma das páginas e a paginação sem repetições nem omissões com datas e valores iguais. Também verificam as fronteiras de mês em fusos diferentes, o arquivo, a lixeira e os ids de outro titular.
