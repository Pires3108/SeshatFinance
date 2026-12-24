# ADR-067 — Central de notificações: marca, entrega e preferências

## Status

Aceita em 22/12/2026, para a US-086 (SESHAT-102). Implementa a ADR-054. Domínio, persistência, API, entrega e limpeza pelo worker implementados. Quando cada gatilho ocorre e termina está na ADR-068 (US-087). Os avisos de segurança foram acrescentados em 24/12/2026.

## Contexto

A ADR-054 definiu tipos, gatilhos, retenção e preferências. Faltava decidir como gravar um aviso uma única vez, como lembrar dele depois dos 90 dias e como abrir o registro sem expor dados.

## Decisão

### Aprovado pelo product owner (ADR-054, 22/12/2026)

Quatro tipos, antecedência de 3 dias, estados não lida e lida, retenção de 90 dias, texto sem valores e avisos de segurança sempre ligados. Nada disso muda aqui.

### Escolhas técnicas

- **Marca separada do aviso.** `notification_marks` tem uma linha por evento, com chave única de titular, tipo, gatilho, origem e data de referência. `notifications` tem o aviso ligado à marca. O aviso vence em 90 dias; a marca fica enquanto a condição durar.
- **Estados da marca.** `pending` (gravada, aviso ainda não criado), `delivered` (aviso criado) e `suppressed` (tipo desligado; nunca vira aviso). Gravar também a suprimida é o que impede o aviso retroativo ao religar o tipo.
- **Preferência no instante do gatilho.** O que já estava pendente é entregue mesmo que o tipo seja desligado em seguida. Gatilhos e mudanças de preferência do mesmo titular são serializados por uma trava consultiva, porque a preferência padrão não tem linha para travar.
- **Origem.** Só identificadores: conta, meta e evento futuro pelo UUID; fatura por cartão e data de fechamento; ocorrência de recorrência por regra e data original. O id público da ocorrência não serve, porque muda quando a regra é revisada e geraria um segundo aviso. O banco recusa qualquer outro formato.
- **Entrega.** Um único comando muda a marca de `pending` para `delivered` e cria o aviso na mesma transação. Repetições e execuções simultâneas geram um só aviso. A garantia está nessas tabelas, não na fila, que apaga a própria chave de deduplicação (ADR-053).
- **Job.** Uma marca pendente cria, na mesma transação, o job `notification.deliver.v1`, cujo único dado é o id da marca. Marca suprimida não cria job. Se a transação falha, não ficam nem marca nem job.
- **Isolamento.** As escritas usam Read Committed, chaves únicas e atualizações condicionais. Nenhuma precisa ser repetida por falha de serialização.
- **Limites de tempo.** A transação de entrega espera até 2 s por conexão, e o Prisma a desfaz depois de 5 s. Esse limite não interrompe um comando já preso no banco; no job, valem então o limite dele e a saída do processo (ADR-053). As rotinas de notificação do worker (gatilhos, recuperação, limpeza e entrega) usam um cliente próprio: 5 s para conectar e 10 s por comando, contados pelo servidor. Ele não tem limite de resposta no cliente, que devolveria ao pool uma conexão ainda ocupada no meio de uma transação. Resta um caso: se a rede para de responder sem derrubar a conexão, a verificação de hora em hora fica suspensa até a conexão cair ou o worker reiniciar. O job tem 30 s por tentativa, acima da soma de 7 s. O handler abre a transação logo no início e não começa se já foi abortado.
- **Texto.** Não é gravado. A API devolve tipo, gatilho e data; o web monta o texto em pt-BR.

### Quando a condição termina

| Situação da marca                        | Efeito                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| O aviso ainda existe                     | A marca recebe a data do fim e é apagada junto com o aviso, no fim dos 90 dias.      |
| O aviso já venceu, ou o tipo desligado   | A marca é apagada na hora.                                                           |
| Ainda pendente                           | O aviso é entregue mesmo assim, pois o evento ocorreu; depois vale a primeira linha. |
| A mesma chave volta a ocorrer no período | A marca é reaberta, sem novo aviso.                                                  |

**Saldo negativo.** A data de referência é o dia em que o episódio começou. O banco permite só uma marca aberta por conta, então verificar o mesmo episódio nos dias seguintes não gera outro aviso. Um novo episódio, depois de o saldo voltar a zero ou mais, gera novo aviso. **Exceção:** se os dois começam no mesmo dia, a chave da ADR-054 é a mesma e só o primeiro notifica.

### Abertura

`GET /notifications/:id/target` consulta de novo a origem pelo buscador do titular que cada módulo já oferece. Devolve os ids para montar o link ou apenas `unavailable`, sem dizer o que era nem o motivo. Registro na lixeira conta como indisponível; restaurado, volta a abrir. Abrir não marca como lida. A lista não informa a origem. Fatura, evento futuro e recorrência abrem a página da lista, não o item; um evento arquivado pode não aparecer na visão inicial dela.

### Fim da condição

A verificação de hora em hora da ADR-068 chama `ClearNotificationMarkUseCase` quando a condição termina e quando a origem é eliminada.

### Avisos de segurança

Os dois eventos foram aprovados pelo product owner em 24/12/2026 (ADR-054). O restante são escolhas técnicas.

- **Tipo à parte.** O tipo `security` tem os gatilhos `password_changed` e `all_sessions_revoked`. Ele não está entre os tipos que se desligam: não tem preferência, estreia nem verificação de hora em hora. A marca nasce sempre `pending`.
- **Origem.** O UUID do evento de acesso. `security_events` não mudou. Na troca de senha sem sessão aberta não há evento gravado (ADR-065), e o UUID serve só de identificador.
- **Mesma transação.** A marca e o job são gravados com o encerramento das sessões. Se um falha, nada fica. Uma sessão que já foi encerrada não encerra as demais nem gera aviso.
- **Marca já encerrada.** O evento é único e passado, então `condition_ended_at` recebe o instante dele. A verificação não lê a marca, e a limpeza a apaga junto com o aviso, aos 90 dias.
- **Troca de senha.** A recuperação encerra as sessões antes e depois de trocar a senha. Só o segundo encerramento gera o aviso; uma senha recusada não gera nenhum, e a recuperação nunca gera também o de sessões encerradas.
- **Data de referência.** O dia do evento no fuso do perfil. Sem linha de perfil, vale `America/Sao_Paulo`, o padrão do próprio perfil.
- **Abertura.** O alvo é `{ "kind": "security" }`, sem identificador: leva à página de acesso e segurança do titular.
- **Limite.** Se a última transação da recuperação falha, a senha já foi trocada no provedor, não há aviso e a API responde 503, como antes. O provedor não participa da transação. O mesmo ocorre se ele aplicar a troca, mas a resposta não chegar.
- **Falha ao gravar o aviso.** Ela desfaz "encerrar todas as sessões", e o titular recebe um erro. Na recuperação de senha, o primeiro encerramento não depende do aviso.

### Preferências e auditoria

- Sem linha gravada, os quatro tipos estão ligados, na versão 1. `PUT` exige `If-Match`: 428 sem o cabeçalho e 409 com versão antiga, como nas recorrências (ADR-045). Um pedido que cite `security` é recusado.
- Cada tipo alterado gera uma linha em `notification_preference_changes`: titular, tipo, novo valor e instante. A tabela recusa alteração. `security_events` (ADR-065) não serve: registra ações de acesso, não tem campo para o tipo e tem outra finalidade. A cadeia financeira (ADR-036) também não, porque preferência não é fato financeiro. O modelo segue `user_time_zone_changes`.

### Retenção e recuperação

- A limpeza apaga avisos criados há 90 dias ou mais, em lotes de 200 e até 25 lotes por execução.
- A fila não tem agendamento recorrente. A limpeza e a recuperação rodam na verificação de hora em hora do worker. Os gatilhos (ADR-068) também, em um laço separado do da retenção dos demais dados.
- Marcas pendentes há uma hora ou mais são entregues direto pela recuperação, até 100 por vez. Reenfileirar com a mesma chave só devolveria o job morto. As tentativas do job terminam em cerca de 10 minutos.
- Os logs levam só categoria e quantidades.

## Consequências

- Um aviso por evento, mesmo com repetição, concorrência ou depois da retenção.
- Criar um tipo ou gatilho exige migração, por causa das listas fechadas no banco.
- Entre os 90 dias e a próxima limpeza, o aviso continua visível.
- **Implantação:** aplicar a migração `20261222170000_notifications` antes da nova versão da API. Ela só cria tabelas.
- **Implantação dos avisos de segurança.** A API anterior não conhece os gatilhos novos, e um só aviso desses faz falhar a lista inteira do titular. O aviso só aparece quando um worker o entrega, e o worker anterior também entrega. A ordem é:
  1. aplicar a migração `20261224110000_security_notices`, que só amplia a lista aceita;
  2. parar o worker;
  3. publicar o web e trocar todas as instâncias da API;
  4. iniciar o novo worker. Até lá, as marcas e os jobs esperam no banco.
- **Voltar a versão da API** depois de um aviso de segurança entregue faz falhar a lista desse titular. Nesse caso, corrigir com uma nova versão, sem voltar.
- **Para a US-101:** a eliminação da conta deve apagar, nesta ordem, avisos, marcas, preferências e alterações de preferência.

## Alternativas consideradas

- **Só a tabela de avisos, com exclusão lógica:** manteria o aviso além dos 90 dias.
- **Deduplicar pela fila:** a chave é apagada 7 ou 30 dias depois.
- **Apagar a marca assim que a condição termina:** a mesma obrigação reaberta notificaria duas vezes no período.
- **Isolamento serializável:** exigiria repetir transações sem ganho sobre as chaves únicas.
- **Gravar o texto pronto:** duplicaria conteúdo e dificultaria corrigi-lo.

## Referências e rastreabilidade

RF-085 a RF-087; RN-001, RN-054 a RN-056; CA-026; INV-036, INV-042, INV-044; ADR-036, ADR-045, ADR-053, ADR-054, ADR-065, ADR-068; US-063, US-086, US-087, US-101.

Testes: `notification.spec.ts`, `deliver-notification.spec.ts`, `notification-center.spec.ts`, `notification-preferences.spec.ts`, `prisma-notification-repository.integration.spec.ts` (concorrência, reversão de marca e job, tipo desligado, 90 dias exatos, marca após a limpeza, isolamento e corrida de preferência em PostgreSQL), `notification-http.e2e.spec.ts` e `notifications.integration.spec.ts` do worker (job repetido, recuperação e limpeza). Avisos de segurança: `opaque-session.spec.ts`, `supabase-password-recovery-completion.gateway.spec.ts`, `prisma-opaque-session-repository.integration.spec.ts` e `notifications.integration.spec.ts` da API.
