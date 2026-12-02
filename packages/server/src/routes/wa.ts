import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PairingCodeBody, type PairingCodeResponse } from '@ezychat/shared';
import { z } from 'zod';
import { WA_ERROR, WaUnavailableError, type WaAdapter } from '@ezychat/wa';
import { HttpError, errors, parse } from '../http/errors.js';
import { requireAdmin, requireUser } from '../auth/guards.js';
import type { AppContext } from '../context.js';
import { audit } from '../db/audit.js';
import { clientIp } from '../http/client-ip.js';
import { PRIMARY_INBOX_ID } from '../inboxes/keys.js';
import { OFFLINE, waStatusFor } from '../inboxes/service.js';
import { canOpen, visibleInboxIds } from '../inboxes/access.js';
import { capabilitiesOf } from '../inboxes/types.js';
import { getChatHide } from '../chats/hide.js';

export { waStatusFor };

/** When Link again first met a version refusal, per adapter (the guard lifts after VERSION_REFUSED_GUARD_MS). */
const refusedSince = new WeakMap<WaAdapter, { since: number; last: number }>();

/** Optional body of `<base>/relink`: `force` relinks even while WhatsApp refuses the app version. */
const RelinkBody = z.object({ force: z.boolean().optional() });

/**
 * How long Link again waits while WhatsApp refuses the app version: enough for the adapter to fetch
 * the new one; after that the refusal may have another cause, and the admin may link again.
 */
export const VERSION_REFUSED_GUARD_MS = 15 * 60_000;

const VERSION_REFUSED_MESSAGE =
  'WhatsApp is refusing this app version. EzyChat is fetching the new one by itself; linking again ' +
  'would log the phone out. Wait a few minutes.';

/** The adapter a WhatsApp action works on, and its inbox for the audit log. */
export type WaTarget = (req: FastifyRequest) => { wa: WaAdapter; inboxId: number };

/**
 * POST `<base>/{logout,relink,takeover,pairing-code}` (admin, audited with `meta.inboxId`):
 * `/wa/*` for inbox 1, `/inboxes/:id/wa/*` for any inbox. 409 `not_linked_phone` for an inbox whose
 * connection is not linked by QR (e.g. the WhatsApp Business API).
 */
export function registerWaActions(
  app: FastifyInstance,
  ctx: AppContext,
  base: string,
  linkTarget: WaTarget,
): void {
  const target: WaTarget = (req) => {
    const t = linkTarget(req);
    if (!capabilitiesOf(t.wa).qrLink)
      throw new HttpError(409, 'not_linked_phone', 'This inbox is not linked by a QR code');
    return t;
  };
  const adminOnly = requireAdmin(ctx);
  const record = (req: FastifyRequest, action: string, wa: WaAdapter, inboxId: number) =>
    audit(ctx.db, {
      userId: req.user?.id ?? null,
      action,
      ip: clientIp(req),
      meta: { state: wa.status.state, inboxId },
    });

  app.post(`${base}/logout`, { preHandler: adminOnly }, async (req) => {
    const { wa, inboxId } = target(req);
    // the inbox's chats are hidden on `logged_out`; the audit row says the admin did it
    const done = getChatHide(ctx).markAdminLogout(inboxId);
    try {
      await wa.logout();
    } finally {
      done();
    }
    record(req, 'wa.logout', wa, inboxId);
    return waStatusFor(wa.status, true);
  });

  app.post(`${base}/relink`, { preHandler: adminOnly }, async (req) => {
    const { wa, inboxId } = target(req);
    // WhatsApp refused this app version (405): the adapter fetches the new one and reconnects by
    // itself. Logging out now would unlink the phone for nothing, so only an explicit force does.
    const { force } = parse(RelinkBody, req.body ?? {});
    if (wa.status.lastError !== WA_ERROR.versionRefused) refusedSince.delete(wa);
    else if (force !== true) {
      const now = Date.now();
      const seen = refusedSince.get(wa);
      // A refusal last seen more than the guard ago is an earlier one: this refusal starts a new window.
      const since = seen && now - seen.last < VERSION_REFUSED_GUARD_MS ? seen.since : now;
      refusedSince.set(wa, { since, last: now });
      if (now - since < VERSION_REFUSED_GUARD_MS)
        throw new HttpError(409, 'version_refused', VERSION_REFUSED_MESSAGE);
    }
    const done = getChatHide(ctx).markAdminLogout(inboxId);
    try {
      await wa.logout();
    } catch (err) {
      // already unlinked / socket closed: still start a fresh link
      ctx.log.warn({ err, inboxId }, 'wa logout before relink failed');
    } finally {
      done();
    }
    await wa.connect();
    record(req, 'wa.relink', wa, inboxId);
    return waStatusFor(wa.status, true);
  });

  app.post(`${base}/pairing-code`, { preHandler: adminOnly }, async (req) => {
    const { wa, inboxId } = target(req);
    const { phone } = parse(PairingCodeBody, req.body);
    let code: string;
    try {
      code = await wa.requestPairingCode(phone);
    } catch (err) {
      if (err instanceof WaUnavailableError) throw errors.waUnavailable();
      throw errors.validation((err as Error).message);
    }
    record(req, 'wa.pairing_code', wa, inboxId);
    return { code } satisfies PairingCodeResponse;
  });

  app.post(`${base}/takeover`, { preHandler: adminOnly }, async (req) => {
    const { wa, inboxId } = target(req);
    await wa.takeover();
    record(req, 'wa.takeover', wa, inboxId);
    return waStatusFor(wa.status, true);
  });
}

/**
 * GET /api/wa/status (any user; a neutral offline status for a user who cannot open inbox 1, so
 * its number and state never leak), POST /api/wa/{logout,relink,takeover} (admin, audited): inbox 1.
 */
export default async function waRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/wa/status', { preHandler: requireUser(ctx) }, async (req) => {
    const user = req.user!;
    if (!canOpen(visibleInboxIds(ctx, user), PRIMARY_INBOX_ID)) return { ...OFFLINE };
    return waStatusFor(ctx.wa.status, user.role === 'admin');
  });
  registerWaActions(app, ctx, '/wa', () => ({ wa: ctx.wa, inboxId: PRIMARY_INBOX_ID }));
}
