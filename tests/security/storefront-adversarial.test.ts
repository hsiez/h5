import { afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { dispatchStorefront } from '../../lib/storefront/dispatch';
import { after } from 'next/server';
import { start } from 'workflow/api';
import { db } from '../../lib/storefront/db';
import { startClaim, applyCalEvent, subscribeToAvailability, unsubscribeAvailability, newToken, resolveClaimLink, completeHandoff, verifyAvailability, reopenItem, cancelClaim } from '../../lib/storefront/core';
import { deliverPendingEmail } from '../../lib/storefront/email';
import { nextStorefrontRun, processJobs } from '../../lib/storefront/worker';
import { storefrontWorkflow } from '../../workflows/storefront';
import { acceptFirstClaim, declineClaim, recoverApproval } from '../../lib/storefront/admin-decisions';
import { POST as claimPost } from '../../app/api/storefront/items/[slug]/claim/route';
import { POST as alertPost } from '../../app/api/storefront/items/[slug]/alert/route';
import { POST as webhookPost } from '../../app/api/storefront/webhooks/cal/route';
import { GET as cronGet } from '../../app/api/cron/storefront/route';
import { GET as cancelGet, POST as cancelPost } from '../../app/api/storefront/cancel/[token]/route';
import { GET as adminQueue } from '../../app/api/admin/storefront/outbox/route';
import { createHmac } from 'node:crypto';
vi.mock('next/server',()=>({after:vi.fn()}));
vi.mock('workflow/api', () => ({ start: vi.fn() }));

const sent:{to:string;subject:string;html:string}[]=[];
async function item() {
  const slug=`audit-${randomUUID()}`;
  const result=await db().query(`INSERT INTO storefront_items(slug,title,status,published_at,region_id,adoption_enabled,publication_status) VALUES($1,'Audit item','available',now(),'things-for-you',true,'published') RETURNING id`,[slug]);
  return {id:result.rows[0].id as string,slug};
}
function event(kind:string,claim:{claimId:string;email:string},uid:string,time=new Date().toISOString()) {
  return {triggerEvent:kind,createdAt:time,payload:{uid,eventTypeId:12345,attendees:[{email:claim.email}],bookingFieldsResponses:{claim_ref:claim.claimId},startTime:new Date(Date.now()+86400000).toISOString()}};
}
function request(slug:string,email:unknown,action:string,headers:Record<string,string>={}) {
  return new Request(`https://h5.codes/api/storefront/items/${slug}/${action}`,{method:'POST',headers:{origin:'https://h5.codes','Content-Type':'application/json',...headers},body:JSON.stringify({email,acknowledged:true})});
}
async function subscribe(slug:string,email='subscriber@example.invalid') {
  const id=(await subscribeToAvailability(slug,email))!;
  await verifyAvailability(newToken(id));
  return id;
}
async function pending() {
  const target=await item(),claim=await startClaim(target.slug,'claimant@example.invalid');
  await applyCalEvent(event('BOOKING_REQUESTED',claim,'audit-booking'));
  return {target,claim};
}
describe.skipIf(!process.env.TEST_DATABASE_URL)('claim-flow security regressions in isolated Postgres',()=>{
  beforeEach(async()=>{
    vi.clearAllMocks();
    await db().query('TRUNCATE storefront_items,storefront_rate_limits CASCADE');sent.length=0;
    vi.stubGlobal('fetch',vi.fn(async (url,init)=>{
      if(String(url).includes('api.resend.com')){sent.push(JSON.parse(String(init?.body||'{}')));return Response.json({id:'audit-email'});}
      return Response.json({data:{status:'pending'}});
    }));
  });
  afterEach(()=>vi.unstubAllGlobals());
  afterAll(async()=>{await db().end();});
  it('rejects drive-by requests, oversized bodies and bad email types before creating jobs',async()=>{
    const target=await item();
    for(const [headers,status] of [[{origin:'https://untrusted.example'},403],[{'Content-Type':'text/plain'},415],[{'content-length':'9000'},413]] as [Record<string,string>,number][])
      expect((await claimPost(request(target.slug,'victim@example.invalid','claim',headers),{params:Promise.resolve({slug:target.slug})})).status).toBe(status);
    expect((await claimPost(request(target.slug,{},'claim'),{params:Promise.resolve({slug:target.slug})})).status).toBe(400);
    expect((await db().query('SELECT count(*)::int AS n FROM storefront_outbox')).rows[0].n).toBe(0);
  });
  it('enforces an aggregate IP budget even when recipients rotate',async()=>{
    const target=await item();
    for(let i=0;i<10;i++)expect((await claimPost(request(target.slug,`victim${i}@example.invalid`,'claim'),{params:Promise.resolve({slug:target.slug})})).status).toBe(200);
    expect((await claimPost(request(target.slug,'extra@example.invalid','claim'),{params:Promise.resolve({slug:target.slug})})).status).toBe(429);
    expect(sent).toHaveLength(0); // Endpoint never drains the unrelated global queue.
  });
  it('requires and records the client acknowledgment',async()=>{
    const target=await item();
    const missing=new Request(`https://h5.codes/api/storefront/items/${target.slug}/claim`,{method:'POST',headers:{origin:'https://h5.codes','Content-Type':'application/json'},body:JSON.stringify({email:'person@example.invalid'})});
    expect((await claimPost(missing,{params:Promise.resolve({slug:target.slug})})).status).toBe(400);
    expect((await claimPost(request(target.slug,'person@example.invalid','claim'),{params:Promise.resolve({slug:target.slug})})).status).toBe(200);
    expect((await db().query('SELECT acknowledged_at FROM claim_requests')).rows[0].acknowledged_at).not.toBeNull();
  });
  it('returns neutral eligibility responses and limits a recipient across items and IPs',async()=>{
    const target=await item();await db().query("UPDATE storefront_items SET status='pending' WHERE id=$1",[target.id]);
    for(let i=0;i<3;i++)expect((await claimPost(request(target.slug,'victim@example.invalid','claim',{'x-forwarded-for':`192.0.2.${i}`}),{params:Promise.resolve({slug:target.slug})})).status).toBe(200);
    expect((await claimPost(request(target.slug,'victim@example.invalid','claim',{'x-forwarded-for':'192.0.2.100'}),{params:Promise.resolve({slug:target.slug})})).status).toBe(429);
  });
  it('keeps the original link and one-hour expiry across repeated submissions',async()=>{
    const target=await item(),victim=await startClaim(target.slug,'victim@example.invalid');
    const before=(await db().query('SELECT token_expires_at,created_at FROM claim_requests WHERE id=$1',[victim.claimId])).rows[0];
    for(let i=0;i<5;i++)expect((await startClaim(target.slug,victim.email)).claimId).toBe(victim.claimId);
    expect((await db().query('SELECT count(*)::int AS n FROM storefront_outbox')).rows[0].n).toBe(1);
    expect((await db().query('SELECT token_expires_at FROM claim_requests WHERE id=$1',[victim.claimId])).rows[0].token_expires_at).toEqual(before.token_expires_at);
    expect(before.token_expires_at-before.created_at).toBe(3600000);
    await expect(resolveClaimLink(victim.token)).resolves.toContain(victim.claimId);
  });
  it('does not turn unverified notification registrations into availability emails',async()=>{
    const {target}=await pending();
    expect((await alertPost(request(target.slug,'subscriber@example.invalid','alert'),{params:Promise.resolve({slug:target.slug})})).status).toBe(200);
    await reopenItem(target.id);await processJobs();await deliverPendingEmail();
    expect(sent).toEqual([{...sent[0],to:'subscriber@example.invalid',subject:'Confirm your availability notification'}]);
    expect(sent[0].html).toContain('Get notified</td>');
    expect(sent[0].html).toContain('>Verify email</a>');
    expect(sent[0].html).toContain('/api/storefront/verify/');
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_outbox WHERE kind='availability_alert'")).rows[0].n).toBe(0);
  });
  it('cancels queued availability mail and its unused claim when unsubscribed',async()=>{
    const {target}=await pending();const sub=await subscribe(target.slug);
    await reopenItem(target.id);await processJobs();
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_outbox WHERE kind='availability_alert'")).rows[0].n).toBe(1);
    await unsubscribeAvailability(newToken(sub));await deliverPendingEmail();
    expect(sent).toHaveLength(0);
    expect((await db().query("SELECT canceled_at,claim_request_id FROM storefront_outbox WHERE kind='availability_alert'")).rows[0]).toMatchObject({canceled_at:expect.any(Date),claim_request_id:null});
  });
  it('consumes a verified subscription after one availability email',async()=>{
    const {target}=await pending();const sub=await subscribe(target.slug);
    await reopenItem(target.id);await processJobs();await deliverPendingEmail();
    expect(sent.filter(mail=>mail.to==='subscriber@example.invalid')).toHaveLength(1);
    expect((await db().query('SELECT fulfilled_at FROM item_availability_alerts WHERE id=$1',[sub])).rows[0].fulfilled_at).not.toBeNull();
    const second=await startClaim(target.slug,'second@example.invalid');await applyCalEvent(event('BOOKING_REQUESTED',second,'second-booking'));
    await reopenItem(target.id);await processJobs();await deliverPendingEmail();
    expect(sent.filter(mail=>mail.to==='subscriber@example.invalid')).toHaveLength(1);
  });
  it('includes late verification after the reopening fan-out has completed',async()=>{
    const {target}=await pending();const sub=(await subscribeToAvailability(target.slug,'late@example.invalid'))!;
    await reopenItem(target.id);await processJobs();await verifyAvailability(newToken(sub));await processJobs();await deliverPendingEmail();
    expect(sent.filter(mail=>mail.to==='late@example.invalid'&&mail.subject.includes('available again'))).toHaveLength(1);
  });
  it('does not let unsendable old jobs starve newer mail',async()=>{
    const blocked=await item();let first:Awaited<ReturnType<typeof startClaim>>|undefined;
    for(let i=0;i<20;i++){const claim=await startClaim(blocked.slug,`old${i}@example.invalid`);first??=claim;}
    await applyCalEvent(event('BOOKING_REQUESTED',first!,'blocking-booking'));
    const available=await item(),victim=await startClaim(available.slug,'waiting@example.invalid');
    expect(await deliverPendingEmail()).toBe(1);
    expect((await db().query('SELECT sent_at FROM storefront_outbox WHERE claim_request_id=$1',[victim.claimId])).rows[0].sent_at).not.toBeNull();
  });
  it('blocks preview dispatch, mail and Cal calls before taking leases', async () => {
    const { claim, target } = await pending();
    const other = await item();
    await startClaim(other.slug, 'unrelated@example.invalid');
    vi.stubEnv('VERCEL_ENV', 'preview');
    try {
      await expect(acceptFirstClaim(claim.claimId)).rejects.toMatchObject({ status: 503 });
      await cancelPost(new Request('https://audit.example.invalid', { method: 'POST' }), {
        params: Promise.resolve({ token: claim.token }),
      });
      expect(after).not.toHaveBeenCalled();
      await expect(processJobs()).rejects.toMatchObject({ status: 503 });
      await expect(deliverPendingEmail()).rejects.toMatchObject({ status: 503 });
      expect(fetch).not.toHaveBeenCalled();
      const jobs = await db().query('SELECT attempts FROM storefront_jobs WHERE item_id=$1', [target.id]);
      expect(jobs.rowCount).toBeGreaterThan(0);
      expect(jobs.rows.every(job => job.attempts === 0)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  async function runCallbacks() {
    const callbacks = vi.mocked(after).mock.calls.slice();
    vi.mocked(after).mockClear();
    await Promise.all(callbacks.map(async ([fn]) => {
      if (typeof fn === 'function') await fn();
    }));
  }

  it('coalesces repeated cancellation dispatches without delaying new work', async () => {
    const target = await item();
    const claim = await startClaim(target.slug, 'cancel@example.invalid');
    await cancelClaim(claim.token);
    await db().query(`INSERT INTO storefront_jobs(kind,uid,next_attempt_at)
      VALUES('cal_cancel','later',now()+interval '10 minutes')`);
    for (let n = 0; n < 5; n++) {
      await cancelPost(new Request('https://audit.example.invalid', { method: 'POST' }), {
        params: Promise.resolve({ token: claim.token }),
      });
    }
    await runCallbacks();
    expect(start).toHaveBeenCalledTimes(1);
    await db().query("INSERT INTO storefront_jobs(kind,uid) VALUES('cal_cancel','urgent')");
    dispatchStorefront();
    await runCallbacks();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('releases a scheduling slot if Workflow rejects the start', async () => {
    await db().query("INSERT INTO storefront_jobs(kind,uid) VALUES('cal_cancel','retry')");
    vi.mocked(start).mockRejectedValueOnce(new Error('unavailable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      dispatchStorefront();
      await runCallbacks();
      dispatchStorefront();
      await runCallbacks();
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('recovers 21 missed links in expiry order without a workflow', async () => {
    const { slug } = await item();
    for (let n = 0; n < 21; n++) await startClaim(slug, 'queued'+n+'@example.invalid');
    await db().query("UPDATE claim_requests SET token_expires_at=now()+interval '1 minute' WHERE email='queued20@example.invalid'");
    vi.stubEnv('CRON_SECRET', 'test-recovery');
    try {
      const response = await cronGet(new Request('https://audit.example.invalid/api/cron/storefront', {
        headers: { authorization: 'Bearer test-recovery' },
      }));
      expect(await response.json()).toEqual({ delivered: 21 });
      expect(sent[0].to).toBe('queued20@example.invalid');
      expect(new Set(sent.map(message => message.to)).size).toBe(21);
      await runCallbacks();
      expect(start).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('starts a targeted workflow at the retry deadline after an immediate send fails', async () => {
    const { slug } = await item();
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
    const response = await claimPost(request(slug, 'retry@example.invalid', 'claim'), {
      params: Promise.resolve({ slug }),
    });
    expect(response.status).toBe(200);
    const callback = vi.mocked(after).mock.calls[0][0];
    if (typeof callback !== 'function') throw Error('Expected a post-response callback');
    await callback();
    const { rows: [mail] } = await db().query('SELECT claim_request_id, next_attempt_at FROM storefront_outbox');
    expect(start).toHaveBeenCalledExactlyOnceWith(storefrontWorkflow, [
      mail.next_attempt_at, { claimId: mail.claim_request_id },
    ]);
  });

  it('recovers a missed dispatch and leaves an empty queue idle', async () => {
    vi.stubEnv('CRON_SECRET', 'test-recovery');
    try {
      const recover = () => cronGet(new Request('https://h5.codes/api/cron/storefront', {
        headers: { authorization: 'Bearer test-recovery' },
      }));
      expect(await (await recover()).json()).toEqual({ delivered: 0 });
      expect(after).not.toHaveBeenCalled();
      const { slug } = await item();
      await startClaim(slug, 'missed@example.invalid');
      expect(await (await recover()).json()).toEqual({ delivered: 1 });
      expect(await nextStorefrontRun()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('honors leases and keeps public workflow retries scoped to one claim', async () => {
    const target = await item();
    const { claimId } = await startClaim(target.slug, 'retry@example.invalid');
    await startClaim(target.slug, 'other@example.invalid');
    const lease = await db().query(`UPDATE storefront_outbox SET locked_until=now()+interval '5 minutes',
      next_attempt_at=now()+interval '1 minute' WHERE claim_request_id=$1 RETURNING locked_until`, [claimId]);
    expect(await nextStorefrontRun({ claimId })).toEqual(lease.rows[0].locked_until);
    await db().query('UPDATE storefront_outbox SET locked_until=NULL,next_attempt_at=now() WHERE claim_request_id=$1', [claimId]);
    await storefrontWorkflow(new Date(0), { claimId });
    expect(sent.map(message => message.to)).toEqual(['retry@example.invalid']);
    expect(await nextStorefrontRun({ claimId })).toBeNull();
    expect(await nextStorefrontRun()).toBeInstanceOf(Date);
  });

  it('isolates a failed provider job and schedules retries with a stable payload/key',async()=>{
    const target=await item();await startClaim(target.slug,'retry@example.invalid');await startClaim(target.slug,'healthy@example.invalid');
    const attempts:{key:string;body:string}[]=[];
    vi.stubGlobal('fetch',async (_url:RequestInfo|URL,init?:RequestInit)=>{const body=JSON.parse(String(init?.body));if(body.to==='retry@example.invalid'){attempts.push({key:(init?.headers as Record<string,string>)['Idempotency-Key'],body:String(init?.body)});return new Response('',{status:503});}sent.push(body);return Response.json({id:'ok'});});
    expect(await deliverPendingEmail()).toBe(1);expect(sent[0].to).toBe('healthy@example.invalid');
    const retry=(await db().query("SELECT * FROM storefront_outbox WHERE sent_at IS NULL AND canceled_at IS NULL")).rows[0];
    expect(retry.attempts).toBe(1);expect(retry.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
    await db().query('UPDATE storefront_outbox SET next_attempt_at=now() WHERE id=$1',[retry.id]);await deliverPendingEmail();
    expect(attempts[0]).toEqual(attempts[1]);
  });
  it('leases mail so two workers cannot send the same job concurrently',async()=>{
    const target=await item();await startClaim(target.slug,'once@example.invalid');
    await Promise.all([deliverPendingEmail(),deliverPendingEmail()]);expect(sent).toHaveLength(1);
  });
  it.each([200,503])('prepares a photo once before sending a batch, even when image preparation returns %i',async status=>{
    const target=await item();
    const path=`catalog/${randomUUID()}-Photo.webp`;
    await db().query('INSERT INTO storefront_item_media(item_id,blob_path,alt_text) VALUES($1,$2,$3)',[target.id,path,'Audit photo']);
    await startClaim(target.slug,'first@example.invalid');await startClaim(target.slug,'second@example.invalid');
    const calls:string[]=[];
    vi.stubGlobal('fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
      if(String(url).includes('/api/catalog/media?')) {
        calls.push('photo');
        expect(String(url)).toContain('email=1&v=2');
        return new Response('photo',{status,headers:{'Content-Type':'image/jpeg'}});
      }
      calls.push('send');sent.push(JSON.parse(String(init?.body)));return Response.json({id:'audit-email'});
    });
    expect(await deliverPendingEmail()).toBe(2);
    expect(calls).toEqual(['photo','send','send']);
    expect(sent).toHaveLength(2);
  });
  it('releases losing claimants and durably queues their Cal cleanup after handoff',async()=>{
    const target=await item(),another=await item();
    const winner=await startClaim(target.slug,'winner@example.invalid'),loser=await startClaim(target.slug,'loser@example.invalid');
    await applyCalEvent(event('BOOKING_REQUESTED',winner,'winner-booking',new Date(Date.now()-1000).toISOString()));await applyCalEvent(event('BOOKING_REQUESTED',loser,'loser-booking'));
    await applyCalEvent(event('BOOKING_CREATED',winner,'winner-booking'));await completeHandoff(target.id,'audit-photo.webp','Audit photo',true);
    expect((await db().query('SELECT status FROM claim_requests WHERE id=$1',[loser.claimId])).rows[0].status).toBe('canceled');
    await expect(startClaim(another.slug,loser.email)).resolves.toBeDefined();
    expect((await db().query("SELECT uid FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].uid).toBe('loser-booking');
  });
  it('retains old pending/reserved bookings for manual review but invalidates unused links on reservation',async()=>{
    const target=await item(),claim=await startClaim(target.slug,'old@example.invalid'),other=await startClaim(target.slug,'other@example.invalid');
    await applyCalEvent(event('BOOKING_REQUESTED',claim,'old-booking'));await db().query("UPDATE claim_requests SET token_expires_at=now()-interval '14 days',requested_at=now()-interval '14 days' WHERE id=$1",[claim.claimId]);
    await processJobs();expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('pending');
    await applyCalEvent(event('BOOKING_CREATED',claim,'old-booking'));await expect(resolveClaimLink(other.token)).rejects.toThrow('expired');
    await applyCalEvent(event('BOOKING_CANCELLED',claim,'old-booking'));expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
  });
  it('allows the original email to cancel an accepted claim after its booking link expires, without canceling on GET',async()=>{
    const {target,claim}=await pending();await applyCalEvent(event('BOOKING_CREATED',claim,'audit-booking'));
    await db().query("UPDATE claim_requests SET token_expires_at=now()-interval '14 days' WHERE id=$1",[claim.claimId]);
    const context={params:Promise.resolve({token:claim.token})};
    const url=`https://h5.codes/api/storefront/cancel/${claim.token}`;
    const confirmation=await cancelGet(new Request(url),context);
    expect(confirmation.status).toBe(200);expect(await confirmation.text()).toContain('<form method="post">');
    expect((await db().query('SELECT status FROM claim_requests WHERE id=$1',[claim.claimId])).rows[0].status).toBe('accepted');
    expect((await cancelPost(new Request(url,{method:'POST'}),context)).status).toBe(200);
    expect((await db().query('SELECT status,availability_version FROM storefront_items WHERE id=$1',[target.id])).rows[0]).toMatchObject({status:'available',availability_version:1});
    expect((await db().query('SELECT status,approval_started_at FROM claim_requests WHERE id=$1',[claim.claimId])).rows[0]).toMatchObject({status:'canceled',approval_started_at:null});
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].n).toBe(1);
    expect((await cancelPost(new Request(url,{method:'POST'}),context)).status).toBe(200);
    await applyCalEvent(event('BOOKING_CANCELLED',claim,'audit-booking'));
    expect((await db().query('SELECT availability_version FROM storefront_items WHERE id=$1',[target.id])).rows[0].availability_version).toBe(1);
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='fanout'")).rows[0].n).toBe(1);
  });
  it('releases a pending email claim and reliably declines its Cal request in the worker',async()=>{
    const {target,claim}=await pending();await db().query('UPDATE claim_requests SET approval_started_at=now() WHERE id=$1',[claim.claimId]);
    expect(await cancelClaim(claim.token)).toBe(true);
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
    expect((await db().query('SELECT canceled_at FROM storefront_outbox WHERE claim_request_id=$1',[claim.claimId])).rows[0].canceled_at).not.toBeNull();
    const actions:string[]=[];
    vi.stubGlobal('fetch',async(url:RequestInfo|URL,init?:RequestInit)=>{actions.push(`${init?.method||'GET'} ${url}`);return Response.json({data:{status:'pending'}});});
    await processJobs();expect(actions.some(action=>action.endsWith('/audit-booking/decline'))).toBe(true);
    expect((await db().query("SELECT done_at FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].done_at).not.toBeNull();
    const other=await item();await expect(startClaim(other.slug,claim.email)).resolves.toBeDefined();
  });
  it('cancels an accepted Cal meeting through durable cleanup and retries failures without restoring inventory',async()=>{
    const {target,claim}=await pending();await applyCalEvent(event('BOOKING_CREATED',claim,'audit-booking'));await cancelClaim(claim.token);
    vi.stubGlobal('fetch',async()=>new Response('',{status:503}));await processJobs();
    expect((await db().query("SELECT attempts,done_at,last_error FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0]).toMatchObject({attempts:1,done_at:null,last_error:expect.any(String)});
    const actions:string[]=[];
    vi.stubGlobal('fetch',async(url:RequestInfo|URL,init?:RequestInit)=>{actions.push(`${init?.method||'GET'} ${url}`);return Response.json({data:{status:'accepted'}});});
    await db().query('UPDATE storefront_jobs SET next_attempt_at=now()');await processJobs();
    expect(actions.some(action=>action.endsWith('/audit-booking/cancel'))).toBe(true);
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
  });
  it('reopens from a signed Cal cancellation and queues one notification event',async()=>{
    const {target,claim}=await pending();await subscribe(target.slug);await applyCalEvent(event('BOOKING_CREATED',claim,'audit-booking'));
    const raw=JSON.stringify(event('BOOKING_CANCELLED',claim,'audit-booking'));
    const signature=createHmac('sha256',process.env.CAL_WEBHOOK_SECRET!).update(raw).digest('hex');
    const send=()=>webhookPost(new Request('https://h5.codes/api/storefront/webhooks/cal',{method:'POST',headers:{'x-cal-signature-256':signature},body:raw}));
    expect((await send()).status).toBe(200);expect((await send()).status).toBe(200);
    expect((await db().query('SELECT status,availability_version FROM storefront_items WHERE id=$1',[target.id])).rows[0]).toMatchObject({status:'available',availability_version:1});
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='fanout'")).rows[0].n).toBe(1);
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].n).toBe(0);
    await processJobs();await deliverPendingEmail();expect(sent.filter(mail=>mail.to==='subscriber@example.invalid')).toHaveLength(1);
  });
  it.each(['email','cal'])('preserves remaining requests when a reserved claimant cancels through %s',async path=>{
    const target=await item(),first=await startClaim(target.slug,'first@example.invalid'),next=await startClaim(target.slug,'next@example.invalid');
    await applyCalEvent(event('BOOKING_REQUESTED',first,'first',new Date(Date.now()-1000).toISOString()));await applyCalEvent(event('BOOKING_REQUESTED',next,'next'));
    await applyCalEvent(event('BOOKING_CREATED',first,'first'));
    if(path==='email')await cancelClaim(first.token);else await applyCalEvent(event('BOOKING_CANCELLED',first,'first'));
    expect((await db().query('SELECT status,availability_version FROM storefront_items WHERE id=$1',[target.id])).rows[0]).toMatchObject({status:'pending',availability_version:0});
    expect((await db().query('SELECT status FROM claim_requests WHERE id=$1',[next.claimId])).rows[0].status).toBe('booking_requested');
    await applyCalEvent(event('BOOKING_CREATED',next,'next'));
    await cancelClaim(first.token);await applyCalEvent(event('BOOKING_CANCELLED',first,'first'));
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('reserved');
  });
  it('reconciles a cancellation stored by the previous manual-inventory policy',async()=>{
    const {target,claim}=await pending();await applyCalEvent(event('BOOKING_CREATED',claim,'audit-booking'));
    await db().query("UPDATE claim_requests SET status='canceled' WHERE id=$1",[claim.claimId]);
    await applyCalEvent(event('BOOKING_CANCELLED',claim,'audit-booking'));
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
  });
  it('does not reopen a completed handoff through either cancellation path',async()=>{
    const {target,claim}=await pending();await applyCalEvent(event('BOOKING_CREATED',claim,'audit-booking'));await completeHandoff(target.id,'audit.webp','Handoff',true);
    expect(await cancelClaim(claim.token)).toBe(false);await applyCalEvent(event('BOOKING_CANCELLED',claim,'audit-booking'));
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('claimed');
    expect((await cancelPost(new Request('https://h5.codes/cancel',{method:'POST'}),{params:Promise.resolve({token:claim.token})})).status).toBe(409);
  });
  it('serializes simultaneous email and Cal cancellation without duplicate availability events',async()=>{
    const {target,claim}=await pending();await applyCalEvent(event('BOOKING_CREATED',claim,'audit-booking'));
    await Promise.all([cancelClaim(claim.token),applyCalEvent(event('BOOKING_CANCELLED',claim,'audit-booking'))]);
    expect((await db().query('SELECT availability_version FROM storefront_items WHERE id=$1',[target.id])).rows[0].availability_version).toBe(1);
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='fanout'")).rows[0].n).toBe(1);
  });
  it('cannot accept a claim forfeited through the email while Cal confirmation is in flight',async()=>{
    const {target,claim}=await pending();let started!:()=>void,release!:()=>void;
    const began=new Promise<void>(resolve=>{started=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
    vi.stubGlobal('fetch',async()=>{started();await held;return Response.json({ok:true});});
    const accepting=acceptFirstClaim(claim.claimId).then(()=>null,error=>error);await began;
    try {await cancelClaim(claim.token);}finally{release();}
    expect(await accepting).toMatchObject({status:409});
    expect((await db().query('SELECT status FROM claim_requests WHERE id=$1',[claim.claimId])).rows[0].status).toBe('canceled');
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
  });
  it('declines through Admin atomically and queues remote cleanup',async()=>{
    const {target,claim}=await pending();await declineClaim(claim.claimId,'Owner decision');
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].n).toBe(1);
  });
  it('rejects extra Cal UIDs, acknowledges exact replays, and persists cleanup through the signed webhook',async()=>{
    const {claim}=await pending();expect(await applyCalEvent(event('BOOKING_REQUESTED',claim,'audit-booking'))).toMatchObject({ignored:true});
    await expect(applyCalEvent(event('BOOKING_REQUESTED',claim,'second-booking'))).rejects.toThrow('already used');
    const raw=JSON.stringify(event('BOOKING_REQUESTED',claim,'second-booking'));
    const signature=createHmac('sha256',process.env.CAL_WEBHOOK_SECRET!).update(raw).digest('hex');
    expect((await webhookPost(new Request('https://h5.codes/api/storefront/webhooks/cal',{method:'POST',headers:{'x-cal-signature-256':signature},body:raw}))).status).toBe(200);
    expect((await db().query("SELECT uid FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].uid).toBe('second-booking');
  });
  it('recovers an indeterminate approval by checking live Cal status',async()=>{
    const {target,claim}=await pending();await db().query("UPDATE claim_requests SET approval_started_at=now()-interval '3 minutes' WHERE id=$1",[claim.claimId]);
    vi.stubGlobal('fetch',async()=>Response.json({data:{status:'accepted'}}));await recoverApproval(claim.claimId);
    expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('reserved');
  });
  it('serializes availability delivery across overlapping reopening events',async()=>{
    const {target}=await pending();await subscribe(target.slug);await reopenItem(target.id);await processJobs();
    let sending!:()=>void,release!:()=>void;
    const began=new Promise<void>(resolve=>{sending=resolve;});const held=new Promise<void>(resolve=>{release=resolve;});
    vi.stubGlobal('fetch',async (_url:RequestInfo|URL,init?:RequestInit)=>{
      sent.push(JSON.parse(String(init?.body)));sending();await held;return Response.json({id:'accepted'});
    });
    const first=deliverPendingEmail(1);await began;
    try {
      const next=await startClaim(target.slug,'next@example.invalid');await applyCalEvent(event('BOOKING_REQUESTED',next,'next-event'));await reopenItem(target.id);
      // Leave the mocked provider's in-flight call intact; fan-out itself has no network.
      await db().query("UPDATE storefront_jobs SET done_at=now() WHERE kind='cal_cancel'");await processJobs();
      expect(await deliverPendingEmail(1)).toBe(0);expect(sent).toHaveLength(1);
    }finally{release();await first;}
    await db().query('UPDATE storefront_outbox SET next_attempt_at=now()');await deliverPendingEmail();expect(sent).toHaveLength(1);
  });
  it('bounds fan-out to twenty recipients and deduplicates subsequent passes',async()=>{
    const {target}=await pending();
    for(let i=0;i<21;i++)await subscribe(target.slug,`batch${i}@example.invalid`);
    await reopenItem(target.id);
    // Remove no-op Cal cleanup to isolate one fan-out pass.
    await db().query("UPDATE storefront_jobs SET done_at=now() WHERE kind='cal_cancel'");
    await processJobs(1);
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_outbox WHERE kind='availability_alert'")).rows[0].n).toBe(20);
    await processJobs(1);await processJobs(1);
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_outbox WHERE kind='availability_alert'")).rows[0].n).toBe(21);
  });
  it('serializes simultaneous booking requests for the same email across items',async()=>{
    const a=await item(),b=await item();
    const first=await startClaim(a.slug,'same@example.invalid'),second=await startClaim(b.slug,'same@example.invalid');
    const results=await Promise.allSettled([applyCalEvent(event('BOOKING_REQUESTED',first,'same-1')),applyCalEvent(event('BOOKING_REQUESTED',second,'same-2'))]);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect((await db().query("SELECT count(*)::int AS n FROM claim_requests WHERE status='booking_requested'")).rows[0].n).toBe(1);
  });
  it('stops permanent delivery errors and refuses to send expired links',async()=>{
    const target=await item();const expired=await startClaim(target.slug,'expired@example.invalid');await startClaim(target.slug,'bad@example.invalid');
    await db().query("UPDATE claim_requests SET token_expires_at=now()-interval '1 second' WHERE id=$1",[expired.claimId]);
    let calls=0;vi.stubGlobal('fetch',async()=>{calls++;return new Response('',{status:400});});
    await deliverPendingEmail();await deliverPendingEmail();expect(calls).toBe(1);
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_outbox WHERE failed_at IS NOT NULL")).rows[0].n).toBe(1);
    await expect(resolveClaimLink(expired.token)).rejects.toThrow('expired');
  });
  it('queues cleanup for a late reschedule of a canceled request',async()=>{
    const {target,claim}=await pending();await reopenItem(target.id);
    const rescheduled=event('BOOKING_RESCHEDULED',claim,'late-reschedule');
    await applyCalEvent({...rescheduled,payload:{...rescheduled.payload,rescheduleUid:'audit-booking'}});
    expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE uid='late-reschedule'")).rows[0].n).toBe(1);
  });
  it('fails closed for unauthorized cron and Admin access',async()=>{
    expect((await cronGet(new Request('https://h5.codes/api/cron/storefront'))).status).toBe(401);
    expect((await adminQueue(new Request('https://h5.codes/api/admin/storefront/outbox'))).status).toBe(401);
  });
  it('cannot resurrect a canceled claim during confirmation',async()=>{
    const {target,claim}=await pending(),blocker=await db().connect();
    const blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let reached!:()=>void;const started=new Promise<void>(resolve=>{reached=resolve;});
    vi.stubGlobal('fetch',async()=>{
      await blocker.query('BEGIN');await blocker.query('SELECT id FROM storefront_items WHERE id=$1 FOR UPDATE',[target.id]);
      await blocker.query("UPDATE claim_requests SET status='canceled' WHERE id=$1",[claim.claimId]);await blocker.query("UPDATE storefront_items SET status='available' WHERE id=$1",[target.id]);reached();return Response.json({ok:true});
    });
    const accepting=acceptFirstClaim(claim.claimId).then(()=>null,error=>error);
    try {
      await started;let waiting=false;
      for(let i=0;i<100;i++){
        const result=await db().query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS waiting',[blockerPid]);
        if(result.rows[0].waiting){waiting=true;break;}await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(waiting).toBe(true);await blocker.query('COMMIT');expect(await accepting).toMatchObject({status:409});
      expect((await db().query('SELECT status FROM claim_requests WHERE id=$1',[claim.claimId])).rows[0].status).toBe('canceled');
      expect((await db().query('SELECT status FROM storefront_items WHERE id=$1',[target.id])).rows[0].status).toBe('available');
      expect((await db().query("SELECT count(*)::int AS n FROM storefront_jobs WHERE kind='cal_cancel'")).rows[0].n).toBe(1);
    }finally{await blocker.query('ROLLBACK');blocker.release();await accepting;}
  });
});
