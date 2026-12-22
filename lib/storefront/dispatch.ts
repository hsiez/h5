import { after } from 'next/server';
import { start } from 'workflow/api';
import { storefrontWorkflow } from '@/workflows/storefront';
import { deliverPendingEmail } from './email';
import { db } from './db';
import { isStorefrontPreview } from './environment';
import { nextStorefrontRun, reserveStorefrontRun, type MailTarget } from './worker';

// Call after the transaction commits. The database owns the work even if
// scheduling fails or this invocation ends before the callback runs.
export function dispatchStorefront(target?: MailTarget) {
  if (isStorefrontPreview()) return;
  after(async () => {
    if (target) {
      try {
        if (await deliverPendingEmail(1, target)) return;
      } catch (error) {
        console.error('Immediate storefront delivery failed', error);
      }
    }
    try {
      const next = await nextStorefrontRun(target);
      if (!next) return;
      const slot = await reserveStorefrontRun(next, target);
      if (!slot) return;
      try {
        await start(storefrontWorkflow, [next, target]);
      } catch (error) {
        await db().query('DELETE FROM storefront_rate_limits WHERE key=$1 AND hits=$2',
          [slot.key, slot.generation]);
        throw error;
      }
    } catch (error) {
      console.error('Storefront work deferred to recovery cron', error);
    }
  });
}
