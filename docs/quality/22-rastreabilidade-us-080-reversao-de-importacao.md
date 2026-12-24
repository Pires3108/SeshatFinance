# Rastreabilidade da US-080 — reversão de importação

**Data:** 22/12/2026, atualizada em 24/12/2026 com as decisões do product owner. **Jira:** SESHAT-96. **Decisão:** [ADR-055](../decisions/0055-reversao-de-lote-de-importacao.md).

**Escopo:** API, aplicação, domínio e banco. A tela (total de registros e bloqueios) é entregue à parte e ainda não tem evidência aqui.

Integração: `packages/database/src/imports/import-reversal.integration.spec.ts` (PostgreSQL 17). HTTP: `apps/api/test/us-080-import-reversal.e2e.spec.ts`. Unidade: `reverse-import-batch.spec.ts` e `import-batch.spec.ts`.

| Referência              | Cenário                                                                   | Teste de integração (prefixo do nome)                                                                                            |
| ----------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| RF-080, RN-043, INV-033 | Gherkin 1: sem dependências, tudo sai dos saldos; lote e auditoria ficam  | "INV-033 RF-080 CA-016: withdraws every entry"                                                                                   |
| RN-042, INV-034         | Gherkin 2: conciliação bloqueia, é listada e nada muda                    | "INV-034: a balance reconciled after the import blocks"                                                                          |
| RN-041, INV-033         | Gherkin 3: falha intermediária mantém o efeito original de todos          | "INV-033 CA-016: a failure after the entries were withdrawn"                                                                     |
| RN-042, INV-034         | Reembolso, meta, transferência, fatura, investimento e previsão bloqueiam | "INV-034: a refund blocks", "a goal contribution blocks", "a $kind resting on an entry blocks"                                   |
| RN-042                  | Edição descritiva e tag não bloqueiam                                     | "RN-042: descriptive edits and tags do not block"                                                                                |
| INV-034                 | Toda referência a lançamentos está classificada                           | "INV-034: every table that references an entry is classified"                                                                    |
| INV-034                 | Vínculo concorrente, antes e durante a reversão                           | "a refund still uncommitted", "a refund or contribution started during", "a reconciliation racing"                               |
| ADR-035, INV-033        | Repetição devolve o original; reversões simultâneas gravam uma vez        | "ADR-035 INV-033: concurrent reversals withdraw the batch once"                                                                  |
| INV-036                 | Outro titular recebe "não encontrado"                                     | "INV-036: another owner gets not found"                                                                                          |
| RF-080                  | O mesmo arquivo pode ser importado de novo                                | "RF-080: the same file can be imported again"                                                                                    |
| INV-034, ADR-043        | Contribuição de lançamento na lixeira conta zero e não bloqueia           | "INV-034: the contribution of an entry already in the trash"                                                                     |
| RII-026                 | Tag e classificação concorrentes não alteram lançamento eliminado         | "RII-026: tags and classification waiting"                                                                                       |
| ADR-055                 | Travas por id na confirmação e na mudança de fuso                         | "ADR-055: a confirmation locks its duplicate candidates by id"; `user-time-zone-change`: "locks the reinterpreted entries by id" |
| ADR-055                 | Deadlock vira 409 e tempo esgotado vira 503                               | `database-contention.integration.spec.ts`; `error-envelope.e2e.spec.ts`: "answers a database failure"                            |
| INV-033                 | Lote de 10 000 lançamentos e tempo de espera imposto aos demais           | "INV-033: reverses the 10 000 row limit"                                                                                         |
| ADR-055                 | Migração desiste por espera de trava, nada aplica e é recuperada          | `migration-lifecycle`: "gives up on a busy audit trail"                                                                          |
| ADR-036, ADR-055        | Trigger por comando mantém sequência, hashes e trava da cadeia            | `financial-audit-chain`: do "links the same input exactly" ao "serializes concurrent statements"                                 |
| ADR-060                 | Lote revertido é exportado; lançamentos eliminados ficam de fora          | `prisma-export-snapshot-reader`: "exports a reversed batch"                                                                      |
| ADR-055                 | Ajuste de saldo é tentado de novo após conflito alheio ao saldo           | "ADR-055: an adjustment survives an unrelated write"                                                                             |
| RF-080, RII-026         | Quantidade digitada é conferida no servidor; recusa não consome a chave   | `reverse-import-batch`: "refuses a count"; `us-080-import-reversal.e2e`: "refuses a count"; "INV-033 RF-080 CA-016"              |
| RN-042                  | Editados (valor, tipo, data, descrição) são contados e revertidos         | "RN-042: edited amounts, dates and descriptions are counted once"                                                                |
