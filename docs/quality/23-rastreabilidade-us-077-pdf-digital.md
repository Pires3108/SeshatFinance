# Rastreabilidade da US-077 — PDF digital na importação

**História:** US-077 (SESHAT-93). **Decisões:** ADR-052 e ADR-056. **PR:** #251.

**Escopo:** RF-074, RF-077 a RF-079; RN-038, RN-039, RN-044, RN-081; RNF-019, RNF-030; CA-015; INV-030, INV-031. PDF escaneado é da US-078 e modelos por banco são da US-079.

Todos os arquivos de teste são sintéticos e gerados em código. Nenhum extrato real foi usado.

## Onde estão os testes

- **Leitor:** `packages/importers/src/pdf/pdf-statement-parser.spec.ts` (thread real), `generic-pdf-layout.spec.ts` e `pdf-values.spec.ts`; `packages/importers/src/inspection/signature-file-inspector.spec.ts`.
- **Domínio e aplicação:** `packages/domain/src/imports/import-document.spec.ts`, `staged-row.spec.ts` e `packages/application/src/imports/manage-import-batch.spec.ts`.
- **PostgreSQL:** `packages/database/src/imports/prisma-import-batch-repository.integration.spec.ts`.
- **HTTP:** `apps/api/test/us-077-digital-pdf.e2e.spec.ts`, com o leitor real e os repositórios em memória.
- **Navegador (CI):** `apps/web/tests/e2e/imports.e2e.ts`.

## Matriz

| Requisito ou regra | Cenário                                                          | Teste                                                                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RF-074             | PDF simples, comprimido e cifrado que abre sem senha             | `pdf-statement-parser`: "reads a digital statement, %s"                                                                                                                                                                               |
| RF-074             | Colunas por posição, descrição quebrada, valor fora da linha     | `generic-pdf-layout`: "reads columns by position, whatever the drawing order"; "joins a description wrapped below its row, and stops at the footer"; "pairs a value printed off its line…"                                            |
| RN-081             | Sinal, moeda, data e valor nunca adivinhados                     | `generic-pdf-layout`: grupo "nothing ambiguous is guessed"; `staged-row`: "leaves what a printed statement does not say to the holder (US-077)"                                                                                       |
| RN-038, INV-030    | A prévia não cria movimentação                                   | `prisma-import-batch-repository.integration`: "stages a PDF with the pages and positions read, and nothing else of it (US-077, ADR-052)"                                                                                              |
| RN-044, ADR-052    | Resposta e staging não contêm o arquivo                          | `us-077-digital-pdf`: "RN-044: neither the response nor the staging holds the file"; `s12-invariants.integration`: "RN-044 RF-079: no import table can hold the original file bytes"                                                  |
| CA-015, ADR-052    | Página sem linhas, com imagem relevante, ilegível e com logotipo | `pdf-statement-parser`: "reports pages without rows, with relevant images or unreadable"; HTTP: "stages the rows for review and names the pages to check"                                                                             |
| RNF-030            | Senha, só imagem, cortado, corrompido, sem tabela                | `pdf-statement-parser`: "gives each unusable file its own refusal"; HTTP: "records %s as a failed batch with no rows"                                                                                                                 |
| RNF-030            | Bomba de compressão, páginas e objetos demais, aninhamento       | `pdf-statement-parser`: grupo "against hostile files"                                                                                                                                                                                 |
| RNF-030            | Script, anexo, link e fluxo remoto                               | `pdf-statement-parser`: "ignores scripts, attachments, links and forms", com um servidor local que não pode receber requisição                                                                                                        |
| ADR-056            | Tempo esgotado, fila cheia, API livre durante a leitura          | `pdf-statement-parser`: "ends a reading that runs out of time and frees its slot"; "keeps the request thread free while a file is read"; HTTP: "answers 503 with a public code…"                                                      |
| RNF-019            | Nada do arquivo na saída do processo                             | `pdf-statement-parser`: "writes nothing about the file to the output"                                                                                                                                                                 |
| RF-077, RF-078     | Aviso, correção e confirmação na interface                       | Playwright: "a digital PDF warns about the pages to check and is corrected before it can be confirmed"                                                                                                                                |
| ADR-052, ADR-056   | Nenhuma linha some em silêncio                                   | `generic-pdf-layout`: grupo "no line disappears in silence"; `import-messages`: "groups the PDF pages to check by reason (ADR-052)"                                                                                                   |
| RNF-030, ADR-056   | Conteúdo danificado no meio, também cifrado                      | `pdf-statement-parser`: "reports a %s page damaged in the middle as unreadable"; "refuses a file whose only page is damaged"; "reads a file whose only damage is in %s"; "condemns the pages that use a damaged object of their text" |
| ADR-056            | Texto inclinado ou na vertical                                   | `pdf-statement-parser`: "warns about text drawn at an angle, which is not read"                                                                                                                                                       |
| RN-081             | Períodos impressos que divergem                                  | `pdf-values`: "asks every printed period, and refuses when they disagree"; `generic-pdf-layout`: "flags a date without a year unless the period settles it"                                                                           |
| ADR-056            | Uma leitura por titular; leituras por processo; versão do Node   | `manage-import-batch`: "gives each holder one PDF reading or waiting…"; `pdf-reader-configuration.spec.ts`; `node-version.spec.ts`                                                                                                    |

## Lacunas

- A RN-081 e o limiar de 10% de imagem aguardam confirmação do product owner.
- O limite por titular não foi testado com mais de uma instância da API, porque ele vale para cada processo.
- Nenhum teste usa um extrato emitido por banco. A leitura dos modelos reais é da US-079.
- A detecção de duplicidades não tem cenário próprio em PDF: ela não distingue o formato e está coberta na matriz da Sprint 12.
- Memória e tempo foram limitados e testados com arquivos sintéticos. A medição na infraestrutura escolhida fica para a US-096.
