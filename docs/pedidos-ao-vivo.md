# Pedidos ao vivo no celular do cliente

O checkout e a retomada do app consultam os pedidos do cliente. Cada pedido em andamento tem uma atividade própria. A tela bloqueada mostra o identificador público, a etapa e, quando disponível, a estimativa em minutos. Tocar abre o acompanhamento. Entrega concluída, retirada concluída ou cancelamento encerram a atividade.

No iPhone, o target OrderWidget usa ActivityKit a partir do iOS 16.1. No Android, a notificação contínua pede promoção a Live Update nos sistemas compatíveis. As permissões do usuário e as configurações do aparelho controlam a apresentação.

## Habilitar em um ambiente do Seu Paulo

1. No Firebase do Seu Paulo, registre o app Android com o applicationId do build. Para distribuição, use `com.seupaulo.delivery`. Coloque o arquivo de configuração do cliente em `android/app/google-services.json` antes de compilar. Ative a API Firebase Cloud Messaging e autorize uma conta de serviço a enviar mensagens nesse projeto.
2. No Apple Developer, habilite Push Notifications para `com.seupaulo.delivery`, registre `com.seupaulo.delivery.OrderWidget` e configure a mesma equipe nos dois targets do workspace iOS. Use uma chave de APNs com permissão para esse app. Configure o ambiente de push de acordo com o perfil de assinatura. Debug usa development e a distribuição usa production.
3. Nos Secrets das Edge Functions do Seu Paulo, configure `ORDER_FCM_SERVICE_ACCOUNT` com o JSON da conta de serviço, `ORDER_APNS_TEAM_ID`, `ORDER_APNS_KEY_ID` e `ORDER_APNS_PRIVATE_KEY` com a chave .p8. Se a Apple emitir chaves separadas por ambiente, use essas para a chave de sandbox (builds do Xcode) e configure `ORDER_APNS_PRODUCTION_KEY_ID` e `ORDER_APNS_PRODUCTION_PRIVATE_KEY` com a chave de produção (TestFlight e App Store). Sem as variáveis de produção, os dois ambientes usam a mesma chave. Esses valores ficam no servidor.
4. Aplique a migração do fluxo de entrega e depois a migração order_live_updates. Publique a Edge Function `order-live` com a configuração de autenticação de `supabase/config.toml`.
5. No Vault do banco desse ambiente, cadastre `order_live_worker_url` com a URL completa da função (https://SEU-PROJETO.supabase.co/functions/v1/order-live) e `order_live_worker_secret` com um segredo aleatório de pelo menos 32 bytes. Nas Edge Functions, defina `ORDER_LIVE_WORKER_SECRET_SHA256` com o SHA-256 hexadecimal desse segredo, calculado no banco. O valor original fica no Vault. O cron instalado pela migração verifica a cada dez segundos se há envios pendentes. Um envio com erro transitório volta à fila.
6. Compile os apps com o endereço e a chave pública desse ambiente. No Android, permita notificações. No iPhone, habilite Atividades ao Vivo. Faça um pedido, bloqueie o aparelho e avance as etapas pelo painel e pelo app do entregador. Verifique a chegada, o encerramento após o código e, em outro pedido, o cancelamento. Valide também o build de distribuição em TestFlight com APNs de produção.

## Push de pedidos no cliente e no entregador

A migração `app_push_notifications` complementa a atividade ao vivo com alertas padrão. Publique a versão atualizada da `order-live` depois de aplicar a migração. O worker usa o agendamento, o Vault e as credenciais de FCM/APNs dos passos anteriores. Para alertas iOS, a chave precisa autorizar também o tópico `com.seupaulo.delivery`. O app solicita permissão de notificação e registra o aparelho depois do login.

No Android, os alertas aparecem no canal **Avisos de pedidos e entregas**. No iOS, os alertas padrão usam APNs. O cliente recebe eventos do pedido, e o entregador recebe novas ofertas elegíveis, atualizações das entregas atribuídas e decisões sobre o cadastro. O painel web recebe pedidos via Supabase Realtime e consulta de reserva a cada quatro segundos. O aviso sonoro do painel depende de uma interação na página para liberar o áudio no navegador.

Para homologar o envio, confirme em um Android e um iPhone com as permissões concedidas que os alertas chegam com o app em segundo plano, que o toque abre a tela certa e que outro usuário não recebe avisos da instalação depois da troca de conta.

## E-mails transacionais

Aplique a migração `transaction_email_outbox` depois de `app_push_notifications`. Publique a `order-live` atualizada com o módulo `transactionEmail.ts`. Os e-mails usam `BREVO_API_KEY` e `BREVO_FROM_EMAIL`, já utilizados na verificação de cadastro. O agendamento compartilhado processa a fila do Brevo mesmo em ambientes sem credenciais de push.

O cliente recebe a confirmação após validar o e-mail, o resumo ao fazer o pedido e a confirmação na entrega ou retirada. O entregador recebe os e-mails de candidatura, aprovação final, reprovação e solicitação de reenvio. Esses e-mails direcionam o usuário ao app para detalhes da decisão.

A fila da atividade ao vivo envia apenas mudanças de etapa ou de previsão visível. O aparelho recebe a atualização por FCM ou APNs quando o app está em segundo plano. A entrega depende da conexão e dos limites de cada sistema. Ao reabrir o app, ele consulta o estado atual do pedido.

## Referência local para os próximos testes iOS

Neste Mac, consulte `.apns-sandbox.local` na raiz do projeto antes de configurar os testes APNs. O arquivo é ignorado pelo Git e registra o caminho do `.p8`, os identificadores da equipe/chave, o ambiente e a verificação realizada em 04/12/2026. Ele contém apenas metadados, sem a chave privada.

O portal Apple Developer confirmou a chave como APNs Sandbox, restrita ao Bundle ID `com.seupaulo.delivery`. Em 04/12/2026, uma sondagem real HTTP/2 de ActivityKit ao `api.sandbox.push.apple.com` retornou HTTP 200. O fluxo do pedido `#NRC99L` também atualizou a chegada na tela bloqueada com o cliente encerrado. Consulte `evidence/ios-2026-12-04/relatorio.txt` para o escopo e as limitações, incluindo ETA e recusa de novas atividades quando já havia cinco. Não copie o conteúdo do `.p8` para documentação, logs, prints ou código do app.

## Reteste das correções iOS em 04/12/2026

A `order-live` envia os snapshots consolidados de previsão/etapa com prioridade APNs 10. No iOS, o AppDelegate mantém o destino de um push comum até o cliente autenticado navegar e confirmar o `routeId`; a configuração do Capacitor preserva esse delegado. O acompanhamento inicia a atividade com o estado atual do servidor, e a reconciliação não recria automaticamente pedidos históricos.

No Simulator iPhone 16 Pro / iOS 18.5, o pedido `#ETAP04` mostrou ETA 13 → 7 na Dynamic Island e 7 → 2 na tela bloqueada com o processo principal encerrado. O token ActivityKit foi obtido e cadastrado, e os envios APNs Sandbox retornaram HTTP 200. O toque na notificação comum abriu diretamente o mesmo pedido. O evento remoto de cancelamento foi aceito pelo APNs, mas o cartão persistiu e só encerrou ao reabrir o app; esse encerramento remoto não foi aprovado. Prints, build e limitações em `evidence/ios-2026-12-04-fixes/relatorio.txt`.

## Encerramento remoto no cancelamento — reteste de 04/12/2026

O payload terminal da `order-live` usa `aps.dismissal-date = 1`, uma data absoluta no passado, mantendo `timestamp` atual e o estado final. Usar o horário atual do servidor pode agendar remoção futura quando o relógio está à frente do aparelho. Os logs do controle mostraram esse agendamento; a permanência longa da rodada anterior não se repetiu no controle e não foi atribuída exclusivamente a esse desvio.

Após a correção no projeto de teste, os cancelamentos pelo painel de `#CANE04` (chegada) e `#CANF04` (trajeto) removeram a atividade da tela bloqueada e Dynamic Island, com o cliente encerrado pelo seletor antes de cada cancelamento e sem reabertura manual. Houve token obtido/cadastro HTTP 204, APNs Sandbox HTTP 200 e confirmação de end pelo `liveactivitiesd`. O iOS iniciou o processo em background depois do end; isso está separado da prova de processo ausente antes do cancelamento. Relatório e prints em `evidence/ios-2026-12-04-cancel/relatorio.txt`. O relatório anterior permanece como registro histórico.
