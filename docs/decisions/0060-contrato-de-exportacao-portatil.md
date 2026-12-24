# ADR-060 — Contrato de exportação portátil

## Status

Aceita para a US-082 (SESHAT-98). O product owner autorizou em 06/10/2026 que a matriz de conjuntos, campos e ordem fosse definida a partir dos requisitos. Isso decide a parte da RII-021 sobre conjuntos, campos, ordem e formatos.

**Regras aprovadas.** O product owner aprovou em 24/12/2026 as regras abaixo (RN-076 a RN-079) e a entrada das preferências de aviso no contrato v1. Mudar uma delas depois da publicação exige nova `schema_version`.

1. Arquivados entram por padrão e sempre que outro registro depende deles.
2. A lixeira só entra a pedido, e o que fica de fora por causa dela é contado.
3. Acima do limite, a exportação é recusada, e não truncada.
4. O documento da entidade sai mascarado.
5. Textos que uma planilha leria como fórmula são neutralizados no CSV.
6. E-mail e telefone da entidade saem completos. É uma **exceção explícita à RN-056**: sem eles, o cadastro exportado não serve para portabilidade.
7. A data que o filtro de período usa em cada conjunto, conforme a tabela em Filtros.

## Contexto

O RF-081 pede exportação em CSV, XLSX, JSON e PDF. O RF-082 pede seleção por período, contas, categorias, entidades e tipos de dado. O RF-083 pede datas no padrão brasileiro e CSV em UTF-8 com vírgula e cabeçalho. A RN-045 e a INV-035 limitam o arquivo ao que o solicitante pode ver no momento da geração. Faltava definir quais conjuntos e campos existem, a ordem, os nulos, o fuso, os estados e os limites.

A US-085 vai gerar o arquivo em segundo plano, com meta de 100 mil registros. Por isso o contrato precisa funcionar sem carregar todo o conteúdo na memória.

## Decisão

**Escopo.** Esta decisão cobre o contrato, os serializadores JSON e CSV e a leitura autorizada. Não há endpoint, job, armazenamento nem download: eles pertencem à US-085. O XLSX (US-083) e o PDF (US-084) usam o mesmo documento.

**Fonte única.** `EXPORT_CONTRACT`, em `packages/application/src/exports/export-contract.ts`, define os conjuntos, os campos, a ordem, as relações e os filtros. Um teste compara a matriz abaixo com o código. Outro teste percorre o `schema.prisma` e falha em três casos: um modelo sem tratamento, uma coluna sem destino em um modelo exportado, e um estado de ciclo de vida sem correspondência. As colunas novas de um modelo excluído não são vigiadas, porque ele fica fora por inteiro. Mudar um conjunto, um campo, a ordem ou o significado exige nova `schema_version`.

**JSON canônico.** O documento tem `manifest` e `data`. O manifesto traz `schema`, `schema_version`, `generated_at`, `time_zone`, os filtros e, por conjunto, os campos e as contagens.

- Dinheiro é `{ "amount": "10.25", "currency": "BRL" }`: texto decimal exato, com todas as casas da moeda, e código ISO 4217. Nunca é número.
- Data civil é `YYYY-MM-DD`; mês é `YYYY-MM`; instante é UTC em ISO 8601 com milissegundos. A gravação guarda microssegundos, mas a aplicação só produz milissegundos.
- Todo campo aparece em todo registro. A ausência de valor é `null` explícito.
- O fuso é um nome IANA. Vale o fuso do próprio registro quando ele existe (ADR-034) e, nos demais, o `time_zone` da exportação.

**CSV.** É a forma tabular derivada: um arquivo por conjunto e um `manifest.json` ao lado. Usa UTF-8 sem BOM, vírgula, CRLF e aspas conforme a RFC 4180. O cabeçalho existe mesmo sem linhas.

- Dinheiro ocupa duas colunas: `campo` e `campo_currency`.
- Data e instante ocupam duas colunas: a forma ISO e `campo_br`, em `DD/MM/AAAA` ou `DD/MM/AAAA HH:MM:SS` (RF-083, CA-017).
- Nulo é célula vazia; texto vazio é `""`. Listas e documentos são JSON dentro da célula.

**Fórmulas em planilhas.** Só os campos de texto livre (`text`) são protegidos, e só no CSV. Um texto recebe um apóstrofo na frente quando começa por `=`, `+`, `-` ou `@` (também nas formas de largura total), mesmo depois de espaços, ou quando começa por tabulação, quebra de linha ou apóstrofo. Para recuperar o original, remova um apóstrofo inicial; o `manifest.json` que acompanha os CSVs traz esse aviso em `csv`. O JSON nunca é alterado. Limite conhecido: abrir o CSV em um programa configurado para outro separador (por exemplo, `;`) divide as células em outros pontos, e a proteção deixa de valer. Nesse caso, importe informando a vírgula ou use o XLSX.

**Filtros.** Todos se combinam com E; vários ids do mesmo filtro, com OU, até 100 ids.

- O período é semiaberto, `[from, to_exclusive)`, em datas civis, como no diário (ADR-049). Cada conjunto tem sua data, na tabela abaixo. O pai que ficar fora do período entra como referência: um pagamento de novembro traz o empréstimo contratado em janeiro.
- Categoria inclui as subcategorias. Entidade é o `counterparty_id`; texto livre não é filtrável.
- Um conjunto de **movimento** só traz registros que têm o atributo filtrado. Um empréstimo não tem conta, então um filtro de conta o deixa vazio, e o manifesto informa isso em `skipped_by_filters`.
- Um conjunto de **cadastro** ignora o filtro que não possui, e o manifesto informa isso em `filters_not_applied`.
- Um id inexistente e um id de outro titular recebem a mesma recusa, e nada é gerado.

| Conjunto                          | Data usada no período                                                         |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `balance_adjustments`             | `transaction_id.civil_date`                                                   |
| `card_installment_plan_changes`   | `recorded_at`                                                                 |
| `card_installment_plans`          | `purchase_id.occurred_at`                                                     |
| `card_installments`               | `cycle_closes_on`                                                             |
| `card_invoices`                   | `closes_on`                                                                   |
| `card_purchases`                  | `occurred_at`                                                                 |
| `forecast_events`                 | `due_on`                                                                      |
| `forecast_occurrence_resolutions` | `scheduled_on`, senão `projected.scheduled_on`                                |
| `goal_contributions`              | `source_transaction_id.civil_date`                                            |
| `investment_events`               | `occurred_on`                                                                 |
| `invoice_settlements`             | `transaction_id.civil_date`                                                   |
| `loan_events`                     | `occurred_on`, senão `recorded_at`                                            |
| `loan_installments`               | `due_on`                                                                      |
| `loans`                           | `contracted_on`                                                               |
| `refund_links`                    | `expense_transaction_id.civil_date` ou `entry_transaction_id.civil_date`      |
| `transactions`                    | `civil_date`                                                                  |
| `transfers`                       | `source_transaction_id.civil_date` ou `destination_transaction_id.civil_date` |

O manifesto repete essa informação em `period_date`: com `match` igual a `any`, basta uma das datas; com `first`, vale a primeira que não é nula. Um instante sem fuso próprio usa o fuso da exportação. Um registro sem nenhuma dessas datas não corresponde a período algum.

**Estados.** `states` aceita `active`, `archived` e `trashed`. O padrão é `active` e `archived` (INV-010). A lixeira só entra quando pedida (RN-005). Registros eliminados nunca entram. Pausada e encerrada contam como `active`; entidade desativada ou mesclada conta como `archived`. Uma movimentação de conta na lixeira é tratada como lixeira (ADR-048). Transferências, ajustes, reembolsos, quitações e contribuições seguem o estado da movimentação que indicam. Os demais conjuntos sem estado próprio não são filtrados por estado.

**Relações fechadas.** Toda relação declarada aponta para um registro do mesmo arquivo. O que falta é incluído, mesmo fora do filtro ou de um conjunto não pedido, e mesmo arquivado. A última coluna, `inclusion`, separa `selected` de `reference`: somas do que foi filtrado devem usar só `selected`.

- Uma relação fica indisponível quando aponta para a lixeira não pedida ou para um registro eliminado. O manifesto usa o motivo neutro `relation_unavailable`, sem dizer qual dos dois.
- Quando a relação indisponível é obrigatória, o registro que os filtros escolheriam sai do arquivo e é contado em `omitted`, no primeiro campo sem destino.
- Quando ela é opcional, o campo vira `null` e é contado em `cleared`.
- Os ids dentro de campos `document` (termos projetados e hipóteses de cenário) são cópias históricas (ADR-045, ADR-046), e não relações.
- Compras e parcelas indicam a fatura pela chave natural: `card_id` com `cycle_closes_on`, igual ao `closes_on` da fatura. Um ciclo ainda sem fatura gravada não tem registro correspondente.

**Snapshot e memória.** Uma exportação inteira lê uma única transação `REPEATABLE READ, READ ONLY`. A primeira passada lê páginas de até 1.000 registros e guarda só chave, ordem e relações. A segunda relê cada página por chave e a entrega aos poucos. Cenários usam páginas de 5, porque cada um copia até 5.000 ocorrências. O limite é de 200 mil registros por exportação, contando os incluídos por referência e também os lidos que acabam fora do arquivo (`omitted`): cobre as 100 mil movimentações do RNF-012 e os demais conjuntos. Acima dele a exportação é recusada inteira, nunca truncada. A transação expira em 10 minutos.

**Autorização.** Os leitores são funções de cada módulo, sempre restritas ao titular, e devolvem apenas os campos do contrato. A aplicação confere o titular e a forma de cada registro antes de escrevê-lo e nunca põe valores em mensagens de erro.

## Matriz v1

Cada campo aparece como `nome:tipo`, na ordem do arquivo. O `?` indica que aceita nulo. Todo conjunto termina com `inclusion`. Os empates de ordem são resolvidos pela chave do registro.

- **`user_profile`** (cadastro; ordem created_at; filtros nenhum): `display_name:text?`, `locale:code`, `time_zone:zone`, `presentation_currency:code`, `refund_presentation:code`, `created_at:instant`, `updated_at:instant`.
- **`time_zone_changes`** (cadastro; ordem changed_at; filtros nenhum): `id:uuid`, `previous_time_zone:zone`, `new_time_zone:zone`, `scope:code`, `affected_transactions:integer`, `changed_at:instant`.
- **`holiday_settings`** (cadastro; ordem updated_at; filtros nenhum): `state_code:code?`, `municipality_code:code?`, `updated_at:instant`.
- **`declared_holidays`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `month:integer`, `day:integer`, `year:integer?`, `created_at:instant`.
- **`notification_preferences`** (cadastro; ordem updated_at; filtros nenhum): `negative_balance:boolean`, `card_invoice:boolean`, `obligation:boolean`, `goal:boolean`, `updated_at:instant`.
- **`manual_exchange_quotes`** (cadastro; ordem quote_id, quote_version; filtros nenhum): `quote_id:uuid`, `quote_version:integer`, `source_currency:code`, `target_currency:code`, `rate:decimal`, `source:text`, `effective_at:instant`, `recorded_at:instant`.
- **`counterparties`** (cadastro; ordem created_at; filtros entidade): `id:uuid`, `name:text`, `type:code`, `email:text?`, `phone:text?`, `document_masked:text?`, `notes:text?`, `status:code`, `merged_into_id:uuid?`, `created_at:instant`, `updated_at:instant`.
- **`categories`** (cadastro; ordem created_at; filtros categoria): `id:uuid`, `name:text`, `parent_category_id:uuid?`, `archived_at:instant?`, `created_at:instant`, `updated_at:instant`.
- **`tags`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `archived_at:instant?`, `created_at:instant`, `updated_at:instant`.
- **`cost_centers`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `archived_at:instant?`, `created_at:instant`, `updated_at:instant`.
- **`accounts`** (cadastro; ordem created_at; filtros conta): `id:uuid`, `name:text`, `description:text?`, `institution:text?`, `agency:text?`, `type:code`, `initial_balance:money`, `color:text?`, `icon:text?`, `lifecycle:code`, `archived_at:instant?`, `trashed_at:instant?`, `created_at:instant`, `updated_at:instant`.
- **`account_reserves`** (cadastro; ordem created_at; filtros conta): `account_id:uuid`, `amount:money`, `created_at:instant`, `updated_at:instant`.
- **`credit_cards`** (cadastro; ordem created_at; filtros conta): `id:uuid`, `payment_account_id:uuid`, `name:text`, `brand:text`, `limit:money`, `closing_day:integer`, `due_day:integer`, `closing_boundary:code`, `attention_days:integer`, `created_at:instant`.
- **`import_mapping_templates`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `format:code`, `mapping:document`, `created_at:instant`, `updated_at:instant`.
- **`import_batches`** (cadastro; ordem created_at; filtros conta): `id:uuid`, `account_id:uuid`, `file_name:text`, `format:code`, `status:code`, `failure_code:code?`, `currency:code`, `total_rows:integer`, `valid_rows:integer`, `invalid_rows:integer`, `mapping:document?`, `created_at:instant`, `updated_at:instant`, `confirmed_at:instant?`, `discarded_at:instant?`, `reversed_at:instant?`.
- **`transactions`** (movimento; ordem occurred_at; filtros período, conta, categoria, entidade): `id:uuid`, `account_id:uuid`, `kind:code`, `nature:code`, `amount:money`, `description:text?`, `observations:text?`, `counterparty_id:uuid?`, `counterparty_name:text?`, `category_id:uuid?`, `subcategory_id:uuid?`, `cost_center_id:uuid?`, `tag_ids:uuid_list`, `occurred_at:instant`, `civil_date:date`, `time_zone:zone`, `subscription:boolean`, `import_batch_id:uuid?`, `external_id:text?`, `lifecycle:code`, `archived_at:instant?`, `trashed_at:instant?`, `created_at:instant`, `updated_at:instant`.
- **`transfers`** (movimento; ordem created_at; filtros período, conta, categoria, entidade): `id:uuid`, `source_transaction_id:uuid`, `destination_transaction_id:uuid`, `created_at:instant`.
- **`balance_adjustments`** (movimento; ordem created_at; filtros período, conta, categoria, entidade): `id:uuid`, `account_id:uuid`, `transaction_id:uuid`, `previous_balance:money`, `reported_balance:money`, `difference:money`, `justification:text`, `created_at:instant`.
- **`refund_links`** (movimento; ordem created_at; filtros período, conta, categoria, entidade): `id:uuid`, `expense_transaction_id:uuid`, `entry_transaction_id:uuid`, `kind:code`, `compensates_refund_id:uuid?`, `reason:text?`, `created_at:instant`.
- **`card_purchases`** (movimento; ordem occurred_at; filtros período, conta, categoria): `id:uuid`, `card_id:uuid`, `category_id:uuid?`, `amount:money`, `description:text`, `external_id:text?`, `occurred_at:instant`, `cycle_closes_on:date`, `posted_after_close:boolean`, `created_at:instant`.
- **`card_installment_plans`** (movimento; ordem created_at; filtros período, conta, categoria): `id:uuid`, `card_id:uuid`, `purchase_id:uuid`, `renegotiated_from_id:uuid?`, `calculation_version:integer`, `installment_count:integer`, `rate_method:code?`, `rate_percent_per_period:decimal?`, `rate_periodicity:code?`, `principal:money`, `interest:money`, `total:money`, `status:code`, `created_at:instant`.
- **`card_installments`** (movimento; ordem plan_id, number; filtros período, conta, categoria): `id:uuid`, `plan_id:uuid`, `card_id:uuid`, `number:integer`, `amount:money`, `principal:money`, `interest:money`, `cycle_closes_on:date`.
- **`card_installment_plan_changes`** (movimento; ordem plan_id, sequence; filtros período, conta, categoria): `id:uuid`, `plan_id:uuid`, `sequence:integer`, `kind:code`, `effective_cycle_closes_on:date?`, `amount:money?`, `discount:money?`, `new_plan_id:uuid?`, `reversed_change_id:uuid?`, `reason:text?`, `recorded_at:instant`.
- **`card_invoices`** (movimento; ordem closes_on; filtros período, conta): `id:uuid`, `card_id:uuid`, `closes_on:date`, `first_purchase_date:date`, `last_purchase_date:date`, `scheduled_due_on:date`, `due_on:date`, `closing_boundary:code`, `configuration_pending:boolean`, `holiday_dataset_version:text`, `time_zone:zone`, `currency:code`, `status:code`, `closed_at:instant?`, `closed_total:money?`, `created_at:instant`.
- **`invoice_settlements`** (movimento; ordem paid_at; filtros período, conta, categoria, entidade): `id:uuid`, `card_id:uuid`, `invoice_id:uuid`, `invoice_closes_on:date`, `account_id:uuid`, `transaction_id:uuid`, `amount:money`, `paid_at:instant`, `created_at:instant`.
- **`loans`** (movimento; ordem contracted_on, created_at; filtros período, entidade): `id:uuid`, `direction:code`, `counterparty_id:uuid?`, `description:text`, `principal:money`, `contracted_on:date`, `first_due_on:date`, `installment_count:integer`, `rate_method:code?`, `rate_percent_per_period:decimal?`, `rate_periodicity:code?`, `profile:code`, `declared_amounts:document?`, `late_fee_percent:decimal?`, `business_day_rule:code`, `allocation_order:code_list`, `calculation_version:integer`, `renegotiated_from_id:uuid?`, `created_at:instant`.
- **`loan_installments`** (movimento; ordem loan_id, number; filtros período, entidade): `loan_id:uuid`, `number:integer`, `scheduled_due_on:date`, `due_on:date`, `amount:money`, `principal:money`, `interest:money`.
- **`loan_events`** (movimento; ordem loan_id, sequence; filtros período, entidade): `id:uuid`, `loan_id:uuid`, `sequence:integer`, `kind:code`, `occurred_on:date?`, `amount:money?`, `discount:money?`, `declared_fee:money?`, `allocation_order:code_list?`, `excess:code?`, `reversed_event_id:uuid?`, `reason:text?`, `new_loan_id:uuid?`, `recorded_at:instant`.
- **`goals`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `target:money`, `initial:money`, `deadline:date?`, `mode:code`, `lifecycle:code`, `created_at:instant`, `updated_at:instant`.
- **`goal_account_links`** (cadastro; ordem goal_id, position; filtros conta): `goal_id:uuid`, `account_id:uuid`, `position:integer`, `share_kind:code`, `share:money?`.
- **`goal_contributions`** (movimento; ordem created_at, source_transaction_id, position; filtros período, conta, categoria, entidade): `source_transaction_id:uuid`, `goal_id:uuid`, `position:integer`, `amount:money`, `created_at:instant`, `updated_at:instant`.
- **`budgets`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `dimension_kind:code`, `category_id:uuid?`, `cost_center_id:uuid?`, `account_id:uuid?`, `currency:code`, `lifecycle:code`, `created_at:instant`, `updated_at:instant`.
- **`budget_limits`** (cadastro; ordem budget_id, effective_from; filtros nenhum): `budget_id:uuid`, `effective_from:month`, `limit:money`.
- **`investments`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `type:code`, `institution:text`, `name:text`, `code:text?`, `currency:code`, `start_date:date`, `maturity_date:date?`, `rate_indexer:code?`, `rate_percent:decimal?`, `liquidity_kind:code`, `liquidity_days:integer?`, `lifecycle:code`, `created_at:instant`, `updated_at:instant`.
- **`investment_events`** (movimento; ordem occurred_at; filtros período, conta): `id:uuid`, `investment_id:uuid`, `kind:code`, `amount:money`, `quantity:decimal?`, `unit_price:money?`, `occurred_at:instant`, `occurred_on:date`, `time_zone:zone`, `account_id:uuid?`, `transaction_id:uuid?`, `note:text?`, `lifecycle:code`, `created_at:instant`, `updated_at:instant`.
- **`investment_current_values`** (cadastro; ordem created_at; filtros nenhum): `investment_id:uuid`, `amount:money`, `reference_date:date`, `created_at:instant`, `updated_at:instant`.
- **`recurrence_rules`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `start_on:date`, `time_zone:zone`, `lifecycle:code`, `ended_on:date?`, `created_at:instant`, `updated_at:instant`.
- **`recurrence_rule_versions`** (cadastro; ordem rule_id, rule_version; filtros nenhum): `rule_id:uuid`, `rule_version:integer`, `effective_from:date`, `status:code`, `kind:code`, `amount:money`, `description:text`, `account_id:uuid?`, `category_id:uuid?`, `subcategory_id:uuid?`, `cost_center_id:uuid?`, `counterparty_id:uuid?`, `counterparty_name:text?`, `mandatory:boolean`, `subscription:boolean`, `frequency:code`, `interval_count:integer`, `custom_unit:code?`, `end_on:date?`, `occurrence_count:integer?`, `missing_day_policy:code`, `created_at:instant`.
- **`forecast_events`** (movimento; ordem due_on, created_at; filtros período, conta, categoria, entidade): `id:uuid`, `kind:code`, `amount:money`, `description:text`, `account_id:uuid?`, `category_id:uuid?`, `subcategory_id:uuid?`, `cost_center_id:uuid?`, `counterparty_id:uuid?`, `counterparty_name:text?`, `mandatory:boolean`, `due_on:date?`, `due_at:instant?`, `time_zone:zone`, `lifecycle:code`, `archived_at:instant?`, `trashed_at:instant?`, `created_at:instant`, `updated_at:instant`.
- **`forecast_occurrence_resolutions`** (movimento; ordem created_at; filtros período, conta, categoria, entidade): `id:uuid`, `source:code`, `rule_id:uuid?`, `rule_version:integer?`, `scheduled_on:date?`, `forecast_event_id:uuid?`, `state:code`, `rescheduled_on:date?`, `replaced_by_id:uuid?`, `transaction_id:uuid?`, `projected:document`, `undone_at:instant?`, `created_at:instant`.
- **`forecast_scenarios`** (cadastro; ordem created_at; filtros nenhum): `id:uuid`, `name:text`, `scenario_version:integer`, `from:date`, `to:date`, `hypotheses:document`, `base_totals:document`, `created_at:instant`.
- **`forecast_scenario_revisions`** (cadastro; ordem scenario_id, scenario_version; filtros nenhum): `scenario_id:uuid`, `scenario_version:integer`, `hypotheses:document`, `created_at:instant`.

### Fora da exportação

| Dado                                                                             | Motivo                                                                      |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `background_jobs`                                                                | Fila técnica do worker (ADR-053)                                            |
| `notifications`, `notification_marks`                                            | Avisos de 90 dias derivados dos registros, e seu controle técnico (ADR-067) |
| `notification_preference_changes`                                                | Auditoria das preferências de aviso (ADR-067)                               |
| `notification_launch_owners`                                                     | Controle técnico da estreia dos gatilhos (ADR-068)                          |
| `security_events`                                                                | Auditoria de acesso (ADR-065)                                               |
| `registration_intents`, `user_sessions` e estado de confirmação do cadastro      | Autenticação e segredos                                                     |
| `family_groups`, `family_group_memberships`                                      | Dados de outras pessoas; a RII-022 está aberta                              |
| `financial_audit_events`, `financial_audit_chain_heads`, `transaction_revisions` | Auditoria e trilha de edições                                               |
| `transaction_idempotency`, `idempotency_records`, chaves e impressões digitais   | Controle técnico                                                            |
| `category_catalog_installations`                                                 | Marcador técnico                                                            |
| `import_staged_rows`                                                             | Prévia fora do razão (INV-030); o que foi confirmado é uma movimentação     |
| `owner_id`, autor, versão de concorrência, retenção legal, impressão da projeção | Identidade do titular ou controle interno                                   |
| Documento completo da entidade                                                   | Sai mascarado, com no máximo os dois últimos caracteres (RN-056)            |
| Tabelas de limite de tentativas e de pesquisa, sem modelo no Prisma              | Segurança operacional                                                       |

As preferências de aviso entram por decisão do product owner de 24/12/2026, antes da publicação do contrato. Cada campo diz se um tipo de aviso está ligado. O conjunto fica vazio enquanto o titular nunca as alterou, e nesse caso todos os tipos estão ligados. Avisos de segurança não têm campo, porque não podem ser desligados (RN-054). Os avisos, suas marcas e o controle da estreia continuam fora.

`transaction_tags` sai em `transactions.tag_ids`, e `goal_contribution_sources` sai em `goal_contributions`. O sistema não guarda número de conta nem anexos; a agência é exportada como foi informada. Em `import_batches.file_name`, uma sequência de cinco dígitos ou mais vira `***`, porque bancos costumam pôr ali o número da conta ou do cartão; só uma data com separadores é mantida.

Essas exclusões valem para os campos estruturados. Descrições, observações, motivos e nomes são exportados como o titular os escreveu, e podem conter o que ele digitou neles.

## Consequências

- Um módulo novo precisa decidir seu tratamento na exportação, ou o teste de cobertura falha.
- A releitura por chave dobra as consultas, em troca de memória limitada e de contagens conhecidas antes da primeira linha.
- O CSV sem BOM pode exibir acentos errados quando aberto direto no Excel. O XLSX atende esse uso.
- Um importador futuro lê o JSON, e não o CSV.

## Requisitos para a US-085

Um destino lento mantém a transação e a conexão abertas até o fim. Por isso, a US-085 deve:

- gravar em um destino próprio e rápido, nunca direto na resposta ao navegador, e só publicar o arquivo depois de terminar;
- limitar as exportações simultâneas, no total e por titular, abaixo do tamanho do pool de conexões;
- tratar o fim do prazo de 10 minutos como falha: descartar o arquivo parcial e permitir nova tentativa;
- medir tempo e memória com 100 mil registros, e ajustar o prazo e o limite de 200 mil se for preciso.

## Alternativas consideradas

- **Recusar a exportação quando uma relação está na lixeira.** Um único registro bloquearia todo o arquivo.
- **Incluir o registro da lixeira por referência.** Contraria a regra de só exportar a lixeira quando pedida.
- **Paginar pela ordem final no banco.** Exigiria um cursor próprio para cada conjunto e não saberia, antes de escrever, o que fica de fora.
- **Só datas brasileiras no CSV.** Perderia o instante exato; as duas colunas atendem o RF-083 sem perda.

## Referências e rastreabilidade

RF-081 a RF-084; RN-045, RN-076 a RN-079; CA-017; INV-010, INV-030, INV-032, INV-035, INV-036; RNF-012; RII-021; ADR-034, ADR-045, ADR-046, ADR-048, ADR-049, ADR-051, ADR-053, ADR-065; US-082 a US-085 e US-088. Verificação: `export-contract.spec.ts`, `build-export.spec.ts`, `export-coverage.spec.ts` e `prisma-export-snapshot-reader.integration.spec.ts`.
