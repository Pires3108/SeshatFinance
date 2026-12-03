# ADR-046 — Cenários independentes de previsão

## Status

Aceita para a US-065.

## Contexto

O RF-062, a RN-029 e o INV-022 exigem que a pessoa possa partir de uma projeção existente e alterar hipóteses sem afetar a base, fatos registrados ou outros cenários. A RN-030 limita a visão a 12 meses.

## Decisão

O módulo Forecasts copia as ocorrências da projeção-base para um snapshot próprio do titular. Cada cenário registra a janela civil, a versão da base copiada e uma versão própria para impedir que edições concorrentes se sobreponham. Mudanças futuras na fonte ficam fora do snapshot já criado.

A API autoriza a leitura e a alteração pelo titular. A gravação verifica a versão esperada e persiste a revisão do cenário na mesma transação. A auditoria registra autoria e operação sem replicar os valores simulados. Alterações de valor, data, recorrência ou presença recalculam somente as ocorrências do cenário. Uma recorrência simulada acrescenta repetições a partir da ocorrência selecionada e preserva as demais ocorrências copiadas. O cálculo usa os mesmos tipos de data e dinheiro do domínio, preservando moeda e escala, e limita as ocorrências à janela copiada.

A interface identifica a simulação de forma permanente e oferece a confirmação declarada apenas no fluxo original de previsões. A exclusão do cenário remove suas hipóteses e revisões e preserva as fontes e registros efetivados.

## Consequências

- A comparação pode usar cenários criados em versões diferentes da projeção. A API expõe a versão e a janela da fonte para identificar essas diferenças.
- A criação mantém uma cópia lógica das ocorrências. O custo de leitura e armazenamento depende do tamanho da projeção dentro da janela aceita.
- A regressão cobre o isolamento entre cenários e dados reais, a autorização por titular e a concorrência entre gravações na mesma versão.
