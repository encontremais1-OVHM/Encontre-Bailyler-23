# Encontre Mais — WhatsApp Web Community API

Serviço independente para ligar uma conta WhatsApp ao WhatsApp Web através de **Baileys** (API não oficial). Não utiliza Meta Cloud API.

## Âmbito da integração
A API fornece a ligação WhatsApp e as operações técnicas usadas pelo painel Super Admin:
- iniciar sessão, consultar estado, obter QR e código de emparelhamento, terminar sessão;
- descobrir as Comunidades WhatsApp da conta ligada e os grupos internos associados;
- consultar participantes, ligações de convite e imagens dos grupos;
- adicionar/remover participantes na comunidade e nos subgrupos, exigindo que a conta ligada seja administradora;
- enviar mensagens de notificação.

A API não cria grupos e não decide assinaturas, pagamentos ou elegibilidade. Essas regras continuam no backend da plataforma e no Supabase. Apenas administradores podem criar/gerir grupos no WhatsApp.

## Stack
- Node.js 22 + TypeScript + Express
- `@whiskeysockets/baileys@6.7.24`
- QR Code / pairing code
- Sessão persistente em volume Railway: `/data/whatsapp-auth`
- Supabase externo para confirmar eventos reais de entrada/saída através da Edge Function `whatsapp-confirmation`
- API key de servidor em `x-api-key`

## Endpoints
Todas as rotas `/v1/*` exigem `x-api-key`.

| Método | Endpoint | Descrição |
|---|---|---|
| GET | `/health` | Healthcheck |
| GET | `/v1/session` | Estado da sessão |\n| GET | `/v1/access/orchestrator` | Estado da fila serial, pausa e circuit breaker |\n| POST | `/v1/access/orchestrator/pause` | Pausar/retomar mutações WhatsApp (não altera a fila durável) |
| POST | `/v1/session/connect` | Iniciar ligação |
| GET | `/v1/session/qr` | Obter QR em texto e Data URL |
| POST | `/v1/session/pairing-code` | Pedir código de associação |
| POST | `/v1/session/logout` | Terminar sessão |
| GET | `/v1/community` | Verificar a comunidade principal e se a conta ligada é administradora |
| GET | `/v1/communities` | Descobrir comunidades e subgrupos da conta ligada |
| GET | `/v1/groups/:jid/participants` | Consultar participantes |
| POST | `/v1/groups/:jid/participants/add` | Submeter entrada num grupo/comunidade |
| POST | `/v1/groups/:jid/participants/remove` | Submeter remoção de um grupo/comunidade |
| GET | `/v1/groups/:jid/invite-link` | Obter ligação de convite |
| GET | `/v1/groups/:jid/profile-picture` | Obter imagem do grupo |
| POST | `/v1/messages/send` | Enviar mensagem WhatsApp |

Exemplo de corpo para adicionar/remover: `{"phoneNumber":"+2449XXXXXXXX"}`.

## Implementação específica de comunidades
A API usa o protocolo interno WhatsApp Web de comunidades (`w:g2`) através do socket Baileys, porque a API pública estável do Baileys 6.x não oferece métodos tipados de comunidade. Este protocolo não é documentado nem garantido: mudanças no WhatsApp podem exigir manutenção. Por isso o CI prova apenas compilação; a operação real só pode ser aprovada depois de emparelhar uma conta de teste e executar add/remove numa comunidade de teste.

## Regras de segurança e confirmação
- A comunidade principal é identificada por `COMMUNITY_JID`; as restantes comunidades/grupos são descobertos a partir da sessão ligada.
- Antes de cada alteração, consulta os metadados e exige que a conta ligada seja administradora do grupo/comunidade escolhido.
- Valida se o número existe no WhatsApp e verifica se já é membro/não é membro.
- O resultado da chamada de adição/remoção é apenas uma operação submetida. **Nunca ativa nem termina uma assinatura por si só.**
- A privacidade do destinatário e as regras do WhatsApp podem impedir a inclusão direta; o serviço não transforma uma resposta de convite/recusa em adesão confirmada.
- A remoção da comunidade pede também remoção dos grupos ligados (`linked_groups=true`), conforme o protocolo WhatsApp Web.
- Os eventos reais `group.participants.update` de entrada são assinados com HMAC e enviados para a Edge Function `whatsapp-confirmation`; os eventos de remoção são confirmados pelo RPC `confirm_whatsapp_participant_removed`, protegido para `service_role`.
- Uma resposta HTTP de sucesso da operação nunca altera por si só o estado `joined`; a confirmação depende do evento real ou de reconciliação por snapshot.
- A aplicação deve validar número, inscrição, assinatura, carência e grupo antes de atualizar o estado do membro.
- A API key e a service-role key nunca podem ir para o browser. O frontend chama as Netlify Functions autenticadas, que fazem a comunicação servidor-a-servidor; os eventos do Baileys seguem assinados para a Edge Function `whatsapp-confirmation`.

## Variáveis de ambiente
Copiar `.env.example`:
- `PORT`
- `SERVICE_API_KEY` — mínimo 32 caracteres aleatórios
- `AUTH_DIR=/data/whatsapp-auth`
- `COMMUNITY_JID` — ID WhatsApp da comunidade principal, formato `...@g.us`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- A tabela legada `whatsapp_web_events` não é necessária. Os eventos são validados e processados pela Edge Function `whatsapp-confirmation`, que usa a tabela `whatsapp_webhook_events` já existente.

## Railway
1. Criar um serviço novo ligado a este repositório e branch `main`.
2. Criar um Volume montado em `/data` (obrigatório para persistir a sessão).
3. Definir todas as variáveis de ambiente.
4. Healthcheck: `/health`.
5. Manter apenas uma réplica (uma sessão WhatsApp por volume).\n6. O coordenador serializa todas as mutações da sessão; o estado de pausa/circuit breaker fica persistido em `AUTH_DIR/access-orchestrator.json` no mesmo volume.\n7. A fila de operações de negócio continua persistida em `access_operations` no Supabase; após reinício, os workers existentes voltam a consultar operações elegíveis.
6. Fazer deploy e emparelhar pelo QR ou código.
7. Confirmar que a sessão continua ligada depois de restart.

## Testes obrigatórios antes de desligar o servidor antigo
- CI: instalação, testes do coordenador, typecheck e build aprovados.
- Conta ligada corresponde ao número administrador esperado.
- `GET /v1/community` identifica a comunidade principal e confirma que a conta é admin.
- Teste de adicionar um número de teste e observar evento real de entrada.
- Teste de remover o mesmo número e observar evento real de saída.
- Testar números que já são membros, números inválidos, conta sem admin e sessão desligada.
- Verificar persistência dos eventos no Supabase.
- Só depois ligar o frontend através de uma Edge Function e fazer testes de ponta a ponta.
- Não pausar o servidor antigo até todos os testes passarem.

## Aviso
Baileys é uma biblioteca não oficial, sem afiliação ou suporte do WhatsApp. Mudanças no protocolo podem interromper o serviço e a automação pode expor a conta a restrições. A entrada direta pode ser recusada pelas configurações de privacidade do utilizador ou por limitações do WhatsApp; o serviço devolve o resultado da operação e não finge que a adesão foi concluída.

A compilação valida os contratos TypeScript; a aprovação operacional exige emparelhar a conta administradora e testar QR, código, descoberta de comunidades, sincronização, entrada e remoção com um número de teste.


## Access Orchestrator (rollout controlado)
- O Supabase mantém a fila durável em `access_operations`; o Railway executa um único consumidor FIFO por sessão.
- O consumidor usa os RPCs `claim_whatsapp_access_operation` e `finish_whatsapp_access_operation`, com lease/owner/token para reserva atómica e recuperação de processos interrompidos.
- O worker consulta a fila a cada 10 segundos por defeito e executa no máximo uma operação por ciclo. O coordenador de sessão existente continua a serializar todas as mutações WhatsApp.
- A confirmação de entrada continua a usar a Edge Function `whatsapp-confirmation`; remoções usam o RPC `confirm_whatsapp_participant_removed`. Uma resposta HTTP nunca marca a operação como concluída.
- `ACCESS_WORKER_ENABLED=false` por defeito. Só mudar para `true` depois de aplicar e verificar a migration Supabase e fazer o deploy do backend. Não desativar os dispatchers antigos até completar os testes controlados e o cutover.
- `ACCESS_WORKER_POLL_INTERVAL_MS=10000`, `ACCESS_WORKER_LEASE_SECONDS=180`.
