import { isStorefrontPreview } from '@/lib/storefront/environment';
import { db } from '@/lib/storefront/db';
import { dispatchStorefront } from '@/lib/storefront/dispatch';
import { deliverPendingEmail } from '@/lib/storefront/email';
import { nextStorefrontRun, processJobs } from '@/lib/storefront/worker';

export const maxDuration = 300;

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response('Unauthorized', { status: 401 });
  }

  if (isStorefrontPreview()) return Response.json({ delivered: 0, skipped: true });

  const now = new Date();
  if (now.getUTCHours() === 0 && now.getUTCMinutes() < 30) {
    await db().query(`UPDATE item_availability_alerts SET unsubscribed_at = now()
      WHERE verified_at IS NULL AND unsubscribed_at IS NULL AND verification_expires_at < now()`);
    await db().query("DELETE FROM storefront_rate_limits WHERE expires_at < now() - interval '1 day'");
  }

  const next = await nextStorefrontRun();
  if (!next || next.getTime() > Date.now()) return Response.json({ delivered: 0 });

  // Keep booking cleanup independent of mail configuration. Leave 30s
  // for the final provider call and scheduling the continuation.
  await processJobs(5);
  const delivered = await deliverPendingEmail(300, undefined, now.getTime() + 270_000);
  dispatchStorefront();
  return Response.json({ delivered });
}
