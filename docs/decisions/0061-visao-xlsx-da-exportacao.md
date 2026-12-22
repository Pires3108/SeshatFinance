# ADR-061 — Visão XLSX da exportação

## Status

Aceita para a US-083 (SESHAT-99). Complementa a [ADR-060](0060-contrato-de-exportacao-portatil.md) e aplica a decisão da RII-021 de 29/09/2026: abas por entidade como padrão.

## Contexto

O RF-081 pede XLSX e o RF-084 pede abas por entidade ou tabela única. O arquivo serve para leitura e análise em pt-BR, e não para portabilidade, que continua no JSON. Três pontos precisavam de decisão: o Excel guarda números como `double`, com 15 dígitos; textos do usuário podem parecer fórmulas; e a US-085 precisa gerar até 200 mil registros sem carregar tudo na memória.

O texto original do RF-084 indicava a tabela única como padrão. A decisão da RII-021 inverteu isso, e o requisito foi atualizado.

## Decisão

**Fonte.** `serializeExportXlsx` recebe o mesmo `ExportDocument` do JSON e do CSV, montado por `BuildExportUseCase`. Ele não consulta nada, não filtra e não recalcula. Seleção, autorização, ordem e contagens são as do documento.

**Disposição.** `entities` é o padrão: uma aba por conjunto. `single` é opção explícita: uma aba `Dados` com a união das colunas e o conjunto de cada linha. As duas trazem `Resumo` e `Campos`.

- `Resumo` mostra versão, geração em UTC e no fuso da exportação, zona IANA, filtros, estados e, por conjunto, contagens, filtros não aplicados, registros omitidos e relações retiradas. Tudo vem do manifesto.
- `Campos` liga cada coluna ao conjunto, ao campo e ao tipo do contrato, e diz para qual aba um identificador aponta.
- Títulos e nomes de abas são em pt-BR. Códigos como `expense` ou `selected` ficam iguais aos do JSON.

**Valores.** Nenhum valor monetário ou taxa passa por `number` do JavaScript.

- Dinheiro ocupa três colunas: `Valor`, `Valor (moeda)` e `Valor (valor exato)`. A última é texto, igual ao JSON, e é a referência.
- `Valor` é uma célula numérica com formato de moeda, para leitura e soma. Os dígitos decimais são copiados do texto para o arquivo. O Excel exibe `R$ 1.234,56` quando está configurado em português; em outro idioma, usa os separadores desse idioma.
- Acima de 15 dígitos significativos, o Excel arredondaria o número. Nesse caso `Valor` é um texto em pt-BR, com todos os dígitos, e não entra em somas. O `Resumo` avisa.
- Taxas, cotações e quantidades seguem a mesma regra, com duas colunas.

**Datas.** Cada data ocupa duas colunas: a data do Excel, exibida como `DD/MM/AAAA` ou `DD/MM/AAAA HH:MM:SS`, e o texto ISO. O horário local usa o fuso do registro ou, sem ele, o da exportação, como no CSV. Datas antes de 01/03/1900 são texto, porque o calendário do Excel não as representa corretamente.

**Nulos.** Nulo é célula ausente. Texto vazio é uma célula de texto vazia.

**Textos inertes.** Todo texto é `inlineStr` com formato "Texto". O Excel não o avalia, nem ao editar a célula. O arquivo não tem fórmulas, vínculos externos, conexões nem macros. Diferente do CSV, nenhum apóstrofo é acrescentado. Caracteres que o XML proíbe usam a forma `_xHHHH_` da ECMA-376. Limite conhecido: salvar o XLSX como CSV pelo Excel perde essa proteção.

**Limites.** O que não cabe é recusado com `XlsxLimitError`, sem truncar:

| Limite                                    | Quando é verificado    |
| ----------------------------------------- | ---------------------- |
| 1.048.576 linhas por aba, com o cabeçalho | Antes do primeiro byte |
| 32.767 caracteres por célula              | Ao escrever a célula   |
| 4 GiB por parte e no arquivo, sem ZIP64   | Durante a escrita      |

O erro de célula informa o conjunto e o campo, nunca o conteúdo. Os documentos de um cenário de previsão grande podem passar do limite de célula. O usuário então retira os cenários da seleção ou usa o JSON.

**Escrita em fluxo.** O resultado é um `AsyncGenerator<Uint8Array>`. Cada pedido do destino lê no máximo uma página e comprime um trecho. O ZIP é escrito com `node:zlib`, com CRC e tamanhos depois de cada parte. Os estilos são a última parte, porque só então os formatos usados são conhecidos. O arquivo só é válido depois do último trecho: em caso de erro, o destino deve descartar o que recebeu.

**Dependências.** Nenhuma nova. A ADR-051 já recusou o ExcelJS na leitura. O formato necessário aqui é pequeno, e o código próprio mantém os limites e a escrita em fluxo sob controle. O escritor fica em `packages/application`, ao lado dos outros serializadores, e usa apenas módulos do Node.

## Consequências

- Um campo novo no contrato exige um título em pt-BR, ou um teste falha.
- O arquivo é maior que o JSON antes da compressão, porque repete valores e datas nas duas formas.
- A tabela única tem muitas colunas vazias quando mistura vários conjuntos.
- A US-085 escolhe o destino, informa a disposição e publica só depois do último trecho.

## Alternativas consideradas

- **Só texto em pt-BR para valores.** Seria exato e independente do idioma, mas impediria somar e ordenar no Excel.
- **Só número.** Perderia dígitos acima de 15 sem aviso.
- **Truncar textos longos.** Contraria a RN-079.
- **Dividir documentos longos em várias células.** Criaria um formato próprio que só o JSON resolve melhor.
- **`sharedStrings`.** Reduziria o arquivo, mas exigiria guardar todos os textos na memória.

## Referências e rastreabilidade

RF-081 a RF-084; RN-045, RN-076 a RN-080; CA-017; INV-035; RII-021; ADR-051, ADR-060; US-082, US-083, US-085 e US-088. Verificação: `serialize-export-xlsx.spec.ts`, `xlsx-export-round-trip.spec.ts` e `prisma-export-snapshot-reader.integration.spec.ts`.
