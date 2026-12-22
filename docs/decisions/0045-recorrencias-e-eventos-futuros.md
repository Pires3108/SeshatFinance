# ADR-045 — Recorrências, eventos futuros e confirmação declarada

**Status:** aceita para a Sprint 10 em 30/11/2026.

**Referências:** RF-036, RF-037, RF-057 a RF-061, RF-063, RF-086; RN-001, RN-025 a RN-028, RN-030; RNF-005, RNF-044, RNF-048, RNF-049, RNF-057; CA-010, CA-011; INV-020, INV-021, INV-023, INV-024; RII-012, RII-015, RII-017, RII-019, RII-020, RII-023; ADR-034, ADR-035, ADR-036, ADR-044; US-059 a US-064.

## Contexto

O RII-020 impedia persistir regras de recorrência, calcular vencimentos e converter ocorrências projetadas em lançamentos. Os requisitos não definiam:

- o fuso que decide as datas;
- o que acontece com um dia que não existe no mês;
- o primeiro dia da semana;
- o que é uma recorrência "personalizada";
- se início, fim e quantidade são inclusivos;
- quando um evento opcional vencido sai da lista.

Os documentos também divergiam no prazo de arquivo. As histórias US-061 e US-063 falam em 48 horas. Já RN-028 e RNF-057 falam em 14 dias.

As decisões do titular do produto de 30/11/2026 fecham essas lacunas. A Seshat Finance só registra informações. Uma recorrência ou um evento futuro nunca executa pagamento, transferência ou recebimento. Confirmar uma ocorrência só registra a declaração do usuário de que o fato aconteceu fora da aplicação (RN-001, RN-025).

## Decisão

### Regras de recorrência (RF-036, US-059)

- Uma regra de recorrência é do titular. Ela tem os mesmos campos essenciais de um lançamento:
  - tipo (receita ou despesa);
  - valor `Money` com moeda explícita;
  - descrição;
  - conta, categoria, subcategoria, centro de custo e contraparte, todos opcionais e autorizados;
  - obrigatoriedade (`obrigatória` ou `opcional`).
- As frequências são diária, semanal, quinzenal (14 dias), mensal, anual e personalizada.
- **Personalizada** é "a cada N dias, semanas, meses ou anos", com N ≥ 1.
- A regra tem data de início e, no máximo, um limite: data final ou quantidade de ocorrências. Sem limite, ela continua indefinidamente, mas a projeção sempre se limita ao horizonte.
- **Os limites são inclusivos.** A data de início é a primeira ocorrência. A data final conta, se cair numa ocorrência. A quantidade N gera no máximo N ocorrências.
- **Fuso:** a regra guarda o fuso IANA do perfil no momento em que é cadastrada. O padrão é `America/Sao_Paulo` (RNF-005, ADR-034). Mudar o fuso do perfil depois não move as ocorrências já definidas.
- **Âncora:** toda ocorrência é calculada a partir da data de início, como início + n × passo, e nunca a partir da ocorrência anterior. Assim, uma regra mensal do dia 31 volta ao dia 31 em março, depois de fevereiro.
- **Dia inexistente:** em regras mensais e anuais, o padrão é usar o último dia válido. Por exemplo, o dia 31 vira 28 ou 29 de fevereiro, e 29/02 vira 28/02 nos anos não bissextos. A regra pode escolher **omitir** essas datas.
- **A semana começa no domingo.** Isso vale para agrupar a projeção por semana. Regras semanais repetem o dia da semana da data de início.
- Combinações impossíveis são recusadas (422) antes de gravar. Exemplos: data final antes do início, data final e quantidade juntas, N < 1, quantidade < 1.

### Versão, edição e pausa (RF-036)

- Editar, pausar ou retomar uma regra "a partir da data D" cria a versão v+1, que vale de D em diante. A versão anterior continua valendo para as datas antes de D. Cada data civil pertence a uma única versão.
- A edição usa controle de concorrência pela versão (`If-Match`). Uma versão desatualizada recebe 409.
- **Pausa:** as datas dentro da pausa não aparecem na projeção. A quantidade de ocorrências conta todas as datas da série, inclusive as pausadas. Por isso, o fim da série não depende de quando o usuário pausou.
- Alterar uma regra nunca altera lançamentos já confirmados.
- Uma regra pode ser encerrada ou ir para a lixeira. Nos dois casos, ela deixa de gerar ocorrências futuras. Confirmações já feitas continuam.

### Projeção (RF-037, RF-057, RF-058, RN-026, RN-030, US-060)

- **As ocorrências são calculadas na leitura pelo domínio.** Não há tabela de ocorrências materializadas nem job de materialização. Só as resoluções do usuário são gravadas: confirmação, descarte e reagendamento.
- A identidade de uma ocorrência é estável e opaca:
  - de recorrência: regra + versão + data civil;
  - de evento futuro: o próprio evento.
- **Fontes na Sprint 10:** recorrências e eventos futuros cadastrados. Parcelas de cartão e empréstimo e metas com rotina ficam fora até o fechamento dos RII-015 e RII-019. Nada é inferido do histórico.
- **Horizonte:** `[hoje, hoje + 12 meses)`, em datas civis no fuso do perfil, com relógio injetado. Uma consulta com fim além do horizonte recebe 422. Um intervalo dentro dele é atendido.
- Ocorrências projetadas nunca entram no saldo contábil, em fatura realizada, em orçamento realizado nem no patrimônio atual (INV-020).

### Eventos futuros (RF-059, US-061)

- Um evento futuro é uma hipótese explícita com os mesmos campos essenciais de um lançamento e com a obrigatoriedade.
- O vencimento pode ser:
  - uma data civil;
  - uma data com instante;
  - nenhum: o evento fica sem data.
- O evento guarda o fuso IANA do momento do cadastro.
- Cadastrar, editar ou reagendar um evento não cria lançamento e não altera saldo.
- O ciclo de vida é `ativo`, `arquivado` ou `lixeira`, com auditoria em cada transição.

### Vencimento e arquivo (RF-061, RF-063, RN-028, RNF-057, US-063)

**Quando uma ocorrência vence**

- Se tem instante, vence no instante previsto.
- Se tem só data, vence no início do dia seguinte, no fuso da regra ou do evento.

**Obrigatória vencida**

- Continua pendente e visível na lista ativa até ser confirmada, reagendada ou descartada pelo usuário.
- Aparece em vermelho e também com o rótulo textual "Vencida", para não depender só da cor (RNF-044).
- Não é arquivada por tempo (INV-024).
- A lista de pendências inclui as obrigações vencidas desde o início da regra ou do evento. Essa lista é paginada.

**Opcional vencida**

- **Sai da lista ativa 48 horas depois do vencimento** e passa a aparecer entre os arquivados.
- **Aos 14 dias do vencimento**, o worker grava o estado `arquivado` do evento futuro, com execução idempotente e relógio injetado.
- As ocorrências opcionais de recorrência não são gravadas. Elas são classificadas como arquivadas na leitura, pela mesma regra.
- **Sem data:** nunca expira por tempo.

**Retenção e ações**

- A purga dos arquivados após três meses (RNF-057) fica para a US-101.
- Os arquivados podem ser consultados, restaurados, reagendados e descartados (RF-063).
- Reagendar aceita datas de hoje em diante, dentro do horizonte. A identidade da ocorrência não muda.
- Descartar não tem efeito em saldo.

### Confirmação declarada (RF-037, RF-060, RN-027, US-062)

- A confirmação é sempre um ato explícito do usuário, feito num formulário pré-preenchido e editável. Nenhum job, worker ou sugestão de extrato confirma sozinho.
- **Endpoint:** `POST /api/v1/forecast-occurrences/{occurrenceId}/realization`. Ele exige `Idempotency-Key` e segue a política do ADR-035 (que fecha a parte do RII-017 necessária aqui):
  - a mesma chave com o mesmo conteúdo, dentro de 24 h, devolve a resposta original;
  - conteúdo divergente ou execução concorrente recebe 409 sem escrita.
- **Gravação:** numa única transação, o sistema:
  1. reserva a chave;
  2. trava a regra ou o evento;
  3. confere que a data é uma ocorrência válida e ainda não resolvida;
  4. grava o lançamento efetivo, a resolução vinculada e a auditoria em cadeia (ADR-036);
  5. guarda a resposta.
- Uma restrição única no banco garante no máximo um lançamento por ocorrência (INV-021). Uma falha no meio deixa a ocorrência projetada.
- **O lançamento confirmado é uma receita ou despesa comum.** Ele conta no saldo, em receitas, despesas e orçamentos, como qualquer lançamento.
  - Valor, data e classificação podem ser corrigidos no formulário, sem reescrever a regra.
  - A resolução guarda uma cópia do valor projetado, para auditoria.
- O lançamento só muda pela ocorrência. As rotas de lançamento respondem 409 para ele, como no lançamento vinculado do ADR-044.
- **Desfazer:** `DELETE …/realization` manda o lançamento para a lixeira e devolve a ocorrência para pendente, na mesma transação. Restaurar esse lançamento pela lixeira recebe 409.
- Mensagens e contrato dizem "registrar que aconteceu". Nunca sugerem que a plataforma pagou, transferiu ou recebeu.

### Avisos (RF-086, CA-011)

- Nesta sprint, o aviso é só o estado e o rótulo na interface: pendente, "Vencida" e arquivado.
- Não há persistência de notificações, gatilhos nem central de notificações. Isso depende do **RII-023**, que continua aberto.
- A parte "notificável" do CA-011 e da US-063 fica registrada como bloqueada até essa decisão.

### Fronteiras exatas (decisões técnicas de 30/11/2026)

- **Tempo decorrido:** as 48 horas e os 14 dias são contados em tempo decorrido a partir do instante de vencimento, e não em dias civis. Numa troca de horário de verão, o arquivo acontece 48 h reais depois do vencimento.
- **No instante exato:** o estado muda no instante exato do limite (`agora >= vencimento + 48 h`). Um milissegundo antes, o evento ainda está na lista ativa.
- **Fim do horizonte:** é `hoje + 12 meses`, com o mesmo ajuste de último dia válido. Se hoje é 29/02/2028, o fim é 28/02/2029, exclusivo.
- **Consulta da projeção:** usa `from` inclusivo e `to` exclusivo, em datas civis. Um `to` depois do fim do horizonte recebe 422.
- **Pendências:** a lista de pendências fica fora do horizonte. Ela tem paginação própria e não usa o limite de 12 meses.
- **`If-Match`:** sem o cabeçalho, uma edição, pausa, retomada ou mudança de ciclo de vida recebe 428. Com uma versão desatualizada, recebe 409.
- **Agenda imutável:** a data de início, o fuso, a frequência, o intervalo, a unidade e a regra de dia inexistente não mudam numa edição (422). Para mudar, o usuário encerra a regra e cria outra. Isso mantém a contagem pelo índice da série, e a quantidade continua gerando no máximo N ocorrências.
- **Sem retroativo:** uma edição, pausa ou retomada vale a partir de hoje, no fuso da regra, ou de uma data posterior. Assim ela não muda a identidade de ocorrências passadas nem esconde obrigações vencidas.
- **Moeda:** trocar a moeda exige informar o valor.
- **Contraparte:** a regra aceita uma contraparte cadastrada ou um nome livre, nunca os dois.

### Adendo da US-061 (01/12/2026)

- **Fuso canônico:** a regra e o evento guardam o nome IANA canônico do fuso (por exemplo, `Europe/Brussels` em vez de `CET`), para que a aplicação e o PostgreSQL leiam o mesmo fuso.
- **Listas por estado:** são calculadas na leitura. Um opcional expirado (vencimento + 48 h) sai da lista ativa e aparece entre os arquivados antes de o worker gravar o arquivo aos 14 dias.
- **Restaurar um opcional expirado:** é recusado com 422 (`FORECAST_EVENT_EXPIRED`). Sem uma data nova, ele voltaria a expirar na hora. O caminho é reagendar, que reativa o evento e grava a auditoria `unarchived`. Eventos sem data, obrigatórios ou arquivados antes de expirar continuam restauráveis (RF-063).
- **Janela do cadastro:** um evento novo só aceita vencimento de hoje até o fim do horizonte de 12 meses, a mesma janela do reagendamento.
- **Projeção:** inclui eventos com data (`source: 'event'`, id `e.<uuid>`). Eventos sem data ficam fora da projeção e aparecem só na lista de eventos.
- **Unicidade da resolução:** vale apenas para a resolução ativa, isto é, a que não foi desfeita. Depois de desfazer, a ocorrência pode ser confirmada de novo, e continua existindo no máximo um lançamento ativo por ocorrência.
- **Correspondência de extrato:** não há importação de extrato na Sprint 10. O cenário da US-062 é provado pela negativa: só o endpoint de confirmação, chamado pelo usuário, cria o lançamento.

### Adendo da US-062 (02/12/2026)

- **Chave da resolução:** a ocorrência de uma recorrência é resolvida por regra + data civil, sem a versão. O índice único parcial ativo usa `(owner_id, rule_id, scheduled_on)`. Uma edição, pausa ou retomada a partir de hoje pode mover a data para outra versão, mas a data já confirmada continua resolvida: não volta à projeção e não pode ser confirmada de novo (INV-021). `rule_version` fica na resolução só para auditoria. O GET de qualquer versão da data responde "confirmado".
- **Resposta do desfazer:** traz a ocorrência com o id da versão que é dona da data hoje, que pode ser diferente do id usado na chamada.
- **Data da realização:** `occurredOn` é hoje ou antes, no fuso da ocorrência. Uma data futura recebe 422.
- **Conta obrigatória:** um lançamento realizado sempre tem conta. A conta precisa ser do titular, estar ativa e estar na moeda da ocorrência. A confirmação confere a conta de novo dentro da transação, com trava `FOR SHARE`, para que um arquivamento concorrente não passe.
- **Lançamento vinculado:** muda só pela ocorrência. Editar, classificar, etiquetar, arquivar, mover para a lixeira, restaurar ou eliminar direto recebe 409.
- **Desfazer seguido de eliminação:** desfazer leva o lançamento para a lixeira, e restaurá-lo continua recusado. Eliminá-lo é permitido, pela ação do titular ou pela retenção de 30 dias. A resolução desfeita mantém o vínculo. A retenção pula o que não pode ser eliminado (realização ativa, evento de investimento e pagamento de fatura), para que esses itens não ocupem o lote para sempre.
- **Evento realizado:** não pode ser editado, reagendado nem arquivado (409). Ele aparece na lista "Realizados" com o lançamento declarado.

### Adendo da US-063 (02/12/2026)

- **Descartar e reagendar ocorrência de recorrência:** `POST /forecast-occurrences/{id}/discard` e `.../reschedule` (`{ "on": "AAAA-MM-DD" }`), com `Idempotency-Key`. Desfazer é feito pelo `DELETE` da mesma rota, com `If-Match`. Os dois usam a mesma chave e o mesmo índice ativo da confirmação e não criam lançamento (INV-020).
- **Quem pode ser descartada ou reagendada:** valem para ocorrências obrigatórias e opcionais, porque a obrigação fica pendente "até ser confirmada, reagendada ou descartada pelo usuário". Eventos futuros continuam nas rotas próprias e recebem 422 (`FORECAST_OCCURRENCE_NOT_RECURRENCE`).
- **Data do reagendamento:** precisa estar entre hoje e o fim do horizonte, com o fim excluído. Fora disso, 422 (`FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE`).
- **Ocorrência reagendada:** continua pendente. Ela aparece na nova data com a mesma identidade, mostra a data original (`rescheduledFrom`) e pode ser confirmada ou descartada uma vez.
  - Confirmar, descartar ou reagendar de novo substitui o reagendamento na mesma transação, e o vínculo fica em `replaced_by_id`.
  - Desfazer essa substituição reativa o reagendamento.
- **Pendências e arquivados fora do horizonte:** `GET /forecast/occurrences/pending` e `/archived` são paginados por cursor.
  - As obrigações vencidas aparecem desde o início da regra ou do evento (INV-024).
  - As opcionais aparecem só na janela em que podem estar vencidas ou arquivadas.
  - Cada requisição tem um limite de trabalho. Uma página curta, ou vazia, com `nextCursor` diferente de nulo significa "continue", e não "fim da lista".
  - As ocorrências passadas podem ser confirmadas com `occurredOn` até hoje.
- **Worker de arquivo:** a cada hora, grava `archived` nos eventos opcionais ativos, com data e não realizados, 14 dias decorridos depois do vencimento.
  - Confere de novo cada evento sob trava, com o ator do sistema na auditoria. Por isso duas execuções gravam uma única transição.
  - Uma corrida perdida é contada como ignorada; qualquer outra falha é contada e registrada só pela quantidade.
  - Obrigação e evento sem data nunca são arquivados.
- **Auditoria:** descartar, reagendar e desfazer são registrados como `created` e `updated` sobre `forecast-occurrence`, porque o enum de auditoria não tem ações específicas. Ações próprias exigiriam migração e ficam para depois.
- **Notificável:** a parte "notificável" do CA-011 e do RF-086 continua bloqueada pelo RII-023. Nesta sprint o aviso é o estado `overdue` e o rótulo "Vencida".

## Consequências

- Regras, versões, eventos futuros e resoluções podem ser persistidos. O RII-020 passa a "decidido", exceto pelas notificações, que seguem o RII-023.
- Sem materialização, não há job que possa duplicar ocorrências. O reprocessamento é só recálculo determinístico.
- A projeção custa um cálculo por leitura, limitado a 12 meses.
- A confirmação reaproveita o modelo do evento de investimento: chave de idempotência, trava, escrita composta e auditoria.
- **Limite:** parcelas e metas como fontes da projeção ficam para depois dos RII-015 e RII-019.
- **Limite:** notificações (RII-023) e purga em três meses (US-101).

## Alternativas consideradas

- **Materializar ocorrências num worker (`projection.materialize`):** descartada nesta sprint. Exige reprocessamento idempotente por versão e invalidação de projeções sem ganho para o MVP. A arquitetura continua permitindo isso no futuro.
- **Arquivar o opcional só aos 14 dias:** descartada, porque mantém por duas semanas na lista ativa um evento que o usuário já não espera.
- **Arquivar e purgar em 48 horas:** descartada, porque perde o prazo de consulta do RNF-057.
- **Calcular cada data a partir da anterior:** descartada, porque um mês curto deslocaria todas as ocorrências seguintes.

## Adendo de 22/12/2026 — notificações

O RII-023 foi decidido na [ADR-054](0054-notificacoes-internas.md). A parte "notificável" do CA-011, do RF-086 e da US-063 deixa de estar bloqueada: a obrigação pendente gera notificação interna quando faltam até 3 dias para o vencimento e quando vence. As condições exatas são definição técnica da ADR-054, não decidida pelo product owner. A implementação fica nas US-086 e US-087. As menções anteriores ao bloqueio descrevem a Sprint 10.
