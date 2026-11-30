# Sprint 9 — Evidência de encerramento

**Data:** 30/11/2026. **Objetivo do roadmap:** registrar investimentos manuais e mostrar o patrimônio sem confundir custo, valor atual e renda. **Saída:**

- decisões do RII-016 registradas no ADR-044, com adendo de implementação;
- cadastro de investimentos com tipo, moeda, taxa contratada descritiva, liquidez e ciclo de vida;
- eventos de aporte, resgate, renda, taxa e imposto, com perna na conta na mesma transação;
- posição com custo médio exato, valor atual informado e versionado, resultado nominal e rentabilidade;
- patrimônio consolidado em BRL, com itens sem cotação à parte;
- prova das invariantes com propriedades, suíte em PostgreSQL e mutação direcionada.

| História | Jira                                                             | PRs integrados à `main`                                                 | Evidência principal                                                                                                                                                                                                                   |
| -------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decisões | SESHAT-70 a SESHAT-74                                            | [#209](https://github.com/Pires3108/SeshatFinance/pull/209) (`f57271e`) | ADR-044; escala da quantidade por tipo; preço unitário decimal; taxa contratada separada da taxa paga; valor atual efetivo; consolidação em BRL só de apresentação; RII-016 decidido.                                                 |
| US-054   | [SESHAT-70](https://nicolaspires.atlassian.net/browse/SESHAT-70) | [#210](https://github.com/Pires3108/SeshatFinance/pull/210) (`80e09ec`) | Investimento como entidade própria do titular, com onze tipos, moeda explícita, indexador e taxa descritivos, liquidez e ciclo ativo, arquivado e lixeira; criar ou arquivar não cria lançamento nem muda saldo.                      |
| US-055   | [SESHAT-71](https://nicolaspires.atlassian.net/browse/SESHAT-71) | [#211](https://github.com/Pires3108/SeshatFinance/pull/211) (`00dfa74`) | Eventos com idempotência e auditoria em cadeia; aporte e resgate com conta gravam o lançamento vinculado na mesma transação; resgate acima da custódia recusado sem efeito parcial; lixeira do evento leva junto o lançamento.        |
| US-056   | [SESHAT-72](https://nicolaspires.atlassian.net/browse/SESHAT-72) | [#212](https://github.com/Pires3108/SeshatFinance/pull/212) (`44181af`) | Valor atual informado, versionado e auditado; posição com quantidade, custo médio em racional exato arredondado uma vez (HALF_UP), renda, custos pagos, resultado nominal, rentabilidade e tempo de aplicação; Playwright da posição. |
| US-057   | [SESHAT-73](https://nicolaspires.atlassian.net/browse/SESHAT-73) | [#213](https://github.com/Pires3108/SeshatFinance/pull/213) (`44181af`) | `GET /net-worth`: saldo contábil das contas mais o valor efetivo dos investimentos fora da lixeira; conversão por cotação manual comum às metas; item sem cotação em "Sem conversão", fora do total; cartão em `/investimentos`.      |
| US-058   | [SESHAT-74](https://nicolaspires.atlassian.net/browse/SESHAT-74) | [#214](https://github.com/Pires3108/SeshatFinance/pull/214) (`44181af`) | Propriedades fast-check; `s09-invariants` com SQL independente; 10 de 10 mutantes da S09 eliminados (32 de 32 no total); matriz `docs/quality/18-matriz-de-rastreabilidade-s09-investimentos.md`.                                     |

Cada PR passou no CI `quality` verde. O CI cobre formatação, build, lint, tipos, testes, Playwright, integração com PostgreSQL, a checagem de contrato OpenAPI e a mutação direcionada. Os PRs foram empilhados para não repetir a instalação de dependências, que é lenta na máquina local. Os PRs #209 a #211 foram integrados um a um. Depois disso, a branch da US-058 foi atualizada com a `main` e o #214, que contém o #212 e o #213, foi integrado com o CI verde. Por isso as três histórias têm o mesmo commit de integração.

**Decisões do titular do produto em 26/11/2026 (ADR-044):**

- **Quantidade:** decimal textual com escala máxima por tipo (0 em ações, FII e ETF; 8 em cripto; 6 em fundos e previdência; 2 no Tesouro Direto). CDB, LCI, LCA e poupança não têm quantidade.
- **Preço e custo:** preço unitário com até 8 casas; custo, valor e resultados em racional exato, com um único arredondamento HALF_UP no fim.
- **Taxa contratada e taxa paga:** a contratada é descritiva e não entra em cálculos; taxas e impostos pagos são eventos monetários.
- **Aporte com conta:** muda o saldo da conta e não muda o patrimônio. O aporte sem conta representa uma posição que já existia.
- **Valor atual:** informado pelo titular; o valor efetivo é o último valor informado mais os fluxos posteriores à data de referência.
- **Consolidação:** em BRL pela cotação manual vigente; item sem cotação aparece à parte e não conta como zero.

**Decisões do titular do produto em 30/11/2026:**

- **Edição de evento:** fica fora da Sprint 9. Para corrigir, o evento vai para a lixeira com o seu lançamento e um evento novo é registrado.
- **Cartão de patrimônio:** fica em `/investimentos`, porque a página inicial é pública.

**Ajustes técnicos registrados no adendo do ADR-044:**

- **Perna na conta:** é um lançamento vinculado (`investment_events.transaction_id`), não uma transferência entre contas.
  - Ele muda o saldo contábil e fica fora de receitas, despesas, orçamentos e metas.
  - Na visão temporal, ele é marcado como `investmentMovement`.
  - As rotas de lançamento respondem 409 para ele; só muda pelo evento.
- **Valor atual:** uma linha por investimento, com versão e auditoria; valor `>= 0`; data de referência entre o início do investimento e hoje, no fuso do perfil; o mesmo valor na mesma data é recusado (422).
- **Fluxos na data de referência:** já fazem parte do valor informado; só os posteriores somam ou subtraem.
- **Conversão:** metas e patrimônio usam a mesma função (`money/presentation-conversion.ts`).

**Limites rastreados:**

- **Edição de evento:** está no backlog, com atualização do lançamento vinculado.
- **Rentabilidade:** é nominal sobre o total aportado; não é ponderada no tempo nem anualizada.
- **Consolidação em BRL:** vale só para apresentação, conforme o RII-007. Nenhum valor convertido é gravado.
- **Cotações automáticas:** cotações, proveniência e atualização automática ficam para o pós-MVP (RF-056, RN-036).
- **Listagem:** o teto é de 500 investimentos por titular.
- **Playwright local:** as jornadas da S09 rodaram só no CI, porque a máquina local interrompe a suíte por falta de memória.

**Portão de encerramento:** SESHAT-70 a SESHAT-74 estão em Concluído, cada uma com comentário de evidência. Todos os PRs acima foram integrados com o CI `quality` verde. Este registro só é integrado depois do próprio CI verde. O estado do sprint no quadro do Jira não foi alterado. Nenhum deploy de produção faz parte deste encerramento.
