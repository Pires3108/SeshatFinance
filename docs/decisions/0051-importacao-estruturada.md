# ADR-051 — Importação estruturada

## Status

Aceita para a US-071 (SESHAT-87). Vale para toda a Sprint 12 (US-071 a US-075).

## Contexto

O RF-074 pede importação de OFX, CSV, XLSX e JSON (PDF e OCR ficam para depois). O RF-077 exige prévia editável e o RF-078 exige a detecção de duplicidades com decisão do usuário. O RF-079 e a RN-044 exigem o vínculo de cada movimentação ao lote, com nome do arquivo, formato, data, autor, totais, erros e identificadores, **sem conservar o arquivo original**. Pela RN-038 e pela INV-030, nada importado afeta saldos ou cria registros efetivados antes da confirmação. A INV-032 exige que a movimentação importada mantenha o lote para sempre. O RNF-030 exige validar o tipo real, a extensão, o tamanho e o conteúdo do arquivo.

A arquitetura (doc 10, §10) prevê upload temporário em object storage, processamento no worker via fila (`pg-boss`) e eliminação do original. O RNF-010 pede lotes de até 10 mil linhas ou 20 MB processados em segundo plano, com progresso. O product owner decidiu, para esta sprint, não guardar o arquivo em lugar nenhum e processar de forma síncrona com limites menores.

## Decisão

**Fluxo.** Upload → validação de extensão, tamanho e tipo real → lote → leitura (parsing) → normalização em staging → duplicidades (US-075) → prévia editável (US-074) → confirmação transacional e idempotente (US-074) → resultado do lote. O lote passa pelos estados `received → validating → preview | failed`, depois `preview → confirmed`. O titular pode descartar (`discarded`) um lote ainda não confirmado. Nesta sprint, `received → validating → preview | failed` acontece numa única requisição e só o estado final é gravado.

**Arquivo só em memória.** A API lê o arquivo na memória da requisição e o descarta ao responder. Os bytes nunca vão para disco, banco ou storage. Ficam no PostgreSQL apenas os metadados do lote e as linhas normalizadas do staging (RF-079, RN-044). Por isso não há object storage nem URL assinada nesta funcionalidade. O SHA-256 dos bytes é calculado em memória e gravado em `import_batches.content_sha256` somente para idempotência.

**Limites.** Um arquivo por upload, até 5 MiB e até 10 000 linhas de dados. Arquivo maior retorna 413 (`IMPORT_FILE_TOO_LARGE`). Mais linhas retornam 422 (`IMPORT_TOO_MANY_ROWS`). Nos dois casos nenhum lote é gravado.

**Validação do arquivo (RNF-030).** O nome é reduzido ao nome-base, sem caminho nem caracteres de controle, com no máximo 120 caracteres. A extensão (`.ofx`, `.csv`, `.json`, `.xlsx`) define o formato. Um formato informado pelo cliente precisa coincidir com ela. O conteúdo é conferido: XLSX precisa da assinatura ZIP; CSV, OFX e JSON precisam ser texto, sem bytes nulos ou de controle e sem assinatura binária conhecida (PNG, PDF, ZIP, GIF, JPEG, executáveis). JSON começa por `{` ou `[`, e OFX tem `OFXHEADER` ou `<OFX>`. Arquivo recusado retorna 415 (`IMPORT_UNSUPPORTED_FILE`) sem gravar lote. Conteúdo com o tipo certo, mas ilegível (por exemplo, sem as colunas esperadas), gera um lote `failed` com o código do motivo e nenhuma linha.

**Transporte.** `POST /api/v1/imports` recebe `multipart/form-data` (`file`, `accountId`, `format` opcional) pelo `@fastify/multipart`, com limites explícitos: `fileSize` 5 MiB, `files` 1, `fields` 4, `parts` 5, `fieldSize` 1 KiB. A requisição exige `Idempotency-Key`. A rota BFF do web fica para a US-073, porque `apps/web/lib/forward-to-api.ts` limita o JSON a 16 KB e precisa de uma rota própria para multipart.

**Leitores.** Um novo pacote `packages/importers` (`@seshat/importers`) implementa as portas da aplicação: `ImportFileInspector` (validação do tipo real), `StatementParser` (um por formato, num registro), e `ContentDigest` (SHA-256). O pacote pode importar Domain e as portas de Application, mas não Database, apps, NestJS, Prisma, Next ou React (regra em `tools/architecture-rules.mjs`). Cada leitor recebe os bytes e devolve linhas brutas normalizadas (data ISO, valor decimal com ponto e sinal, descrição, identificador externo, contraparte) ou uma falha de leitura. A validação de cada linha é do Domain (`stageImportRow`), com a moeda da conta de destino.

- CSV: `csv-parse` (US-071 entrega um leitor mínimo com cabeçalho `data,descricao,valor` ou separado por `;`, vírgula decimal pt-BR e datas ISO ou `dd/mm/aaaa`; a US-072 o completa).
  - Cada arquivo usa uma única convenção decimal. Vale a vírgula pt-BR quando algum valor tem vírgula decimal (ou `.ddd,`). Vale o ponto decimal quando algum valor termina em `.d` ou `.dd`, ou quando o separador é `,` e nenhum valor usa vírgula decimal. Sem indício, ou com indícios conflitantes, só inteiros são lidos: um `1.234` isolado nunca é adivinhado e vira `invalid_amount`.
  - US-072: cabeçalhos aceitos sem diferença de maiúsculas, acentos ou espaços repetidos — data (`data`, `date`, `data lançamento`), descrição (`descrição`, `histórico`, `description`, `memo`), valor (`valor`, `amount`, `value`) ou as colunas `débito` e `crédito`, e opcionais `id`/`identificador`/`fitid`, `tipo`/`type` (`receita`/`despesa`, `credit`/`debit`, `C`/`D`) e `favorecido`/`contraparte`/`payee`. O separador (`,`, `;` ou tabulação) é o mais frequente no cabeçalho fora de aspas. Débito e crédito preenchidos na mesma linha geram `conflicting_amount`; crédito negativo gera `invalid_amount` (débito negativo é aceito). Um valor negativo marcado como receita na coluna de tipo gera `conflicting_kind`: o sinal nunca é invertido em silêncio. Sem as colunas obrigatórias, o lote falha com `unknown_columns` (o mapeamento chega na US-073).
- OFX (US-072): leitor próprio, sem biblioteca XML, para OFX 1.x (SGML, com tags folha sem fechamento) e 2.x (XML). Qualquer declaração `<!` que não seja comentário (`DOCTYPE`, `ENTITY`, `CDATA`) faz o lote falhar com `unsafe_content`; só as entidades predefinidas e as referências numéricas são decodificadas. Comentários são removidos em tempo linear e um comentário sem fechamento torna o arquivo ilegível (`unreadable_content`). Uma tag cujo nome nunca aparece fechada no arquivo é folha SGML: termina com seu texto ou, vazia, na tag seguinte, sem engolir as irmãs. Um `<` que não inicia tag válida é texto. Lê `STMTTRN` de `BANKMSGSRSV1` e `CREDITCARDMSGSRSV1`. `DTPOSTED` mantém a data civil escrita, sem converter fuso. O sinal de `TRNAMT` define o tipo. `FITID` vira o identificador externo. Com `NAME` e `MEMO`, `MEMO` é a descrição e `NAME` a contraparte. `CURDEF` diferente da moeda da conta marca cada linha com `currency_mismatch`, sem recusar o arquivo. `CURRENCY/CURSYM` na transação substitui o `CURDEF` daquela linha; `ORIGCURRENCY` não, porque o valor já foi convertido para o `CURDEF` (OFX 2.1.1, §5.2). `CHARSET:1252` ou `ENCODING` definem a decodificação.
- JSON (US-072): formato versionado `{ "format": "seshat-import", "version": 1, "currency", "transactions": [{ "date", "description", "amount", "kind", "externalId"?, "counterparty"? }] }`, validado manualmente (o pacote não depende de Zod, e a US-072 não adiciona dependências). O valor é texto decimal sem sinal e `kind` define o sinal; valor numérico vira o erro de linha `amount_must_be_string`. Raiz errada falha com `unrecognized_layout`, versão desconhecida com `unsupported_version`.
- XLSX: ExcelJS (US-073).
- Célula que começa com `=`, `+`, `-` ou `@` é sempre texto. Nada é avaliado. Um valor como `=1+1` é inválido.

**Modelo de dados.**

- `import_batches`: titular, conta de destino (FK composta com o titular, `RESTRICT`), nome minimizado, formato, estado, código de falha, moeda e escala da conta, totais (`total_rows`, `valid_rows`, `invalid_rows`), `content_sha256`, instantes e versão.
- `import_staged_rows`: lote (FK `CASCADE`), número da linha, campos normalizados (`occurred_on`, `kind`, `amount_minor_units` sem sinal, descrição, identificador externo, contraparte), `validation_errors` (jsonb com `{ code, field }` por erro; a ação sugerida é derivada do código, e linhas antigas com códigos simples continuam legíveis), campos editados anuláveis para a US-074 e campos de duplicidade anuláveis para a US-075 (`duplicate_status`, `duplicate_candidate_transaction_id`, `duplicate_evidence`, `duplicate_decision`).
- `import_mapping_templates`: modelos de mapeamento por titular, nome e formato (`column_map` jsonb) para a US-073.
- `transactions.import_batch_id` (FK composta com o titular, `ON DELETE RESTRICT`) e `transactions.external_id`, ambos anuláveis. O vínculo é permanente (INV-032). O staging nunca grava `transactions` (INV-030).

**Idempotência.** O upload usa a ADR-035 com a operação `import-batch.create`. O conteúdo normalizado é a conta, o formato e o SHA-256 dos bytes. O titular já faz parte da chave. Repetir a mesma chave com o mesmo arquivo devolve o mesmo lote sem duplicar o staging; outro arquivo com a mesma chave retorna 409. O lote, as linhas e o registro de idempotência são gravados numa única transação.

**Autorização.** Toda leitura e escrita filtra pelo titular (`findByIdForOwner`). Lote de outro titular retorna 404, sem revelar linhas. A conta de destino precisa ser do titular e estar ativa. A verificação usa o caso de uso público do módulo de contas (`GetOwnedAccountUseCase`), sem acessar o repositório de contas.

**Retenção.** O worker, no ciclo horário, descarta lotes não confirmados com mais de 7 dias sem alteração: apaga as linhas do staging e marca o lote como `discarded`, mantendo os metadados (RF-079).

**Desvio conhecido (RNF-010, docs 09 e 10).** Nesta sprint a leitura é síncrona na API e o limite é 5 MiB e 10 000 linhas, em vez de 20 MB em segundo plano. O processamento assíncrono no worker com a fila `import.parse`, novas tentativas e dead-letter fica para a Sprint 13 (US-078 e US-081). O arquivo continuará sem ser gravado: a fila receberá apenas linhas já lidas ou o processamento será feito na própria requisição com progresso.

**Dependências.**

- `@fastify/multipart` (API): leitor multipart oficial do Fastify, com limites por arquivo, campo e parte que interrompem o fluxo antes de ler bytes demais. Ler multipart à mão exigiria reimplementar o parser de fronteiras.
- `csv-parse` (importers): leitor CSV maduro, sem dependências em tempo de execução, que trata aspas, separadores, BOM e quebras de linha conforme a RFC 4180 e permite parar após N registros.

## Consequências

- Nenhum arquivo do usuário fica retido. Se a resposta se perder, o cliente precisa reenviar o arquivo; a mesma chave devolve o lote já criado.
- O tamanho máximo fica abaixo do RNF-010 até a Sprint 13.
- Erros de leitura são códigos genéricos no envelope de erro, sem conteúdo do arquivo e sem detalhes de infraestrutura. Logs não registram nome, conteúdo nem valores do arquivo.
- Os testes cobrem a assinatura errada, o tamanho e o número de linhas acima do limite, a repetição idempotente, o isolamento entre titulares e o descarte. No PostgreSQL, verificam que o staging não altera `transactions` nem o saldo.
