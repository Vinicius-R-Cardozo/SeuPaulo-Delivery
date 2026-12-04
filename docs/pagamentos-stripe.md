# Pagamentos pelo app (Stripe)

O cliente paga dentro do app, com **Pix** (QR Code ou copia-e-cola) ou **cartão**. Não há mais
pagamento em dinheiro nos pedidos novos (os pedidos antigos em dinheiro continuam válidos).

## Como o dinheiro anda

1. O cliente confirma o pedido e cai na tela de pagamento (`/app/pedido/:id/pagamento`).
2. A Edge Function `payments` cria um PaymentIntent na conta Stripe do Seu Paulo
   (um por pedido, com chave de idempotência) e gera o Pix ou confirma o cartão.
3. A Stripe avisa pelo webhook; a função busca o evento de novo na API (não confia no corpo
   recebido) e marca o pedido como pago. O restaurante só consegue confirmar pedido pago.
4. Quando a entrega é confirmada, o **valor do motoboy** vai para a conta Stripe do entregador
   (transferência com `source_transaction`, obrigatória no Brasil): **até 4 km, R$ 5,00; acima de
   4 km, R$ 7,00** (mesma distância em linha reta da taxa do cliente, gravada em `orders.driver_payout`
   na hora do pedido). O restante fica com o Seu Paulo, que também paga as tarifas da Stripe.
5. Pedido cancelado depois de pago: estorno automático. Não pago em 40 minutos: cancelado sozinho
   (o Pix vale 30 minutos); se o pagamento chegar depois, vira estorno.

Repasses e estornos ficam em filas (`driver_transfers`, `payment_refunds`) processadas pelo
pg_cron a cada 10 s, que chama `payments/process` com o mesmo segredo do worker `order-live`.
Sem conta liberada, o repasse do entregador fica guardado e sai quando ele concluir o cadastro.

## Conta do entregador (Stripe Connect)

Em **Ganhos**, o entregador toca em *Cadastrar conta de recebimento* e preenche o cadastro na
Stripe (dados pessoais, selfie e conta bancária). No Brasil, a conta precisa da configuração de
comerciante (`card_payments`) além da de recebedor para aceitar transferências. Ao final, a
Stripe abre `seupaulobuteco.com.br/delivery/recebimentos`, que pede para voltar ao app.

Na criação da conta, o app envia à Stripe o MCC `4215` (serviços de entrega) e a descrição
do serviço. A Stripe pode classificar a conta durante o cadastro. Se o formulário pedir o
setor, o entregador seleciona **Serviços de entrega** e informa a própria renda mensal estimada.
Configure `STRIPE_DRIVER_BUSINESS_URL` quando houver uma página pública que descreva esse serviço.

## Configuração

| Onde | O quê |
|---|---|
| Supabase → Edge Functions → Secrets | `STRIPE_SECRET_KEY` (sk_test_… ou sk_live_…); opcional `STRIPE_CONNECT_RETURN_URL` e `STRIPE_DRIVER_BUSINESS_URL` (página pública que descreve o serviço dos entregadores) |
| App (`.env.local` / build) | `VITE_STRIPE_PUBLISHABLE_KEY` (pk_test_… ou pk_live_…) |
| Stripe → Webhooks | `https://<projeto>.supabase.co/functions/v1/payments/webhook` com os eventos `payment_intent.*` (succeeded, payment_failed, canceled, processing, requires_action) |
| Stripe → Connect | Modelo marketplace ("Você coleta pagamentos e paga destinatários") |

Deploy da função: `supabase functions deploy payments --project-ref <ref> --use-api`.

## Modo de teste

Hoje tudo aponta para a **área restrita (sandbox) "SEU PAULO BUTECO"** da Stripe.

- Cartão: `4242 4242 4242 4242`, qualquer validade futura e CVC.
- Pix: abra o link de simulação, toque em **Simular digitalização** e confirme em **Authorize Test Payment** na aba da Stripe que abrir.
- Cadastro do entregador: dados de teste (nascimento 01/01/1901, CPF 000.000.000-00, código SMS 000000).

## Para entrar em produção

1. Ativar a conta Stripe do Seu Paulo (dados da empresa e conta bancária) e o Connect no modo live.
2. Trocar `STRIPE_SECRET_KEY` e `VITE_STRIPE_PUBLISHABLE_KEY` pelas chaves live.
3. Criar o mesmo webhook no modo live.
4. Publicar o site com a página `/delivery/recebimentos`.
5. Cada entregador refaz o cadastro de recebimento (contas de teste não valem em produção).
