# ADR-054 — Notificações internas

## Status

Aceita em 22/12/2026 por decisão do product owner (D2), para as US-086 e US-087 e para a parte notificável da US-063 (SESHAT-79). Implementada pelas ADR-067 (central, US-086) e ADR-068 (gatilhos, US-087). Complementada em 24/12/2026 por três decisões do product owner, abaixo. Decide o RII-023.

## Contexto

Os RF-085 a RF-087 pedem uma central interna, gatilhos e preferências, e a RN-054 impede desativar totalmente os avisos de segurança. O RII-023 bloqueava a persistência porque faltavam os tipos, os estados, a antecedência, a retenção e o conteúdo permitido. A parte "notificável" do CA-011 ficou bloqueada na Sprint 10 pelo mesmo motivo (ADR-045).

## Decisão

### Aprovado pelo product owner em 22/12/2026

- **Tipos:** quatro — saldo negativo, fatura de cartão, obrigação e meta.
- **Antecedência:** "próximo" significa 3 dias antes.
- **Estados:** não lida e lida.
- **Retenção:** 90 dias.
- **Conteúdo:** o texto não traz valores financeiros.
- **Preferências:** avisos de segurança ficam sempre ligados. Os tipos organizacionais, que são os quatro acima, podem ser desligados.

### Aprovado pelo product owner em 24/12/2026

- **Avisos de segurança.** Geram aviso, sempre ligado: senha alterada e todas as sessões encerradas. Ficam para depois a verificação em duas etapas e o código de recuperação (US-089) e o acesso por dispositivo novo. "Encerrar as outras sessões", encerrar uma sessão e sair não geram aviso.
- **Recorrência restaurada da lixeira.** Com várias datas vencidas, gera um só aviso, o da mais recente. As outras continuam nas pendências.
- **Saldo negativo duas vezes no mesmo dia.** Continua um só aviso.

### Gatilhos

Os eventos vêm do RF-086 e do CA-011. As condições exatas são **definição técnica, não decidida pelo product owner**.

| Tipo             | Quando notifica                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Saldo negativo   | O saldo contábil de uma conta ativa passa a ser menor que zero.                                                                                 |
| Fatura de cartão | Faltam até 3 dias para o fechamento previsto de uma fatura aberta, ou para o vencimento efetivo de uma fatura com obrigação remanescente.       |
| Obrigação        | Faltam até 3 dias para o vencimento de uma obrigação pendente e, de novo, quando ela vence sem resolução. Evento opcional não gera notificação. |
| Meta             | Faltam até 3 dias para o prazo de uma meta em andamento, com situação disponível.                                                               |

### Definição técnica, não decidida pelo product owner

Os itens abaixo preenchem detalhes que a decisão deixou abertos, com a opção mais conservadora compatível com os requisitos existentes. Podem ser revistos sem mudar a decisão acima.

- **Contagem dos 3 dias.** São dias civis corridos, no fuso já usado pelo registro de origem: o do perfil para fatura (ADR-041) e meta (ADR-043), e o da regra ou do evento para obrigação (ADR-045). O aviso é criado na primeira verificação entre o terceiro dia anterior e o próprio dia, inclusive. Um registro criado já dentro da janela também gera aviso.
- **Meta sem cotação válida.** A situação da meta fica indisponível (RN-070), então não há aviso. Se a cotação passar a existir ainda dentro da janela, o aviso é criado.
- **Obrigação já vencida no cadastro.** Uma ocorrência com vencimento anterior ao cadastro da regra ou do evento não gera aviso. Assim, uma regra com início no passado não cria vários avisos de uma vez. Essas ocorrências continuam na lista de pendências como vencidas (INV-024).
- **Fatura e `attention_days`.** Os 3 dias valem só para a notificação. O estado de atenção da fatura mantém sua antecedência própria, de 5 dias por padrão e configurável por cartão (ADR-041).
- **Deduplicação.** Há no máximo uma notificação por titular, tipo, gatilho, registro de origem e data de referência, garantida por restrição única no banco. Mudar a data de referência permite um novo aviso.
- **Avisos repetidos.** Não há lembrete periódico. O saldo negativo gera um aviso por episódio, e um novo só é possível depois que o saldo volta a zero ou mais. Marcar como lida não provoca outro aviso.
- **Deduplicação depois da retenção.** Enquanto a condição persistir, fica uma marca mínima, sem texto, com a chave de deduplicação. Assim, uma obrigação vencida há mais de 90 dias não volta a notificar. A marca guarda só id do titular, tipo, gatilho, id da origem e data de referência.
- **Exclusão da marca.** Vencida a notificação, a marca daquele titular é apagada quando a condição termina (obrigação resolvida, fatura quitada ou fechada, saldo de volta a zero ou mais, meta concluída ou com novo prazo). Ela também é apagada quando a origem é eliminada ou a conta do usuário é eliminada. Com a origem na lixeira, a marca fica até a restauração ou a eliminação.
- **Preferências.** Os quatro tipos começam ligados. Desligar um tipo impede novos avisos e preserva os existentes. Religar não gera aviso para um gatilho ocorrido enquanto o tipo estava desligado, mesmo que a condição persista; só os gatilhos seguintes notificam. A mesma regra vale para condições que já existiam quando a funcionalidade entrar em operação. A preferência nunca esconde o estado no próprio registro (ADR-041) nem impede uma ação, como o fechamento manual da fatura (RN-022).
- **Leitura.** A única transição é de não lida para lida, por ação do titular, e repeti-la não tem efeito. Listar não marca como lida. Não há ocultação, arquivamento nem exclusão manual.
- **Prazo de retenção.** Os 90 dias contam da criação, para lidas e não lidas. Depois disso, o worker exclui a notificação. A eliminação da conta exclui tudo, conforme a RN-048.
- **Texto.** É um modelo fixo por gatilho, com a data de referência. Não inclui descrição, nome de conta, cartão, entidade ou meta, nem número de conta. O detalhe só aparece no registro vinculado. A data é absoluta, para que o texto não envelheça.
- **Privacidade operacional.** Logs, erros, métricas e mensagens da fila não carregam saldos, texto de notificação nem descrição da origem. Levam só identificadores opacos, tipo, gatilho, resultado e correlação.
- **Vínculo e autorização.** A notificação guarda o tipo e o id do registro, nunca uma cópia dele. O acesso é conferido de novo na abertura, e a notificação de outro titular retorna 404.
- **Origem na lixeira, eliminada ou resolvida.** Um registro na lixeira ou eliminado não gera avisos. Os avisos existentes ficam até o fim da retenção e indicam que o registro está indisponível, sem dizer o que ele era. Restaurar a origem reativa o vínculo, sem novo aviso para a mesma chave. Resolver a origem não apaga nem altera o aviso.
- **Avisos de segurança.** São uma categoria à parte, sem opção de desligar, com os mesmos estados, retenção e restrição de conteúdo. A lista aprovada está acima; outro evento precisa de nova aprovação. A data de referência é o dia do evento no fuso do perfil.
- **Separação da auditoria.** A central não lê nem substitui a auditoria append-only (ADR-036).

## Consequências

- O RII-023 passa a decidido, e a parte notificável do CA-011 e da US-063 pode ser implementada.
- A central é só interna (RN-055). Uma notificação informa e leva ao registro; nunca paga, agenda, bloqueia ou altera algo externo (RN-001).
- Com o texto genérico, o usuário precisa abrir o registro para saber de qual conta ou fatura se trata.
- **Pendente:** o product owner decidir se o aviso único por recorrência vale sempre, e não só na restauração. O código já aplica a regra a toda verificação (ADR-068).

## Alternativas consideradas

- **Usar `attention_days` na notificação da fatura:** contraria os 3 dias aprovados e daria antecedências diferentes entre os tipos.
- **Repetir o aviso todos os dias até a resolução:** não foi aprovado e tende a gerar excesso de avisos.
- **Apagar o aviso quando a origem vai para a lixeira:** apagaria o histórico antes dos 90 dias, e uma restauração criaria ambiguidade sobre reemitir.
- **Derivar a central da auditoria:** mistura finalidades e retenções diferentes, e já estava vedado no RII-023.

## Referências e rastreabilidade

RF-061, RF-085 a RF-087; RN-001, RN-022, RN-028, RN-048, RN-054 a RN-056, RN-070; RNF-019; CA-011, CA-026; INV-001, INV-024, INV-036, INV-044; RII-023; ADR-036, ADR-037, ADR-039, ADR-041, ADR-043, ADR-045; US-063 (SESHAT-79), US-086, US-087, US-101.

A implementação deve comprovar, com relógio injetado, os limites de 3 e de 90 dias, a deduplicação sob concorrência e depois da retenção, o isolamento entre titulares, a ausência de valores no texto, a ausência de saldos, textos de notificação e descrições da origem em logs, erros, métricas e mensagens da fila, a ausência de rajada para obrigações já vencidas no cadastro, a exclusão das marcas de deduplicação e a impossibilidade de desligar avisos de segurança.
