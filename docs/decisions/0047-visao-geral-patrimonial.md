# ADR-047 — Visão geral patrimonial

## Status

Aceita para a US-066.

## Contexto

RF-064 e RN-003 a RN-005 exigem cinco métricas distintas e reconciliáveis. Contas, reservas, posições de investimento e obrigações já têm regras canônicas. A visão geral precisa consolidar essas leituras sem reclassificar fatos financeiros.

## Decisão

A API calcula a visão geral na leitura para o titular autenticado. Os leitores públicos participam de uma transação PostgreSQL de somente leitura, com isolamento de leitura repetível. A visão observa os dois lados de transferências, aportes e quitações na mesma versão dos dados. O saldo disponível usa o saldo contábil menos a reserva declarada, conforme ADR-043. O dinheiro guardado corresponde à reserva declarada, que permanece dentro do saldo contábil. Metas, fatias vinculadas e contribuições servem ao progresso das metas e não acrescentam ativos à visão geral.

O saldo investido usa a posição efetiva conforme ADR-044. O patrimônio líquido soma saldo contábil e saldo investido e deduz as obrigações efetivas. A leitura de cartões usa as faturas ainda devidas. Parcelas de ciclos futuros permanecem projetadas, conforme ADR-042. A leitura de empréstimos usa o saldo contratual pendente do módulo, incluindo os encargos que ele calcula. Obrigações entram em dívidas e direitos a receber entram no patrimônio segundo a direção e o sinal do saldo.

Cada métrica agrega os valores na moeda de origem antes de converter o subtotal uma única vez. A apresentação em BRL usa as cotações manuais aplicáveis à data de referência e inclui sua proveniência. Os subtotais originais permanecem consultáveis quando a conversão estiver indisponível. A cobertura informa indisponibilidade de cotação ou de avaliação. A posição baseada apenas nos fluxos é identificada como parcial enquanto não houver valor atual declarado. Dados arquivados preservam seu efeito e itens na lixeira ficam fora, conforme as regras de origem.

## Consequências

- Uma transferência interna entre ativos e uma declaração de reserva preservam o patrimônio, com a devida representação nas métricas de composição.
- A visão geral representa posições e obrigações efetivas. Cenários e projeções são consultados no fluxo de previsões.
- O escopo da US-066 cobre as cinco métricas do RF-064, conforme a decisão registrada no refinamento da S11.
