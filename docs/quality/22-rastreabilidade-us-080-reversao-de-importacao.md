# Rastreabilidade da US-080 — reversão de importação

**Data:** 22/12/2026. **Jira:** SESHAT-96. **Decisão:** [ADR-055](../decisions/0055-reversao-de-lote-de-importacao.md).

**Escopo:** API, aplicação, domínio e banco. A tela (total de registros e bloqueios) é entregue à parte e ainda não tem evidência aqui.

Integração: `packages/database/src/imports/import-reversal.integration.spec.ts` (PostgreSQL 17). HTTP: `apps/api/test/us-080-import-reversal.e2e.spec.ts`. Unidade: `reverse-import-batch.spec.ts` e `import-batch.spec.ts`.

| Referência              | Cenário                                                                   | Teste de integração (prefixo do nome)                                                              |
| ----------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| RF-080, RN-043, INV-033 | Gherkin 1: sem dependências, tudo sai dos saldos; lote e auditoria ficam  | "INV-033 RF-080 CA-016: withdraws every entry"                                                     |
| RN-042, INV-034         | Gherkin 2: conciliação bloqueia, é listada e nada muda                    | "INV-034: a balance reconciled after the import blocks"                                            |
| RN-041, INV-033         | Gherkin 3: falha intermediária mantém o efeito original de todos          | "INV-033 CA-016: a failure after the entries were withdrawn"                                       |
| RN-042, INV-034         | Reembolso, meta, transferência, fatura, investimento e previsão bloqueiam | "INV-034: a refund blocks", "a goal contribution blocks", "a $kind resting on an entry blocks"     |
| RN-042                  | Edição descritiva e tag não bloqueiam                                     | "RN-042: descriptive edits and tags do not block"                                                  |
| INV-034                 | Toda referência a lançamentos está classificada                           | "INV-034: every table that references an entry is classified"                                      |
| INV-034                 | Vínculo concorrente, antes e durante a reversão                           | "a refund still uncommitted", "a refund or contribution started during", "a reconciliation racing" |
| ADR-035, INV-033        | Repetição devolve o original; reversões simultâneas gravam uma vez        | "ADR-035 INV-033: concurrent reversals withdraw the batch once"                                    |
| INV-036                 | Outro titular recebe "não encontrado"                                     | "INV-036: another owner gets not found"                                                            |
| RF-080                  | O mesmo arquivo pode ser importado de novo                                | "RF-080: the same file can be imported again"                                                      |
