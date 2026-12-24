# ADR-061 — Visão XLSX da exportação

## Status

Aceita. Complementa a [ADR-060](0060-contrato-de-exportacao-portatil.md) na US-083 (SESHAT-99).

- **Decidido:** abas por entidade como padrão e valores exibidos em pt-BR, preservando o contrato técnico quando aplicável. O product owner registrou isso em 29/09/2026, em comentário da SESHAT-99 (id 10156), citado na RII-021.
- **Decidido:** o product owner aprovou a RN-080 em 24/12/2026, com estas escolhas:
  - o arquivo que passa de um limite do Excel é recusado inteiro, sem cortes;
  - nas abas, há uma coluna numérica por moeda, com o valor exato ao lado, exceto nas abas de hipóteses e totais de cenários, que trazem os valores só como texto;
  - na tabela única, os valores são só texto.

## Contexto

O RF-081 pede XLSX e o RF-084 pede abas por entidade ou tabela única. O arquivo serve para leitura e análise em pt-BR, e não para portabilidade, que continua no JSON. Três pontos precisavam de decisão: o Excel guarda números como `double`, com 15 dígitos; textos do usuário podem parecer fórmulas; e a US-085 precisa gerar até 200 mil registros sem carregar tudo na memória.

O texto original do RF-084 indicava a tabela única como padrão. A decisão de 29/09/2026 inverteu isso, e o requisito foi atualizado.

## Decisão

**Fonte.** `serializeExportXlsx` recebe o mesmo `ExportDocument` do JSON e do CSV, montado por `BuildExportUseCase`. Ele não consulta nada, não filtra e não recalcula. Seleção, autorização, ordem e contagens são as do documento.

**Disposição.** `entities` é o padrão: uma aba por conjunto. `single` é opção explícita: uma aba `Dados` com a união das colunas e o conjunto de cada linha. As duas trazem `Resumo` e `Campos`.

- `Resumo` mostra versão, geração em UTC e no fuso da exportação, zona IANA, filtros, estados e, por conjunto, contagens, a data usada pelo período, os filtros não aplicados, os que esvaziaram o conjunto, os registros omitidos e as relações retiradas, com o motivo. Tudo vem do manifesto.
- `Campos` liga cada coluna ao conjunto, ao campo e ao tipo do contrato, e diz para qual aba um identificador aponta.
- Títulos e nomes de abas são em pt-BR. Códigos como `expense` ou `selected` ficam iguais aos do JSON.

**Valores.** Nenhum valor monetário ou taxa passa por `number` do JavaScript.

- Nas abas, com a exceção dos cenários descrita abaixo, dinheiro ocupa uma coluna numérica por moeda presente, como `Valor (BRL)` e `Valor (USD)`, e depois `Valor (moeda)` e `Valor (valor exato)`. A última é texto, igual ao JSON, e é a referência. Assim, somar uma coluna nunca mistura moedas.
- As moedas de cada campo são conhecidas antes da primeira linha: a primeira passada da ADR-060 já lê todos os registros e agora também anota os códigos. Não há consulta extra.
- As células numéricas têm formato de moeda. Os dígitos decimais são copiados do texto para o arquivo. O Excel exibe `R$ 1.234,56` quando está configurado em português; em outro idioma, usa os separadores desse idioma.
- Acima de 15 dígitos significativos, o Excel arredondaria o número. Nesse caso a célula é um texto em pt-BR, com todos os dígitos, e não entra em somas. O `Resumo` avisa.
- Na tabela única, os valores são só texto. O mesmo dinheiro aparece ali como movimentação, quitação, parcela e total, e uma soma da coluna contaria mais de uma vez. O `Resumo` explica como filtrar e converter antes de somar.
- Em "Hipóteses de cenários" e "Totais de cenários", os valores são só texto também nas abas. A versão atual de um cenário é gravada no cenário e em uma revisão, então a mesma hipótese aparece duas vezes, e cada revisão repete as hipóteses que não mudaram. Os totais já são somas, e cenários diferentes podem copiar as mesmas previsões. O `Resumo` explica como filtrar antes de somar, nas duas disposições.
- Mesmo nas abas, uma soma útil depende de filtrar `Inclusão` por `selected` e de separar receitas de despesas. O `Resumo` também diz isso.
- Taxas, cotações e quantidades seguem a mesma regra, com duas colunas.

**Datas.** Cada data ocupa duas colunas: a data do Excel, exibida como `DD/MM/AAAA` ou `DD/MM/AAAA HH:MM:SS`, e o texto ISO. O horário local usa o fuso do registro ou, sem ele, o da exportação, como no CSV. Datas antes de 01/03/1900 são texto, porque o calendário do Excel não as representa corretamente.

**Nulos.** Nulo é célula ausente. Texto vazio é uma célula de texto vazia.

**Textos inertes.** Todo texto é `inlineStr` com formato "Texto". O Excel não o avalia, nem ao editar a célula. O arquivo não tem fórmulas, vínculos externos, conexões nem macros. Diferente do CSV, nenhum apóstrofo é acrescentado. Caracteres que o XML proíbe usam a forma `_xHHHH_` da ECMA-376. Limite conhecido: salvar o XLSX como CSV pelo Excel perde essa proteção.

**Limites.** O que não cabe é recusado com `XlsxLimitError`, sem truncar:

| Limite                                    | Quando é verificado                                                   |
| ----------------------------------------- | --------------------------------------------------------------------- |
| 1.048.576 linhas por aba, com o cabeçalho | Registros: antes do primeiro byte. Itens de listas: durante a escrita |
| 32.767 caracteres por célula              | Ao escrever a célula                                                  |
| 4 GiB por parte e no arquivo, sem ZIP64   | Durante a escrita                                                     |

Os itens de listas só são contados durante a escrita, porque o manifesto conta registros. Nesse caso, o destino já recebeu parte do arquivo e deve descartá-la.

O erro de célula informa o conjunto e o campo, nunca o conteúdo.

**Listas.** Um cenário copia até 5.000 ocorrências e passaria do limite de uma célula com cerca de 50. Por isso cada item vira uma linha:

| Conjunto do XLSX               | Aba                   | Origem                                              | Chave                             |
| ------------------------------ | --------------------- | --------------------------------------------------- | --------------------------------- |
| `forecast_scenario_hypotheses` | Hipóteses de cenários | `hypotheses` de `forecast_scenarios` e das revisões | cenário, versão, origem e posição |
| `forecast_scenario_totals`     | Totais de cenários    | `base_totals` de `forecast_scenarios`               | cenário, versão, origem e posição |
| `loan_declared_amounts`        | Valores declarados    | `declared_amounts` de `loans`, com até 420 valores  | empréstimo, origem e posição      |

O registro principal traz a quantidade e o nome da aba. Na tabela única, os itens são linhas com o próprio conjunto. Um item com campo desconhecido é recusado, para não ser perdido em silêncio. Os outros campos estruturados têm forma fixa e pequena, e `tag_ids` tem no máximo 500 ids, que cabem numa célula. As contagens do `Resumo` são de registros, e não de itens.

**Escrita em fluxo.** O resultado é um `AsyncGenerator<Uint8Array>`. Cada pedido do destino lê no máximo uma página e comprime um trecho. Os conjuntos com listas são lidos mais de uma vez, na mesma transação. O ZIP é escrito com `node:zlib`, com CRC e tamanhos depois de cada parte. Os estilos são a última parte, porque só então os formatos usados são conhecidos. O arquivo só é válido depois do último trecho: em caso de erro, o destino deve descartar o que recebeu.

**Dependências.** Nenhuma nova. A ADR-051 já recusou o ExcelJS na leitura. O formato necessário aqui é pequeno, e o código próprio mantém os limites e a escrita em fluxo sob controle. O escritor fica em `packages/application`, ao lado dos outros serializadores, e usa apenas módulos do Node.

## Consequências

- Um campo novo no contrato exige um título em pt-BR, ou um teste falha.
- O arquivo é maior que o JSON antes da compressão, porque repete valores e datas nas duas formas.
- A tabela única tem muitas colunas vazias quando mistura vários conjuntos.
- A US-085 escolhe o destino, informa a disposição e publica só depois do último trecho.

## Alternativas consideradas

- **Só texto em pt-BR para valores.** Seria exato e independente do idioma, mas impediria somar e ordenar no Excel.
- **Uma só coluna numérica com a moeda ao lado.** Uma soma juntaria reais, dólares e euros sem aviso.
- **Colunas numéricas nas hipóteses de cenários.** Uma soma contaria a versão atual duas vezes. Omitir a revisão igual ao cenário evitaria isso, mas o arquivo deixaria de ter os mesmos itens do JSON.
- **Só número.** Perderia dígitos acima de 15 sem aviso.
- **Truncar textos longos.** Contraria a RN-079.
- **Recusar cenários com muitas hipóteses.** Um cenário comum, com cinco contas mensais em 12 meses, já seria recusado.
- **`sharedStrings`.** Reduziria o arquivo, mas exigiria guardar todos os textos na memória.

## Referências e rastreabilidade

RF-081 a RF-084; RN-045, RN-076 a RN-080; CA-017; INV-035; RII-021; ADR-051, ADR-060; US-082, US-083, US-085 e US-088. Verificação: `serialize-export-xlsx.spec.ts`, `xlsx-export-round-trip.spec.ts` e `prisma-export-snapshot-reader.integration.spec.ts`.
