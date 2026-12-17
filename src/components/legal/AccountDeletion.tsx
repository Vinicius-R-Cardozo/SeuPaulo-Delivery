import { useState, type FormEvent } from 'react';
import { createClient } from '@supabase/supabase-js';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { PasswordField } from '@/components/ui/PasswordField';
import { publicKey, supabaseUrl } from '@/services/supabase/client';

export function AccountDeletion({ email, accountId }: { email: string; accountId: string }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [protocol, setProtocol] = useState('');

  function close() {
    if (busy) return;
    setPassword('');
    setError('');
    setOpen(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !password || protocol) return;
    setBusy(true);
    setError('');
    try {
      if (!supabaseUrl || !publicKey) throw new Error('Supabase indisponível.');
      const db = createClient(supabaseUrl, publicKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const auth = await db.auth.signInWithPassword({ email, password });
      if (auth.error || auth.data.user?.id !== accountId) {
        setError(auth.error?.status === 429 ? 'Aguarde alguns minutos antes de tentar novamente.' : 'Confira sua senha.');
        return;
      }
      try {
        const { data, error } = await db.rpc('request_delivery_account_deletion');
        if (error || typeof data !== 'string') throw new Error('Solicitação indisponível.');
        setProtocol(data);
        setPassword('');
      } finally {
        await db.auth.signOut({ scope: 'local' }).catch(() => {});
      }
    } catch {
      setError('Não foi possível solicitar a exclusão agora. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="ghost" fullWidth leftIcon={<Trash2 size={16} />} onClick={() => setOpen(true)}>
        {protocol ? 'Ver solicitação de exclusão' : 'Excluir minha conta'}
      </Button>
      <Modal open={open} onClose={close} title="Excluir minha conta">
        {protocol ? (
          <div className="space-y-3 text-sm text-cream-3" role="status">
            <p className="font-semibold text-cream">Solicitação recebida</p>
            <p>Enviaremos a confirmação por e-mail. A exclusão normalmente ocorre em até 7 dias após o encerramento de pedidos, entregas e repasses pendentes.</p>
            <p className="break-all">Protocolo {protocol}</p>
            <Button variant="ghost" fullWidth onClick={close}>Fechar</Button>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={submit}>
            <p className="text-sm leading-relaxed text-cream-3">
              A exclusão é permanente e abrange os perfis de cliente e entregador da mesma conta.
              Pedidos, entregas e repasses pendentes precisam terminar antes da exclusão.
              Registros cuja guarda seja necessária poderão ser mantidos com acesso restrito.
            </p>
            <PasswordField label="Confirme sua senha" value={password} onChange={setPassword} autoComplete="current-password" />
            {error && <p className="text-sm text-danger" role="alert">{error}</p>}
            <Button type="submit" variant="danger" fullWidth loading={busy} disabled={!password}>Solicitar exclusão</Button>
          </form>
        )}
      </Modal>
    </>
  );
}
