# Seshat Finance — Matriz de rastreabilidade

## 1. Objetivo

Esta matriz relaciona áreas funcionais, requisitos, regras e critérios de aceitação. Intervalos indicam cobertura conjunta.

| Área           | Requisitos funcionais | Regras                                           | Aceitação                              | Não funcionais                       |
| -------------- | --------------------- | ------------------------------------------------ | -------------------------------------- | ------------------------------------ |
| Identidade     | RF-001 a RF-008       | RN-054 a RN-057                                  | CA-001, CA-002, CA-020                 | RNF-021 a RNF-040                    |
| Família        | RF-009 a RF-014       | RN-049 a RN-053                                  | CA-019                                 | RNF-029, RNF-032, RNF-038            |
| Contas         | RF-015 a RF-020       | RN-001 a RN-010                                  | CA-003, CA-005, CA-006, CA-018, CA-024 | RNF-047 a RNF-052                    |
| Classificação  | RF-021 a RF-023       | RN-013                                           | CA-004, CA-018                         | RNF-006 a RNF-012                    |
| Entidades      | RF-024, RF-025        | RN-014, RN-046, RN-047                           | CA-004                                 | RNF-032, RNF-039                     |
| Movimentações  | RF-026 a RF-037       | RN-006 a RN-014, RN-025 a RN-027, RN-058, RN-059 | CA-004 a CA-007, CA-010, CA-025        | RNF-047 a RNF-052                    |
| Cartões        | RF-038 a RF-046       | RN-015 a RN-024                                  | CA-008, CA-009, CA-011                 | RNF-046 a RNF-052                    |
| Metas          | RF-047 a RF-050       | RN-031 a RN-033                                  | CA-013, CA-018                         | RNF-047 a RNF-052                    |
| Investimentos  | RF-051 a RF-056       | RN-034 a RN-037                                  | CA-014                                 | RNF-047 a RNF-054                    |
| Projeções      | RF-057 a RF-063       | RN-025 a RN-030                                  | CA-010 a CA-012                        | RNF-006 a RNF-012, RNF-057           |
| Painéis        | RF-064 a RF-073       | RN-003 a RN-005                                  | CA-018, CA-021, CA-022                 | RNF-006 a RNF-012, RNF-041 a RNF-046 |
| Importação     | RF-074 a RF-080       | RN-038 a RN-044                                  | CA-015, CA-016                         | RNF-010, RNF-030, RNF-049            |
| Exportação     | RF-081 a RF-084       | RN-045, RN-076 a RN-079                          | CA-017                                 | RNF-011, RNF-035, RNF-039            |
| Notificações   | RF-085 a RF-090       | RN-046 a RN-057                                  | CA-007, CA-011, CA-020, CA-026         | RNF-019, RNF-032, RNF-055 a RNF-058  |
| Acessibilidade | RF-001 a RF-090       | RN-024, RN-054                                   | CA-021                                 | RNF-041 a RNF-046                    |
| Continuidade   | Todos                 | RN-001 a RN-059                                  | CA-023                                 | RNF-013 a RNF-020                    |

## 2. Decisões inferidas

| Decisão                                                | Motivo                                                                                 | Registros                                                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| PWA web instalável                                     | Entrega web e desktop com uma base                                                     | Escopo; RNF-001 a RNF-004                                                                          |
| Pagamento de fatura é somente registrado como quitação | Evita dupla contabilização e não sugere execução externa                               | RF-039, RF-044; RN-001, RN-015, RN-016                                                             |
| A plataforma é exclusivamente organizacional           | Impede iniciação, bloqueio, autorização ou cancelamento de transações reais            | Limite operacional; RN-001; CA-005, CA-008                                                         |
| Contas individuais são privadas                        | Aplica menor privilégio                                                                | RF-011; RN-049                                                                                     |
| Lixeira retém por 30 dias                              | Recuperação e integridade                                                              | RF-032, RF-090; RNF-056                                                                            |
| Backup diário retido por 14 dias                       | Reduz perda e interpreta “duas semanas” como retenção                                  | RNF-015 a RNF-018                                                                                  |
| WCAG 2.2 AA                                            | Padrão verificável atual                                                               | RNF-041 a RNF-046                                                                                  |
| Monitoramento sem dados financeiros                    | Mede disponibilidade sem acesso de suporte                                             | RNF-013, RNF-019, RNF-040                                                                          |
| Câmbio manual e consulta multimoeda no MVP             | Preserva origem e versões; totaliza por moeda e informa indisponibilidade de conversão | RF-020; RN-002; CA-003; INV-029; US-022                                                            |
| Retenção de entidade sem vínculos por 30 dias          | Permite restauração antes da anonimização irreversível                                 | RF-024; RN-014, RN-046, RN-047; CA-004; RII-011; US-028                                            |
| Semana inicia no domingo e fuso por movimentação       | Mantém períodos civis estáveis e torna auditável a escolha ao mudar de fuso            | RF-067 a RF-069; CA-004; RII-012; ADR-034; US-030                                                  |
| Idempotency-Key UUID v4 com repetição por 24 horas     | Evita par ou ajuste duplicado quando a resposta se perde, sem deduplicar por valores   | RF-028, RF-029; CA-005, CA-006; RNF-049; INV-007, INV-008; RII-017; ADR-035; US-032, US-033        |
| Baselines mensuráveis                                  | Substitui itens indefinidos                                                            | RNF-006 a RNF-012                                                                                  |
| PDF escaneado cifrado por no máximo 1 hora             | Permite o OCR no worker sem conservar o arquivo original                               | RF-074, RF-079; RN-044; CA-015; INV-044; ADR-052; US-077, US-078                                   |
| PDF digital sem presunção de sinal, moeda ou data      | O extrato impresso omite dados que mudariam o saldo                                    | RF-074, RF-077; RN-038, RN-081 (aprovada em 24/12/2026); CA-015; INV-030; RNF-030; ADR-056; US-077 |
| Notificações internas com quatro tipos e 90 dias       | Fecha o RII-023 sem expor valores financeiros                                          | RF-085 a RF-087; RN-054; CA-011, CA-026; INV-044; ADR-054; US-063, US-086, US-087                  |
| Visão do período inclui movimentações arquivadas       | Alinha as visões ao diário, às séries e ao saldo; implementação pendente               | RF-067 a RF-069; CA-004; INV-010; RII-012; ADR-034; US-030                                         |

## 3. Gestão de mudanças

- Identificadores não devem ser reutilizados.
- Mudança funcional deve atualizar requisito, regra, aceitação e matriz.
- Itens de fase posterior não bloqueiam a aceitação da primeira versão.
- O recorte da US-021 comprova RN-002, INV-003 e INV-004 por moeda explícita, aritmética exata e persistência Decimal; conversão e arredondamento dependem da RII-007 e são rastreados nas histórias das operações correspondentes, começando pela US-022 para cotação manual.
- O recorte da US-020 comprova RF-018 e INV-006 com saldo inicial e lançamentos efetivos; a prova de exclusão de eventos projetados fica na US-059, quando seu modelo existir, preservando INV-020.
- O recorte da US-024 comprova INV-005 e RN-018 na divisão exata do principal em unidades da moeda; a prévia, juros e confirmação de parcelas de CA-009 permanecem na US-044. Os demais cenários de US-024 verificam INV-003, INV-004, INV-006, INV-010 e INV-029 sobre operações já implementadas, sem criar conversão contábil.
- A US-037 consolida as invariantes da S05 em `packages/database/src/finance/s05-invariants.integration.spec.ts`. A suíte usa os casos de uso reais sobre PostgreSQL e compara cada saldo com uma recomputação SQL independente (INV-006). Cobre:
  - idempotência de transferência e ajuste: repetição idêntica, conteúdo divergente, requisições concorrentes, expiração de 24 horas, falha antes do commit e repetição após mudança de ciclo de vida (INV-007, INV-008; RII-017);
  - sequência arquivar, lixeira e restaurar, com operações repetidas e restaurações concorrentes (INV-009, INV-010);
  - validade da cadeia de auditoria do titular (INV-041; ADR-036).
- Mudanças em saldo, patrimônio, fatura, juros ou retenção exigem revisão dos testes críticos.

## 4. Documentos de teste

- A Estratégia de Testes define níveis, tipos, ambientes, dados, pipeline, critérios de entrada e saída e severidade de defeitos.
- O Catálogo de Invariantes Financeiras define propriedades permanentes de saldo, patrimônio, faturas, projeções, importação, autorização e isolamento operacional.
- Cada história deve relacionar seus requisitos e regras aos critérios de aceitação e invariantes aplicáveis.

## 5. Planejamento de implementação

- O documento 13-backlog-roadmap-e-sprints-seshat-finance.md organiza os requisitos em épicos, histórias, dependências, marcos e sprints.
- As histórias US-001 a US-101 compõem o plano-base do MVP.
- As histórias US-102 a US-125 pertencem às fases pós-MVP de grupos familiares e atualização automática de investimentos.
- A alocação em sprint é baseline e deve ser recalibrada com a velocidade real sem remover controles de qualidade.

### Escopo detalhado da S11

- **US-066 / SESHAT-82:** a entrega patrimonial cobre as cinco métricas do RF-064 e a parte correspondente de CA-018. Os indicadores adicionais do RF-065 ficam para outro incremento.
- **US-069 / SESHAT-85:** RF-071 e CA-018 incluem ordenação por valor dentro de cada grupo de moeda, conforme RII-007, e filtros temporais segundo RII-012. A ADR-049 registra o diário combinável (`GET /transactions/journal`), o cursor de chave, os totais por moeda sobre toda a seleção, a resposta vazia para ids de outro titular, o marcador de assinatura nas recorrências e os filtros de dívida e parcela nos contextos de cartão e empréstimo.
- **US-067 / SESHAT-83:** RF-066, CA-018 e RNF-043. A ADR-050 registra as séries por mês ou ano (`GET /wealth/series`), com uma série por moeda e sem conversão. Receitas e despesas reconciliam com os totais do diário da ADR-049 e o último saldo reconcilia com o saldo contábil da visão geral da ADR-047. A tabela mostra os fluxos registrados de investimento e marca a posição histórica como indisponível quando não há avaliação até o fim do período.
- **US-070 / SESHAT-86:** CA-012, CA-018 e INV-022, com INV-006, INV-009, INV-010, INV-012, INV-015, INV-029, INV-036 e INV-049. A suíte `packages/database/src/finance/s11-invariants.integration.spec.ts` verifica, num único conjunto de dados de dois titulares, que cenários não alteram fatos reais, a projeção-base nem outro cenário; que ids, termos e cursores de outro titular não chegam à pesquisa, ao diário, às séries, à visão geral nem aos cenários; e que séries, totais do diário, páginas, visão geral, resumo de saldos e pesquisa reconciliam. O pagamento de fatura conta como despesa no diário e nas séries e fica fora da visão do período; um teste fixa essa diferença. Evidências e lacunas na [matriz 20](../quality/20-matriz-de-rastreabilidade-s11-cenarios-e-painel.md).

### Escopo detalhado da S14

- **US-085 / SESHAT-101:** RF-081 a RF-083 (JSON e CSV), RN-045, CA-017, RF-088, RNF-011, RNF-035, RNF-039, RNF-058, INV-035 e INV-041, conforme a ADR-062. As RN-076 a RN-079 foram aprovadas em 24/12/2026. A funcionalidade está desligada por configuração até que a emissão do link peça a senha do titular.
  - **Exclusão antes do prazo:** `export-journey.integration.spec.ts` e `prisma-export-request-repository.integration.spec.ts`, com exportação alheia, pedidos simultâneos, geração e download em curso, vaga liberada e evento `export_deleted`.
  - **Exportação em segundo plano:** `apps/api/test/export-journey.integration.spec.ts` pede, gera e baixa pela API com PostgreSQL, e confere que o arquivo só tem dados do titular. A geração é chamada pelo teste, sem o processo do worker.
  - **Acesso revogado antes do download:** a mesma suíte e `prisma-export-request-repository.integration.spec.ts`, com cadastro não confirmado e com entidade eliminada.
  - **Resultado expirado:** as mesmas suítes, no instante exato e 1 ms antes, e com a limpeza repetida.
  - **Auditoria (INV-041):** `prisma-export-request-repository.integration.spec.ts` confere um evento por ação, a correlação, o evento desfeito junto com o pedido, a recusa de alterá-lo e a permanência depois que a exportação é apagada. `export-journey.integration.spec.ts` confere os eventos das requisições reais. A limpeza após 12 meses (RNF-058) fica para a US-101.
  - **Volume:** `export-volume.integration.spec.ts`, com 100 mil movimentações sintéticas.
  - **Sem prova automatizada:** a tela (outro PR) e o Playwright pedido na história.

### Escopo detalhado da S15

- **US-086 / SESHAT-102:** RF-085 e RF-087, RN-054 e RN-055, CA-026 na parte da central e das preferências, com INV-036, INV-042 e INV-044, conforme as ADR-054 e ADR-067. Cada comportamento tem o teste que o verifica:
  - **API e banco** (`apps/api/test/notifications.integration.spec.ts`): a API completa com PostgreSQL e registros de origem criados pela própria API. Os gatilhos são gravados pelo caso de uso que a US-087 chama e entregues pelo que o worker executa. A suíte verifica:
    - a lista, a contagem, a leitura e a abertura separadas por titular, com o mesmo 404 para o aviso de outro titular e para o inexistente (INV-036);
    - a nova autorização da origem a cada abertura, nos cinco tipos de registro, e a mesma resposta "indisponível", sem nenhum outro dado, para registro na lixeira, apagado, de outro titular ou fatura inexistente;
    - a leitura repetida e simultânea com um só instante, sem mudar nenhuma outra tabela além da sessão, o que inclui registros financeiros e auditoria;
    - o tipo desligado, que não cria aviso nem ao ser religado, e o evento seguinte, que cria;
    - a preferência recusada sem versão, com versão antiga ou que cite segurança, e uma linha de auditoria por mudança aceita;
    - o 401 sem sessão em todas as rotas e a ausência de identificadores e conteúdo nos logs da API (INV-042).
  - **Persistência** (`packages/database/src/notifications/prisma-notification-repository.integration.spec.ts`): um aviso por evento sob concorrência, reversão conjunta de marca e job, limite exato de 90 dias (INV-044), marca mantida após a limpeza e paginação sem lacunas.
  - **Worker** (`apps/worker/test/notifications.integration.spec.ts`): job repetido com um só aviso, recuperação após uma hora e limpeza aos 90 dias.
  - **Tela** (`apps/web/tests/e2e/notifications.e2e.ts`): os três cenários Gherkin no navegador, contra a API e o banco reais: abrir o registro e marcar como lida; recusar o registro cujo acesso terminou; e desligar um tipo. Com respostas simuladas: teclado, foco, nomes acessíveis, 320 px, lista vazia, paginação, falhas com nova tentativa, sessão terminada, contagem no cabeçalho das três páginas principais e conflito de preferências.
  - **Sem prova automatizada:** a eliminação da origem, simulada com a exclusão da linha no banco (a eliminação da conta é da US-101); e o anúncio por leitor de tela, do qual só o papel e o foco são verificados. Nestas suítes o gatilho é informado pelo teste; quando cada um ocorre é da US-087, abaixo.
- **US-087 / SESHAT-103:** RF-086 e a parte de gatilhos dos RF-085 e RF-087, RN-001 e RN-054, CA-011 na parte notificável (US-063 / SESHAT-79) e CA-026 na parte dos gatilhos, com INV-016, INV-018, INV-024, INV-036 e INV-044, conforme as ADR-054 e ADR-068. Cada comportamento tem o teste que o verifica:
  - **Regras** (`packages/domain/src/notifications/notification-conditions.spec.ts`): os limites da janela de 3 dias, o instante exato do vencimento, inclusive na mudança do horário de verão, o item opcional, a obrigação já vencida no cadastro, a fatura quitada ou sem compras e a meta concluída, pausada ou sem cotação.
  - **Avaliação** (`evaluate-notification-triggers.spec.ts` e `notification-condition-sources.spec.ts`, em `packages/application/src/notifications/`): marca encerrada só quando o próprio registro confirma, falha de um registro, tipo ou titular sem impedir os demais, estreia em silêncio por tipo, repetida quando há falha, limite de marcas novas por verificação, ocorrência reagendada e limite de 90 dias para detectar uma obrigação vencida. De várias datas vencidas da mesma recorrência, só a mais recente notifica, também com o trabalho dividido pelo limite ou por uma parada, com falha em uma marca silenciosa e depois de resolvida a mais recente. Aplicar isso fora da restauração da lixeira é proposta à espera do product owner (ADR-068).
  - **Persistência** (`packages/database/src/notifications/prisma-notification-triggers.integration.spec.ts`): titulares existentes na migração, estreia encerrada ao atingir o limite de falhas, páginas de titulares, marcas abertas de um só titular, metas e faturas por data e consulta bloqueada encerrada pelo limite de tempo.
  - **Worker** (`apps/worker/test/notification-triggers.integration.spec.ts`): da verificação ao aviso, pela fila, em PostgreSQL e com relógio controlado. A suíte verifica:
    - um aviso para cada um dos seis gatilhos, com verificação repetida e simultânea;
    - todas as tabelas fora de avisos e fila idênticas antes e depois, o que inclui contas, cartões, faturas e auditoria (INV-016), e logs sem identificadores;
    - a obrigação vencida com um só aviso e ainda na lista de pendências, onde também fica, sem aviso, com o tipo Obrigação desligado (INV-024);
    - a quitação parcial, que mantém a condição, e a total, que a encerra (INV-018);
    - a marca encerrada ao zerar o saldo, fechar a fatura, confirmar a obrigação, reagendar, descartar, mudar o prazo e eliminar a origem, e mantida com a origem na lixeira;
    - a recorrência restaurada com várias datas vencidas, com um só aviso, o da mais recente, inclusive acima do limite de 200 marcas; e a data que vence depois, que notifica;
    - o tipo desligado, a separação entre titulares (INV-036) e a estreia sem avisos, mesmo com falha no meio ou com dois workers ao mesmo tempo;
    - o vencimento efetivo da fatura, quando o previsto cai no fim de semana, e nenhum aviso novo depois da limpeza de 90 dias enquanto a condição durar (INV-044).
  - **Avisos de segurança** (RN-054, ADR-067):
    - **Regras** (`notification.spec.ts` e `opaque-session.spec.ts`): nenhuma preferência os suprime, e a data segue o fuso do perfil;
    - **Recuperação de senha** (`supabase-password-recovery-completion.gateway.spec.ts`, em `apps/api/src/auth/`): senha recusada sem aviso e senha trocada com um só pedido de aviso;
    - **Persistência** (`packages/database/src/auth/prisma-opaque-session-repository.integration.spec.ts`): encerramento, marca e job gravados juntos ou desfeitos juntos, troca de senha sem sessão aberta, duas sessões ao mesmo tempo com um só aviso e limpeza aos 90 dias;
    - **API** (`apps/api/test/notifications.integration.spec.ts`): os dois avisos com todos os tipos desligados e a abertura sem identificador. O provedor de identidade é simulado;
    - **Tela** (`apps/web/tests/e2e/notification-triggers.e2e.ts`): encerrar todas as sessões, entregar pelo worker e ver um só aviso, que abre a página de segurança. A nova sessão é criada no banco, sem passar pelo login. O texto da troca de senha usa resposta simulada (`notifications.e2e.ts`).
  - **Tela** (`apps/web/tests/e2e/notification-triggers.e2e.ts`): os três cenários Gherkin e o saldo negativo no navegador, com registros criados pela API real e avisos criados pela verificação e pela fila do worker, em outro processo:
    - a obrigação não confirmada gera um aviso ao se aproximar e outro ao vencer, sem repetição com duas verificações simultâneas nem no dia seguinte, e continua como "Vencida" nas pendências (INV-024);
    - a fatura quitada não gera aviso de vencimento, e a quitada em parte gera um (INV-018);
    - com o tipo Meta desligado na tela, a meta próxima do prazo não gera aviso, e a mesma meta de outro titular gera;
    - a conta que fica negativa gera um só aviso, sem valor nem nome, e conta, saldo e lançamentos continuam iguais.
  - **Sem prova automatizada:** o agendamento de hora em hora dentro do processo do worker (`main.ts`), do qual só o laço e a verificação são testados, em separado; o volume de titulares e de marcas em produção; e a troca de senha com o provedor de identidade real.
- **US-091 / SESHAT-107:** RF-005, a parte de sessão da CA-001, RNF-026 e RNF-032, com INV-036, INV-041 e INV-042, conforme a ADR-065. Cada comportamento tem o teste que o verifica:
  - **API e banco** (`apps/api/test/session-management.integration.spec.ts`): duas instâncias da API com o mesmo PostgreSQL e um relógio controlado em cada uma. O caso de uso de autenticação é simulado por inteiro. A suíte verifica:
    - encerrar uma de duas sessões, que é recusada na próxima requisição em qualquer instância enquanto a outra continua ativa;
    - encerrar todas, inclusive a atual;
    - os limites de 30 minutos e de 12 horas, 1 ms antes e no instante exato, e a tolerância de 5 segundos entre relógios;
    - o encerramento simultâneo ao uso e entre duas sessões;
    - o 404 para sessão de outro titular, que continua ativa (INV-036);
    - um evento por mudança, com instante e correlação, e a recusa de alterá-lo (INV-041, RNF-032);
    - o 503 sem encerramento quando o evento não pode ser gravado;
    - a ausência de token, hash, `User-Agent` e IP na lista, nos eventos e nos logs da API (INV-042).
  - **Tela** (`apps/web/tests/e2e/sessions.e2e.ts`): respostas simuladas do servidor. A suíte verifica a sessão atual marcada, o dispositivo não identificado, os três encerramentos, a confirmação e o cancelamento de "encerrar todas", a ida para `/entrar`, a sessão terminada, as falhas com nova tentativa, o clique duplo com um só pedido, o foco nos avisos, o uso só com teclado e a largura de 320 px sem rolagem horizontal.
  - **Sem prova automatizada:** a jornada do navegador contra a API e o banco reais, o login com o provedor de identidade real, a trava, o bloqueio e o limite por origem do login junto com as sessões, e o anúncio por leitor de tela, do qual só o papel e o foco são verificados. A troca de senha (RNF-026) tem prova só do encerramento de todas as sessões no repositório (`prisma-opaque-session-repository.integration.spec.ts`), não do fluxo completo de recuperação. Tentativas de login recusadas não geram evento (ADR-065).
