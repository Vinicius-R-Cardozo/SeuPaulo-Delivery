-- Publish new revisions without rewriting or deleting existing accepted documents.
set local lock_timeout = '5s';

do $publication$
declare
  term public.legal_documents%rowtype;
  privacy public.legal_documents%rowtype;
  body text;
begin
  lock table public.legal_documents in share row exclusive mode;
  select * into term from public.legal_documents where kind = 'terms' order by revision desc limit 1;
  select * into privacy from public.legal_documents where kind = 'privacy' order by revision desc limit 1;

  if term.revision is not null then
    body := term.body;
    body := replace(body, $old$O pagamento é feito no recebimento, por cartão de crédito ou débito ou em dinheiro, conforme as opções do checkout. Em dinheiro, informe o valor para o qual precisará de troco. Após o envio, o app apresenta o registro do pedido e seu status, incluindo a confirmação pelo restaurante e as atualizações de preparo, saída ou retirada, conforme a modalidade escolhida.$old$,
      $new$O pagamento é feito no app, por Pix ou cartão, conforme as opções apresentadas no checkout, e é processado pela Stripe. Após o pagamento e a confirmação pelo restaurante, o app apresenta as atualizações de preparo, saída para entrega ou liberação para retirada, conforme a modalidade escolhida.$new$);
    if body is distinct from term.body then
      insert into public.legal_documents(kind, revision, body, change_summary)
        values ('terms', term.revision + 1, body, 'Atualizamos o pagamento por Pix e cartão no checkout do app.');
    end if;
  end if;
  if privacy.revision is not null then
    body := privacy.body;
    body := replace(body, $old$Endereços e pedidos. Usamos endereços cadastrados, coordenadas do ponto de entrega, referências e instruções, itens, adicionais e observações do pedido, valores, cupons, modalidade de atendimento, forma de pagamento, valor para troco, códigos de confirmação e histórico de status. Esses dados servem para calcular o frete, preparar, entregar ou disponibilizar o pedido para retirada, acompanhar seu andamento e resolver ocorrências. O checkout registra a forma de pagamento escolhida. Os dados completos do cartão são informados na maquininha no recebimento, fora do app.$old$,
      $new$Endereços, pedidos e pagamentos. Usamos endereços cadastrados, coordenadas do ponto de entrega, referências e instruções, itens, adicionais e observações do pedido, valores, cupons, modalidade de atendimento, forma de pagamento, códigos de confirmação e histórico de status. Esses dados servem para calcular o frete, preparar, entregar ou disponibilizar o pedido para retirada, acompanhar seu andamento e resolver ocorrências. A Stripe recebe os dados necessários para processar Pix e cartão no app. Os dados completos do cartão são enviados diretamente à Stripe. O Seu Paulo recebe identificadores, valores e status necessários à confirmação, conciliação e eventual estorno.$new$);
    if strpos(body, 'Pagamentos e recebimentos. A Stripe') = 0 then
      body := replace(body, $old$Infraestrutura, e-mails e notificações. Usamos Supabase para autenticação, armazenamento e funcionamento do app, e Brevo para envio de e-mails transacionais, como verificação de conta e mensagens de pedido. Quando as notificações do sistema estão ativadas, Google Firebase Cloud Messaging e Apple Push Notification service podem receber identificadores ou tokens e os dados necessários para entregar as mensagens e as atualizações de status.$old$,
      $new$Infraestrutura, e-mails e notificações. Usamos Supabase para autenticação, armazenamento e funcionamento do app, e Brevo para envio de e-mails transacionais, como verificação de conta e mensagens de pedido. Quando as notificações do sistema estão ativadas, Google Firebase Cloud Messaging e Apple Push Notification service podem receber identificadores ou tokens e os dados necessários para entregar as mensagens e as atualizações de status.

Pagamentos e recebimentos. A Stripe processa pagamentos dos pedidos e administra o cadastro e os repasses de entregadores por meio do Stripe Connect.$new$);
    end if;
    body := replace(body, $old$Para solicitar a exclusão, escolha “Excluir minha conta” no perfil do app ou acesse https://www.seupaulobuteco.com.br/delivery/excluir-conta em um navegador. Confirme sua senha. A solicitação abrange os perfis de cliente e de entregador associados à conta, os dados de acesso, os endereços e os arquivos de cadastro. Pedidos e entregas em andamento precisam terminar antes da exclusão, que normalmente ocorre em até sete dias após seu encerramento. Enviaremos um e-mail de confirmação. Registros cuja guarda seja necessária para cumprir obrigações legais ou outra finalidade de conservação permitida serão mantidos com acesso restrito e com os dados pessoais reduzidos ao necessário, pelo tempo que justifique sua guarda.$old$,
      $new$Para solicitar a exclusão, escolha “Excluir minha conta” no perfil do app ou acesse https://www.seupaulobuteco.com.br/delivery/excluir-conta em um navegador. Confirme sua senha. A solicitação abrange os perfis de cliente e de entregador associados à conta, os dados de acesso, os endereços e os arquivos de cadastro. Pedidos, entregas e repasses pendentes precisam terminar antes da exclusão, que normalmente ocorre em até sete dias após seu encerramento. Enviaremos um e-mail de confirmação. Registros cuja guarda seja necessária para cumprir obrigações legais ou outra finalidade de conservação permitida serão mantidos com acesso restrito e com os dados pessoais reduzidos ao necessário, pelo tempo que justifique sua guarda.$new$);
    if body is distinct from privacy.body then
      insert into public.legal_documents(kind, revision, body, change_summary)
        values ('privacy', privacy.revision + 1, body,
          'Detalhamos os pagamentos e repasses via Stripe e a finalização de repasses pendentes na exclusão da conta.');
    end if;
  end if;
end $publication$;
