import { after } from 'next/server';
import { start } from 'workflow/api';
import { storefrontWorkflow } from '@/workflows/storefront';
import { deliverPendingEmail } from './email';
import { nextStorefrontRun, type MailTarget } from './worker';

// Call after the transaction commits. The database owns the work even if
// scheduling fails or this invocation ends before the callback runs.
export function dispatchStorefront(target?: MailTarget) {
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
      if (next) await start(storefrontWorkflow, [next, target]);
    } catch (error) {
      console.error('Storefront work deferred to recovery cron', error);
    }
  });
}
