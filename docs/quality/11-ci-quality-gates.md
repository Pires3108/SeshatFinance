# US-004 — Evidência de gates do pull request

O workflow `.github/workflows/ci.yml` fixa Node em `.nvmrc` e pnpm em `packageManager`, instala com `--frozen-lockfile` e gera o cliente Prisma em cada job (ação local `.github/actions/setup-workspace`). Desde a SESHAT-142, os gates rodam em jobs paralelos:

| Job                | Gates                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `static`           | formatação, build, processos (`test:health`, `test:web-process`), lint, tipos, gates negativos (`test:ci`), drift do OpenAPI e do cliente |
| `unit`             | `pnpm test` e mutação direcionada do domínio                                                                                              |
| `e2e`              | jornadas Playwright no Chromium, em 2 partes                                                                                              |
| `integration`      | integração PostgreSQL de `@seshat/database`, em 2 partes                                                                                  |
| `integration-rest` | bootstrap do banco local e integração de todos os demais pacotes                                                                          |
| `quality`          | exige que todos os jobs acima tenham terminado com sucesso                                                                                |

`quality` é o único check exigido pela proteção da `main`. Ele roda com `always()` e falha se qualquer job falhar, for cancelado ou for ignorado. Para repetir só o que falhou: `gh run rerun <run-id> --failed`.

`tools/verify-ci-gates.mjs` mantém a lista de gates por job (`requiredGates`) e rejeita um workflow que perca um gate, uma parte (_shard_) ou uma dependência de `quality`, ou que ganhe condição, `continue-on-error` ou filtro de caminho. Ele roda em `pnpm test` (job `unit`) e em `pnpm test:ci` (job `static`), para que nenhum dos dois possa sumir sem o outro acusar. Mover um gate exige mudar essa lista no mesmo PR.

O job `e2e` guarda por 3 dias os traces e snapshots das tentativas que falharam, inclusive quando a repetição passa. O repositório é público, portanto as jornadas só podem usar dados sintéticos.

`pnpm test:ci` também verifica três falhas representativas com arquivos sintéticos temporários: campo público com tipo incompatível, asserção de teste quebrada e dependência ausente do lockfile. O teste do lockfile exige instalação imutável offline e confirma que o arquivo não foi reescrito. As fixtures são removidas após cada cenário; não alteram código ou dependências do projeto.

Os comandos de lint e tipos também verificam o novo teste. A formatação de três arquivos existentes de webhook foi normalizada e integrada à `main` pelo PR #141 para permitir que o gate global avance.

## Proteção de merge

RII-025 foi resolvida após decisão do responsável de tornar o repositório público. A proteção de `main` exige pull request e check `quality` verde com a base atualizada; aplica-se também a administradores. Force push e exclusão da branch estão desativados. O PR temporário #146 demonstrou o bloqueio real: mudou a versão de TypeScript no manifesto sem atualizar o lockfile, `quality` falhou e o GitHub retornou `mergeStateStatus=BLOCKED`; o PR foi fechado sem merge.

## Verificação reproduzível

Executar os comandos dos jobs do workflow em checkout instalado com o lockfile imutável. Os resultados devem identificar o commit publicado. O evento assinado de CI é o sinal de conclusão assíncrona; não consultar repetidamente o provedor.

## Evidência publicada

Em 08/10/2026, o run de CI `37777398352` passou no commit `694fe15` do PR #130, baseado diretamente na `main`: instalação imutável dos 11 workspaces, geração Prisma, formatação, build, lint, tipos, testes unitários e os três cenários negativos, bootstrap real, integração PostgreSQL, OpenAPI e contrato de cliente. O commit final de documentação deve ter seu próprio CI verde antes do merge.

O cenário da asserção quebrada revelou que o teste filho herdava `NODE_TEST_CONTEXT` do runner Node e devolvia sucesso sem executar a fixture como teste independente. O processo filho agora limpa apenas essa variável; a mesma regressão reproduziu a falha antes da correção e passou depois dela.

Uma tentativa local anterior falhou ao acessar o cache do pnpm. O run publicado acima concluiu a verificação em checkout Ubuntu limpo; a prova de bloqueio de merge está no PR #146 e na configuração de proteção de `main`.
