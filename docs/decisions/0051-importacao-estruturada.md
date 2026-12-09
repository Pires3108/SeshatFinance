# ADR-051 — Importação estruturada

## Status

Aceita para a US-071 (SESHAT-87) e ampliada na US-073 (SESHAT-89). Vale para toda a Sprint 12 (US-071 a US-075).

## Contexto

O RF-074 pede importação de OFX, CSV, XLSX e JSON (PDF e OCR ficam para depois). O RF-077 exige prévia editável e o RF-078 exige a detecção de duplicidades com decisão do usuário. O RF-079 e a RN-044 exigem o vínculo de cada movimentação ao lote, com nome do arquivo, formato, data, autor, totais, erros e identificadores, **sem conservar o arquivo original**. Pela RN-038 e pela INV-030, nada importado afeta saldos ou cria registros efetivados antes da confirmação. A INV-032 exige que a movimentação importada mantenha o lote para sempre. O RNF-030 exige validar o tipo real, a extensão, o tamanho e o conteúdo do arquivo.

A arquitetura (doc 10, §10) prevê upload temporário em object storage, processamento no worker via fila (`pg-boss`) e eliminação do original. O RNF-010 pede lotes de até 10 mil linhas ou 20 MB processados em segundo plano, com progresso. O product owner decidiu, para esta sprint, não guardar o arquivo em lugar nenhum e processar de forma síncrona com limites menores.

## Decisão

**Fluxo.** Upload → validação de extensão, tamanho e tipo real → lote → leitura (parsing) → normalização em staging → duplicidades (US-075) → prévia editável (US-074) → confirmação transacional e idempotente (US-074) → resultado do lote. O lote passa pelos estados `received → validating → preview | failed`, depois `preview → confirmed`. O titular pode descartar (`discarded`) um lote ainda não confirmado. Nesta sprint, `received → validating → preview | failed` acontece numa única requisição e só o estado final é gravado.

**Arquivo só em memória.** A API lê o arquivo na memória da requisição e o descarta ao responder. Os bytes nunca vão para disco, banco ou storage. Ficam no PostgreSQL apenas os metadados do lote e as linhas normalizadas do staging (RF-079, RN-044). Por isso não há object storage nem URL assinada nesta funcionalidade. O SHA-256 dos bytes é calculado em memória e gravado em `import_batches.content_sha256` somente para idempotência.

**Limites.** Um arquivo por upload, até 5 MiB e até 10 000 linhas de dados. Arquivo maior retorna 413 (`IMPORT_FILE_TOO_LARGE`). Mais linhas retornam 422 (`IMPORT_TOO_MANY_ROWS`). Nos dois casos nenhum lote é gravado.

**Validação do arquivo (RNF-030).** O nome é reduzido ao nome-base, sem caminho nem caracteres de controle, com no máximo 120 caracteres. A extensão (`.ofx`, `.csv`, `.json`, `.xlsx`) define o formato. Um formato informado pelo cliente precisa coincidir com ela. O conteúdo é conferido: XLSX precisa da assinatura ZIP; CSV, OFX e JSON precisam ser texto, sem bytes nulos ou de controle e sem assinatura binária conhecida (PNG, PDF, ZIP, GIF, JPEG, executáveis). JSON começa por `{` ou `[`, e OFX tem `OFXHEADER` ou `<OFX>`. Arquivo recusado retorna 415 (`IMPORT_UNSUPPORTED_FILE`) sem gravar lote. Conteúdo com o tipo certo, mas ilegível (por exemplo, sem as colunas esperadas), gera um lote `failed` com o código do motivo e nenhuma linha.

**Transporte.** `POST /api/v1/imports` recebe `multipart/form-data` (`file`, `accountId`, `format` opcional) pelo `@fastify/multipart`, com limites explícitos: `fileSize` 5 MiB, `files` 1, `fields` 4, `parts` 5, `fieldSize` 2 KiB (1 KiB até a US-073, que passou a enviar o mapeamento como campo). A requisição exige `Idempotency-Key`. A rota BFF do web fica para a US-073, porque `apps/web/lib/forward-to-api.ts` limita o JSON a 16 KB e precisa de uma rota própria para multipart.

**Leitores.** Um novo pacote `packages/importers` (`@seshat/importers`) implementa as portas da aplicação: `ImportFileInspector` (validação do tipo real), `StatementParser` (um por formato, num registro), e `ContentDigest` (SHA-256). O pacote pode importar Domain e as portas de Application, mas não Database, apps, NestJS, Prisma, Next ou React (regra em `tools/architecture-rules.mjs`). Cada leitor recebe os bytes e devolve linhas brutas normalizadas (data ISO, valor decimal com ponto e sinal, descrição, identificador externo, contraparte) ou uma falha de leitura. A validação de cada linha é do Domain (`stageImportRow`), com a moeda da conta de destino.

- CSV: `csv-parse` (US-071 entrega um leitor mínimo com cabeçalho `data,descricao,valor` ou separado por `;`, vírgula decimal pt-BR e datas ISO ou `dd/mm/aaaa`; a US-072 o completa).
  - Cada arquivo usa uma única convenção decimal. Vale a vírgula pt-BR quando algum valor tem vírgula decimal (ou `.ddd,`). Vale o ponto decimal quando algum valor termina em `.d` ou `.dd`, ou quando o separador é `,` e nenhum valor usa vírgula decimal. Sem indício, ou com indícios conflitantes, só inteiros são lidos: um `1.234` isolado nunca é adivinhado e vira `invalid_amount`.
  - US-072: cabeçalhos aceitos sem diferença de maiúsculas, acentos ou espaços repetidos — data (`data`, `date`, `data lançamento`), descrição (`descrição`, `histórico`, `description`, `memo`), valor (`valor`, `amount`, `value`) ou as colunas `débito` e `crédito`, e opcionais `id`/`identificador`/`fitid`, `tipo`/`type` (`receita`/`despesa`, `credit`/`debit`, `C`/`D`) e `favorecido`/`contraparte`/`payee`. O separador (`,`, `;` ou tabulação) é o mais frequente no cabeçalho fora de aspas. Débito e crédito preenchidos na mesma linha geram `conflicting_amount`; crédito negativo gera `invalid_amount` (débito negativo é aceito). Um valor negativo marcado como receita na coluna de tipo gera `conflicting_kind`: o sinal nunca é invertido em silêncio. Sem as colunas obrigatórias e sem mapeamento, o lote falha com `unknown_columns`; com mapeamento (US-073), os apelidos não são usados. A partir da US-073, um CSV só com a coluna `débito` (sem `crédito`) também precisa de mapeamento.
- OFX (US-072): leitor próprio, sem biblioteca XML, para OFX 1.x (SGML, com tags folha sem fechamento) e 2.x (XML). Qualquer declaração `<!` que não seja comentário (`DOCTYPE`, `ENTITY`, `CDATA`) faz o lote falhar com `unsafe_content`; só as entidades predefinidas e as referências numéricas são decodificadas. Comentários são removidos em tempo linear e um comentário sem fechamento torna o arquivo ilegível (`unreadable_content`). Uma tag cujo nome nunca aparece fechada no arquivo é folha SGML: termina com seu texto ou, vazia, na tag seguinte, sem engolir as irmãs. Um `<` que não inicia tag válida é texto. Lê `STMTTRN` de `BANKMSGSRSV1` e `CREDITCARDMSGSRSV1`. `DTPOSTED` mantém a data civil escrita, sem converter fuso. O sinal de `TRNAMT` define o tipo. `FITID` vira o identificador externo. Com `NAME` e `MEMO`, `MEMO` é a descrição e `NAME` a contraparte. `CURDEF` diferente da moeda da conta marca cada linha com `currency_mismatch`, sem recusar o arquivo. `CURRENCY/CURSYM` na transação substitui o `CURDEF` daquela linha; `ORIGCURRENCY` não, porque o valor já foi convertido para o `CURDEF` (OFX 2.1.1, §5.2). `CHARSET:1252` ou `ENCODING` definem a decodificação.
- JSON (US-072): formato versionado `{ "format": "seshat-import", "version": 1, "currency", "transactions": [{ "date", "description", "amount", "kind", "externalId"?, "counterparty"? }] }`, validado manualmente (o pacote não depende de Zod, e a US-072 não adiciona dependências). O valor é texto decimal sem sinal e `kind` define o sinal; valor numérico vira o erro de linha `amount_must_be_string`. Raiz errada falha com `unrecognized_layout`, versão desconhecida com `unsupported_version`.
- XLSX (US-073): leitor próprio em `packages/importers/src/xlsx`, com `node:zlib` e o mesmo leitor XML linear, sem ExcelJS (desvio do doc 09, §10; ver abaixo).
  - ZIP: lê o diretório central a partir do registro final (procurado só nos últimos 64 KiB + 22 bytes). Aceita apenas os métodos _stored_ e _deflate_. Recusa ZIP64, entradas cifradas, nomes com caminho absoluto, `..`, `\`, letra de unidade ou duplicados, mais de 200 entradas, mais de 16 MiB descompactados somados (50 MiB até a revisão da US-073) e taxa de compressão acima de 100 em entradas com mais de 64 KiB. Cada entrada é descompactada com `inflateRawSync` e `maxOutputLength` igual ao tamanho declarado, limitado também pelo teto da parte: uma entrada que mente o tamanho ou passa do teto torna o lote `unsafe_content`. O CRC-32 de cada entrada lida (`zlib.crc32`, Node 22) e o nome no cabeçalho local precisam coincidir com o diretório central; se não coincidirem, o lote é `unreadable_content`.
  - Pacote: `[Content_Types].xml` precisa declarar a planilha principal (`spreadsheetml.sheet.main+xml`). `xl/vbaProject.bin` ou tipo `macroEnabled`/`vbaProject` é recusado (415, motivo `macro_enabled`); arquivo OLE (XLS antigo) e ZIP que não é planilha são recusados como assinatura errada. As verificações de ZIP rodam já na inspeção, que lê apenas o diretório e `[Content_Types].xml` (nenhuma aba é descompactada duas vezes): uma bomba de compressão retorna 415 com motivo `unsafe_archive`, sem gravar lote.
  - Leitura: `workbook.xml` (nomes das abas, `date1904`) e suas relações (só planilhas e `sharedStrings`; destinos externos são ignorados), `sharedStrings.xml`, strings em linha e células de cada aba. Até 100 colunas, 50 abas, 4 096 caracteres por célula (o texto excedente é descartado durante a leitura, sem acumular) e as primeiras 10 000 linhas de dados (mais que isso falha com `too_many_rows`). Uma tag `<!DOCTYPE`/`<!ENTITY` falha com `unsafe_content`.
  - Tetos de trabalho: `[Content_Types].xml`, `workbook.xml` e suas relações têm até 1 MiB cada e são lidos em fluxo, sem montar listas de eventos; `sharedStrings.xml` tem até 8 MiB; cada aba cabe no total de 16 MiB. A abertura e a leitura de uma pasta de trabalho têm 2 segundos de relógio, conferidos a cada 1 024 tags; esgotado o prazo, o lote é `unsafe_content`. Linhas e células nunca se aninham, as células de uma linha vão da esquerda para a direita e a grade do Excel (16 384 colunas, 1 048 576 linhas) é respeitada; qualquer violação torna o lote `unreadable_content` na hora, sem varrer o resto.
  - Células: índice de string compartilhada fora da tabela torna o lote `unreadable_content`. Booleano vira o texto `TRUE`/`FALSE`, nunca 1 ou 0, então não serve como valor nem como data serial (gera `invalid_amount` ou `invalid_date`). Erro (`#N/A`) é texto.
  - Fórmulas nunca são avaliadas: célula com `<f>` numa coluna mapeada gera o erro de linha `formula_cell` (ação `replace_formula_with_value`) naquele campo, mesmo com valor em cache.
  - Datas seriais usam aritmética inteira de dias, sem `Date` local: sistema 1900 com o dia 60 inexistente (29/02/1900 do Excel é inválido) ou `date1904`. A fração do dia é ignorada.
  - Números são lidos como texto decimal, com expoente resolvido por aritmética de strings e arredondamento a 15 algarismos significativos (o que o Excel mostra), sem artefatos de ponto flutuante: `82.349999999999994` vira `82.35`.

**Mapeamento de colunas (US-073, RF-076).** CSV e XLSX usam o mesmo modelo de tabela e o mesmo mapeamento canônico, versionado:

```json
{
  "version": 1,
  "sheet": "Extrato",
  "headerRow": 1,
  "columns": {
    "date": 0,
    "description": 1,
    "amount": 2,
    "kind": 3,
    "externalId": 4,
    "counterparty": 5
  },
  "decimalConvention": "auto",
  "dateFormat": "auto"
}
```

- Colunas por índice a partir de 0; `headerRow` a partir de 1 (as linhas de dados vêm depois dela; linhas vazias são ignoradas). `date` e `description` são obrigatórias; mapeia-se `amount` **ou** `debit` e `credit` juntos; cada coluna uma vez só. `decimalConvention`: `auto`, `pt-BR` ou `dot`. `dateFormat`: `auto`, `dd/mm/yyyy`, `yyyy-mm-dd` ou `mm/dd/yyyy`. `sheet` só vale para XLSX (sem ela, a primeira aba); num mapeamento ou modelo CSV, retorna 400.
- O mapeamento nunca carrega valores do extrato. A largura da tabela é a da linha mais larga entre o cabeçalho e os dados: uma coluna com dados e cabeçalho vazio na borda direita pode ser mapeada, e a inspeção a devolve com rótulo `''` (a interface mostra "Coluna N"). Coluna mapeada além dessa largura, ou aba inexistente, faz o lote falhar com `unknown_columns`. As regras de normalização são as do CSV (sinal, débito/crédito, tipo, `conflicting_kind`).
- OFX e JSON ignoram o mapeamento.

**Fluxo do mapeamento.** Como o arquivo não é guardado, o mapeamento acontece antes do staging:

1. `POST /api/v1/imports/inspect` (multipart, mesmos limites e validações; campos `file` e `format` opcional) lê o arquivo em memória e devolve o formato, `mappingApplicable`, as abas (nome, rótulos da linha 1 por índice, até 5 linhas de amostra como texto), um mapeamento sugerido pelos apelidos de cabeçalho (ou `null`) e `failureCode` quando o conteúdo é ilegível. Não grava nada, não exige `Idempotency-Key` e não registra conteúdo em log.
2. O navegador reenvia o arquivo em `POST /api/v1/imports` com `mapping` (JSON em texto, até 2 KiB, validado por Zod e pelo Domain) **ou** `templateId` (UUID de um modelo do titular). Os dois juntos retornam 400. Modelo de outro titular retorna 404; modelo de outro formato retorna 422 (`IMPORT_TEMPLATE_FORMAT_MISMATCH`).
3. Mudar o mapeamento é reenviar o arquivo e descartar o lote anterior.

O lote guarda o mapeamento aplicado (`import_batches.mapping`, jsonb canônico) e o modelo de origem (`mapping_template_id`, sem FK: o modelo pode ser apagado e o lote mantém a cópia), devolvidos no detalhe do lote como `mapping` e `mappingTemplateId` (RF-079). Na idempotência, o conteúdo normalizado inclui o mapeamento canônico e o `templateId` quando o formato é tabular.

**Modelos de mapeamento (US-073).** `GET/POST /api/v1/import-mapping-templates` e `PUT/DELETE /api/v1/import-mapping-templates/:id`, sempre filtrados pelo titular (outro titular: 404). Nome sem espaços nas pontas, 1 a 80 caracteres, sem caracteres de controle, único por titular (409 `IMPORT_TEMPLATE_NAME_TAKEN`); formato `csv` ou `xlsx`; o mapeamento canônico vai em `column_map`. `PUT` exige a `version` atual (409 `IMPORT_TEMPLATE_VERSION_CONFLICT` quando desatualizada). A listagem é ordenada pelo nome e limitada a 200 modelos.

- Célula que começa com `=`, `+`, `-` ou `@` é sempre texto. Nada é avaliado. Um valor como `=1+1` é inválido.

**Modelo de dados.**

- `import_batches`: titular, conta de destino (FK composta com o titular, `RESTRICT`), nome minimizado, formato, estado, código de falha, moeda e escala da conta, totais (`total_rows`, `valid_rows`, `invalid_rows`), `content_sha256`, instantes e versão.
- `import_staged_rows`: lote (FK `CASCADE`), número da linha, campos normalizados (`occurred_on`, `kind`, `amount_minor_units` sem sinal, descrição, identificador externo, contraparte), `validation_errors` (jsonb com `{ code, field }` por erro; a ação sugerida é derivada do código, e linhas antigas com códigos simples continuam legíveis), campos editados anuláveis para a US-074 e campos de duplicidade anuláveis para a US-075 (`duplicate_status`, `duplicate_candidate_transaction_id`, `duplicate_evidence`, `duplicate_decision`).
- `import_mapping_templates`: modelos de mapeamento por titular, nome e formato (`column_map` jsonb com o mapeamento canônico), usados desde a US-073.
- `import_batches.mapping` (jsonb, objeto) e `import_batches.mapping_template_id` (uuid, só com `mapping`), da migração `20261209120000_add_import_batch_mapping` (US-073).
- `transactions.import_batch_id` (FK composta com o titular, `ON DELETE RESTRICT`) e `transactions.external_id`, ambos anuláveis. O vínculo é permanente (INV-032). O staging nunca grava `transactions` (INV-030).

**Idempotência.** O upload usa a ADR-035 com a operação `import-batch.create`. O conteúdo normalizado é a conta, o formato e o SHA-256 dos bytes. O titular já faz parte da chave. Repetir a mesma chave com o mesmo arquivo devolve o mesmo lote sem duplicar o staging; outro arquivo com a mesma chave retorna 409. O lote, as linhas e o registro de idempotência são gravados numa única transação.

**Prévia editável e confirmação (US-074, RF-077).**

- Revisão: `PUT /api/v1/imports/:batchId/rows/:rowId` substitui todos os valores editáveis da linha (`occurredOn`, `kind`, `amount` como texto decimal sem sinal, `description`, `counterpartyName`) e revalida no Domain (`editStagedRow`). Valor inválido é gravado como nulo e volta como erro `{ field, code, action }`; erros de campos não editáveis (`externalId`, `currency`) continuam. Os valores lidos do arquivo ficam nas colunas originais; os efetivos vão para as colunas `edited_*` com `edited_at`, e `validation_errors` passa a refletir a linha editada. `POST .../rows/:rowId/exclude` e `.../include` marcam `import_staged_rows.excluded`; repetir o estado atual não grava nada. Categoria, centro de custo e marcadores não fazem parte da prévia: classificam-se depois, nos lançamentos.
- Versão: toda alteração exige a `version` atual do lote no corpo e a incrementa por atualização condicional (`status = 'preview' AND version = ?`); versão desatualizada retorna 409 `IMPORT_BATCH_VERSION_CONFLICT`, e lote fora de `preview` retorna 422 `IMPORT_BATCH_NOT_STAGED`. Os totais do lote (`valid_rows`, `invalid_rows`) acompanham as edições. Nada disso toca `transactions` nem saldos (INV-030).
- Resumo: `GET /api/v1/imports/:batchId` devolve `summary` com `rows`, `valid` e `invalid` (entre as incluídas), `excluded` e `effects` por conta e moeda (`income`, `expense` e `net` em texto decimal), calculado no PostgreSQL sobre os valores efetivos.
- Confirmação: `POST /api/v1/imports/:batchId/confirm` com `Idempotency-Key` (ADR-035, operação `import-batch.confirm`) e corpo `{ version }`; o conteúdo normalizado é o id do lote e a versão revisada. É recusada com 422 quando alguma linha incluída é inválida (`IMPORT_BATCH_HAS_INVALID_ROWS`), quando não há linha incluída (`IMPORT_BATCH_NOTHING_TO_CONFIRM`) ou quando a conta deixou de estar ativa na moeda do lote (`IMPORT_ACCOUNT_UNAVAILABLE`). As linhas viram lançamentos pelo mesmo construtor do lançamento manual (`recordNewTransaction`), com a data civil no início do dia no fuso do perfil.
- Tudo ou nada: numa única transação, a chave é reivindicada, o lote passa de `preview` na versão esperada para `confirmed` com `confirmed_at` (a atualização condicional trava a linha do lote), os lançamentos são inseridos com `import_batch_id` e `external_id` (INV-032), os eventos de auditoria (`created` por lançamento e `updated` no recurso `import-batch`, novo valor do enum) são encadeados na ordem e a resposta é guardada. Qualquer falha desfaz tudo. Repetir a mesma chave devolve o resultado original; outra chave depois da confirmação recebe 422 `IMPORT_BATCH_NOT_STAGED`; duas confirmações simultâneas com chaves diferentes gravam uma vez só (a outra recebe 409 `IMPORT_BATCH_VERSION_CONFLICT`). Não há particionamento: o limite de 10 000 linhas cabe numa transação (lotes de 1 000 inserções, prazo de 120 s).
- Extensão para a US-075: a confirmação recebe uma lista de verificações por linha (`ImportRowConfirmationCheck`); a US-075 acrescenta a que recusa suspeita de duplicidade sem decisão (`undecided_duplicate`, 422 `IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES`), sem mudar o fluxo.
- Migração `20261210090000_import_preview_confirmation`: `import_batches.confirmed_at` (com verificação `status = 'confirmed'` ⇔ `confirmed_at` preenchido), `import_staged_rows.excluded` e o valor `import-batch` em `financial_audit_resource_type`.

**Autorização.** Toda leitura e escrita filtra pelo titular (`findByIdForOwner`). Lote de outro titular retorna 404, sem revelar linhas. A conta de destino precisa ser do titular e estar ativa. A verificação usa o caso de uso público do módulo de contas (`GetOwnedAccountUseCase`), sem acessar o repositório de contas.

**Retenção.** O worker, no ciclo horário, descarta lotes não confirmados com mais de 7 dias sem alteração: apaga as linhas do staging e marca o lote como `discarded`, mantendo os metadados (RF-079).

**Desvio conhecido (RNF-010, docs 09 e 10).** Nesta sprint a leitura é síncrona na API e o limite é 5 MiB e 10 000 linhas, em vez de 20 MB em segundo plano. O processamento assíncrono no worker com a fila `import.parse`, novas tentativas e dead-letter fica para a Sprint 13 (US-078 e US-081). O arquivo continuará sem ser gravado: a fila receberá apenas linhas já lidas ou o processamento será feito na própria requisição com progresso.

**Dependências.**

- `@fastify/multipart` (API): leitor multipart oficial do Fastify, com limites por arquivo, campo e parte que interrompem o fluxo antes de ler bytes demais. Ler multipart à mão exigiria reimplementar o parser de fronteiras.
- `csv-parse` (importers): leitor CSV maduro, sem dependências em tempo de execução, que trata aspas, separadores, BOM e quebras de linha conforme a RFC 4180 e permite parar após N registros.
- XLSX sem dependência nova (US-073): o ExcelJS previsto no doc 09 traria uma árvore de dependências grande, avaliação de objetos que não usamos e pouco controle sobre os limites de descompactação. O XLSX que a importação precisa (valores de células, strings compartilhadas, datas seriais) cabe num leitor pequeno sobre `node:zlib`, com os limites de ZIP explícitos acima e testes de bomba de compressão, entrada mentirosa, travessia de caminho, macros, OLE, ZIP truncado, CRC e nome local divergentes, partes de metadados e abas muito comprimidas (formato das bombas da revisão de código), valor fragmentado enorme, prazo de relógio e entrada hostil de 5 MiB, todas falhando com segurança em menos de 1 segundo.

## Consequências

- Nenhum arquivo do usuário fica retido. Se a resposta se perder, o cliente precisa reenviar o arquivo; a mesma chave devolve o lote já criado.
- O tamanho máximo fica abaixo do RNF-010 até a Sprint 13.
- Erros de leitura são códigos genéricos no envelope de erro, sem conteúdo do arquivo e sem detalhes de infraestrutura. Logs não registram nome, conteúdo nem valores do arquivo.
- Os testes cobrem a assinatura errada, o tamanho e o número de linhas acima do limite, a repetição idempotente, o isolamento entre titulares e o descarte. No PostgreSQL, verificam que o staging não altera `transactions` nem o saldo.
- Limites conhecidos da US-073:
  - A tela salva e aplica modelos de mapeamento, mas ainda não renomeia nem exclui. A API já oferece `PUT` e `DELETE /import-mapping-templates/:id`, e a tela de gestão de modelos fica para o backlog.
  - A inspeção mostra amostras só das linhas 1 a 6 e tira os rótulos da linha 1. Com cabeçalho abaixo da linha 6, o usuário mapeia pelos índices e letras das colunas.
  - A prévia de todas as abas de um XLSX divide o mesmo orçamento de 16 MiB descompactados. Uma pasta com várias abas grandes pode ser recusada como `unsafe_content`, mesmo que cada aba sozinha coubesse.
- Limites conhecidos da US-074:
  - A listagem de linhas não tem filtro no servidor. O filtro "só linhas a corrigir" age na página atual, e a tela sempre mostra quantas linhas inválidas restam no lote inteiro, para que nenhuma fique escondida pela paginação. Um filtro por estado na API, e os números das linhas bloqueadoras na recusa `IMPORT_BATCH_HAS_INVALID_ROWS`, ficam para o backlog.
  - A conta e o fuso do titular são conferidos antes da transação de confirmação, como no lançamento manual. Uma conta arquivada no mesmo instante ainda recebe o lote.
  - Duas repetições simultâneas com a mesma chave podem receber 409 ("chave em uso") em vez do resultado original (ADR-035). A tela mantém a chave e pode repetir.
