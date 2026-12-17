import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.116.0';
import { sendTransactionEmail } from './transactionEmail.ts';

interface DeletionJob {
  lease: string;
  request_id: string;
  email: string | null;
  files: { bucket_id: string; name: string }[];
}

export async function processAccountDeletion(db: SupabaseClient) {
  const { data, error } = await db.rpc('claim_delivery_account_deletion');
  if (error) throw error;
  const job: DeletionJob | undefined = data?.[0];
  if (!job) return;

  let result = 'retry';
  try {
    if (job.email) {
      const emailResult = await sendTransactionEmail({
        id: job.request_id, lease: job.lease, email: job.email, kind: 'account_deleted', content: {},
      });
      if (emailResult !== 'retry') result = 'notified';
    } else if (job.files.length > 0) {
      const groups = new Map<string, string[]>();
      for (const { bucket_id, name } of job.files) {
        const files = groups.get(bucket_id) ?? [];
        files.push(name);
        groups.set(bucket_id, files);
      }
      for (const [bucket, files] of groups) {
        const { error: removalError } = await db.storage.from(bucket).remove(files);
        if (removalError) throw removalError;
      }
      result = 'files_removed';
    } else {
      result = 'erase';
    }
  } catch {
    console.warn('Não foi possível processar uma etapa de exclusão de conta.');
  }

  const ack = await db.rpc('finish_delivery_account_deletion', { p_lease: job.lease, p_result: result });
  if (ack.error) throw ack.error;
}
