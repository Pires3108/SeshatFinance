# ADR-057 — Modelos de importação por instituição

## Status

Aceita em 24/12/2026 para a US-079 (SESHAT-95). Segue a [ADR-051](0051-importacao-estruturada.md) e a [ADR-056](0056-extracao-de-pdf-digital.md). O conteúdo é **definição técnica, não decidida pelo product owner**, exceto o conjunto de modelos iniciais, escolhido pelo titular do produto em 22/12/2026. As regras de produto novas são as RN-082 e RN-083.

Em 24/12/2026, o product owner aprovou:

- RN-082: o saldo impresso que não confere só gera aviso, sem bloquear a confirmação;
- RN-083: a fatura só entra numa conta de cartão de crédito;
- o CSV sem o nome do banco usa o modelo, com aviso;
- a comparação da fatura com as compras registradas em Cartões, em história própria (SESHAT-146);
- a pergunta única sobre a direção dos valores no CSV, em ajuste separado (SESHAT-147);
- a exigência de conta de cartão para a fatura em OFX de qualquer banco, em ajuste separado (SESHAT-148).

## Contexto

O leitor genérico não presume sinal, data ou valor (RN-081). Em extratos que só fazem sentido com o conhecimento do layout, isso gera correção manual linha a linha: no PDF da conta Nubank o sinal vem do bloco, e na fatura do cartão a compra é positiva.

Os layouts foram documentados a partir de arquivos reais mascarados. Essa documentação fica fora do repositório, e nenhum trecho real foi usado em código ou teste.

## Decisão

### Modelos

| Modelo                 | Formatos | O que o modelo sabe                                                                                               |
| ---------------------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `inter-account`        | CSV, PDF | CSV: quatro linhas antes dos títulos e saldo por linha. PDF: título de dia com saldo, valor e saldo por transação |
| `nubank-account`       | OFX, PDF | PDF: blocos de entradas e de saídas com total; os lançamentos não têm sinal                                       |
| `nubank-card`          | CSV, OFX | Fatura: no CSV a compra é positiva, no OFX é negativa; o pagamento tem o sinal contrário                          |
| `mercado-pago-account` | PDF      | Descrição em várias linhas, identificador da operação, valor com sinal e saldo                                    |

Cada modelo tem uma versão inteira, que sobe a cada layout novo. O lote guarda o modelo, a versão, a situação, os sinais encontrados e o resultado da conferência, sempre como códigos e números de linha, nunca como texto do arquivo.

### Cobertura por instituição

| Instituição  | Conta             | Cartão                       | Investimento  |
| ------------ | ----------------- | ---------------------------- | ------------- |
| Inter        | CSV e PDF         | Não suportado                | Não suportado |
| Nubank       | OFX e PDF         | Fatura em CSV e OFX; PDF não | Não suportado |
| Mercado Pago | PDF; CSV/XLSX não | Não suportado                | Não suportado |

"Não suportado" quer dizer que não há layout documentado e que nenhum modelo é aplicado. O arquivo passa pela leitura genérica: CSV e XLSX pelo mapeamento manual, PDF só pelo que está impresso (ADR-056) e OFX pelo formato padrão. Na fatura do Nubank, estorno, parcela e total também não têm layout documentado e vão para revisão. O extrato de investimento não gera aplicações nem posições (ADR-044).

### Detecção

O arquivo é reconhecido por sinais dele mesmo: nome da instituição, título do extrato, campos do cabeçalho, títulos das colunas e formato dos valores. O nome do arquivo não conta. O nome da instituição só conta onde o layout o imprime, para que um Pix enviado a um banco não seja confundido com um extrato dele.

| Situação         | Quando                                                         | Leitura                     |
| ---------------- | -------------------------------------------------------------- | --------------------------- |
| `applied`        | Todos os sinais do layout conhecido estão presentes            | Modelo                      |
| `layout_changed` | Parece ser da instituição, mas falta algum sinal ou uma coluna | Genérica, com aviso         |
| `refused`        | O titular recusou o modelo ou informou o próprio mapeamento    | Genérica ou pelo mapeamento |

- Um PDF que atende a dois modelos não usa nenhum.
- A confiança é `high` quando o arquivo traz o nome da instituição e `medium` quando só o layout a indica: é o caso do CSV do Inter e do CSV da fatura do Nubank. A tela avisa.
- Numa fatura com layout alterado, nenhuma linha recebe direção (`ambiguous_sign`): os sinais podem ter sido invertidos.
- A prévia mostra o modelo, a versão e os sinais, e permite reler o arquivo sem ele.

### Valores fora da linha

Em dois dos PDFs, o texto extraído mostra valores em linhas diferentes das descrições. O valor pertence ao lançamento quando está na mesma linha. Fora dela, a ordem só é aceita se a quantidade for a mesma **e** a aritmética comprovar: o saldo corrente e o do dia ou o final, ou o total do bloco. Sem a prova, a linha fica sem valor (`ambiguous_amount`).

- No Inter, nada impresso antes do lançamento mais antigo comprova o valor dele. Fora da linha, ele só é aceito quando todos os outros da página estão comprovados.
- No Nubank, o total do bloco comprova o **conjunto** de valores, não a ordem deles. Se dois valores de um bloco trocassem de linha, a soma seria a mesma. Por isso essas linhas têm confiança `medium`, nunca `high`.

### Conferência com os saldos impressos

Os saldos por linha e por dia, os totais de bloco e os do período são comparados com o que foi lido, em centavos inteiros. O resultado é `matched`, `mismatched`, com até 50 linhas a conferir, ou `unavailable`, quando o arquivo não imprime o necessário. Uma divergência avisa e reduz a confiança das linhas do PDF, mas não bloqueia a confirmação. Se o saldo indica a direção contrária à do valor, a linha recebe `ambiguous_sign`, que bloqueia.

### Fatura do cartão

- A compra e o IOF viram despesas separadas, como a fatura os lista.
- "Pagamento recebido" recebe `card_payment`: quita a fatura e não é receita nem despesa.
- Outro crédito recebe `card_credit`: pode ser um estorno.
- Título com nome de total, saldo, parcela ou estorno num débito recebe `card_entry_unclear`.
- Os três bloqueiam a confirmação até o titular decidir. Nenhum layout validado mostra estorno, parcela ou total, por isso o modelo não os interpreta.
- A fatura só entra numa conta do tipo cartão de crédito. Em outra, o lote falha com `card_account_required`: a despesa seria contada na compra e de novo no pagamento da fatura.
- **Recusar o modelo não desfaz essas regras.** O OFX declara que é uma fatura: a conta de cartão é exigida e os bloqueios valem com o modelo aplicado, recusado ou de layout alterado. O CSV só se parece com uma fatura: sem o modelo, também quando a API recebe `mapping` ou `templateId`, o sinal do valor não basta para dar direção à linha (`ambiguous_sign`) e a conta de cartão não é exigida. A direção só vale quando o mapeamento a traz: tipo preenchido na linha ou colunas de débito e crédito. Isso atende o CSV de outro aplicativo que usa os mesmos títulos.
- **Limitação:** as linhas são comparadas com as movimentações da conta, não com as compras registradas em Cartões (ADR-038). A mesma compra pode ficar registrada nos dois lugares. A prévia da fatura avisa; a solução definitiva fica na SESHAT-146.

### O que fica fora

- O "Rendimento líquido" do PDF da conta Nubank não tem data nem lançamento. Nenhuma linha é inventada: a página recebe aviso.
- O saldo do OFX do Nubank não é conferido, porque não há saldo inicial que feche a conta.

## Consequências

- As linhas passam pela mesma prévia, detecção de duplicidades e confirmação. Os limites e a thread isolada da ADR-056 não mudam.
- Um layout novo do banco degrada para a leitura genérica com aviso, e exige uma versão nova do modelo.
- As posições exatas dos PDFs reais não foram documentadas, só o texto extraído. Os testes usam posições sintéticas.
- A API passa a aceitar `bankTemplate` (`auto` ou `none`) no envio, e a devolvê-lo na inspeção e no lote.

## Alternativas consideradas

- **Escolha manual do banco:** um engano aplicaria o modelo errado. O titular pode recusar, não forçar.
- **Corrigir o sinal pelo saldo:** mudaria o que está impresso. O modelo avisa e o titular decide.
- **Descartar o pagamento da fatura:** a linha sumiria sem o titular saber.
- **Bloquear a confirmação quando os saldos divergem:** impediria importar um extrato parcial. O product owner confirmou em 24/12/2026 que o saldo só avisa.

## Referências e rastreabilidade

RF-074 a RF-079; RN-038, RN-039, RN-044, RN-081 a RN-083; RNF-019, RNF-030; CA-015; INV-014, INV-030, INV-031; ADR-038, ADR-051, ADR-052, ADR-056; US-079. Evidências: [rastreabilidade da US-079](../quality/24-rastreabilidade-us-079-modelos-por-instituicao.md).
