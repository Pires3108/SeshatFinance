# ADR-052 — PDF e OCR na importação

## Status

Aceita em 22/12/2026 por decisão do product owner (D1), para as US-077 e US-078. O PDF digital está detalhado na [ADR-056](0056-extracao-de-pdf-digital.md); a implementação do OCR está pendente. Em 24/12/2026, o product owner aprovou o limiar de imagem e a exceção ao limite de 1 hora da US-078 (ver "Exceção ao limite de 1 hora"), que deixa de bloquear a entrada dela em produção. Altera a [ADR-051](0051-importacao-estruturada.md) somente para o PDF escaneado que precisa de OCR; todo o resto da ADR-051 continua valendo.

## Contexto

O RF-074 pede a importação de PDF digital e de PDF escaneado com OCR. A ADR-051 lê o arquivo só na memória da requisição e nunca grava os bytes, em nenhum lugar. Isso atende o PDF digital, cujo texto já está no arquivo. O OCR é demorado e roda no worker (ADR-012), outro processo, que precisa receber os bytes depois que a requisição terminou. A RN-044 e o RF-079 proíbem conservar o arquivo original.

## Decisão

### Aprovado pelo product owner em 22/12/2026

- **PDF digital:** é lido na memória da API e nunca é armazenado, como os demais formatos da ADR-051.
- **PDF escaneado que precisa de OCR:** só neste caso, os bytes ficam cifrados no PostgreSQL por no máximo 1 hora e são apagados assim que o processamento termina.

### Definição técnica, não decidida pelo product owner

Os itens abaixo preenchem detalhes que a decisão deixou abertos, com a opção mais conservadora compatível com os requisitos existentes. Podem ser revistos sem mudar a decisão acima.

- **Quando o PDF precisa de OCR.** A API tenta primeiro ler o texto em memória. Um PDF com qualquer texto extraível é digital e nunca é armazenado. O OCR só se aplica quando nenhuma página tem texto extraível. Esta regra fica dentro da aprovação, porque guarda o menor número possível de arquivos.
- **PDF misto.** Segue a regra do digital. Antes da confirmação, o usuário é informado das páginas não lidas ou possivelmente incompletas: toda página sem linhas de movimentação reconhecidas, mesmo que tenha algum texto, e toda página com linhas reconhecidas em que imagens cobrem uma parte relevante. Um logotipo pequeno numa página com linhas reconhecidas não gera aviso. O limiar de "parte relevante" é de 10% da área da página (ADR-056), aprovado pelo product owner em 24/12/2026. Nenhuma página é ignorada em silêncio.
- **Limites.** Continuam os 5 MiB e as 10 000 linhas da ADR-051 (ver "Desvio do RNF-010"). Arquivo recusado na validação (RNF-030) nunca é gravado.
- **Cifra.** A API cifra em memória, antes da gravação, com AES-256-GCM e nonce aleatório por arquivo. O id do lote e o do titular entram como dados autenticados, para que um conteúdo não possa ser trocado entre lotes.
- **Chave.** É um segredo próprio, fornecido por ambiente à API e ao worker, fora do código e do banco (RNF-031). O identificador da chave acompanha os bytes cifrados, para permitir rotação. A chave antiga é destruída depois da rotação, assim que não houver bytes cifrados com ela. Sem chave válida, o PDF escaneado é recusado: nunca há gravação em claro. Os outros formatos continuam funcionando.
- **Prazo.** A hora conta a partir da gravação dos bytes. A validade é de 50 minutos e a limpeza roda ao menos a cada 5 minutos, na API e no worker, além de uma vez na partida de cada processo. Bytes vencidos nunca são decifrados. O prazo vale também para um lote na fila, em execução ou à espera de nova tentativa. Uma linha ainda presente depois de 1 hora gera alerta operacional, só com a contagem e o atraso (RNF-019).
- **Job de OCR no prazo.** O job é interrompido quando a validade termina e não grava nenhuma linha de staging depois disso. A transação final confere a validade pelo relógio do banco. Durante o OCR, o job não mantém transação aberta nem trava de linha que impeça a limpeza.
- **Fim do processamento.** A transação que grava o staging, ou a falha definitiva, também apaga os bytes. Uma falha temporária com nova tentativa pendente ainda não é o fim, mas não estende o prazo.
- **Prazo esgotado.** O lote passa a `failed` com um código próprio, e o titular precisa reenviar o arquivo com uma nova `Idempotency-Key`. Repetir a chave anterior, enquanto ela valer, devolve o lote que falhou (ADR-035).
- **Descarte e eliminação.** Descartar o lote ou eliminar a conta apaga os bytes na mesma transação.
- **Onde os bytes podem estar.** Só na memória dos processos e numa tabela exclusiva, separada do lote. A tabela é `UNLOGGED`, para não passar pelo WAL. Uma queda do banco a esvazia; nesse caso, o lote falha e o arquivo é reenviado. Um desligamento normal do PostgreSQL não a esvazia. A mensagem da fila e a dead-letter levam só o id do lote. O OCR não grava arquivos temporários: PDF decifrado, imagens das páginas e texto integral ficam só em memória. Persistem apenas as linhas normalizadas do staging e os metadados do lote.
- **Backup.** O `pg_dump` inclui por padrão os dados de tabelas `UNLOGGED`. Por isso, o backup lógico usa `--no-unlogged-table-data` ou `--exclude-table-data` para essa tabela, com um teste que comprove a ausência dos dados. A chave nunca fica num backup que contenha os bytes.
- **Acesso.** Nenhum endpoint devolve os bytes. Logs, erros e auditoria não contêm conteúdo, nome do arquivo nem material de chave.

### Exceção ao limite de 1 hora

**Aprovada pelo product owner em 24/12/2026 (opção 1).** Os bytes cifrados do OCR podem passar de 1 hora se os serviços ou o banco estiverem fora do ar.

O limite aprovado em 22/12/2026 era absoluto. O desenho acima **não consegue garanti-lo** nestes casos:

- a API e o worker estão parados ao mesmo tempo, o que é esperado em camadas gratuitas que adormecem (RNF-006);
- o banco está parado ou inacessível;
- a limpeza falha repetidamente.

Nesses casos, os bytes continuam cifrados e não são mais decifrados pela aplicação, mas a exclusão pode passar de 1 hora. As opções apresentadas foram:

1. aceitar essa exceção ao limite (**escolhida**); ou
2. exigir uma limpeza independente dos dois processos. Uma limpeza externa cobre a API e o worker parados, mas não apaga nada enquanto o banco estiver inacessível.

A exceção vale só enquanto durar a indisponibilidade: a limpeza roda na partida de cada processo e apaga o que venceu. Uma limpeza que falha com os serviços e o banco no ar não foi citada na aprovação; é tratada como defeito e gera o alerta operacional descrito acima. A US-077 (PDF digital) não depende desta decisão, porque não armazena bytes.

### Desvio do RNF-010

O RNF-010 pede lotes de até 10 mil linhas ou 20 MB em segundo plano, com progresso, em até 2 minutos. Esta parte também é **definição técnica, não decidida pelo product owner**.

- **Tamanho:** o limite continua em 5 MiB, e não 20 MB. O motivo é que o arquivo inteiro fica na memória da API e, no OCR, também na do worker.
- **Progresso:** o PDF digital é lido na própria requisição, sem progresso. No OCR, o usuário vê o estado do lote, mas não um percentual.
- **Tempo:** a meta de 2 minutos não está comprovada para o OCR, porque o tempo depende do número de páginas e da infraestrutura, ainda não escolhida.
- **Quando rever:** depois de medir memória e tempo de OCR com arquivos representativos na infraestrutura escolhida, e no máximo nos testes de desempenho da US-096.

## Consequências

- O fluxo assíncrono torna visíveis os estados `received` e `validating` da ADR-051. A prévia, as duplicidades e a confirmação não mudam (RN-038, INV-030).
- A RN-044 e o RF-079 passam a registrar a exceção temporária. A API e o worker precisam da mesma chave.
- **Risco residual em disco:** a exclusão da linha não sobrescreve de imediato as páginas físicas do PostgreSQL. Um snapshot de disco do provedor pode conter os bytes cifrados e guardá-los por mais de 1 hora, conforme a retenção do provedor. A proteção é a cifra, com a chave fora do snapshot e a destruição da chave antiga depois da rotação.
- Um PDF escaneado que tenha algum texto, como um rodapé, é tratado como digital e não passa por OCR. As páginas sem linhas reconhecidas são informadas como não lidas ou possivelmente incompletas, e o usuário pode enviar outro arquivo.
- A infraestrutura da fila (novas tentativas e dead-letter) é decidida em ADR própria.

## Alternativas consideradas

- **Fazer o OCR na requisição da API, sem gravar nada:** contraria a ADR-012 e prejudica as requisições interativas.
- **Object storage com URL assinada:** acrescenta outro local e outro ciclo de exclusão para um arquivo que vive no máximo 1 hora.
- **Guardar também o PDF digital:** desnecessário, porque o texto é lido na própria requisição.
- **Guardar os bytes na mensagem da fila:** espalharia cópias por novas tentativas, histórico e dead-letter.

## Referências e rastreabilidade

RF-074, RF-077, RF-079; RN-038, RN-044; RNF-006, RNF-010, RNF-015, RNF-019, RNF-030, RNF-031, RNF-034, RNF-037; CA-015; INV-030, INV-042, INV-044; ADR-012, ADR-035, ADR-051; US-077, US-078, US-081, US-096.

A implementação deve comprovar que:

- o PDF digital e o misto não gravam bytes;
- são informadas como não lidas ou possivelmente incompletas: a página só com imagem, a página escaneada com um rodapé em texto e a página com linhas reconhecidas e imagem acima do limiar; a página com linhas reconhecidas e só um logotipo pequeno não é;
- o PDF escaneado só é gravado cifrado, e é recusado sem chave;
- os bytes somem no sucesso, na falha definitiva, no descarte e no prazo, inclusive com a fila parada e na partida de um processo;
- o job para no prazo, não grava staging depois dele e não bloqueia a limpeza;
- uma linha com mais de 1 hora gera alerta;
- o backup lógico não contém os dados da tabela;
- logs, fila e dead-letter não contêm conteúdo do arquivo.
