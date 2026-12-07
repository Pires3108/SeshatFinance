# ADR-048 — Pesquisa global autorizada

## Status

Aceita para a US-068.

## Contexto

O RF-070 e o CA-018 exigem um ponto de entrada para localizar páginas e registros próprios. A autorização deve ser aplicada antes de produzir resultados e sinais de paginação, inclusive quando registros alheios coincidem com o termo.

## Decisão

A web consulta o catálogo de navegação localmente. Os registros são consultados por uma operação autenticada de leitura na API, com o termo no corpo da requisição. O servidor limita o tamanho das entradas, a quantidade de resultados e a frequência por titular. Termos e descrições ficam fora de logs e telemetria.

Cada módulo pesquisa seus próprios registros e usa a titularidade e o ciclo de vida como parte da consulta. A busca distingue o histórico arquivado da lixeira. A lixeira só é consultada quando selecionada explicitamente.

A busca trata maiúsculas e diacríticos na comparação e interpreta o termo como texto literal. O termo tem as bordas aparadas e cada sequência de espaços reduzida a um espaço, da mesma forma no servidor e no catálogo de páginas; o texto armazenado é comparado como está. Coincidência exata, prefixo e trecho determinam a ordem, com desempate estável por tipo e identificador. As rotas de destino continuam sujeitas à autorização. A resposta inclui o resumo necessário à navegação e um cursor quando há mais resultados.

## Consequências

- O termo de pesquisa não precisa ser incluído no histórico de navegação nem na URL da API.
- Alterações em um módulo não exigem replicar seus registros em um índice global. As consultas continuam limitadas e autorizadas no módulo de origem.
- Testes com dois titulares verificam que o conjunto e a paginação excluem registros alheios. A jornada por teclado verifica busca, navegação e estados da interface.
