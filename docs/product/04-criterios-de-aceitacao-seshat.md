# Seshat Finance — Critérios de aceitação

## 1. Objetivo

Os critérios validam as jornadas críticas sem repetir cada requisito funcional. Cada cenário referencia os requisitos e regras que deve comprovar.

## 2. Cenários

### CA-001 — Cadastro e autenticação

**Dado** um e-mail ainda não cadastrado, **quando** o usuário concluir cadastro e confirmação, **então** poderá entrar com e-mail e senha. Cinco falhas consecutivas devem aplicar bloqueio temporário sem revelar se a conta existe.  
**Dado** um usuário autenticado, **quando** ele sair ou a sessão atingir 30 minutos de inatividade ou 12 horas desde o login, **então** o token deixará de autorizar consultas e gravações; o logout também revoga a sessão no servidor.
**Dado** um pedido de recuperação para e-mail existente ou inexistente, **quando** o usuário solicitar o link, **então** a resposta pública será indistinguível e pedidos repetidos para a mesma identidade serão limitados. **Dado** um link válido e senha de ao menos 12 caracteres que não conste da base de senhas comprometidas, **quando** concluir a recuperação, **então** a senha será atualizada uma vez e todas as sessões locais serão revogadas; link expirado ou reutilizado será rejeitado.
**Referências:** RF-001 a RF-005; RNF-024 a RNF-028.

### CA-002 — Segundo fator

**Dado** usuário autenticado, **quando** ativar TOTP ou código por e-mail e confirmar o desafio, **então** logins seguintes exigirão o segundo fator; a desativação exigirá reautenticação.  
**Referências:** RF-004; RNF-028.

### CA-003 — Conta e saldo

**Dado** usuário autenticado, **quando** cadastrar conta válida com saldo inicial, **então** ela aparecerá na lista e o consolidado na mesma moeda será atualizado exatamente uma vez. Moedas distintas não são somadas sem regra explícita de conversão.

**Dado** uma cotação manual em BRL, USD ou EUR, **quando** ela for registrada ou corrigida com a mesma chave de idempotência, **então** a taxa decimal e sua origem serão preservadas, a correção criará nova versão apenas uma vez e nenhum saldo ou lançamento original será alterado.

**Dado** contas com saldos em BRL e USD, **quando** consultar a consolidação em BRL, **então** a consulta apresentará cada saldo original e o total exato de cada moeda, indicará `conversion-policy-pending` e não apresentará um total convertido. Contas na lixeira não compõem a consulta; contas arquivadas permanecem no histórico financeiro.

**Dado** um registro histórico em BRL com escala diferente da escala vigente, **quando** consultar a consolidação, **então** o sistema preservará seu valor e indicará `currency-scale-mismatch` sem descartar frações.
**Dado** o catálogo padrão de tipos de conta, **quando** consultá-lo, **então** os tipos previstos em RF-016 serão apresentados em português sem impedir chaves personalizadas.
**Referências:** RF-015 a RF-020; RN-002 a RN-005.

### CA-004 — Receita e despesa

**Dado** uma conta ativa, **quando** registrar receita e despesa, **então** o saldo será aumentado e reduzido, respectivamente, e os registros aparecerão nas visões temporais.  
**Dado** um comando de receita ou despesa com classificações e contraparte opcionais próprias, **quando** o titular o registrar pela API ou pela interface, **então** os campos, o lançamento, seu efeito no saldo e a auditoria mínima serão persistidos atomicamente. Uma seleção alheia, arquivada ou inválida recusará a escrita inteira.
**Dado** a mesma chave de idempotência e o mesmo comando, **quando** a criação for repetida, **então** haverá um único lançamento e um único efeito no saldo; a mesma chave com comando diferente será recusada.
**Dado** um lançamento próprio com versão atual, **quando** o titular editar valor, tipo ou campos opcionais, **então** o saldo mudará apenas pela diferença contábil, o histórico privado guardará os valores anteriores e novos, e a auditoria genérica não incluirá dados sensíveis. Versão obsoleta ou titular diferente impedirá a edição.
**Dado** uma categoria ou subcategoria própria usada em lançamentos, **quando** ela for arquivada, **então** os vínculos históricos permanecerão consultáveis e ela não poderá ser aplicada a novos lançamentos; arquivar a raiz também bloqueia suas subcategorias.

**Dado** uma classificação vinculada a lançamento, **quando** sua exclusão for solicitada, **então** a exclusão será recusada sem modificar o histórico.
**Dado** duas etiquetas próprias e um lançamento próprio, **quando** associá-las repetidamente, **então** cada etiqueta aparecerá uma única vez; remover uma associação preservará o lançamento e seu valor contábil. Etiquetas alheias ou arquivadas não poderão ser associadas, mas vínculos históricos de etiquetas arquivadas permanecerão consultáveis. Consultas e filtros de etiquetas retornarão somente dados do titular.
**Dado** um centro de custo próprio vinculado a um lançamento, **quando** ele for arquivado, **então** o vínculo e o saldo permanecerão iguais e novos vínculos serão recusados até sua restauração. Um centro de outro titular será recusado; consultas e filtros por centro de custo respeitarão o titular.
**Dado** uma entidade própria vinculada a um lançamento, **quando** ela for desativada ou mesclada, **então** o identificador histórico do vínculo permanecerá; apenas novos vínculos poderão apontar à principal ativa. Uma entidade de outro titular será recusada, e um lançamento poderá ter somente texto livre sem criar entidade.
**Dado** uma entidade sem vínculos nem retenção impeditiva, **quando** o titular consultar o impacto e confirmar a eliminação, **então** ela ficará restaurável por 30 dias e terá os campos identificadores anonimizados depois do prazo. Com qualquer vínculo financeiro ou relação de mesclagem, a eliminação será recusada sem alterar o histórico.
**Dado** lançamentos próximos aos limites de dia, semana e mês, **quando** o titular consultar as visões temporais, **então** cada lançamento aparecerá uma vez no período civil correspondente ao fuso IANA registrado para ele, com semana iniciada no domingo e intervalos de instantes `[início, fim)`; ao mudar de fuso, o titular escolherá explicitamente entre reinterpretar os itens existentes no novo fuso ou aplicá-lo somente aos novos, e a escolha será persistida e auditável, sem alterar instantes armazenados. Os totais serão calculados com precisão Decimal e apresentados separadamente por moeda, sem acesso a dados de outro titular.
**Dado** um lançamento arquivado, **quando** o titular consultar o dia, a semana ou o mês correspondente, **então** ele aparecerá na lista e nos totais do período, como no diário, nas séries e no saldo; um lançamento na lixeira não aparecerá (ADR-034, adendo de 22/12/2026; implementação pendente).
**Referências:** RF-021 a RF-025, RF-026, RF-027, RF-030, RF-067 a RF-069; RN-006, RN-007, RN-013, RN-014, RN-046, RN-047; RII-010 a RII-012; INV-009, INV-010; ADR-034.

### CA-005 — Transferência

**Dado** duas contas do usuário, **quando** ele registrar uma transferência ocorrida fora da Seshat Finance, **então** origem e destino organizacionais serão atualizados atomicamente, o patrimônio permanecerá igual e nenhuma ordem será enviada a terceiros.  
**Dado** uma transferência registrada, **quando** seu proprietário consultar a lista ou o detalhe, **então** verá o par de lançamentos e seu estado; outro usuário não terá acesso.
**Dado** uma transferência gravada com uma `Idempotency-Key` UUID v4, **quando** o titular repetir o mesmo comando com a mesma chave em até 24 horas, **então** receberá a mesma transferência sem novo efeito nos saldos nem nova auditoria, mesmo que o par tenha mudado de ciclo de vida. A mesma chave com conteúdo diferente ou em execução concorrente retornará 409 sem escrita; chave ausente ou inválida retornará 400.
**Referências:** RF-028; RN-003, RN-008, RN-009; RNF-049; RII-017; ADR-035.

### CA-006 — Ajuste

**Dado** divergência de saldo, **quando** justificar e confirmar a conciliação, **então** será criado ajuste pela diferença e o histórico guardará ambos os saldos.  
**Dado** saldo informado igual ao saldo atual, **quando** confirmar a conciliação, **então** nenhum ajuste nem lançamento será criado e a operação será recusada como inválida.  
**Dado** um ajuste gravado com uma `Idempotency-Key` UUID v4, **quando** o titular repetir o mesmo comando com a mesma chave em até 24 horas, **então** receberá o mesmo ajuste sem novo lançamento nem nova auditoria, mesmo que o saldo da conta já tenha mudado. A mesma chave com conteúdo diferente ou em execução concorrente retornará 409 sem escrita; chave ausente ou inválida retornará 400.  
**Referências:** RF-019, RF-029; RN-010; RNF-049; RII-017; ADR-035.

### CA-007 — Exclusão e restauração

**Dado** movimentação válida, **quando** for à lixeira, **então** deixará de afetar saldos; **quando** restaurada, voltará a afetá-los uma única vez.  
**Dado** o filtro explícito de lixeira, **quando** consultar movimentações, **então** apenas registros do usuário naquele estado serão retornados.  
**Dado** uma consulta ordinária sem filtro de estado, **quando** listar contas, movimentações ou transferências, **então** os itens na lixeira não aparecerão; ativos e arquivados continuarão listados.  
**Dado** um item já na lixeira, **quando** for enviado à lixeira novamente, ou um item fora da lixeira **quando** for restaurado, **então** a operação devolverá o estado atual sem nova versão, sem alteração de saldo e sem novo evento de auditoria.  
**Dado** um item arquivado enviado à lixeira, **quando** restaurado, **então** voltará ao estado arquivado; desarquivar é uma ação distinta.  
**Dado** um lançamento ou transferência na lixeira, **quando** o titular digitar o identificador do item e confirmar a eliminação definitiva, **então** o item deixará a lixeira e todas as consultas, não poderá ser restaurado, os saldos não mudarão e um evento de auditoria `eliminated` será registrado.  
**Dado** um item na lixeira há mais de 30 dias, sem reembolso nem ajuste vinculado, **quando** a rotina de retenção executar, **então** ele será eliminado com auditoria do ator de sistema; itens mais recentes ou vinculados permanecerão restauráveis.  
**Referências:** RF-032, RF-090; RN-005, RN-046, RN-047; RNF-056; RII-008; RII-026.

### CA-008 — Cartão e fatura

**Dado** cartão vinculado, **quando** uma compra for registrada, **então** despesa e obrigação organizacionais aumentarão sem reduzir a conta pagadora; **quando** o usuário declarar o pagamento feito externamente, obrigação e saldo diminuirão sem duplicar a despesa ou iniciar pagamento.  
**Referências:** RF-038, RF-039, RF-043 a RF-045; RN-015 a RN-017.

### CA-009 — Parcelamento

**Dado** principal, quantidade, taxa, periodicidade e método, **quando** visualizar a prévia, **então** serão mostrados principal, juros, total e parcelas; após confirmar, a soma das parcelas será igual ao total.  
**Referências:** RF-040 a RF-042; RN-018 a RN-021; RNF-047.

### CA-010 — Recorrência

**Dado** recorrência ativa, **quando** uma ocorrência entrar no horizonte, **então** aparecerá somente na projeção; apenas a declaração explícita de que ocorreu fora da Seshat Finance criará um registro efetivado.  
**Referências:** RF-036, RF-037, RF-057 a RF-060; RN-025 a RN-027.

### CA-011 — Obrigação vencida

**Dado** evento futuro obrigatório, **quando** vencer sem confirmação, **então** permanecerá ativo, vermelho com rótulo textual e notificável; evento opcional seguirá arquivamento. A notificação segue o CA-026.  
**Referências:** RF-061, RF-063, RF-086; RN-028; RNF-044; ADR-054.

### CA-012 — Cenários

**Dado** uma projeção, **quando** criar e alterar cenário, **então** dados reais e demais cenários permanecerão inalterados.  
**Referências:** RF-062; RN-029.

### CA-013 — Metas

**Dado** receita ou transferência recebida elegível, **quando** distribuir seu valor entre metas, **então** a soma não excederá o valor elegível da origem e o progresso será atualizado.  
**Referências:** RF-047 a RF-050; RN-031 a RN-033, RN-068 a RN-071.

### CA-014 — Investimento manual

**Dado** investimento e eventos, **quando** informar valor atual, **então** posição, custo, rentabilidade e saldo investido serão recalculados e o patrimônio usará o valor atual.  
**Referências:** RF-051 a RF-055; RN-034, RN-035.

### CA-015 — Importação

**Dado** arquivo suportado, **quando** for processado, **então** nenhuma linha afetará saldos antes da confirmação; erros, mapeamentos e duplicidades serão exibidos.  
**Dado** um PDF com qualquer texto extraível, **quando** for importado, **então** será tratado como digital, seus bytes não serão armazenados e o usuário será informado, antes da confirmação, das páginas não lidas ou possivelmente incompletas: toda página sem linhas de movimentação reconhecidas, mesmo que tenha algum texto, e toda página com linhas reconhecidas em que imagens cobrem uma parte relevante (definição técnica da ADR-052; limiar de 10% da área da página, aprovado pelo product owner em 24/12/2026, ADR-056).  
**Dado** um PDF digital com sinal, moeda, data ou valor que não esteja claro, **quando** a prévia for exibida, **então** a linha mostrará o problema, nada será presumido e a confirmação ficará bloqueada até o titular corrigir ou excluir a linha.  
**Dado** um PDF com senha, corrompido, só com imagens, sem movimentações reconhecidas ou acima dos limites, **quando** for enviado, **então** será recusado com o motivo e nenhuma linha será criada.  
**Dado** um PDF escaneado em que nenhuma página tem texto extraível, **quando** for enviado, **então** seus bytes ficarão somente cifrados e serão apagados ao fim do processamento, com sucesso ou falha, e em no máximo 1 hora, salvo enquanto os serviços ou o banco estiverem fora do ar (aprovado pelo product owner em 24/12/2026, ADR-052).  
**Referências:** RF-074 a RF-079; RN-038 a RN-040, RN-044, RN-081 (aprovada pelo product owner em 24/12/2026); ADR-051, ADR-052, ADR-056.

### CA-016 — Reversão

**Dado** lote sem dependências, **quando** revertido, **então** todas as movimentações serão retiradas atomicamente; havendo dependências, nenhuma será revertida e os bloqueios serão listados.  
**Dado** um lote com movimentações editadas depois da importação (valor, tipo, data ou descrição), **quando** o titular consultar a reversão, **então** será avisado de quantas foram editadas e de que elas também serão revertidas.  
**Dado** um lote sem dependências, **quando** o titular confirmar a reversão, **então** precisará informar a quantidade de movimentações a reverter; se ela não conferir, a reversão será recusada e nada será gravado.  
**Referências:** RF-080; RN-041 a RN-044; RNF-049; ADR-055.

### CA-017 — Exportação

**Dado** filtros e formato, **quando** a exportação terminar, **então** conterá apenas dados autorizados e filtrados, com datas brasileiras, valores precisos e UTF-8.  
**Dado** um arquivo pronto, **quando** o titular perder o acesso ao escopo ou passarem 24 horas, **então** o download será recusado.  
**Dado** uma exportação em qualquer estado, **quando** o titular a excluir, **então** o arquivo e o registro serão apagados, os links deixarão de valer e a vaga será liberada.  
**Referências:** RF-081 a RF-084; RN-045; RNF-011; INV-035; ADR-060, ADR-062.

### CA-018 — Pesquisa e painel

**Dado** histórico financeiro, **quando** pesquisar, ordenar ou filtrar, **então** resultados e totais refletirão a seleção; o painel separará saldos, dívidas e patrimônio.  
**Referências:** RF-064 a RF-073; RN-003 a RN-005.

### CA-019 — Família

**Dado** grupo com os quatro papéis, **quando** cada participante operar dados, **então** a matriz será aplicada no servidor, contas individuais ficarão invisíveis e a autoria será preservada.  
**Referências:** RF-009 a RF-014; RN-049 a RN-053; RNF-029.

### CA-020 — Eliminação

**Dado** usuário reautenticado, **quando** confirmar duas vezes, **então** o acesso será bloqueado imediatamente, dados ativos serão eliminados ou anonimizados em 24 horas e backups expirarão em 14 dias.  
**Referências:** RF-007, RF-008; RN-048; RNF-034 a RNF-039.

### CA-021 — Acessibilidade

**Dado** usuário usando teclado e tecnologia assistiva, **quando** executar jornadas críticas, **então** foco, rótulos, erros, estados e confirmações atenderão WCAG 2.2 AA.  
**Referências:** RNF-041 a RNF-046.

### CA-022 — Desempenho

**Dado** volume dentro do baseline, **quando** executar testes representativos, **então** ao menos 95% das operações atenderão RNF-006 a RNF-011.  
**Referências:** RNF-006 a RNF-012.

### CA-023 — Backup

**Dado** backup diário, **quando** ocorrer teste trimestral, **então** dados consistentes serão recuperados dentro do RPO e RTO.  
**Referências:** RNF-015 a RNF-019.

### CA-024 — Precisão

**Dado** valores, moedas e operações pareadas, **quando** cálculos forem repetidos, **então** resultados serão determinísticos, reconciliáveis e sem erro de ponto flutuante.  
**Referências:** RNF-047 a RNF-052.

### CA-025 — Reembolso vinculado

**Dada** despesa própria, **quando** registrar um ou mais reembolsos na mesma moeda e em conta ativa, **então** cada receita e vínculo surgirão atomicamente e a soma líquida não superará a despesa, mesmo com pedidos simultâneos ou repetidos. **Quando** corrigir um reembolso, **então** será criado lançamento compensatório com motivo e auditoria, sem apagar o lançamento anterior. **Quando** arquivar, enviar à lixeira ou restaurar lançamento vinculado, **então** o valor líquido e os efeitos de saldo serão recalculados sem perder o vínculo. A apresentação como receita separada ou compensação visual produzirá o mesmo valor líquido.

**Referências:** RF-026, RF-032, RF-034; RN-005, RN-011, RN-058, RN-059; INV-046.

### CA-026 — Notificações internas

**Dado** o tipo correspondente ativo, **quando** uma conta ficar com saldo negativo, faltarem até 3 dias para o fechamento ou o vencimento de uma fatura, para uma obrigação pendente ou para o prazo de uma meta, ou uma obrigação vencer sem resolução, **então** a central interna apresentará uma notificação não lida, com ligação para o registro e sem valores financeiros no texto. As condições exatas são definição técnica da ADR-054, não decidida pelo product owner.
**Dado** uma notificação não lida, **quando** o titular a marcar como lida, **então** ela permanecerá na central como lida até completar 90 dias.
**Dado** um tipo organizacional desativado, **quando** seu gatilho ocorrer, **então** nenhuma notificação será criada, e o estado no próprio registro continuará visível. Avisos de segurança não terão opção de desativação.

**Referências:** RF-085 a RF-087; RN-054 a RN-056; INV-036, INV-044; RII-023; ADR-054.
