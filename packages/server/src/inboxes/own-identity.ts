import type { AppContext } from '../context.js';

/** Setting with the linked number's own LID and WhatsApp name, kept while it is offline (mentions). */
export const ownIdentityKey = (inboxId: number) => `inbox_own_identity:${inboxId}`;

export interface OwnIdentity {
  /** The number these belong to: a saved LID or name is never used for another number. */
  jid?: string | null;
  lid: string | null;
  name: string | null;
}

/**
 * Saves the own LID and WhatsApp name of an open connection, so a tag of the number in a group still
 * names it after a log out or a restart (ported from Cloud `inbox_own_lids` / `inbox_own_names`).
 * A missing value keeps the last one only for the same number; another number starts fresh.
 */
export function rememberOwnIdentity(
  ctx: AppContext,
  inboxId: number,
  me: { jid?: string | null; lid?: string | null; name?: string | null },
): void {
  const stored = ctx.settings.get<OwnIdentity | null>(ownIdentityKey(inboxId), null);
  const jid = me.jid ? userOf(me.jid) : (stored?.jid ?? null);
  const before = stored && (!stored.jid || stored.jid === jid) ? stored : null;
  const next: OwnIdentity = {
    jid,
    lid: me.lid ?? before?.lid ?? null,
    name: me.name?.trim() || before?.name || null,
  };
  if (stored?.jid === next.jid && stored?.lid === next.lid && stored?.name === next.name) return;
  ctx.settings.set(ownIdentityKey(inboxId), next);
}

/** The saved identity, only when it belongs to `ownJid` (the inbox's current number). */
export function savedOwnIdentity(
  ctx: AppContext,
  inboxId: number,
  ownJid: string | null | undefined,
): OwnIdentity | null {
  const stored = ctx.settings.get<OwnIdentity | null>(ownIdentityKey(inboxId), null);
  if (!stored) return null;
  if (ownJid && stored.jid && stored.jid !== userOf(ownJid)) return null;
  return stored;
}

/** `60123:5@s.whatsapp.net` → `60123@s.whatsapp.net` (device part dropped). */
function userOf(jid: string): string {
  return jid.replace(/:\d+@/, '@');
}
