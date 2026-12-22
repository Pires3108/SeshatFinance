# ADR-065 — Lista e encerramento de sessões

## Status

Aceita em 22/12/2026 por decisão do product owner, para a US-091 (SESHAT-107). Complementa a ADR-013. Implementada na API e no web.

## Contexto

O RF-005 pede que o titular veja as sessões ativas e as encerre uma a uma ou em conjunto. O RNF-026 fixa os limites de 30 minutos sem atividade e de 12 horas após o login. As INV-041 e INV-042 pedem auditoria das ações de acesso, sem segredo.

A ADR-013 já guardava sessões revogáveis, mas faltavam a lista, a identificação do dispositivo e a auditoria. Além disso, uma sessão usada em uma instância da API com o relógio um pouco adiantado era recusada pelas demais.

## Decisão

### Aprovado pelo product owner em 22/12/2026

- **Dispositivo.** Guardamos só a família do navegador e a do sistema operacional, cada uma de uma lista fechada, em duas colunas opcionais de `user_sessions`. O cabeçalho `User-Agent` é lido no login por uma função pura e descartado. O `User-Agent` bruto e o IP nunca são gravados na sessão nem em log. Sessões antigas ou não reconhecidas ficam sem família, e a tela mostra "Dispositivo não identificado".
- **Encerrar todas** inclui a sessão atual. **Encerrar as outras** continua como estava.
- **Auditoria de acesso.** A tabela `security_events` só recebe inclusões e é separada da cadeia financeira (ADR-036). Registra login, saída, encerramento de uma, das outras ou de todas as sessões e o encerramento feito pela recuperação de senha. Não tem token, IP nem dispositivo.
- **Atomicidade.** O evento é gravado na mesma transação da mudança na sessão. Uma chamada que não muda nada não gera evento.
- **Relógios diferentes entre instâncias.** Há uma pequena tolerância, e a última atividade nunca anda para trás.
- **CSRF.** O cookie continua `SameSite=Lax`. O servidor web, que intermedeia as chamadas do navegador, passa a verificar o cabeçalho `Origin`. A verificação cobre só as rotas `POST` e `DELETE` de sessão: login, saída e encerramentos. As demais rotas do web continuam apenas com `SameSite=Lax`.

### Rotas

Todas ficam em `/api/v1/auth/sessions` e autenticam pelo cookie de sessão.

| Rota             | Efeito                                                                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /active`    | Lista as sessões ativas do titular: id opaco, dispositivo, criação, última atividade e se é a atual. A atual vem primeiro; as demais, da mais recente à mais antiga.                                             |
| `DELETE /all`    | Encerra todas e expira o cookie.                                                                                                                                                                                 |
| `DELETE /:id`    | Encerra uma. Se for a atual, expira o cookie. Repetir a chamada para outra sessão já encerrada responde 204, sem novo evento. Se a encerrada foi a atual, a repetição responde 401, porque o cookie já não vale. |
| `DELETE /others` | Já existia. Passa a gerar evento e a responder 503 quando o banco falha.                                                                                                                                         |

Uma sessão inexistente e a de outro titular recebem a mesma resposta 404. Nessas quatro rotas, uma falha do banco responde 503, para não parecer que a sessão terminou.

### Definição técnica

- **Tolerância de 5 segundos.** Uma instância aceita criação ou última atividade até 5 segundos à frente do próprio relógio e recusa acima disso. A tolerância vale só para instantes no futuro: a sessão continua terminando exatamente aos 30 minutos e às 12 horas contados dos instantes gravados.
- **Última atividade.** A atualização grava o maior valor entre o atual e o novo, em um único comando que exige a sessão aberta. Se uma revogação estiver em curso, o comando espera, confere de novo e não reabre a sessão.
- **Sessão vencida.** Ao encerrar, também são fechadas as linhas já vencidas, porque uma instância com relógio atrasado ainda poderia aceitá-las. Só elas, porém, não geram evento.
- **Sessão que pede o encerramento.** Ela precisa continuar aberta dentro da própria transação. Cada encerramento trava todas as sessões abertas do titular, em ordem de id, antes de mudar algo. Se a sessão que fez o pedido foi encerrada nesse intervalo, nada muda e a resposta é 401. A ordem fixa evita deadlock quando duas sessões se encerram ao mesmo tempo: só a primeira conclui.
- **Login simultâneo.** Um login que termina no mesmo instante de "encerrar todas" pode continuar ativo. O efeito é igual ao de entrar logo depois do encerramento.
- **Evento coletivo.** Encerrar as outras ou todas gera um único evento, sem id de sessão. As sessões atingidas têm `revoked_at` igual ao instante do evento.
- **Imutabilidade.** Um trigger recusa `UPDATE` em `security_events`. `DELETE` continua possível para a limpeza de 12 meses (RNF-058, US-101). Não há chave estrangeira para a sessão, para que o evento sobreviva à limpeza dela.
- **Listas fechadas no banco.** Restrições `CHECK` recusam família ou ação fora da lista. Incluir um item exige migração.

## Consequências

- A revogação vale na próxima requisição em qualquer instância, porque cada uso consulta o banco.
- **Implantação:** a migração `20261222150000_session_devices_and_security_events` precisa ser aplicada antes de a nova versão da API iniciar. Sem as colunas e a tabela, login e verificação de sessão falham. A versão anterior da API deve continuar funcionando com a migração aplicada, porque as colunas novas aceitam nulo; isso não foi testado. O proxy à frente do servidor web precisa preservar `Host` ou enviar `X-Forwarded-Host`; sem isso, navegadores que não enviam `Sec-Fetch-Site` têm o login recusado.
- O servidor web repassa o `User-Agent` do navegador no login. Sem isso, a sessão ficaria sem dispositivo identificado.
- A identificação é aproximada. Navegadores baseados no Chromium sem marca própria aparecem como Chrome, e o iPad em modo desktop aparece como macOS. O dado serve para o titular reconhecer a sessão, não para decidir acesso.
- Consultar a lista conta como atividade e renova os 30 minutos da sessão atual.
- Relógios com mais de 5 segundos de diferença ainda causam recusas. As instâncias precisam de sincronização (NTP).
- Diferente da cadeia financeira, `security_events` não detecta adulteração por quem tem acesso total ao banco.
- **Fora deste escopo:** tentativas de login recusadas não geram evento, e ainda não há consulta dos eventos nem limpeza automática. Quando o banco falha, `GET /` e as demais rotas protegidas da API, que validam a sessão no `BearerAuthGuard`, ainda respondem 401.

## Alternativas consideradas

- **Guardar o `User-Agent` ou o IP e resumir na leitura:** mantém dado pessoal desnecessário e aumenta o risco de exposição.
- **Usar uma biblioteca de identificação de navegadores:** acrescenta dependência para uma lista curta e aproximada.
- **Gravar os eventos em `financial_audit_events`:** mistura finalidades e retenções diferentes e faria o login disputar a trava da cadeia financeira.
- **Usar o relógio do banco em todas as verificações:** elimina a diferença entre instâncias, mas contraria a injeção de relógio e dificulta testar os limites exatos.
- **Token anti-CSRF:** acrescenta estado sem ganho claro sobre `SameSite=Lax` com verificação de `Origin`.

## Referências e rastreabilidade

RF-005, RF-088; RNF-026, RNF-032, RNF-058; INV-041, INV-042; ADR-013, ADR-036; US-091 (SESHAT-107), US-101.

Os testes comprovam os limites exatos (1 ms antes e no limite), a tolerância de relógio, a revogação concorrente com o uso, o isolamento entre titulares, a repetição sem novo evento, a transação única de evento e revogação e a ausência do `User-Agent` bruto no banco: `opaque-session.spec.ts`, `session-device.spec.ts`, `prisma-opaque-session-repository.integration.spec.ts`, `auth-sessions.e2e.spec.ts` e `actor-session-authorization.integration.spec.ts`.
