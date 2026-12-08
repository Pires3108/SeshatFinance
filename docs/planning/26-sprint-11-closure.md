# Sprint 11 — Evidência de encerramento

**Data:** 08/12/2026. **Objetivo do roadmap:** cenários independentes de previsão, visão geral patrimonial, gráficos mensais e anuais, pesquisa global e filtros combináveis, com reconciliação automatizada entre painéis. **Saída:** implementação integrada das US-065 a US-070.

| História | Jira                                                             | PRs integrados à `main`                                                 | Evidência principal                                                                                                                                                                                      |
| -------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decisões | SESHAT-81 a SESHAT-86                                            | [#225](https://github.com/Pires3108/SeshatFinance/pull/225) (`0398b08`) | Decisões da Sprint 11 registradas antes da implementação.                                                                                                                                                |
| US-065   | [SESHAT-81](https://nicolaspires.atlassian.net/browse/SESHAT-81) | [#226](https://github.com/Pires3108/SeshatFinance/pull/226) (`9f35647`) | ADR-046: cenários como cópias independentes da projeção base, sem alterar fatos, saldos nem outros cenários.                                                                                             |
| US-066   | [SESHAT-82](https://nicolaspires.atlassian.net/browse/SESHAT-82) | [#227](https://github.com/Pires3108/SeshatFinance/pull/227) (`a1ac1b0`) | ADR-047: saldo disponível, guardado, investido, dívidas e patrimônio líquido separados, por moeda e com cotação manual explícita.                                                                        |
| US-068   | [SESHAT-84](https://nicolaspires.atlassian.net/browse/SESHAT-84) | [#228](https://github.com/Pires3108/SeshatFinance/pull/228) (`b8e9238`) | ADR-048: pesquisa autorizada por titular, termo literal normalizado, cursor opaco, lixeira só com filtro e limite de requisições.                                                                        |
| US-069   | [SESHAT-85](https://nicolaspires.atlassian.net/browse/SESHAT-85) | [#229](https://github.com/Pires3108/SeshatFinance/pull/229) (`0a33a85`) | ADR-049: diário combinável, ordenação por data ou valor por moeda, totais sobre toda a seleção, marcador de assinatura e filtros de dívida e parcela.                                                    |
| US-067   | [SESHAT-83](https://nicolaspires.atlassian.net/browse/SESHAT-83) | [#230](https://github.com/Pires3108/SeshatFinance/pull/230) (`a3aec3f`) | ADR-050: séries mensais e anuais por moeda reconciliadas com o diário e a visão geral, gráfico SVG com tabela equivalente e posição histórica indisponível sinalizada.                                   |
| US-070   | [SESHAT-86](https://nicolaspires.atlassian.net/browse/SESHAT-86) | [#231](https://github.com/Pires3108/SeshatFinance/pull/231) (`d7f709b`) | Suíte de invariantes 13/13 (INV-022, INV-036, INV-012, INV-029/049 e reconciliação painel ↔ diário ↔ séries ↔ pesquisa) e [matriz 20](../quality/20-matriz-de-rastreabilidade-s11-cenarios-e-painel.md). |

**Verificação:** todos os PRs foram integrados com o check `quality` verde. O CI inclui Playwright das jornadas de pesquisa global, filtros do diário e gráficos. Na US-070, formatação, lint, tipos e a integração PostgreSQL da suíte da Sprint 11 passaram localmente. A matriz 20 liga cada RF e CA aos testes, PRs, ADRs e execuções do CI, e mantém as lacunas explícitas.

**Riscos e limites:**

- Os indicadores adicionais do RF-065 ficam para outro incremento.
- O banco guarda só a última avaliação de cada investimento. Por isso, a posição histórica aparece como indisponível nos buckets anteriores a ela.
- O pagamento de fatura de cartão e a perna de conta do aporte contam como gasto no diário e nas séries, e não na visão por período. A diferença é asserida em teste.
- A visão diária, semanal e mensal lê apenas lançamentos ativos, enquanto o diário, as séries e o saldo incluem os arquivados (INV-010). A decisão de corrigir a visão ou registrar a exceção fica pendente de produto.
- Nenhum deploy de produção faz parte deste encerramento.

**Portão de encerramento:** SESHAT-81 a SESHAT-86 estão em Concluído, cada uma com evidência no Jira. O encerramento da sprint no Jira ocorrerá após a integração deste documento, que só será integrado depois do próprio CI verde.
