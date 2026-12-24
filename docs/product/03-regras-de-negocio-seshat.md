# Seshat Finance — Regras de negócio

## 1. Princípios do domínio

- **RN-001:** a Seshat Finance é um sistema exclusivamente organizacional; nenhum registro inicia, agenda, autoriza, confirma perante terceiros, impede, bloqueia, cancela ou altera uma transação financeira real.
- **RN-002:** todo valor monetário deve ter moeda explícita e precisão compatível com ela. Novos registros financeiros usam inicialmente BRL, USD ou EUR com duas casas; valor e moeda originais não são reescritos por cotação manual ou informativa.
- **RN-003:** patrimônio líquido corresponde a ativos menos obrigações; transferências internas não o alteram.
- **RN-004:** saldo disponível, dinheiro guardado, saldo investido, dívidas e patrimônio líquido são métricas distintas.
- **RN-005:** registros arquivados continuam no histórico; registros na lixeira deixam de compor saldos e indicadores.

## 2. Contas e movimentações

- **RN-006:** receita aumenta o saldo da conta de destino.
- **RN-007:** despesa reduz o saldo da conta de origem, exceto compra no cartão, que aumenta a obrigação da fatura.
- **RN-008:** o registro de uma transferência declarada pelo usuário cria dois lançamentos inseparáveis, negativo na origem e positivo no destino, sem transmitir ordem a qualquer instituição.
- **RN-009:** edição ou restauração de um lado da transferência afeta o par completo.
- **RN-010:** ajuste exige justificativa e registra saldo anterior, saldo informado e diferença.
- **RN-011:** reembolso vinculado reduz o gasto líquido da despesa original, sem apagar lançamentos.
- **RN-012:** movimentações mantêm histórico de criação, alteração, arquivamento, restauração e exclusão lógica.
- **RN-013:** uma movimentação aceita uma categoria, uma subcategoria pertencente à categoria, um centro de custo e várias etiquetas.
- **RN-014:** entidade é opcional e alterações posteriores não reescrevem silenciosamente o histórico. Desativação impede vínculos novos, mesclagem mantém a origem dos vínculos antigos e direciona apenas vínculos futuros à principal ativa; texto livre não cria cadastro implícito. Eliminação exige consulta de impacto e ausência de vínculos impeditivos, com restauração por 30 dias antes da anonimização dos dados identificadores.

## 3. Cartões, faturas e parcelas

- **RN-015:** a despesa é reconhecida na compra, não no pagamento da fatura.
- **RN-016:** após declaração do usuário, o registro de pagamento de fatura reduz saldo organizacional da conta pagadora e obrigação do cartão sem criar nova despesa nem efetuar pagamento externo.
- **RN-017:** o limite organizacional estimado diminui na compra registrada e aumenta na quitação ou estorno registrados, sem bloquear ou liberar limite real.
- **RN-018:** o principal é distribuído entre parcelas na menor unidade da moeda original. Na divisão igual, cada parcela anterior trunca o quociente em direção a zero e a última recebe todo o resíduo, inclusive para total negativo; a soma permanece igual ao principal. Com juros, o total é calculado em racional exato, arredondado uma única vez com meio-para-cima para a escala da moeda e repartido pela mesma regra (ADR-042).
- **RN-019:** juros são calculados pelo método escolhido e exibidos separadamente do principal.
- **RN-020:** juros simples usam juros = principal × taxa × períodos; compostos usam montante = principal × (1 + taxa)^períodos.
- **RN-021:** antes da confirmação, mostrar total financiado, juros, total final, valor e vencimento das parcelas.
- **RN-022:** a fatura é fechada manualmente após notificação da data prevista.
- **RN-023:** pagamento parcial mantém obrigação remanescente; juros e multa dependem de configuração explícita. Em empréstimos, o pagamento parcial aloca primeiro a parcela vencida mais antiga e, nela, multa → juros → principal, salvo prioridade escolhida no evento; excedente exige classificação explícita. Em faturas, excedente é recusado (ADR-042).
- **RN-024:** fatura vencida e não liquidada fica vermelha; proximidade do vencimento usa atenção não dependente só de cor.

## 4. Recorrências e projeções

- **RN-025:** recorrências nunca geram registros efetivados sem declaração do usuário e jamais executam a ocorrência fora da plataforma.
- **RN-026:** projeções usam apenas dados cadastrados; não inferem consumo pelo histórico na primeira versão.
- **RN-027:** conversão de evento projetado é idempotente e não pode gerar duas movimentações.
- **RN-028:** evento opcional vencido sai da lista ativa 48 horas após o vencimento e tem o arquivo persistido após 14 dias; evento sem data não expira; obrigação vencida permanece pendente e notificável (ADR-045).
- **RN-029:** cada cenário é cópia independente e não altera dados reais ou outros cenários.
- **RN-030:** o horizonte máximo apresentado é de 12 meses.

## 5. Metas, reservas e investimentos

- **RN-031:** reserva integra o patrimônio, mas não o saldo disponível.
- **RN-032:** contribuição pode ser dividida entre metas, mas a soma não supera a movimentação.
- **RN-033:** meta não movimenta saldo por si só; apenas movimentações vinculadas contam como contribuição.
- **RN-034:** investimento integra saldo investido e patrimônio pelo valor atual informado; custo e valor atual permanecem separados.
- **RN-035:** aportes e resgates declarados entre conta e investimento são representados como transferências internas; rendimentos e dividendos declarados são receitas. Nenhum deles é executado pela Seshat Finance.
- **RN-036:** atualização automática futura registra fonte, instante da cotação e correção manual.
- **RN-037:** posição em moeda estrangeira é consolidada em BRL por cotação manual, mantendo valor e moeda originais.

## 6. Importação e exportação

- **RN-038:** nenhuma linha importada afeta dados reais antes da confirmação.
- **RN-039:** duplicidade é suspeita, não exclusão automática; a decisão cabe ao usuário.
- **RN-040:** cada item importado mantém vínculo com o lote após edição.
- **RN-041:** reversão de lote é integral e atômica.
- **RN-042:** edição de valor, tipo, data ou descrição não bloqueia reversão, e o titular é avisado de quantos lançamentos foram editados; vínculo financeiro, conciliação, transferência, reembolso, parcela, meta ou referência externa bloqueia. O bloqueio termina quando o vínculo é resolvido; o catálogo das relações está na ADR-055. Conciliação é um ajuste de saldo posterior na mesma conta. Mover o reembolso ou o ajuste para a lixeira resolve o vínculo. O identificador de origem do arquivo (`external_id`) não é referência externa.
- **RN-043:** reversão retira movimentações dos saldos e preserva auditoria. Inclui as arquivadas; o lote e o vínculo de cada movimentação permanecem (ADR-055). Inclui também as que já estavam na lixeira, que perdem o prazo de restauração.
- **RN-044:** o arquivo original não é retido; metadados e resultados do lote são. Exceção temporária: o PDF escaneado que precisa de OCR fica cifrado por no máximo 1 hora e é apagado assim que o processamento termina. Esse prazo só pode ser ultrapassado enquanto os serviços ou o banco estiverem fora do ar, com os bytes ainda cifrados (aprovado pelo product owner em 24/12/2026, ADR-052). Um PDF com qualquer texto extraível é digital e nunca é armazenado; o OCR só se aplica quando nenhuma página tem texto extraível. No PDF digital, são informadas ao usuário como não lidas ou possivelmente incompletas toda página sem linhas de movimentação reconhecidas, mesmo que tenha algum texto, e toda página com linhas reconhecidas em que imagens cobrem uma parte relevante (definição técnica da ADR-052; limiar de 10% da área da página, aprovado pelo product owner em 24/12/2026, ADR-056).
- **RN-045:** exportações incluem somente dados autorizados ao solicitante.
- **RN-076** (aprovada pelo product owner em 24/12/2026)**:** a exportação em JSON é versionada e preserva identificadores, relações, estados, valores decimais exatos com moeda, datas civis, instantes UTC e nulos. O CSV é derivado dela e traz as datas também no padrão brasileiro.
- **RN-077** (aprovada pelo product owner em 24/12/2026)**:** os filtros usados ficam registrados na exportação. Todo registro referenciado por outro está no mesmo arquivo; o que foi incluído só como referência é identificado. Um filtro sem resultado gera um arquivo válido e vazio.
- **RN-078** (aprovada pelo product owner em 24/12/2026)**:** registros arquivados entram na exportação por padrão e sempre que outro registro depende deles. A lixeira só entra a pedido. Registros eliminados nunca entram. O que fica de fora por depender de um registro indisponível é contado na exportação.
- **RN-079** (aprovada pelo product owner em 24/12/2026)**:** os campos estruturados da exportação não trazem segredos, documento completo de entidade, número completo de conta, anexos, endereços privados, logs nem auditoria. Textos livres saem como o titular os escreveu. E-mail e telefone de entidades saem completos, como exceção explícita à RN-056. Textos que uma planilha poderia executar como fórmula são neutralizados no CSV. Uma exportação acima do limite é recusada, nunca truncada.
- **RN-080** (aprovada pelo product owner em 24/12/2026)**:** o XLSX é uma visão da mesma exportação do JSON, com a mesma seleção, os mesmos registros e os mesmos totais. Ele mostra valores e datas no padrão brasileiro e mantém ao lado o valor exato, a moeda e a data técnica. Nenhuma coluna numérica mistura moedas. Na tabela única e nas abas de hipóteses e totais de cenários, onde o mesmo dinheiro se repete, os valores são só texto. Todo texto é inerte, sem fórmula, vínculo externo ou macro. O que não cabe nos limites do Excel é recusado, nunca truncado.
- **RN-081** (aprovada pelo product owner em 24/12/2026)**:** na leitura de PDF, o sinal, a moeda, a data e o valor que o extrato não deixa claros nunca são presumidos. A linha aparece na prévia com o problema e só é confirmada depois que o titular a corrige.

## 7. Exclusão, retenção e grupos

- **RN-046:** exclusão comum é lógica e reversível por 30 dias. A reversão de lote é exceção: é definitiva (RF-080, RN-043).
- **RN-047:** registros com dependências não podem ser purgados até remoção das dependências ou anonimização.
- **RN-048:** na eliminação da conta, o acesso é bloqueado imediatamente, dados ativos são apagados ou anonimizados em até 24 horas e backups expiram em até 14 dias.
- **RN-049:** conta individual é invisível aos demais membros, inclusive administradores e proprietário.
- **RN-050:** o proprietário não pode ser removido; transfere a propriedade antes de sair.
- **RN-051:** administrador gere membros e outros administradores, mas não remove nem rebaixa o proprietário.
- **RN-052:** membro opera dados compartilhados sem gerir o grupo; observador tem somente leitura.
- **RN-053:** remoção do grupo revoga acesso imediatamente e preserva autoria histórica.

## 8. Notificações e segurança

- **RN-054:** notificações organizacionais (saldo negativo, fatura de cartão, obrigação e meta) são configuráveis por tipo; avisos de segurança ficam sempre ativos. O texto não traz valores financeiros e a retenção é de 90 dias (ADR-054).
- **RN-055:** a central interna não envia alertas do sistema operacional na primeira versão.
- **RN-056:** dados sensíveis permanecem mascarados por padrão.
- **RN-057:** ações destrutivas exigem confirmação proporcional; eliminação de conta exige reautenticação.

## 9. Reembolso vinculado

- **RN-058:** uma despesa aceita zero ou mais reembolsos parciais, integrais ou antecipados à sua data de efetivação. Cada reembolso é uma receita própria vinculada à despesa, na mesma moeda, recebida em conta ativa escolhida pelo usuário. A soma líquida dos reembolsos fora da lixeira nunca supera o valor bruto da despesa.
- **RN-059:** o valor líquido da despesa é o valor bruto menos reembolsos ativos ou arquivados, deduzidas compensações ativas ou arquivadas. A escolha entre exibir a receita separadamente ou compensar visualmente a despesa não altera lançamentos nem saldos. Correções e cancelamentos financeiros criam lançamento compensatório vinculado com motivo e auditoria; arquivamento, lixeira e restauração preservam os vínculos e recalculam o valor líquido. A purga exige resolver vínculos ativos.

## 10. Metas e reservas

Os identificadores RN-068 a RN-071 seguem a numeração já citada nas histórias da Sprint 8 (SESHAT-65 a SESHAT-69). Detalhes no [ADR-043](../decisions/0043-metas-contribuicoes-e-reservas.md).

- **RN-068:** são origens elegíveis de contribuição as receitas efetivadas e o lado de entrada de transferências efetivadas do titular. O valor elegível é o da movimentação, deduzidos reembolsos e estornos vinculados ativos ou arquivados.
- **RN-069:** uma conta pode ser vinculada a várias metas, cada vínculo com uma fatia declarada (valor na moeda da conta ou saldo inteiro). A soma das fatias não supera o saldo da conta na declaração; contribuição para conta já vinculada à mesma meta não é contada de novo.
- **RN-070:** o prazo da meta é data civil no fuso do perfil. A situação é concluída quando o progresso alcança o alvo, atrasada a partir do dia civil seguinte ao prazo se o alvo não foi alcançado e em andamento nos demais casos; pausada e arquivada são escolhas do usuário. Sem cotação válida, progresso convertido e situação ficam indisponíveis, nunca zero.
- **RN-071:** reserva acima do saldo contábil é recusada na declaração. Se o saldo cair depois abaixo da reserva, a reserva declarada é mantida, o disponível pode ficar negativo e o usuário é avisado; nada é ajustado automaticamente.

## 11. Investimentos manuais

Os identificadores RN-072 a RN-075 detalham RN-034 a RN-037 para a Sprint 9. Detalhes no [ADR-044](../decisions/0044-investimentos-manuais.md).

- **RN-072:** a quantidade é decimal textual não negativo, com escala máxima por tipo de investimento. O preço unitário é decimal textual positivo com até 8 casas, na moeda do investimento. Custo e valor são calculados em racional exato e só o resultado final é arredondado para a escala da moeda, com meio-para-cima.
- **RN-073:** aporte e resgate com conta gravam o evento e a transferência interna vinculada na mesma transação; aporte sem conta representa posição preexistente. Rendimento, dividendo e juros com conta geram receita vinculada; sem conta, são renda reinvestida. Taxa e imposto pagos são valores monetários e não se confundem com a taxa contratada, que é só descritiva. Resgate acima da quantidade em custódia é recusado.
- **RN-074:** o valor atual é informado pelo usuário, versionado e auditado. O valor atual efetivo é o último valor informado mais aportes e renda reinvestida, menos resgates, com data posterior à referência dele; sem valor informado, a base é zero.
- **RN-075:** o patrimônio consolidado em BRL é o saldo contábil das contas mais o saldo investido, convertidos pela cotação manual vigente na data de referência. Valor sem cotação aparece à parte com o valor original e o total é marcado como parcial.
