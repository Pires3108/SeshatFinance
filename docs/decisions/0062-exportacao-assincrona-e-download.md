# ADR-062 — Exportação assíncrona, expiração e download

## Status

Aceita para a US-085 (SESHAT-101). O product owner aprovou em 24/12/2026 as regras RN-076 a RN-079 (ADR-060, RII-021), os limites, o armazenamento cifrado no PostgreSQL e a exclusão antes do prazo.

**A funcionalidade continua desligada.** Ela só pode ser ligada em produção quando a emissão do link pedir a senha do titular, o que ainda não existe e cabe à US-089 (SESHAT-105). Veja "Condição para ligar".

## Contexto

O RNF-011 pede até 100 mil registros em segundo plano, com progresso e resultado recuperável. A SESHAT-101 pede escopo congelado, autorização conferida na geração e em cada download, URL assinada curta, arquivo privado por 24 horas e limpeza que possa ser repetida. O ADR-060 define o conteúdo e exige que o arquivo seja gravado em um destino próprio e só publicado depois de pronto.

## Decisão

**Chave geral.** `EXPORTS_ENABLED` só liga a funcionalidade com o valor exato `true`, e vale separadamente na API e no worker. Desligada, toda rota responde 404 antes da autenticação e o worker não reserva jobs de exportação. A limpeza continua, para que arquivos deixados para trás expirem. Ligada sem chave de cifra válida, a API responde 503 e o worker registra `export_configuration_invalid`: nunca há gravação em claro.

**Pedido.** `POST /exports` valida a seleção e a autorização, e grava na mesma transação o pedido, o job `export.generate` (ADR-053) e a resposta idempotente (ADR-035). O escopo fica congelado no pedido. O job leva só o id da exportação.

**Limites.** Uma exportação em andamento por titular, 5 arquivos disponíveis por titular (um arquivo perdido em uma queda do banco não conta) e 10 exportações em andamento no total. Um lock transacional faz pedidos simultâneos respeitarem os limites. Excluir uma exportação libera a vaga na hora. Uma exportação não terminada 2 horas depois do pedido é dada como falha e deixa de contar.

**Geração.** O worker usa um `JobWorker` só para exportações, uma por vez em cada processo. A reserva de jobs e a renovação do lease usam as conexões com limite curto de espera da fila (ADR-053); a leitura do snapshot e a gravação do arquivo usam as conexões sem esse limite, porque levam mais tempo. São até 3 tentativas de 12 minutos. Cada tentativa:

1. assume a exportação com um id de arquivo novo, o que tira o direito de publicar de qualquer tentativa anterior;
2. confere de novo o titular e cada id do filtro;
3. lê um único snapshot (ADR-060) e grava o arquivo em partes, com o progresso atualizado no máximo uma vez por segundo;
4. publica o arquivo com um único comando, depois de fechar o snapshot.

Um arquivo parcial nunca é alcançável. Repetir o job de uma exportação terminada não faz nada.

**Falhas.** Excesso de registros ou de tamanho e acesso revogado são finais. Também é final a falta de tempo até o prazo, porque uma nova tentativa teria ainda menos. As demais falhas voltam à fila enquanto houver outra tentativa. O sinal de interrupção traz a causa, e a exportação segue a mesma decisão que o worker toma sobre o job (ADR-053): tempo esgotado ou lease perdido na última tentativa, prazo do job vencido e nova tentativa que passaria do prazo são falhas finais. Só o encerramento do worker devolve a tentativa. Só códigos são gravados. Se o processo cair na última tentativa, ninguém registra a falha: a exportação aparece em andamento até o prazo de 2 horas e, depois, como falha por tempo.

**Tamanho.** O limite é de 200 mil registros (ADR-060) e de 100 MiB gravados, já comprimidos. Acima deles a exportação é recusada inteira, nunca truncada.

**Formatos.** JSON em um arquivo, ou um ZIP com um CSV por conjunto e o `manifest.json`. O ZIP é escrito com `node:zlib`, sem dependência nova. O Excel entra depois da US-083, como mais um formato.

**Armazenamento.** As partes ficam cifradas em uma tabela própria do PostgreSQL, como na ADR-052. São comprimidas e cifradas com AES-256-GCM e nonce aleatório. Exportação, titular, arquivo, posição e marca de fim entram como dados autenticados: uma parte trocada, reordenada ou faltando é detectada. A tabela é `UNLOGGED`; se uma queda do banco a esvaziar, a exportação aparece como falha e pode ser pedida de novo.

**Chaves.** `EXPORT_FILE_KEYS` traz pares `id:chave`, com 32 bytes aleatórios em base64url, iguais na API e no worker. A primeira cifra e assina; as demais só leem. A troca é feita em etapas, para que nenhum processo receba algo que não sabe ler:

1. acrescente a chave nova **no fim** da lista, na API e no worker, e reinicie os dois;
2. com todos atualizados, passe a nova para a **frente**, nos dois;
3. pelo menos 24 horas depois de o último processo passar pela etapa 2, remova a antiga e destrua-a.

Com suspeita de vazamento, não espere as 24 horas:

1. coloque uma chave nova no lugar da antiga, na API e no worker, e reinicie os dois;
2. depois que nenhum processo usar mais a antiga, apague as partes cifradas com ela: `DELETE FROM export_file_chunks WHERE key_id = '<id removido>'`;
3. destrua a chave antiga.

Os arquivos cifrados com ela deixam de abrir já na etapa 1, e os links já emitidos deixam de valer. Sem a etapa 2, essas exportações continuariam aparecendo como prontas e ocupando o limite de 5 arquivos. Com ela, aparecem como falha (`file_unavailable`), deixam de contar e podem ser pedidas de novo. A chave nova precisa ter outro id, porque a etapa 2 apaga pelo id.

**Download.** `POST /exports/:id/download-link` confere titular, estado, prazo, escopo e existência do arquivo, e devolve um link assinado que vale 60 segundos, sem passar da expiração do arquivo. `GET /exports/:id/file` exige as três coisas: a assinatura, a sessão do titular e a mesma conferência de autorização. Um link vazado não serve a outra pessoa, e revogar o acesso para os links já emitidos. A assinatura é HMAC-SHA256, com chave derivada da chave de cifra. Um download lento é interrompido quando o arquivo expira. A sessão, o titular e o escopo são conferidos só na abertura: um download já iniciado termina mesmo que o titular encerre todas as sessões ou perca o acesso durante a transferência. Depois da abertura, só a expiração e a exclusão da exportação o interrompem.

**Exclusão pelo titular.** `DELETE /exports/:id` apaga, em uma única transação, o registro e as partes do arquivo, e grava o evento `export_deleted`. Vale em qualquer estado e responde 204.

- Exportação inexistente, de outro titular ou já excluída recebe o mesmo 404. Repetir o pedido não muda nada nem gera outro evento.
- Os links já emitidos deixam de valer. Um download em curso é interrompido na próxima parte que precisar ler, e o navegador recebe um arquivo incompleto, nunca um que pareça inteiro. Se a última parte já tiver sido lida quando a exportação é excluída, esse download pode terminar inteiro.
- Uma geração em curso percebe a exclusão ao informar o progresso ou ao publicar, apaga o que gravou e encerra o job sem nova tentativa. Se o processo cair antes disso, a limpeza apaga as partes sem dono. Um job ainda na fila não encontra a exportação e termina sem fazer nada.
- A resposta idempotente do pedido original continua guardada por 24 horas (ADR-035). Repetir o `POST` com a mesma chave devolve a exportação já excluída, e não cria outra.

**Tela.** `/exportacoes` pede, acompanha, baixa e exclui exportações.

- O servidor do Next pede o link assinado e o segue na mesma requisição. O navegador recebe só o conteúdo do arquivo: o link não chega à página, à barra de endereço, ao histórico, ao armazenamento local nem aos logs da web. O arquivo fica na memória do navegador até ser salvo, e só é salvo se o tamanho recebido for o informado pela API.
- A lista é relida a cada 10 segundos, e só enquanto a aba está visível e há exportação em andamento ou a última leitura falhou. Depois de falhas, o intervalo cresce até 1 minuto.
- Cada pedido usa uma chave de idempotência nova. A mesma chave só é repetida quando a resposta do mesmo pedido se perdeu. Se a exportação devolvida já terminou ou não está mais na lista, a tela avisa e não cria outra sozinha.
- O 404 da lista indica exportação desligada: a tela explica e não oferece nenhuma ação.
- Junto dos filtros, a tela avisa que o cadastro sem o dado filtrado entra inteiro, inclusive as entidades com e-mail e telefone completos.
- O titular escolhe grupos de conjuntos, e não cada um dos conjuntos do contrato. O que ficou de fora por causa da lixeira é contado no manifesto do arquivo; a API não informa esse número na lista.

**Auditoria (INV-041, RF-088).** O pedido, a emissão do link, a abertura do download e a exclusão pelo titular gravam um evento cada em `security_events` (ADR-065), com titular, id da exportação, ação, resultado, instante e correlação. Não há filtros, contagens, link nem valores.

- O evento do pedido fica na mesma transação do pedido e do job: os três são gravados ou desfeitos juntos. Repetir a chave de idempotência não gera outro evento.
- O link e o arquivo só são entregues depois de o evento ser gravado. O evento de download registra a abertura, e não que o arquivo chegou inteiro.
- Recusas não geram evento, como na ADR-065.
- Um trigger recusa alterações. O evento permanece depois que a exportação é apagada, por 12 meses ou até a eliminação da conta (RNF-058); a limpeza automática pertence à US-101.

**Respostas.** Exportação inexistente, de outro titular, inacabada, expirada ou sem autorização, e link inválido ou vencido recebem o mesmo 404. O estado mostra apenas datas, contagens, tamanho, código de falha e os filtros escolhidos.

**Expiração.** O arquivo vale 24 horas a partir da publicação, e o banco recusa prazo maior. A expiração vale na leitura e não depende da limpeza. O worker limpa na partida e a cada 5 minutos: encerra o que venceu, apaga partes sem dono e remove, depois de 7 dias do pedido, o registro das exportações expiradas ou com falha. O log traz só contagens e o maior atraso.

## Medição

`export-volume.integration.spec.ts` gera 100 mil movimentações sintéticas de um titular, em JSON e em CSV, e registra no log do CI o tempo, a memória, o tamanho e o maior bloqueio da thread principal. O teste falha se o bloqueio alcançar os 20 segundos da renovação do lease.

Duas execuções no CI, em 24/12/2026 (UTC), com os dois formatos no mesmo processo e a ordem trocada na segunda:

| Formato | Tempo           | Arquivo baixado | Gravado | Maior bloqueio | Aumento da memória do processo       |
| ------- | --------------- | --------------- | ------- | -------------- | ------------------------------------ |
| JSON    | 11,5 s e 11,8 s | 66 MiB          | 3 MiB   | 154 e 133 ms   | 492 MiB (primeiro), 64 MiB (segundo) |
| CSV     | 12,6 s e 13,5 s | 3 MiB           | 3 MiB   | 144 e 170 ms   | 58 MiB (segundo), 504 MiB (primeiro) |

- O tempo fica longe do prazo de 10 minutos do snapshot. Por isso, o prazo e o limite de 200 mil registros não mudam.
- A memória cresce cerca de 500 MiB na primeira exportação do processo, em qualquer formato, e pouco na seguinte. O worker precisa dessa folga. O mínimo com que ele funciona não foi medido.
- Os dados sintéticos são repetitivos e comprimem mais que dados reais. O tamanho gravado com dados reais será maior.
- O limite de 200 mil registros não foi medido.

## Condição para ligar

**Confirmação por senha ao emitir o link.** Decisão do product owner de 24/12/2026: `EXPORTS_ENABLED` só pode ser `true` em produção depois que `POST /exports/:id/download-link` exigir a senha do titular. A história responsável é a US-089 (SESHAT-105). Hoje o download exige sessão, mas não pede a senha. O AGENTS.md pede reautenticação em operações sensíveis, e um arquivo com todo o histórico é uma delas. O código não impede ligar a funcionalidade sem isso: a condição precisa ser conferida antes de mudar a configuração.

## Consequências

- **Dados eliminados depois da geração** permanecem no arquivo já pronto por até 24 horas. O download só é recusado quando o titular perde o acesso ou quando um id usado como filtro deixa de estar disponível.
- **Eliminação de conta (US-092):** precisará apagar também `export_requests` e `export_file_chunks` do titular. Não há chave estrangeira que faça isso.
- **Backup:** o `pg_dump` inclui tabelas `UNLOGGED` por padrão. O backup lógico deve usar `--no-unlogged-table-data` ou excluir os dados de `export_file_chunks`.
- **Risco residual em disco:** apagar as linhas não sobrescreve de imediato as páginas físicas, e um snapshot do provedor pode guardar o conteúdo cifrado. A proteção é manter a chave fora do banco e trocá-la.
- O doc 10 prevê object storage para exportações temporárias. Esta decisão usa o PostgreSQL enquanto não houver um provedor escolhido; a porta `ExportFileStore` permite trocar.
- Proxies e servidores à frente da API não devem registrar a query string das rotas de exportação.
- A tela ainda não pede a senha: a US-089 precisa mudar a emissão do link e o botão de baixar juntos.

## Alternativas consideradas

- **URL assinada que dispensa a sessão.** Permitiria baixar direto do storage, mas quem obtivesse o link leria todo o arquivo.
- **Object storage.** Acrescenta um provedor e outro ciclo de exclusão para um arquivo que vive 24 horas.
- **Arquivo no disco do worker.** A API e o worker podem estar em máquinas diferentes.
- **Gerar durante a requisição.** Manteria o snapshot aberto na velocidade do navegador e não atende o RNF-011.

## Referências e rastreabilidade

RF-081 a RF-083, RF-088; RN-045, RN-076 a RN-079; CA-017; INV-035, INV-036, INV-041, INV-042; RNF-011, RNF-035, RNF-039, RNF-058; RII-021; ADR-035, ADR-052, ADR-053, ADR-060, ADR-065; US-089, US-092, US-101. Verificação: `async-exports.spec.ts`, `export-file-cipher.spec.ts`, `export-download-signer.spec.ts`, `prisma-export-request-repository.integration.spec.ts`, `export-volume.integration.spec.ts`, `export-http.e2e.spec.ts`, `export-journey.integration.spec.ts`, `exports.spec.ts` (worker) e, na web, `app/api/exports/route.spec.ts`, os testes de `app/exportacoes` e `tests/e2e/exports.e2e.ts`.
