import { sleep } from 'workflow';
import { deliverPendingEmail } from '@/lib/storefront/email';
import { nextStorefrontRun, processJobs, reserveStorefrontRun, type MailTarget } from '@/lib/storefront/worker';

export async function storefrontWorkflow(firstRun: Date, target?: MailTarget) {
  'use workflow';

  let next: Date | null = firstRun;
  // Bound each run even if new work keeps arriving. Cron recovers leftovers.
  for (let batch = 0; next && batch < 100; batch++) {
    if (next.getTime() > Date.now()) await sleep(next);
    next = await processBatch(batch < 99, target);
  }
}

async function processBatch(canContinue: boolean, target?: MailTarget) {
  'use step';

  if (!target) await processJobs(5);
  await deliverPendingEmail(target ? 1 : 10, target);
  if (!canContinue) return null;
  const next = await nextStorefrontRun(target);
  if (!next || next.getTime() <= Date.now()) return next;
  return await reserveStorefrontRun(next, target) ? next : null;
}
