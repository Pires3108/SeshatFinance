# ADR-068 — Gatilhos das notificações

## Status

Aceita em 24/12/2026, para a US-087 (SESHAT-103). Aplica as condições da ADR-054 sobre a marca e a entrega da ADR-067. As escolhas abaixo são técnicas, não decididas pelo product owner, salvo onde indicado.

## Contexto

A ADR-054 definiu o que notifica e a ADR-067, como gravar e entregar. Faltava decidir quando verificar, quando dar uma condição por encerrada e como estrear sem uma rajada de avisos. A fila não tem agendamento recorrente (ADR-053), e várias condições mudam só com a passagem do tempo.

## Decisão

### Verificação

De hora em hora, o worker percorre os titulares em páginas de 200, por id. Para cada um, calcula as condições pelas portas de leitura dos módulos, grava as que ainda não têm marca aberta e confere as marcas abertas. As regras de saldo, vencimento da fatura, projeção de recorrência e situação da meta são as já existentes. Fora das tabelas de notificação e da fila, nada é escrito.

Os titulares vêm de `user_profiles`: o login exige essa linha, então quem usa o produto sempre a tem.

### Três respostas por condição

| Resposta    | Efeito                     | Exemplos                                                                                                                                                  |
| ----------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vale        | Grava, se não houver marca | As condições da ADR-054                                                                                                                                   |
| Terminou    | Encerra a marca            | Resolvida, quitada, fechada, reagendada, novo prazo, data passada, origem eliminada; regra pausada ou encerrada na data; item arquivado ou agora opcional |
| Não se sabe | Não grava nem encerra      | Origem na lixeira, meta sem cotação válida, leitura que falhou, conta arquivada com saldo negativo                                                        |

Não aparecer na leitura limitada nunca encerra uma marca: cada uma é conferida no próprio registro. O encerramento leva a data de referência, para que o fim de uma data não encerre outra.

- **Conta arquivada negativa.** O episódio só termina com saldo de zero ou mais, então a marca fica. Se ela já tinha marca, desarquivar não gera outro aviso.
- **Obrigação.** A origem é a regra com a data **original**; a data de referência é o vencimento **atual**. Reagendar encerra a marca antiga e permite um aviso para a nova data. No dia do vencimento, antes do instante em que vence, o aviso é o de "próximo"; a partir desse instante, o de "vencida".
- **Fatura.** Só contam as faturas já gravadas.

### Várias datas vencidas da mesma recorrência

- **Aprovado pelo product owner em 24/12/2026:** restaurar da lixeira uma recorrência com várias datas vencidas gera um só aviso, o da mais recente.
- **Proposta, à espera de decisão do product owner:** aplicar o mesmo a toda verificação, por exemplo depois de o worker ficar parado. O código já faz assim, porque a regra não guarda quando foi restaurada.

Uma data vencida só notifica se nenhuma outra data vencida e pendente da mesma regra vence depois dela. As demais recebem marca `suppressed`. Duas com o mesmo instante notificam. Eventos futuros e avisos de "próximo" não mudam.

- A regra olha o que vale agora, não as marcas, então dividir o trabalho pelo limite dá o mesmo resultado. Marcas já gravadas mantêm o estado.
- As marcas silenciosas são gravadas antes das que notificam. Se uma falha, o aviso daquela regra espera a próxima verificação. Assim, confirmar ou descartar a data mais recente não faz uma anterior notificar com atraso.
- Uma data que vence depois notifica normalmente, mesmo com anteriores pendentes.
- **Se a proposta for recusada:** será preciso saber quando a regra foi restaurada. `recurrence_rules` não guarda isso; a auditoria financeira guarda, mas não deve alimentar avisos (ADR-036, ADR-054). A mudança é uma coluna `restored_at`, gravada na restauração, e uma condição a mais em `silenceEarlierOverdue`, o único ponto que decide.

### Estreia sem rajada

A migração grava em `notification_launch_owners` uma linha por titular existente e tipo. A primeira verificação completa de cada tipo grava as marcas como `suppressed`, quaisquer que sejam as preferências, e só então apaga a linha. Quem se cadastra depois não passa por isso.

- **Falha:** a próxima verificação repete em silêncio, só para o tipo que falhou. Depois de 24 verificações com falha, cerca de um dia, a estreia daquele tipo termina assim mesmo, para que um registro ilegível não cale o tipo para sempre. O custo aceito é um possível aviso tardio sobre algo que já valia e não pôde ser lido. Se a falha for do tipo inteiro, e não de um registro, o custo é maior: corrigida a causa depois do limite, tudo o que já valia notifica, até 200 avisos por titular e verificação. O limite conta verificações, não horas: reinícios do worker e um segundo worker o antecipam. Por isso, uma falha repetida no log depois da implantação deve ser tratada no mesmo dia.
- **Interrupção:** parar no limite de marcas novas, ou no encerramento do worker, não conta como falha nem conclui a estreia; a próxima verificação continua.

### Limites

- **Obrigação vencida:** só é detectada até 90 dias depois do vencimento, o mesmo prazo da retenção. As marcas já gravadas continuam conferidas depois disso.
- **Marcas por execução:** até 2.000 por titular, a partir de um ponto sorteado, para que nenhuma fique sempre de fora.
- **Marcas novas:** até 200 por titular e verificação; o resto continua na próxima. Antes de gravar, as chaves detectadas são consultadas em lotes, sem uma escrita para cada condição já marcada. O limite é um só para todos os tipos, na ordem saldo, fatura, obrigação e meta: com milhares de marcas pendentes, um aviso de meta pode atrasar ou perder a janela de 3 dias. A consulta em lotes cobre todas as condições detectadas antes de aplicar o limite, e o encerramento do worker espera por ela, até os 20 s abaixo.
- **Leitura de obrigações:** cada passo aceita até 5.000 reagendamentos e 5.000 eventos. Acima disso a leitura falha, e a condição fica como "não se sabe"; nada é cortado em silêncio.
- **Falhas:** um tipo ou titular que falha não impede os demais. O mesmo vale para uma fatura, uma meta ou o saldo de uma conta. Contas, regras e eventos são lidos em lista: um registro gravado que o domínio recuse faz falhar, naquela verificação, a detecção do tipo inteiro. As marcas já gravadas são conferidas uma a uma. Os logs levam só categoria e quantidades.
- **Laço próprio:** os gatilhos, a recuperação e a limpeza de avisos não dividem laço nem conexões com a retenção dos demais dados. No encerramento, a rotina para entre uma marca e outra e entre os lotes de limpeza. O worker espera até 20 s; depois sai com código 1. As escritas são atômicas e podem ser repetidas.

## Consequências

- Um aviso pode atrasar até cerca de uma hora. Um saldo que fica negativo e volta entre duas verificações não gera aviso.
- Desligar e religar um tipo entre duas verificações não é percebido: o gatilho ocorrido no intervalo ainda notifica.
- Desfazer a resolução de uma obrigação vencida há mais de 90 dias não gera aviso.
- Uma leitura que falha sempre aparece no log a cada hora, só com tipo e quantidade, sem dizer de quem é.
- **Saldo negativo duas vezes no mesmo dia:** um só aviso, pela chave da ADR-054. O product owner decidiu em 24/12/2026 manter assim.
- **Na estreia:** o que estava como "não se sabe" naquele momento não recebe marca. Desarquivar depois uma conta negativa, ou restaurar uma regra com datas vencidas, notifica sobre condições anteriores à estreia; no caso da regra, uma só vez. Nenhuma regra foi criada para isso.
- Uma marca silenciosa que falha sempre retém os avisos de vencimento daquela regra, até a data com falha sair da janela de 90 dias. A falha aparece no log a cada hora.
- As marcas silenciosas contam no limite de 200. Depois de restaurar uma recorrência com muitas datas vencidas, os outros avisos do titular podem atrasar uma ou mais horas. Se a data mais recente for resolvida antes disso, aquela recorrência não gera aviso.
- Resolver a mais recente e depois desfazer a resolução de uma anterior pode gerar aviso para a anterior, que voltou a ser a pendência mais recente e já não tem marca.
- **Implantação:** aplicar a migração `20261224100000_notification_triggers` logo antes do novo worker. Quem se cadastra entre as duas etapas recebe avisos normais.
- **Para a US-101:** a eliminação da conta deve apagar também as linhas de `notification_launch_owners`.

## Alternativas consideradas

- **Gatilho dentro de cada escrita financeira:** acoplaria todos os módulos às notificações e não cobriria a passagem do tempo.
- **Um job por data futura:** cada reagendamento exigiria cancelar e recriar jobs.
- **Encerrar o que a leitura não encontrou:** uma falha ou a lixeira apagaria a marca e geraria aviso repetido.
- **Estrear pela data de criação do registro:** não separa uma condição antiga de uma nova no mesmo registro.

## Referências e rastreabilidade

RF-063, RF-085 a RF-087; RN-001, RN-054, RN-055; CA-011, CA-026; INV-016, INV-018, INV-024, INV-036, INV-044; ADR-041, ADR-043, ADR-045, ADR-053, ADR-054, ADR-067; US-087, US-101.

Testes: `notification-conditions.spec.ts` (fronteiras e horário de verão), `notification-condition-sources.spec.ts`, `evaluate-notification-triggers.spec.ts`, `prisma-notification-triggers.integration.spec.ts` e, no worker, `notification-loop.spec.ts` e `notification-triggers.integration.spec.ts` (do gatilho ao aviso, em PostgreSQL).
