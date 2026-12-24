# Seshat Finance — Registro de riscos e inferências de implementação

## 1. Objetivo

Este registro preserva decisões que não podem ser inferidas com segurança durante a execução do backlog. Um item aberto não interrompe histórias independentes; ele bloqueia somente o comportamento diretamente afetado.

## 2. Itens abertos

### RII-001 — Provedor de implantação

- **Estado:** parcialmente resolvido para a web; aberto para API, worker e operação de produção.
- **Referências:** ADR-011; US-099.
- **Risco:** escolher um provedor antes de verificar limites, portabilidade e requisitos operacionais criaria dependência prematura.
- **Decisão confirmada:** o projeto Vercel `agent-waiter` publica a interface web do Seshat Finance. Em 2026-09-25, seu Framework Preset foi alterado de `Other` para `Next.js` e o Root Directory para `apps/web`, mantendo habilitada a inclusão dos arquivos externos à raiz para as dependências do monorepositório. O preview da branch `codex/s11-transaction-list-filters` e o deploy de produção do commit `d521af8` ficaram `Ready`; a página inicial respondeu em ambos.
- **Limite atual:** essa configuração publica somente a web; não hospeda a API nem o worker, não define autenticação web e não comprova a operação completa do produto. Manter os três componentes portáveis e não incluir credenciais de provedor no repositório.
- **Decisão ainda necessária:** definir a implantação e os requisitos operacionais de API, worker e serviços associados, incluindo custos, limites e estratégia de produção.

### RII-003 — Validação local da migration PostgreSQL

- **Estado:** pendente por ambiente local.
- **Referências:** US-003; US-007; US-011.
- **Risco:** considerar a migration comprovada apenas pela validação estática do Prisma deixaria incompatibilidades reais sem teste.
- **Limite atual:** o schema passa em `prisma validate`, mas migration e seed não contam como verificados até rodarem no PostgreSQL isolado do Compose.
- **Condição de resolução:** iniciar o Docker Desktop, subir o serviço `postgres` e executar migration, seed e teste de integração sem usar outra instância local.

### RII-004 — Política de senha do cadastro

- **Estado:** decisão registrada em 10/10/2026; implementação de cadastro e recuperação em US-015.
- **Referências:** RF-001; RF-003; RNF-024; CA-001; US-013; US-015; ADR-032.
- **Decisão:** exigir pelo menos 12 caracteres para senhas novas de cadastro e recuperação. A API consulta a versão gratuita do Pwned Passwords com o prefixo de cinco caracteres do SHA-1 via k-anonymity e rejeita senhas comprometidas. Falha da consulta impede a gravação. Não depender do recurso de proteção contra senhas vazadas do Supabase, disponível apenas em planos pagos.
- **Limite:** o provedor continua responsável pelo armazenamento e pode aplicar regras adicionais; a API traduz `weak_password` para rejeição genérica. O login mantém compatibilidade com credenciais antigas sem impor mínimo estrutural antes da autenticação.

### RII-005 — Persistência e expiração da sessão web

- **Estado:** resolvido pela ADR-013 e implementado na US-014.
- **Referências:** RF-002; RF-005; RNF-026; RNF-027; US-014; US-016.
- **Decisão:** a API mantém sessões opacas próprias com cookie `__Host-`, duração absoluta de 12 horas, inatividade de 30 minutos e revogação no servidor. Tokens do Supabase não são enviados ao navegador. Ver ADR-013.
- **Verificação:** testes unitários de expiração e revogação e testes PostgreSQL de persistência de sessões. A recuperação de senha revoga todas as sessões locais do usuário conforme ADR-032.

### RII-006 — Política progressiva de limitação de autenticação

- **Estado:** decisão de origem registrada em 13/10/2026 para US-018; implementação e verificação em andamento.
- **Referências:** RNF-025; US-014; US-015; US-018; ADR-032.
- **Decisão:** login aplica bloqueio progressivo de 5 a 60 minutos após cinco falhas; pedidos de recuperação usam contagem própria e a mesma progressão após cinco pedidos por identidade normalizada. O estado compartilhado fica no PostgreSQL, com chave HMAC que não persiste e-mail em claro. A resposta pública de recuperação continua genérica inclusive quando limitada.
- **Decisão US-018:** a origem é o IP do socket recebido pela API Fastify com `trustProxy: false`; `X-Forwarded-For` do cliente não é confiável. O controle compartilhado no PostgreSQL usa HMAC do IP e contadores separados para falhas de login e pedidos de recuperação, com bloqueio após cinco eventos e progressão de 5 a 60 minutos. Antes de implantar atrás de proxy, é obrigatória configuração e verificação explícita de uma lista de IPs/CIDRs de proxies confiáveis. A descrição antiga de SESHAT-35 menciona progressão até 80 minutos; prevalece a política já aceita e implementada de 5 a 60 minutos.

### RII-007 — Catálogo monetário e política de arredondamento

- **Estado:** parcialmente decidido.
- **Referências:** RN-002; RNF-047; RF-071; US-021; US-022; US-069; INV-003 a INV-005.
- **Risco:** os documentos exigem precisão compatível com a moeda e arredondamento explícito, mas não definem o catálogo de moedas suportadas, a fonte das casas decimais nem os modos de arredondamento por operação.
- **Decisão aplicada à US-022:** novos registros de contas, movimentações e transferências pela API aceitam BRL, USD e EUR, todos com duas casas, conforme os critérios detalhados no Jira. `Currency` e `Money` continuam representando explicitamente a moeda e a escala dos dados históricos. Cotação manual registra par, taxa decimal textual exata, vigência, origem, autor e versões imutáveis; não converte nem altera saldos.
- **Decisão aplicada à US-024 (18/10/2026):** a divisão igual de um total monetário usa unidades inteiras da menor fração da moeda original. As parcelas anteriores truncam o quociente em direção a zero; a última recebe o resíduo integral, também para totais negativos. A operação de domínio aceita de 1 a 10.000 partes para impedir alocação ilimitada de memória. Esta regra comprova a reconciliação do principal em INV-005, sem definir cálculo de juros, conversão ou prévia de cartão, que permanecem nas histórias das operações correspondentes.
- **Decisão aplicada à Sprint 7 (16/11/2026, ADR-042):** juros e montante de parcelamentos e empréstimos são calculados em racional exato, sem arredondamento intermediário; somente o total final é arredondado para a escala da moeda com meio-para-cima (HALF_UP) e repartido pela regra RN-018. No cartão, o total da fórmula RN-020 é dividido em parcelas iguais. Em empréstimos, Price e SAC arredondam os juros de cada parcela com HALF_UP e a última parcela absorve a diferença para fechar o total.
- **Decisão ainda necessária:** aprovar catálogo versionado além dessas três moedas, matriz de arredondamento para conversões, rateios diferentes da divisão igual de um total fora da Sprint 7, apresentação, precedência entre cotações e comparação para ordenação por valor entre moedas diferentes.
- **Limite atual:** a consulta de saldos por conta e totais por moeda informa `conversion-policy-pending` no consolidado em BRL quando houver moeda diferente de BRL. Sem moeda estrangeira, soma BRL exatamente; com moeda estrangeira, não apresenta total convertido. Não somar moedas distintas nem usar cotação externa informativa para modificar valor financeiro. Filtros por conta, tipo, estado e intervalo explícito, com ordenação por data, permanecem independentes.
- **Decisão de escopo da US-021 (15/10/2026):** o aceite desta história cobre moeda obrigatória, aritmética exata entre valores da mesma moeda, rejeição de moedas incompatíveis e persistência Decimal sem perda de precisão. Divisão que precise arredondar, rateios, juros e apresentação arredondada pertencem às histórias das operações que os exigirem, após definição da matriz neste RII. Conversão contábil e cotação manual pertencem à US-022 e dependem de regra específica; não são aceitas implicitamente na US-021. Esta decisão não fecha a RII-007.
- **Decisão S11 (US-069 / SESHAT-85):** ao ordenar por valor, agrupar por código de moeda em ordem ascendente, aplicar a direção selecionada ao valor dentro de cada grupo e desempatar por identificador. Usar a mesma ordem no cursor de paginação. A ordenação preserva a moeda original e os totais por moeda.
- **Decisão provisória de US-017:** a preferência de moeda de apresentação aceita somente BRL até que o catálogo de apresentação e a conversão sejam definidos. A preferência não altera a moeda nem o valor dos registros de origem. O catálogo versionado e a política de arredondamento continuam pendentes neste RII.

### RII-008 — Semântica pública de restauração de conta

- **Estado:** decidido em 27/09/2026 (SESHAT-50) e aplicado na US-034.
- **Referências:** RF-017; RF-032; RF-090; RN-005; INV-009; INV-010; US-034.
- **Risco:** “restaurar” não distingue reativação de conta arquivada de recuperação da lixeira, o que pode alterar indevidamente sua participação nas listas e indicadores.
- **Decisão:** desarquivar e restaurar da lixeira são ações públicas distintas, com rótulos “Desarquivar” e “Restaurar da lixeira”. Restaurar da lixeira devolve o estado anterior (ativo ou arquivado). Vale para contas, lançamentos e transferências.
- **Aplicação na US-034:**
  - Enviar à lixeira um item que já está na lixeira, ou restaurar um item fora dela, é uma operação sem efeito: devolve o estado atual, sem nova versão, sem gravação e sem evento de auditoria. As demais transições inválidas continuam rejeitadas.
  - As listagens ordinárias de contas, lançamentos e transferências omitem a lixeira; ela é consultada pelo filtro explícito `lifecycle=trashed`.
  - Conta na lixeira: seus lançamentos permanecem intactos e no próprio estado; a conta sai das listagens ordinárias, e o saldo dela deixa de compor os totais exibidos, conforme o comportamento já existente. Restaurar a conta devolve sua participação sem alterar os lançamentos.

### RII-026 — Purga definitiva da lixeira após 30 dias

- **Estado:** decidido em 12/11/2026 pela opção (b) e implementado na US-034.
- **Referências:** RF-090; RNF-056; RF-088; INV-007 a INV-011; US-034, US-035.
- **Risco:** a purga física de itens na lixeira há mais de 30 dias conflita com a trilha de auditoria append-only e com as revisões de lançamento, que referenciam o lançamento com `ON DELETE RESTRICT`. Apagar o lançamento exigiria apagar ou desligar revisões, vínculos de reembolso, chaves de idempotência e pares de transferência, perdendo rastreabilidade exigida por RF-088.
- **Decisão necessária:** escolher entre (a) remoção física com anonimização prévia das revisões e manutenção apenas dos eventos de auditoria, (b) estado terminal “eliminado” sem remoção física, ocultando o item da lixeira, ou (c) remoção física completa, revendo a retenção da auditoria. Definir também a regra para itens com vínculos (transferência, reembolso, ajuste).
- **Decisão:** opção (b). A eliminação definitiva é um estado terminal (`eliminated_at`) sem remoção física. O lançamento continua armazenado com suas revisões, vínculos e eventos de auditoria, mas sai de toda leitura ordinária e da lixeira e não pode ser restaurado nem alterado.
- **Aplicação na US-034:**
  - **Eliminação manual (RF-090):** `POST /api/v1/transactions/:id/elimination` e `POST /api/v1/transfers/:id/elimination`, com confirmação reforçada: o corpo deve trazer o identificador do item. Na interface, a ação só é habilitada depois que a pessoa digita o identificador.
  - **Purga automática (RNF-056):** o worker elimina, a cada hora, os itens na lixeira há mais de 30 dias.
  - **Auditoria:** cada eliminação gera o evento `eliminated`. Na purga, o ator registrado é o sistema (`00000000-0000-0000-0000-000000000000`), em nome do titular.
  - **Elegibilidade:**
    - lançamento avulso sem reembolso vinculado e sem ajuste de saldo;
    - transferência sempre pelo par inteiro;
    - perna de transferência só pela transferência.
  - **Fora da elegibilidade:** itens com reembolso ou ajuste permanecem na lixeira, preservando o histórico financeiro, até que o vínculo seja resolvido por compensação, conforme a RII-014.
- **Reversão de lote (US-080):** em 24/12/2026, o product owner aprovou a mesma confirmação reforçada para reverter uma importação. O titular digita a quantidade de lançamentos, conferida no servidor. A reversão leva também os itens do lote que estavam na lixeira ([ADR-055](../decisions/0055-reversao-de-lote-de-importacao.md)).
- **Limite atual:** contas na lixeira não são eliminadas automaticamente. A eliminação de conta exige decidir o destino dos lançamentos dela.

### RII-009 — Captura e armazenamento de número de conta mascarado

- **Estado:** aberto.
- **Referências:** RF-015; RNF-023; RNF-031; princípio de minimização.
- **Risco:** o requisito não define se a API deve receber o número completo, somente os últimos dígitos ou uma máscara já pronta; receber ou persistir o valor bruto ampliaria desnecessariamente o dado financeiro sensível.
- **Decisão necessária:** definir o formato de entrada, a máscara canônica, a quantidade de dígitos preservados e se existe necessidade de armazenamento cifrado reversível.
- **Limite atual:** o campo não integra contratos nem persistência até a decisão; nenhuma API deve aceitar número de conta bruto.

### RII-010 — Catálogo inicial e exclusão de classificações

- **Estado:** decidido em 20/10/2026; implementação distribuída entre US-025 a US-027.
- **Referências:** RF-021 a RF-023; RN-013; US-025 a US-027.
- **Risco:** os requisitos não enumeram as categorias iniciais, não definem se o catálogo é global ou copiado por usuário e não determinam o efeito de excluir uma categoria, subcategoria, etiqueta ou centro de custo já utilizado. Inferir essas escolhas pode apagar referências históricas, impedir personalização ou tornar futuras atualizações do catálogo incompatíveis.
- **Decisão:** copiar por proprietário, de modo idempotente, a versão 1 do catálogo: `Receitas` com `Salário`, `Rendimentos` e `Outras receitas`; `Despesas` com `Moradia`, `Alimentação`, `Transporte`, `Saúde`, `Educação`, `Lazer` e `Outras despesas`. Cada cópia pertence ao usuário e pode ser personalizada. A instalação pode reutilizar itens próprios ativos com o mesmo nome e nível, mas não reativa itens arquivados; cria uma cópia ativa nesses casos. Mudanças futuras no catálogo exigem nova versão e migração explícita; não renomeiam automaticamente cópias existentes.
- **Ciclo de vida:** categorias, subcategorias, etiquetas e centros de custo podem ser arquivados e restaurados. Um item arquivado preserva vínculos históricos e não aceita novos; arquivar uma categoria raiz também torna suas subcategorias inelegíveis para novos vínculos. Repetir uma seleção que já contém uma etiqueta arquivada preserva o vínculo existente sem criar outro. Exclusão só é permitida quando não há vínculos financeiros nem descendentes, sem cascata. Nomes duplicados no mesmo nível e ciclos de hierarquia são rejeitados; para etiquetas e centros de custo, a unicidade por titular abrange itens ativos e arquivados, evitando colisão ao restaurar. Referências históricas nunca são removidas em cascata.

### RII-011 — Estado e preservação histórica de entidades

- **Estado:** decidido em 26/10/2026 para US-028.
- **Referências:** RF-024; RF-025; RN-014; US-028.
- **Risco:** o cadastro de pessoas, empresas e instituições exige um status, mas os requisitos não definem os estados permitidos, o estado inicial, as transições nem o efeito de desativar uma entidade já vinculada. Inferir essas regras pode ocultar vínculos válidos ou reescrever a interpretação do histórico financeiro.
- **Decisão aplicada em US-028:** estados públicos Ativa, Desativada, Mesclada e Eliminada/anonimizada. A criação inicia ativa; desativar preserva histórico e bloqueia novos vínculos; reativar restaura elegibilidade; mesclar redireciona vínculos futuros à principal com rastreabilidade. A eliminação só ocorre sem impedimentos financeiros, legais ou de auditoria, após painel de impacto.
- **Eliminação e retenção:** apresentar antes a contagem de vínculos e impedimentos ao titular. Qualquer vínculo financeiro ou relação de mesclagem impede a eliminação; a referência histórica nunca é removida em cascata. Uma retenção legal explícita, registrada no banco por operação administrativa, também impede a eliminação e a anonimização enquanto durar; não há comando público para o titular alterá-la. Entidade sem impedimentos entra no estado Eliminada por 30 dias, fica fora das seleções comuns e pode ser restaurada antes do fim desse prazo. A partir do dia 30, o worker verifica periodicamente as entidades devidas e anonimiza os campos identificadores de modo irreversível, mantendo somente identificador opaco, titular, estado, datas e metadados mínimos de auditoria sem dados pessoais. O worker depende de `DATABASE_URL` e deve permanecer ativo para cumprir o prazo. Essa regra aplica RN-046/RN-047 e a escolha do usuário de 26/10/2026; não apaga eventos de auditoria nem altera valores financeiros.
- **Vínculos:** um lançamento pode omitir entidade ou conter texto livre sem cadastro implícito. Vínculos antigos mantêm o identificador da origem após mesclagem; apenas novos vínculos são direcionados à entidade principal ativa. Mesclas cíclicas, entre titulares diferentes ou para destino inelegível são recusadas. Alterações cadastrais não reescrevem silenciosamente o histórico.

### RII-012 — Limites calendáricos das visões temporais

- **Estado:** resolvido para US-030; persistência em ADR-034.
- **Referências:** RF-067 a RF-069; CA-004; US-030.
- **Risco:** as visões diária, semanal e mensal não definem qual fuso converte o instante da movimentação em data civil, qual dia inicia a semana nem a convenção dos limites do período. Inferir esses pontos pode omitir ou duplicar movimentações próximas à meia-noite, à mudança de mês ou a transições de horário de verão.
- **Decisão:** usar o fuso IANA configurado no perfil do titular, com padrão `America/Sao_Paulo`, para converter instantes em datas civis. A semana começa no domingo. Cada período é convertido em intervalo semiaberto de instantes `[início, fim)`, com o fim calculado como o início civil do período seguinte no mesmo fuso. Ao mudar de fuso, o titular escolhe explicitamente entre reinterpretar os itens existentes no novo fuso ou aplicar o novo fuso somente aos novos itens; a escolha é persistida e auditável. Instantes permanecem em UTC e datas civis preservam sua natureza. Totais permanecem separados por moeda e usam aritmética Decimal. Decisão registrada em 27/09/2026 em SESHAT-46 e confirmada pelo usuário em 04/11/2026; substitui a regra provisória de semana iniciada na segunda-feira e de reagrupamento sem escolha aplicada na integração do PR #172.
- **Verificação:** cobrir períodos adjacentes, início de semana no domingo, viradas de mês, transições de horário de verão, validação IANA, as duas opções de mudança de fuso com persistência e auditoria, e ausência de soma entre moedas.
- **Complemento de 22/12/2026:** por decisão do product owner, as visões do período incluem as movimentações arquivadas, como o diário, as séries e o saldo (INV-010). A regra está no adendo da [ADR-034](../decisions/0034-fuso-por-movimentacao.md); a mudança no código está pendente.

### RII-013 — Conteúdo sensível e expiração da auditoria

- **Estado:** parcialmente aberto.
- **Referências:** RF-088; RF-089; RNF-023; RNF-032; INV-041; US-035; US-101; US-112.
- **Risco:** “valores relevantes” não define quais estados anteriores e posteriores podem ser armazenados, mascarados ou exibidos. Um payload genérico pode duplicar descrições, valores financeiros ou outros dados sensíveis e ampliar indevidamente o acesso. RNF-058 fixa retenção por 12 meses ou até a eliminação da conta, mas a exceção por investigação de segurança ainda exige uma autorização documentada e um processo operacional verificável.
- **Decisão necessária:** aprovar uma lista permitida por ação e recurso, regras de mascaramento, visibilidade por papel em contextos compartilhados e o processo de expiração ou anonimização, inclusive para a exceção de investigação de segurança.
- **Decisão parcial (27/09/2026, SESHAT-51):** a lista permitida é ator, titular ou contexto, instante UTC, ação, tipo e id do recurso, resultado, código de erro e correlação. São proibidos valores, descrições, números de conta, e-mails, tokens, anexos e snapshots. A trilha é append-only com detecção de adulteração.
- **Aplicação na US-035 ([ADR-036](../decisions/0036-cadeia-de-hash-da-auditoria-financeira.md)):**
  - cadeia SHA-256 por titular;
  - campos `result`, `error_code` e `correlation_id`;
  - consulta e verificação somente pelo próprio titular, em `GET /api/v1/audit-events` e `GET /api/v1/audit-events/verification`, limitadas aos campos permitidos.
- **Limite atual:** não armazenar snapshots, descrições ou valores. A visibilidade por papel em contextos compartilhados continua reservada para US-112, e a expiração e anonimização para US-101. Tentativas que falharam não são registradas, porque a transação é desfeita.

### RII-014 — Semântica do reembolso vinculado

- **Estado:** aberto.
- **Referências:** RF-026; RF-034; RN-011; RN-042; US-036.
- **Risco:** os requisitos determinam que o reembolso ou estorno seja vinculado à despesa original e reduza seu valor líquido, mas não definem se uma despesa admite um ou vários vínculos, se os valores podem ser parciais, se o total acumulado pode superar a despesa nem quais compatibilidades de moeda e conta são obrigatórias. Também não especificam o efeito de editar, arquivar, mover para a lixeira ou restaurar qualquer um dos lançamentos. Inferir essas regras alteraria saldos e indicadores financeiros e poderia produzir vínculos inconsistentes.
- **Decisão aplicada:** uma despesa aceita zero ou mais reembolsos parciais ou integrais, inclusive antecipados à sua efetivação. O reembolso é receita separada vinculada por padrão; o usuário configura apenas a apresentação entre receita separada e compensação da despesa, sem alterar o lançamento original. A soma de reembolsos ativos não supera a despesa, ambos usam a mesma moeda e a conta de entrada é escolhida pelo usuário entre contas ativas.
- **Ciclo de vida:** o valor líquido é bruto menos reembolsos ativos. Correção ou cancelamento de reembolso ocorre por lançamento compensatório vinculado, parcial ou integral, com motivo e auditoria; não há edição destrutiva nem exclusão. Arquivar, enviar à lixeira ou restaurar preserva os vínculos e ajusta o cálculo conforme os itens ativos. Purga definitiva exige resolver os vínculos por compensação ou desvinculação auditada.
- **Limite atual:** implementar modelo de vínculo, limites transacionais, contratos, cálculo de apresentação configurável, comportamento de ciclo de vida e testes de invariantes antes de publicar o fluxo.

### RII-015 — Materialização do ciclo do cartão

- **Estado:** decidido; aplicado em US-038 (ADR-037).
- **Referências:** RF-038; RF-043; RN-022; RN-024; US-038; US-039; US-040; US-042.
- **Risco:** os requisitos pedem dias de fechamento e vencimento, mas não definem como materializá-los em meses que não possuem o dia configurado, se fins de semana ou feriados deslocam datas, nem como determinar o mês de vencimento quando o fechamento é posterior ao vencimento no calendário civil. Inferir essas regras pode associar compras à fatura errada, antecipar obrigações ou classificar uma fatura como vencida indevidamente.
- **Decisão aplicada:** sem fechamento ou vencimento configurado, usar o último dia do mês e avisar que a configuração está pendente; dia configurado inexistente no mês vale o último dia. Fechamento segue o dia configurado no cartão. Se o vencimento for igual ou anterior ao fechamento, pertence ao mês seguinte. Vencimento em fim de semana ou feriado é postergado ao primeiro dia útil, considerando feriados nacionais, segunda e terça de Carnaval, 31/12 e feriados estaduais e municipais do local configurado pelo titular, a partir de fonte versionada (28/09/2026 e 13/11/2026). O ciclo é semiaberto na data civil do fuso do titular; por padrão, compra no dia de fechamento entra na próxima fatura, mas o titular pode configurar o cartão para incluí-la na fatura que fecha.
- **Limite atual:** o dataset cobre UFs e capitais; demais municípios dependem de feriados declarados pelo titular. AL 30/11, PE 24/06 e as transferências do Acre aguardam confirmação de fonte. Atribuir compras e formar faturas seguem em US-039 e US-040, que devem gravar as datas de cada fatura.

### RII-016 — Semântica dos dados de posição de investimento

- **Estado:** decidido em 26/11/2026 e registrado no [ADR-044](../decisions/0044-investimentos-manuais.md).
- **Referências:** RF-051; RF-052; RN-034; RN-037; US-054 a US-057; INV-028; INV-029.
- **Risco:** quantidade, preço médio, taxa, impostos e liquidez não têm unidade, escala, periodicidade ou formato canônicos definidos. Tratar preço médio como dinheiro arredondado à menor fração da moeda, por exemplo, pode perder precisão no custo de uma posição; interpretar taxa ou imposto como percentual em vez de valor pode distorcer patrimônio e rentabilidade.
- **Decisão necessária:** definir precisão e unidade da quantidade por tipo de ativo, precisão e moeda do preço unitário, semântica e periodicidade de taxas e impostos, representação da liquidez e regras de arredondamento para custo e valor atual.
- **Decisão:** quantidade em decimal textual com escala por tipo e preço unitário com até 8 casas, arredondando só o resultado final com meio-para-cima (RN-072). Taxa e imposto pagos são eventos monetários; taxa contratada e indexador são descritivos (RN-073). Aporte e resgate com conta criam transferência interna vinculada (RN-073). Valor atual informado é versionado e o patrimônio em BRL usa a cotação manual vigente, sem tratar valor sem cotação como zero (RN-074, RN-075, INV-049).
- **Limite atual:** atualização automática, cotações de mercado e proveniência seguem fora do MVP (RF-056, RN-036).

### RII-017 — Idempotência de comandos financeiros compostos

- **Estado:** decidido em 28/09/2026 (SESHAT-48/49) e registrado no [ADR-035](../decisions/0035-idempotencia-de-comandos-financeiros.md). Implementado para transferências na US-032 e para ajustes na US-033; a suíte consolidada de invariantes (US-037) segue pendente.
- **Referências:** RNF-049; INV-007 a INV-011; US-032, US-033, US-037.
- **Risco:** transferências e ajustes são persistidos atomicamente, mas os casos de uso geram novos identificadores em cada requisição. Se a gravação tiver sucesso e a resposta se perder, repetir o mesmo `POST` pode criar outro par ou outro ajuste. A restrição de unicidade dos identificadores internos e o teste de duas inserções com o mesmo identificador não comprovam idempotência de tentativas HTTP distintas.
- **Decisão necessária:** definir chave de idempotência fornecida pelo cliente, escopo por proprietário e operação, prazo de retenção, comparação do conteúdo da requisição, resposta para a mesma chave com conteúdo diferente, comportamento durante execução concorrente e resposta a uma repetição depois de alterações no ciclo de vida do registro. A reserva da chave, os registros financeiros e a auditoria devem ser gravados na mesma transação.
- **Decisão:** `Idempotency-Key` UUID v4 obrigatória, única por titular e operação; hash SHA-256 do conteúdo normalizado e resposta gravados na mesma transação da escrita e da auditoria; repetição idêntica por 24 horas devolve a resposta original, inclusive após mudança de ciclo de vida; conteúdo divergente ou execução concorrente retorna 409 sem escrita; falha antes do commit libera a chave.
- **Limite atual:** `POST /api/v1/transfers` (US-032) e `POST /api/v1/accounts/:accountId/balance-adjustments` (US-033) são idempotentes por requisição. Não há política de repetição implícita, baseada apenas em valores ou intervalo de tempo, pois dois eventos legítimos podem ter dados iguais. No ajuste, a repetição é verificada antes de recalcular o saldo, de modo que uma repetição idêntica devolve o ajuste original mesmo que o saldo já tenha mudado; saldo informado igual ao saldo atual continua sendo rejeitado com 400, sem lançamento e sem consumir a chave.
- **Delimitação de contrato:** a US-009 verifica REST v1, validação e OpenAPI sem anunciar `Idempotency-Key` como implementado. O contrato HTTP de chave e repetição para transferências será definido e implementado na US-032 (SESHAT-48). A idempotência de outros comandos permanece sob seus próprios requisitos e decisões.

### RII-018 — Semântica de metas e reservas

- **Estado:** decidido em 17/11/2026 e registrado no [ADR-043](../decisions/0043-metas-contribuicoes-e-reservas.md); orçamentos pendentes de confirmação na US-052.
- **Referências:** RF-047 a RF-050; RN-031 a RN-033; US-049 a US-053.
- **Risco:** alvo, valor inicial, contas associadas, contribuições e prazo não definem compatibilidade de moeda, cardinalidade das contas, fontes elegíveis de contribuição nem fuso do prazo. Inferir essas regras pode contar saldo duas vezes, aceitar progresso em moeda incompatível ou antecipar uma situação vencida.
- **Decisão necessária:** aprovar moeda e conversão, associação de contas, fontes e limites de contribuição, e semântica calendária do prazo e situação da meta.
- **Decisão:** origens elegíveis são receitas e entradas de transferência (RN-068); conta pode servir a várias metas por fatias cuja soma não supera o saldo (RN-069); prazo é data civil no fuso do perfil e a situação é calculada (RN-070); reserva acima do saldo é recusada na declaração e, se o saldo cair depois, é mantida com aviso (RN-071). Conversão de progresso é só de apresentação (INV-047).
- **Limite atual:** a classificação de conta existente permanece independente e não é apresentada como reserva ou meta por inferência. As regras de orçamento (inclusão de compras de cartão no realizado e sobreposição) aguardam confirmação no início da US-052.

### RII-019 — Semântica de empréstimos e pagamentos parciais

- **Estado:** decidido em 28/09/2026 e 16/11/2026; aplicado na Sprint 7 (ADR-042).
- **Referências:** RF-035; RN-018 a RN-021; US-044 a US-047.
- **Risco:** empréstimos não definem a ordem de apropriação de pagamentos parciais entre juros e principal, tratamento de atraso, quitação antecipada, renegociação e vencimentos em meses curtos. Inferir essas regras altera saldo pendente e juros apresentados.
- **Decisão aplicada:** o calendário geral reutiliza o RII-015: dia inexistente vale o último dia do mês e vencimento em fim de semana ou feriado do local do titular é postergado ao primeiro dia útil; cada contrato ou parcela pode substituir a regra por "sem ajuste", e o atraso começa no dia civil seguinte à data efetiva. Perfis de amortização: constante (Price), decrescente (SAC) e crescente (parcelas informadas pelo usuário que fecham o total). Pagamento parcial aloca primeiro a parcela vencida mais antiga e, nela, multa → juros → principal, com substituição permitida no evento. Excedente exige classificação explícita (`extra-amortization` ou `receivable-credit`) em empréstimos e continua recusado em faturas de cartão. Quitação antecipada registra valor e desconto declarados e mantém as parcelas futuras visíveis como quitadas; renegociação encerra o contrato como renegociado e cria um novo vinculado; correção usa reversão auditável; saldo organizacional negativo é permitido.
- **Limite atual:** conversão de taxa entre periodicidades e juros de mora diários não são inferidos; a periodicidade da taxa deve coincidir com a do cronograma (mensal).

### RII-020 — Semântica civil das recorrências e dos eventos futuros

- **Estado:** decidido em 30/11/2026 e registrado no [ADR-045](../decisions/0045-recorrencias-e-eventos-futuros.md); aplicado nas US-059 a US-064. As notificações de vencimento foram decididas em 22/12/2026 (RII-023, [ADR-054](../decisions/0054-notificacoes-internas.md)) e implementadas na US-087 (ADR-068).
- **Referências:** RF-036, RF-037, RF-057 a RF-063; RN-027 a RN-030; US-059 a US-064; INV-020, INV-021, INV-023 e INV-024.
- **Risco:** as regras não definem o fuso horário autoritativo, a ancoragem de uma recorrência mensal em meses curtos, o primeiro dia da semana, a interpretação de recorrências personalizadas nem os limites inclusivos de início, fim e quantidade de ocorrências. Também não determinam se o prazo de 14 dias para arquivamento de evento opcional usa data civil ou instante. Inferir essas regras pode gerar, omitir ou arquivar projeções em datas diferentes das declaradas pelo usuário.
- **Decisão necessária:** aprovar o modelo de tempo civil, as regras de ajuste de dia inexistente, a semântica de cada frequência e recorrência personalizada, os limites de início/fim/contagem e o critério temporal para vencimento e arquivamento. A confirmação de um evento também depende da política de idempotência do RII-017.
- **Decisão:** fuso IANA do perfil copiado para a regra ou o evento no cadastro; ocorrências calculadas a partir da âncora; dia inexistente usa o último dia válido, com opção de omitir; semana começa no domingo; "personalizada" é a cada N dias, semanas, meses ou anos; início, fim e quantidade inclusivos; projeção calculada na leitura no horizonte `[hoje, hoje + 12 meses)`; opcional vencido sai da lista ativa após 48 horas e tem o arquivo persistido após 14 dias; obrigação vencida permanece pendente; confirmação declarada segue a idempotência do ADR-035.
- **Evidência da Sprint 10:** [matriz 19](../quality/19-matriz-de-rastreabilidade-s10-recorrencias.md), PRs #217 a #220, #222 e #223; propriedades 8/8, integração PostgreSQL 15/15 e 51/51 mutantes eliminados na US-064. A linha RF-086/CA-011 ficou bloqueada pelo RII-023 na sprint; a decisão de 22/12/2026 a libera para as US-086 e US-087.
- **Limite atual:** não materializar ocorrências; parcelas e metas não entram na projeção até os RII-015 e RII-019; notificações de vencimento seguem as ADR-054 e ADR-068; a purga após três meses fica para a US-101.
- **Decisão de escopo da US-020 (18/10/2026):** o aceite do saldo contábil nesta história cobre saldo inicial e lançamentos efetivos elegíveis, sem criar um modelo provisório de projeções. A prova de que eventos projetados não alteram o saldo efetivo fica na US-059, quando o modelo de projeções existir; esta decisão não fecha a RII-020.

### RII-021 — Contrato de portabilidade e datas da exportação

- **Estado:** decidido. A matriz foi autorizada em 06/10/2026 e está no [ADR-060](../decisions/0060-contrato-de-exportacao-portatil.md); o product owner aprovou as regras de conteúdo em 24/12/2026.
- **Referências:** RF-081 a RF-084; RN-045, RN-076 a RN-080; US-082 a US-085; INV-035.
- **Risco:** os requisitos fixavam CSV UTF-8 separado por vírgula e datas no padrão brasileiro, mas não definiam as entidades e os campos de cada exportação, a versão e a estrutura do JSON, a ordenação, a forma de valores e nulos, nem o fuso das datas. Inferir esse contrato podia gerar arquivos não importáveis, expor campos não autorizados ou deslocar registros no tempo.
- **Decidido (matriz):** o product owner autorizou definir a matriz versionada a partir dos requisitos. O JSON v1 é o formato canônico: UUIDs com relações fechadas, dinheiro como texto decimal com moeda ISO, datas civis ISO, instantes UTC, nulos explícitos, fuso IANA e filtros registrados. O CSV é derivado, em UTF-8 e RFC 4180, com colunas brasileiras ao lado das ISO.
- **Decidido (disposição do XLSX):** o product owner registrou em 29/09/2026, em comentário da SESHAT-99 (id 10156), que o XLSX é uma visão tabular derivada, com abas por entidade como padrão e um resumo de versão, geração, zona IANA e filtros. A descrição da mesma história traz a tabela única como opção explícita. O RF-084 foi atualizado, e a [ADR-061](../decisions/0061-visao-xlsx-da-exportacao.md) detalha a visão.
- **Decidido (exibição no XLSX):** o mesmo comentário registra que os valores são exibidos em pt-BR, preservando o contrato técnico quando aplicável. Ele não define como: a forma adotada faz parte da RN-080.
- **Decidido em 24/12/2026 (RN-076 a RN-079):** arquivados entram por padrão; a lixeira só a pedido, com a contagem do que ficou de fora; recusa acima de 200 mil registros, sem truncar; documento da entidade mascarado; textos com cara de fórmula neutralizados no CSV; e-mail e telefone da entidade completos, como exceção explícita à RN-056; data que o filtro de período usa em cada conjunto, conforme a tabela do ADR-060. As preferências de aviso entram no contrato v1, e o titular pode excluir uma exportação antes do prazo.
- **Decidido (RN-080, XLSX):** o product owner aprovou em 24/12/2026 recusar o arquivo inteiro, sem cortes, quando uma célula, uma aba ou o arquivo passa dos limites do Excel; uma coluna numérica por moeda nas abas, com o valor exato ao lado; e valores só como texto na tabela única e nas abas de hipóteses e totais de cenários. O código da US-083 já aplica essas regras.
- **Limite atual:** a US-085 traz a geração em segundo plano e o download ([ADR-062](../decisions/0062-exportacao-assincrona-e-download.md)), desligados por configuração na API e no worker. Só podem ser ligados em produção quando a emissão do link pedir a senha do titular. Os grupos familiares ficam fora até a RII-022.

### RII-022 — Convites e saída de grupos familiares

- **Estado:** aberto.
- **Referências:** RF-009, RF-014; RN-049 a RN-053; US-102 a US-105; CA-019.
- **Risco:** convite, aceite e saída não definem destinatário elegível, expiração, reenvio, revogação, limite de convites simultâneos nem o comportamento de um convite quando a identidade ainda não existe. Também não definem a experiência de saída quando a pessoa possui papéis ou registros compartilhados, além da proibição já estabelecida para o último proprietário. Inferir esses fluxos pode conceder associação à pessoa errada ou deixar acesso ativo após uma remoção.
- **Decisão necessária:** aprovar o identificador do convidado, validade e revogação do convite, regras de reenvio e aceite, transições de papéis na entrada e na saída, e a auditoria mínima permitida para esses eventos.
- **Limite atual:** implementar apenas a criação de um grupo sem metadados adicionais e a associação atômica do ator autenticado como proprietário. Não publicar convite, aceite, remoção, saída, transferência de propriedade ou contas compartilhadas até a decisão.

### RII-023 — Semântica e ciclo de vida das notificações internas

- **Estado:** decidido em 22/12/2026 e registrado no [ADR-054](../decisions/0054-notificacoes-internas.md); implementado nas US-086 (ADR-067) e US-087 (ADR-068), inclusive a parte notificável da US-063 (SESHAT-79). Faltam só os avisos de segurança, conforme o limite atual abaixo.
- **Referências:** RF-085 a RF-087; RN-054 a RN-056; US-086; US-087.
- **Risco:** os requisitos pedem uma central e preferências de notificações, mas não definem o catálogo e o versionamento dos tipos de alerta, seus estados de leitura, ocultação ou arquivamento, os padrões de preferência, quais avisos financeiros ou de segurança são críticos e não podem ser desativados, nem as regras de deduplicação, reemissão, retenção, mascaramento e vínculo com o evento de origem. Inferir essas regras pode silenciar um aviso crítico, duplicar alertas, reter conteúdo financeiro sensível ou apontar para um recurso que a pessoa não pode mais acessar.
- **Decisão necessária:** aprovar tipos e severidades, estados e transições, padrões de preferência, avisos obrigatórios, deduplicação e reemissão, prazo de retenção, conteúdo permitido e mascaramento, autorização para o recurso vinculado e comportamento depois de arquivar, restaurar ou remover a origem.
- **Decisão:** quatro tipos (saldo negativo, fatura de cartão, obrigação e meta); "próximo" significa 3 dias antes; estados não lida e lida; retenção de 90 dias; texto sem valores financeiros; avisos de segurança sempre ligados e tipos organizacionais desligáveis. Deduplicação, reemissão, padrões, mascaramento e comportamento da origem estão no ADR-054 como definição técnica, não decidida pelo product owner.
- **Limite atual:** a lista de eventos que geram aviso de segurança ainda não foi aprovada; não criar avisos desse tipo por inferência. A auditoria financeira append-only existente permanece independente e não deve ser usada como central de notificações por inferência.

### RII-024 — Vulnerabilidades transitivas da linha atual do Prisma

- **Estado:** aberto; prioridade alta de segurança.
- **Referências:** RNF-033; RNF-057; US-093.
- **Risco:** em 25/09/2026, `pnpm audit --prod --audit-level=high` identifica vulnerabilidades altas em `deepmerge-ts@7.1.5` e `mysql2@3.15.3`, dependências transitivas de `prisma@7.10.0` e `@prisma/client@7.10.0`. As versões corrigidas exigem, respectivamente, `deepmerge-ts >=8.0.0` e `mysql2 >=3.22.0`; a linha `@prisma/*@7` disponível permanece em 7.10.0. Forçar substituições transitivas de versão maior sem compatibilidade declarada pelo fornecedor pode quebrar geração, migração ou execução do cliente de banco.
- **Decisão necessária:** aprovar uma versão de Prisma que remova as dependências vulneráveis, ou uma exceção temporal de risco com escopo, compensações, responsável, prazo de revisão e critério de encerramento. A decisão deve considerar se o caminho vulnerável é alcançável na implantação e a compatibilidade dos adaptadores e do esquema.
- **Limite atual:** não declarar RNF-033 atendido por um gate bloqueante enquanto a auditoria alta falha. Não usar `pnpm.overrides` para elevar dependências transitivas fora da compatibilidade publicada do Prisma. Manter a evidência da auditoria e reavaliar a cada atualização de Prisma ou liberação.

## 3. Itens resolvidos

Mover um item para esta seção somente com evidência verificável, preservando o identificador e registrando commit, teste ou documento que o resolveu.

### RII-025 — Proteção obrigatória de merge

- **Estado:** resolvido em 08/10/2026 por decisão do responsável de tornar o repositório público.
- **Referências:** US-004; RNF-050/RNF-051/RNF-054; ET-001/ET-006.
- **Histórico:** em 06/10/2026, a API de proteção de `main` retornou HTTP 403 para o repositório privado no plano então disponível.
- **Decisão e controle:** `Pires3108/SeshatFinance` passou a público. A proteção de `main` exige pull request e check `quality` verde, atualizado com a base (`strict: true`), inclusive para administradores; force push e exclusão estão desativados.
- **Evidência:** o CI do PR #130 passou no commit `694fe15` (run `37777398352`). O PR temporário #146 alterou a versão de TypeScript sem atualizar o lockfile; o check `quality` falhou no commit `1468141` e o GitHub retornou `mergeStateStatus=BLOCKED`. O PR de teste foi fechado sem merge. A configuração de proteção retornou `required_status_checks.contexts=["quality"]`, `strict=true` e `enforce_admins.enabled=true`.

### RII-002 — Exposição HTTP do perfil antes da identidade autenticada

- **Estado:** resolvido.
- **Referências:** RF-006; US-009; US-016; US-017.
- **Evidência:** o guard Bearer resolve o ator no provedor de identidade; os endpoints `GET` e `PATCH /api/v1/users/me/profile` derivam o identificador exclusivamente desse ator e possuem testes contra seleção pelo navegador.
- **Decisão aplicada:** nenhum identificador de usuário faz parte do corpo ou dos parâmetros públicos do perfil.
