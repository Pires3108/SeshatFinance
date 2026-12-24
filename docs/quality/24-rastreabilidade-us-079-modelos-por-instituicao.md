# Rastreabilidade da US-079 — Modelos de importação por instituição

**História:** US-079 (SESHAT-95). **Decisão:** ADR-057.

**Escopo:** RF-074 a RF-079; RN-038, RN-039, RN-044, RN-081 a RN-083; RNF-019, RNF-030; CA-015; INV-014, INV-030, INV-031.

Todos os arquivos de teste são sintéticos e gerados em código. Nenhum extrato real foi usado.

## Matriz

| Requisito ou regra | Cenário                                                       | Teste                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RF-074, RN-082     | Inter, conta: normal, virada de ano, páginas, layout alterado | `packages/importers`: `csv-bank-templates.spec.ts`, `inter-account-pdf.spec.ts`                                                                                 |
| RF-074, RN-082     | Nubank, conta: blocos, virada de ano, páginas, rendimento     | `packages/importers`: `ofx-bank-templates.spec.ts`, `nubank-account-pdf.spec.ts`                                                                                |
| RF-074, RN-082     | Mercado Pago, conta: normal, páginas, extrato vazio           | `packages/importers`: `mercado-pago-account-pdf.spec.ts`                                                                                                        |
| RN-083, INV-014    | Fatura do Nubank: compra, IOF, pagamento, crédito, parcela    | `packages/importers`: `csv-bank-templates.spec.ts`, `ofx-bank-templates.spec.ts`                                                                                |
| RN-083, INV-014    | Fatura recusada fora de conta de cartão                       | `packages/application`: `manage-import-batch.spec.ts`                                                                                                           |
| RN-081             | Valor fora da linha só com prova aritmética                   | Os três `*-account-pdf.spec.ts`                                                                                                                                 |
| RN-044, RNF-019    | O lote guarda só códigos do modelo                            | `packages/database`: `prisma-import-batch-repository.integration.spec.ts`                                                                                       |
| RN-083             | Recusa do modelo da fatura, em CSV, OFX e por `mapping`       | `import-bank-template.spec.ts`, `manage-import-batch.spec.ts`, `csv-bank-templates.spec.ts`, `ofx-bank-templates.spec.ts` e `us-079-bank-templates.e2e.spec.ts` |
| CA-015, RN-082     | Inter, Nubank, Mercado Pago e layout desconhecido na tela     | Playwright `imports.e2e.ts`: Inter em CSV e PDF, Mercado Pago em PDF, fatura do Nubank em CSV e mapeamento manual (CI)                                          |
| RF-077, RF-078     | Modelo, aviso e recusa pela API e na tela                     | `apps/api/test/us-079-bank-templates.e2e.spec.ts`; `apps/web`: `import-messages.spec.ts` e Playwright `imports.e2e.ts` (CI)                                     |

## Lacunas

- Um CSV com os títulos `date`, `title` e `amount`, sem coluna de tipo nem de débito e crédito, exige a direção linha a linha. A coluna mapeada em "Tipo" evita isso; aceita `despesa`/`receita`, `débito`/`crédito`, `debit`/`credit`, `expense`/`income` e `D`/`C`, sem diferenciar maiúsculas. A pergunta única sobre a direção fica na SESHAT-147.
- As RN-081, RN-082 e RN-083, o limiar de 10% de imagem e o uso do modelo, com aviso, no CSV sem o nome do banco foram aprovados pelo product owner em 24/12/2026.
- A fatura não é comparada com as compras registradas em Cartões (`card_purchases`): a mesma compra pode ser registrada duas vezes. Há só um aviso na prévia; a solução definitiva fica na SESHAT-146.
- A exigência de conta de cartão para a fatura em OFX de qualquer banco, além do Nubank, fica na SESHAT-148.
- No PDF do Nubank, o total do bloco comprova o conjunto de valores fora da linha, não a ordem.
- A cobertura por conta, cartão e investimento, com os casos não suportados, está na ADR-057.
- Nenhum teste usa um extrato emitido por banco. As posições dos PDFs reais não foram conferidas.
- Sem layout documentado: fatura do Inter e do Mercado Pago, fatura do Nubank em PDF, CSV do Mercado Pago, investimentos, compra parcelada, estorno e total de fatura.
