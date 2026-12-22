import { dispatchStorefront } from '@/lib/storefront/dispatch';
import { acceptFirstClaim, declineClaim, recoverApproval } from '@/lib/storefront/admin-decisions';
import { failure, requireAdmin } from '@/lib/storefront/http';

export async function POST(request:Request, context:{params:Promise<{id:string}>}) {
  try {
    await requireAdmin(request);
    const {id}=await context.params;
    const body=await request.json();
    // A confirmation race can commit Cal cleanup and then return a conflict.
    dispatchStorefront();
    if (body.decision==='accept') await acceptFirstClaim(id);
    else if (body.decision==='recover') await recoverApproval(id);
    else if (body.decision==='decline') await declineClaim(id,String(body.reason||''));
    else return Response.json({error:'Invalid decision'},{status:400});
    return Response.json({ok:true});
  } catch(error) { return failure(error); }
}
