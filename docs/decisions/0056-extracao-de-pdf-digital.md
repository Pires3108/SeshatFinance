# ADR-056 — Extração de PDF digital

## Status

Proposta em 23/12/2026 para a US-077 (SESHAT-93). Detalha a [ADR-052](0052-pdf-e-ocr-na-importacao.md), que decide onde o PDF digital é lido, e segue a [ADR-051](0051-importacao-estruturada.md) no restante. Todo o conteúdo é **definição técnica, não decidida pelo product owner**.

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
| Leituras simultâneas e em espera       | 2 e 8 por processo da API               |

- Acima da fila, a API responde 503 `IMPORT_READER_BUSY`. Nada é registrado e a mesma `Idempotency-Key` pode ser reenviada.
- A leitura de memória dos buffers usa `Worker.getHeapStatistics`, que existe a partir do Node 22.16. Por isso o `engines` do projeto sobe para essa versão. O `.nvmrc` já é mais novo.
- No pior caso, duas leituras somam cerca de 900 MB. O número de leituras simultâneas deve ser revisto quando a infraestrutura for escolhida.

### Recusas

Um arquivo que não começa com `%PDF-` recebe 415 e não gera lote. Os demais geram um lote `failed`, sem linhas, com um destes códigos:

| Código                    | Quando                                                         |
| ------------------------- | -------------------------------------------------------------- |
| `password_protected`      | Só abre com senha. O PDF cifrado que abre sem senha é lido     |
| `unreadable_content`      | Corrompido ou cortado, sem `%%EOF` no fim                      |
| `no_extractable_text`     | Nenhuma página tem texto; é o ponto de entrada do OCR (US-078) |
| `unrecognized_layout`     | Há texto, mas nenhuma tabela de movimentações                  |
| `no_rows`                 | A tabela existe e está vazia                                   |
| `resource_limit_exceeded` | Passou de algum limite acima                                   |

O arquivo cortado é recusado porque a biblioteca reconstruiria o que sobrou, e lançamentos sumiriam sem aviso.

### Leitura genérica

Um único perfil lê qualquer extrato impresso como tabela, ou como linhas com data e valor, só pelas posições. Perfis por instituição entram na US-079, antes do genérico, pela interface `PdfLayoutProfile`.

**O que não está escrito não é adivinhado.** A linha vai para a prévia com um erro, que bloqueia a confirmação até o titular corrigir ou excluir a linha:

- `ambiguous_sign`: valor sem sinal, sem coluna de débito ou crédito e sem saldo corrente que comprove a direção. O tipo fica vazio, sem sugestão. Um sinal de menos ao lado de valores sem sinal também cai aqui: numa fatura de cartão ele é pagamento ou estorno, não saída;
- `ambiguous_currency`: moeda não informada, ou um `$` isolado;
- `ambiguous_date`: dia e mês sem um ano único possível no período do extrato;
- `ambiguous_amount`: mais de um valor possível para a linha.

O saldo corrente só serve de prova por aritmética inteira exata. Valores exigem duas casas decimais e nunca passam por `number`.

Cada linha guarda a página, a posição e a confiança da leitura: `high`, quando tudo estava impresso na linha; `medium`, quando algo veio do layout, como a data de um título de dia; `low`, quando precisa ser conferida.

### Páginas a conferir

O limiar de "parte relevante" da ADR-052 é **10% da área da página**. Imagens sobrepostas contam em dobro, para nunca subestimar um documento escaneado em faixas. Uma imagem que não pôde ser lida conta como página inteira. O lote guarda o número de páginas e, por página, um motivo: `unreadable`, `no_rows` ou `images`.

### Persistência

- `import_batches.document` guarda o número de páginas e os avisos. `import_staged_rows` ganha página, posição e confiança. São números e códigos, nunca texto do arquivo.
- O texto extraído que não vira linha existe só na memória da thread.
- `document` fica fora da exportação (ADR-060): serve só para conferir a prévia.

## Consequências

- As linhas do PDF passam pela mesma prévia editável, detecção de duplicidades e confirmação da Sprint 12 (RN-038, RN-039, INV-030, INV-031).
- Extratos sem sinal e sem saldo por linha geram trabalho manual até haver um perfil da instituição.
- Linhas de saldo e de total são reconhecidas pelo rótulo ("Saldo…", "Total de…") e ficam fora da prévia. Um lançamento real cuja descrição comece assim também ficaria. O aviso é por página, não por linha.
- O limite de leituras é por processo, não por titular. Um titular pode ocupar a fila de PDF; os outros formatos não são afetados.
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
