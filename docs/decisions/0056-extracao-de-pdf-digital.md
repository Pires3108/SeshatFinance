# ADR-056 — Extração de PDF digital

## Status

Aceita em 24/12/2026 para a US-077 (SESHAT-93); proposta em 23/12/2026. Detalha a [ADR-052](0052-pdf-e-ocr-na-importacao.md), que decide onde o PDF digital é lido, e segue a [ADR-051](0051-importacao-estruturada.md) no restante. O product owner aprovou em 24/12/2026:

- a RN-081: o que é ambíguo no PDF nunca é presumido e bloqueia a confirmação;
- o aviso de imagem a partir de 10% da área da página;
- os limites de 200 páginas, 15 segundos, uma leitura por vez por processo e uma por titular.

O restante é **definição técnica, não decidida pelo product owner**.

## Contexto

O RF-074 pede a importação de PDF digital. A ADR-052 determina que ele seja lido na memória da API e nunca gravado, e deixou para a US-077 o limiar de "imagem em parte relevante da página".

Um PDF não traz linhas nem colunas: traz trechos de texto com posição. A ordem do texto não é a da leitura, e nos extratos analisados o valor aparece em linha diferente da descrição. O formato também é um vetor de ataque: um arquivo de poucos KB pode descomprimir gigabytes ou prender o processo. A API atende todas as requisições numa única thread.

## Decisão

### Biblioteca: `pdfjs-dist` 6.5.438

| Critério    | Avaliação                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Licença     | Apache-2.0                                                                                                                                                     |
| Manutenção  | Mozilla; é o leitor de PDF do Firefox. Publicação no npm com proveniência verificável                                                                          |
| Tamanho     | 37,6 MB instalados, só na API. A maior parte são variantes e mapas de código não usados; nada vai para o navegador                                             |
| Dependência | Nenhuma obrigatória. A única opcional, `@napi-rs/canvas`, é um binário nativo que só serve para desenhar páginas e fica fora por `ignoredOptionalDependencies` |
| Versão      | Exata, sem intervalo. Exige Node 22.13 ou mais novo                                                                                                            |

- **Sem código nativo:** um defeito de memória num binário nativo derrubaria o processo da API e sairia do isolamento da thread.
- **Sem código vindo do arquivo:** a biblioteca não usa `eval` nem `new Function` com conteúdo do PDF. O WebAssembly fica desligado (`useWasm: false`), porque nele a biblioteca compilaria funções escritas no próprio arquivo. JavaScript, formulários, XFA, anotações e anexos do PDF nunca são lidos.
- **Sem recursos remotos:** nenhuma fonte, mapa de caracteres ou endereço é buscado. Além disso, `fetch`, `WebSocket` e `EventSource` são trocados por uma recusa na thread de leitura antes de a biblioteca ser carregada.

### Isolamento e limites

Cada arquivo é lido numa thread própria (`worker_threads`), sem variáveis de ambiente e com a saída descartada. Só voltam dela as linhas ou um código de recusa. A thread principal controla o relógio e a memória e encerra a leitura no limite, porque a própria thread pode estar ocupada demais para perceber.

| Limite                                 | Valor                                   |
| -------------------------------------- | --------------------------------------- |
| Arquivo e linhas (ADR-051)             | 5 MiB e 10 000                          |
| Páginas                                | 200                                     |
| Objetos do PDF                         | 50 000                                  |
| Trechos de texto por página e no total | 20 000 e 200 000                        |
| Caracteres                             | 4 milhões                               |
| Pixels de uma imagem                   | 4 milhões; acima, não é decodificada    |
| Tempo de leitura                       | 15 segundos                             |
| Memória do V8 e de buffers             | 256 MB e 192 MB, conferida a cada 25 ms |
| Descompressão na conferência           | 128 MB por arquivo                      |
| Leituras simultâneas                   | 1 por processo da API, configurável     |
| Leituras em espera                     | 4 por processo da API                   |
| Leituras por titular                   | 1, ativa ou em espera                   |

- **Por titular:** o caso de uso aceita uma leitura de PDF por titular de cada vez, ativa ou em espera, para que ninguém ocupe a fila dos outros. O controle fica na memória do processo: com várias instâncias da API, vale para cada uma.
- **Por processo:** `IMPORT_PDF_MAX_CONCURRENT_READS` aceita de 1 a 16; um valor inválido impede a partida. O padrão é 1 até a hospedagem ser escolhida. O último da fila espera cerca de 1 minuto no pior caso.
- Acima de qualquer um desses limites, a API responde 503 `IMPORT_READER_BUSY`. Nada é registrado e a mesma `Idempotency-Key` pode ser reenviada.
- A leitura de memória dos buffers usa `Worker.getHeapStatistics`, que existe no Node 22 a partir da 22.16 e não existe no 23. Por isso o `engines` do projeto sobe para essa versão, e a API confere o método na partida e se recusa a iniciar sem ele, com uma mensagem que diz a versão exigida. O `.nvmrc` já é mais novo.
- No pior caso, cada leitura simultânea usa cerca de 450 MB. O número deve ser revisto quando a infraestrutura for escolhida.

### Recusas

Um arquivo que não começa com `%PDF-` recebe 415 e não gera lote. Os demais geram um lote `failed`, sem linhas, com um destes códigos:

| Código                    | Quando                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `password_protected`      | Só abre com senha. O PDF cifrado que abre sem senha é lido                                     |
| `unreadable_content`      | Corrompido, cortado (sem `%%EOF` no fim) ou sem nenhum lançamento lido havendo página ilegível |
| `no_extractable_text`     | Nenhuma página tem texto; é o ponto de entrada do OCR (US-078)                                 |
| `unrecognized_layout`     | Há texto, mas nenhuma tabela de movimentações                                                  |
| `no_rows`                 | A tabela existe e está vazia                                                                   |
| `resource_limit_exceeded` | Passou de algum limite acima                                                                   |

O arquivo cortado é recusado porque a biblioteca reconstruiria o que sobrou, e lançamentos sumiriam sem aviso.

### Conteúdo comprimido danificado

A biblioteca lê um conteúdo comprimido até o ponto do dano e segue como se ele estivesse completo. Lançamentos sumiriam, ou um valor poderia mudar, sem aviso. Por isso a thread confere a integridade, com o código de verificação do próprio formato:

- antes da leitura, cada conteúdo comprimido do arquivo é descomprimido e conferido, exceto imagens, metadados e anexos, que não viram texto;
- durante a leitura, é conferido o que a própria biblioteca descomprime, o que alcança o PDF cifrado que abre sem senha.

A página atingida vira `unreadable` e nenhuma linha dela entra na prévia. Um dano em objeto compartilhado, como uma fonte, vale para as páginas que o usam, seguindo as referências do arquivo. Não contam o objeto que nenhuma página usa, o stream vazio e o que só define cor, como um perfil ICC. Um dano nos objetos compactados ou no índice do arquivo vale para todas as páginas, e o arquivo é recusado. A mensagem da biblioteca nunca é repassada.

### Leitura genérica

Um único perfil lê qualquer extrato impresso como tabela, ou como linhas com data e valor, só pelas posições. Os modelos por instituição são lidos antes do genérico (US-079, [ADR-057](0057-modelos-de-importacao-por-instituicao.md)).

**O que não está escrito não é adivinhado.** A linha vai para a prévia com um erro, que bloqueia a confirmação até o titular corrigir ou excluir a linha:

- `ambiguous_sign`: valor sem sinal, sem coluna de débito ou crédito e sem saldo corrente que comprove a direção. O tipo fica vazio, sem sugestão. Um sinal de menos ao lado de valores sem sinal também cai aqui: numa fatura de cartão ele é pagamento ou estorno, não saída;
- `ambiguous_currency`: moeda não informada, ou um `$` isolado;
- `ambiguous_date`: dia e mês sem um ano único possível, considerados todos os períodos impressos no extrato;
- `ambiguous_amount`: mais de um valor possível para a linha, ou um valor só na última coluna de uma tabela sem títulos, que pode ser de créditos ou de saldo;
- `conflicting_kind`: sinal contrário à coluna, como um valor negativo em Crédito ou positivo em Débito.

O saldo corrente só serve de prova por aritmética inteira exata. Valores exigem duas casas decimais e nunca passam por `number`.

Cada linha guarda a página, a posição e a confiança da leitura: `high`, quando tudo estava impresso na linha; `medium`, quando algo veio do layout, como a data de um título de dia; `low`, quando precisa ser conferida.

### Páginas a conferir

O limiar de "parte relevante" da ADR-052 é **10% da área da página**. Imagens sobrepostas contam em dobro, para nunca subestimar um documento escaneado em faixas. Uma imagem que não pôde ser lida conta como página inteira. O percentual foi aprovado pelo product owner em 24/12/2026.

O lote guarda o número de páginas e, por página, os motivos para conferi-la:

| Motivo            | Quando                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `unreadable`      | A página não pôde ser lida ou está danificada                                                                 |
| `no_rows`         | Nenhum lançamento foi reconhecido nela                                                                        |
| `images`          | Imagens cobrem uma parte relevante ao lado de lançamentos reconhecidos                                        |
| `slanted_text`    | Há texto inclinado ou na vertical, que não é lido                                                             |
| `summary_lines`   | Linhas com nome de saldo ou total que podem ser lançamentos, como "Total da Construção", ficaram de fora      |
| `unmatched_lines` | Outras linhas que podem ser lançamentos ficaram de fora, como as impressas acima do primeiro título de tabela |

Os dois últimos motivos dizem quais são as linhas, contadas do topo da página, nunca o texto.

**Nenhuma linha some em silêncio.** Depois da leitura, cada linha impressa com data e número é comparada com as que viraram lançamento, e a diferença vai para `unmatched_lines`. Entra também a linha com texto e valor dentro da tabela, ou abaixo de um título de dia acima do primeiro cabeçalho. Um valor longe de todas as colunas não é colado à descrição vizinha, e o lançamento ao lado fica com confiança `low`. Não geram aviso os cabeçalhos e rodapés repetidos sem valor, o quadro de "Entradas" e "Saídas" e os rótulos inequívocos, como "Saldo do dia", "Saldo anterior" e "Total de saídas", quando o único valor da linha é o do próprio rótulo. Se houver outro valor, ou se ele estiver na coluna de movimento de uma tabela que tem coluna de saldo, a linha gera aviso. "Total", "Subtotal" e "Saldo" sozinhos também geram, se a linha tiver data própria.

### Persistência

- `import_batches.document` guarda o número de páginas e os avisos. `import_staged_rows` ganha página, posição e confiança. São números e códigos, nunca texto do arquivo.
- O texto extraído que não vira linha existe só na memória da thread.
- `document` fica fora da exportação (ADR-060): serve só para conferir a prévia.

## Consequências

- As linhas do PDF passam pela mesma prévia editável, detecção de duplicidades e confirmação da Sprint 12 (RN-038, RN-039, INV-030, INV-031).
- Extratos sem sinal e sem saldo por linha geram trabalho manual até haver um perfil da instituição.
- Linhas de saldo e de total são reconhecidas pelo rótulo ("Saldo…", "Total de…") e ficam fora da prévia. Um lançamento real cuja descrição comece assim também fica, e por isso o aviso diz em que linha da página ela está, a menos que o rótulo seja inequívoco.
- As leituras são contadas por processo, sem coordenação entre instâncias da API. Os outros formatos não são afetados.
- Um arquivo com o código de verificação errado é tratado como danificado, mesmo que outros leitores o abram.
- Num PDF cifrado, um dano na tabela interna de objetos ou no mapa de caracteres de uma fonte não é conferido. Só o conteúdo das páginas é.
- Texto fora da área da página é ignorado, porque o titular não o vê no extrato.

## Alternativas consideradas

- **Ler na thread da API:** um único arquivo pararia todas as requisições.
- **Processo separado por arquivo:** isola mais, mas cada leitura pagaria a partida de um processo. A thread já permite encerrar a leitura e limitar a memória. Rever se houver falha que derrube o processo.
- **Ler no worker, pela fila:** exigiria gravar o arquivo, o que a ADR-052 proíbe para o PDF digital.
- **`pdf-parse` e `pdf2json`:** embutem versões do próprio PDF.js; acrescentam um intermediário sem reduzir o risco.
- **MuPDF:** licença AGPL ou comercial.
- **Poppler (`pdftotext`):** binário do sistema, licença GPL e arquivos temporários.
- **Leitor próprio:** fontes, cifras e estruturas danificadas tornam o formato grande demais para um leitor confiável.

## Referências e rastreabilidade

RF-074, RF-077 a RF-079; RN-038, RN-039, RN-044, RN-081; RNF-019, RNF-030; CA-015; INV-030 a INV-032; ADR-051, ADR-052, ADR-060; US-077, US-078, US-079. Evidências: [rastreabilidade da US-077](../quality/23-rastreabilidade-us-077-pdf-digital.md).
