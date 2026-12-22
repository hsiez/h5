import { requireLiveDelivery } from '@/lib/storefront/environment';
import { dispatchStorefront } from '@/lib/storefront/dispatch';
import { admit } from '@/lib/storefront/admission';
import { subscribeToAvailability } from '@/lib/storefront/core';
import { failure } from '@/lib/storefront/http';

export async function POST(request: Request, context: {params:Promise<{slug:string}>}) {
  try {
    requireLiveDelivery();
    const {slug} = await context.params;
    const email = await admit(request,slug);
    try {
      const subscriptionId=await subscribeToAvailability(slug,email);
      dispatchStorefront({ subscriptionId });
    } catch(error) {
      // Keep recipient history and eligibility private; abuse limits stay explicit.
      if (!(error instanceof Error && 'status' in error && [404,409].includes(Number(error.status)))) throw error;
    }
    return Response.json({ok:true});
  } catch(error) { return failure(error); }
}
