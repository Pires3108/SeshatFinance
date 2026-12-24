# Registros de decisão arquitetural

Decisões arquiteturais significativas devem ser registradas aqui antes ou junto da implementação.

Use nomes no formato `NNNN-titulo-em-kebab-case.md`. Cada registro deve descrever contexto, decisão, consequências, alternativas consideradas e status.

1. Leia o [AGENTS.md da raiz](../../AGENTS.md) e as instruções locais aplicáveis. As instruções locais devem ser compatíveis com as regras da raiz.
2. Copie [o modelo](0000-template.md), atribua o próximo identificador livre e preencha as referências aos requisitos e invariantes afetados.
3. Registre alternativas e consequências antes ou junto da implementação. Vincule o ADR no [modelo de pull request](../../.github/pull_request_template.md).
4. Preserve os identificadores de decisões anteriores. Uma decisão substituta deve receber novo identificador e apontar para a decisão substituída.

O status de uma decisão não comprova a conclusão da implementação. As evidências dos critérios BDD, testes e publicação devem constar no pull request e no Jira.

- [ADR-001 — Receptor externo de eventos para espera do agente](0001-agent-webhook-waiter.md)
- [ADR-030 — Contexto transacional injetável](0030-contexto-transacional-injetavel.md)
- [ADR-031 — Correlação e metadados seguros entre processos](0031-correlacao-e-metadados-seguros.md)
- [ADR-034 — Fuso registrado por movimentação](0034-fuso-por-movimentacao.md)
- [ADR-035 — Idempotência de comandos financeiros compostos](0035-idempotencia-de-comandos-financeiros.md)
- [ADR-036 — Cadeia de hash da auditoria financeira](0036-cadeia-de-hash-da-auditoria-financeira.md)
- [ADR-037 — Ciclo do cartão e calendário de feriados](0037-ciclo-do-cartao-e-calendario-de-feriados.md)
- [ADR-038 — Compra no cartão como fato financeiro próprio](0038-compra-no-cartao-como-fato-proprio.md)
- [ADR-039 — Formação e fechamento manual da fatura](0039-formacao-e-fechamento-da-fatura.md)
- [ADR-040 — Quitação declarada da fatura](0040-quitacao-declarada-da-fatura.md)
- [ADR-041 — Estados de atenção e atraso da fatura](0041-estados-de-atencao-e-atraso-da-fatura.md)
- [ADR-042 — Parcelamento, juros e empréstimos declarados](0042-parcelamento-juros-e-emprestimos.md)
- [ADR-043 — Metas, contribuições, reservas e orçamentos](0043-metas-contribuicoes-e-reservas.md)
- [ADR-044 — Investimentos manuais: posição, eventos e consolidação](0044-investimentos-manuais.md)
- [ADR-045 — Recorrências, eventos futuros e confirmação declarada](0045-recorrencias-e-eventos-futuros.md)
- [ADR-046 — Cenários independentes de previsão](0046-cenarios-independentes-de-previsao.md)
- [ADR-047 — Visão geral patrimonial](0047-visao-geral-patrimonial.md)
- [ADR-048 — Pesquisa global autorizada](0048-pesquisa-global-autorizada.md)
- [ADR-049 — Filtros e ordenações combináveis](0049-filtros-e-ordenacoes-combinaveis.md)
- [ADR-050 — Séries mensais e anuais](0050-series-mensais-e-anuais.md)
- [ADR-051 — Importação estruturada](0051-importacao-estruturada.md)
- [ADR-052 — PDF e OCR na importação](0052-pdf-e-ocr-na-importacao.md)
- [ADR-053 — Fila de jobs em PostgreSQL](0053-fila-de-jobs-em-postgresql.md)
- [ADR-054 — Notificações internas](0054-notificacoes-internas.md)
- [ADR-055 — Reversão de lote de importação](0055-reversao-de-lote-de-importacao.md)
- [ADR-056 — Extração de PDF digital](0056-extracao-de-pdf-digital.md)
- [ADR-060 — Contrato de exportação portátil](0060-contrato-de-exportacao-portatil.md)
- [ADR-061 — Visão XLSX da exportação](0061-visao-xlsx-da-exportacao.md)
- [ADR-062 — Exportação assíncrona, expiração e download](0062-exportacao-assincrona-e-download.md)
- [ADR-065 — Lista e encerramento de sessões](0065-lista-e-encerramento-de-sessoes.md)
- [ADR-067 — Central de notificações: marca, entrega e preferências](0067-central-de-notificacoes.md)
- [ADR-068 — Gatilhos das notificações](0068-gatilhos-das-notificacoes.md)
