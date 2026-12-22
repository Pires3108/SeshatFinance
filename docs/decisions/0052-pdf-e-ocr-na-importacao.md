# ADR-052 — PDF e OCR na importação

## Status

Aceita em 22/12/2026 por decisão do product owner (D1), para as US-077 e US-078. Implementação pendente. Altera a [ADR-051](0051-importacao-estruturada.md) somente para o PDF escaneado que precisa de OCR; todo o resto da ADR-051 continua valendo.

## Contexto

O RF-074 pede a importação de PDF digital e de PDF escaneado com OCR. A ADR-051 lê o arquivo só na memória da requisição e nunca grava os bytes, em nenhum lugar. Isso atende o PDF digital, cujo texto já está no arquivo. O OCR é demorado e roda no worker (ADR-012), outro processo, que precisa receber os bytes depois que a requisição terminou. A RN-044 e o RF-079 proíbem conservar o arquivo original.

## Decisão

### Aprovado pelo product owner em 22/12/2026

- **PDF digital:** é lido na memória da API e nunca é armazenado, como os demais formatos da ADR-051.
- **PDF escaneado que precisa de OCR:** só neste caso, os bytes ficam cifrados no PostgreSQL por no máximo 1 hora e são apagados assim que o processamento termina.

### Definição técnica, não decidida pelo product owner

Os itens abaixo preenchem detalhes que a decisão deixou abertos, com a opção mais conservadora compatível com os requisitos existentes. Podem ser revistos sem mudar a decisão acima.

- **Quando o PDF precisa de OCR.** A API tenta primeiro ler o texto em memória. Só há gravação quando alguma página com conteúdo não tem texto extraível. Um PDF misto segue inteiro para o OCR: nenhuma página é ignorada em silêncio. Arquivo recusado na validação (RNF-030) nunca é gravado.
- **Limites.** Continuam os 5 MiB e as 10 000 linhas da ADR-051.
- **Cifra.** A API cifra em memória, antes da gravação, com AES-256-GCM e nonce aleatório por arquivo. O id do lote e o do titular entram como dados autenticados, para que um conteúdo não possa ser trocado entre lotes.
- **Chave.** É um segredo próprio, fornecido por ambiente à API e ao worker, fora do código e do banco (RNF-031). O identificador da chave acompanha os bytes cifrados, para permitir rotação. Sem chave válida, o PDF escaneado é recusado: nunca há gravação em claro. Os outros formatos continuam funcionando.
- **Prazo.** A hora conta a partir da gravação dos bytes. A validade é de 50 minutos e a limpeza roda ao menos a cada 5 minutos, na API e no worker, para que a exclusão ocorra dentro da hora. Bytes vencidos nunca são decifrados. O prazo vale também para um lote na fila, em execução ou à espera de nova tentativa.
- **Fim do processamento.** A transação que grava o staging, ou a falha definitiva, também apaga os bytes. Uma falha temporária com nova tentativa pendente ainda não é o fim, mas não estende o prazo.
- **Prazo esgotado.** O lote passa a `failed` com um código próprio, e o titular precisa reenviar o arquivo.
- **Descarte e eliminação.** Descartar o lote ou eliminar a conta apaga os bytes na mesma transação.
- **Onde os bytes podem estar.** Só na memória dos processos e numa tabela exclusiva, separada do lote. A tabela é `UNLOGGED`, para não passar pelo WAL, e seus dados ficam fora do backup lógico. Uma queda do banco pode esvaziá-la; nesse caso, o lote falha e o arquivo é reenviado. A mensagem da fila e a dead-letter levam só o id do lote. O OCR não grava arquivos temporários: PDF decifrado, imagens das páginas e texto integral ficam só em memória. Persistem apenas as linhas normalizadas do staging e os metadados do lote.
- **Acesso.** Nenhum endpoint devolve os bytes. Logs, erros e auditoria não contêm conteúdo, nome do arquivo nem material de chave.

## Consequências

- O fluxo assíncrono torna visíveis os estados `received` e `validating` da ADR-051. A prévia, as duplicidades e a confirmação não mudam (RN-038, INV-030).
- A RN-044 e o RF-079 passam a registrar a exceção temporária. A API e o worker precisam da mesma chave.
- **Limite do prazo:** se a API e o worker estiverem parados ao mesmo tempo, a exclusão só ocorre quando um deles voltar. Até lá, os bytes continuam cifrados.
- **Limite do armazenamento:** a exclusão da linha não sobrescreve de imediato as páginas físicas do PostgreSQL. O que restar está cifrado, e a chave não fica no banco.
- A infraestrutura da fila (novas tentativas e dead-letter) é decidida em ADR própria.

## Alternativas consideradas

- **Fazer o OCR na requisição da API, sem gravar nada:** contraria a ADR-012 e prejudica as requisições interativas.
- **Object storage com URL assinada:** acrescenta outro local e outro ciclo de exclusão para um arquivo que vive no máximo 1 hora.
- **Guardar também o PDF digital:** desnecessário, porque o texto é lido na própria requisição.
- **Guardar os bytes na mensagem da fila:** espalharia cópias por novas tentativas, histórico e dead-letter.

## Referências e rastreabilidade

RF-074, RF-077, RF-079; RN-038, RN-044; RNF-010, RNF-030, RNF-031, RNF-034, RNF-037; CA-015; INV-030, INV-042, INV-044; ADR-012, ADR-051; US-077, US-078, US-081.

A implementação deve comprovar que:

- o PDF digital não grava bytes;
- o PDF escaneado só é gravado cifrado, e é recusado sem chave;
- os bytes somem no sucesso, na falha definitiva, no descarte e no prazo, inclusive com a fila parada;
- logs, fila e dead-letter não contêm conteúdo do arquivo.
