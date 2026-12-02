import type { WaStatus } from '@ezychat/shared';
import {
  WaUnavailableError,
  type WaAdapter,
  type WaChatInfo,
  type WaDroppedMessage,
  type WaContactInfo,
  type WaContactAlias,
  type WaIncomingMessage,
  type WaMessageEdit,
  type WaMessageRevoke,
  type WaMessageStatusUpdate,
  type WaReaction,
} from '@ezychat/wa';
import type { AppContext } from '../context.js';
import { getChatHide } from '../chats/hide.js';
import { PRIMARY_INBOX_ID, chatKey } from '../inboxes/keys.js';
import { capabilitiesOf } from '../inboxes/types.js';
import { rememberOwnIdentity } from '../inboxes/own-identity.js';

/**
 * Wires the events of one inbox's WaAdapter into the domain services:
 * message → messages.ingest; reaction → messages.applyReaction; messageEdited / messageDeleted →
 * applyRemoteEdit / applyRemoteDelete; messageStatus → applyStatus; chats → upsertFromWa (all with the
 * inbox); contacts → contacts upsert; status → bus 'inbox:status' (every inbox) and, for inbox 1,
 * ctx.services.waStatus + bus 'wa:status'; when open → that inbox's send queue onConnected().
 * Returns a detach function.
 */
/**
 * Most history events (history messages and changes, chat lists) of a new link held until its number
 * is known; later ones are dropped, never routed into the old number's hidden chats. Live events always
 * wait (they need an open connection, which knows its number, so they are few).
 */
export const HELD_EVENTS_MAX = 50_000;

/** After a link opens, group names are read from WhatsApp after this delay … */
export const GROUP_NAMES_DELAY_MS = 20_000;
/** … and at most once in this time per inbox (reconnects come in bursts). */
export const GROUP_NAMES_EVERY_MS = 30 * 60_000;
/** After a link opens, WhatsApp's contact names are fetched again once per number, after this delay … */
export const CONTACTS_RESYNC_DELAY_MS = 30_000;
/** … and a failed try is not repeated within this time. */
export const CONTACTS_RESYNC_RETRY_MS = 24 * 60 * 60_000;

/** Setting that marks an inbox whose linked number had its contact names fetched again. */
export const contactsSyncedKey = (inboxId: number) => `wa_contacts_synced:${inboxId}`;

/** Address kind of a JID for logs: never its digits. */
export function jidKind(jid: string | null | undefined): string {
  if (!jid) return 'other';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.endsWith('@lid')) return 'lid';
  if (jid.endsWith('@s.whatsapp.net')) return 'direct';
  return 'other';
}

/**
 * Times of the last group-name refresh and contacts resync try per inbox, kept per app (not per
 * bridge, which is attached again when an inbox's connection is replaced).
 */
const lastRuns = new WeakMap<
  AppContext,
  { groupNames: Map<number, number>; contacts: Map<number, number> }
>();
function runsOf(ctx: AppContext) {
  let runs = lastRuns.get(ctx);
  if (!runs) {
    runs = { groupNames: new Map(), contacts: new Map() };
    lastRuns.set(ctx, runs);
  }
  return runs;
}

export function attachWaBridge(
  ctx: AppContext,
  inboxId: number = PRIMARY_INBOX_ID,
  wa: WaAdapter = ctx.inboxes.connections.adapter(inboxId),
): () => void {
  const messages = ctx.services.messages;
  const chats = ctx.services.chats;
  if (!messages || !chats)
    throw new Error('attachWaBridge: chats/messages services not initialized');
  const primary = inboxId === PRIMARY_INBOX_ID;
  const log = primary
    ? ctx.log.child({ mod: 'wa-bridge' })
    : ctx.log.child({ mod: 'wa-bridge', inboxId });
  let detached = false;
  let connectionGeneration = 0;
  const runs = runsOf(ctx);

  const restoreContactAliases = () => {
    const generation = ++connectionGeneration;
    void (async () => {
      try {
        const jids = chats.contactJids();
        const aliases = await wa.getContactAliases(jids);
        if (detached || generation !== connectionGeneration || wa.status.state !== 'open') return;
        chats.upsertContactAliases(aliases);
        log.info(
          { contactCount: jids.length, aliasCount: aliases.length },
          'local contact alias recovery completed',
        );
      } catch (err) {
        if (!detached && generation === connectionGeneration)
          log.warn({ err }, 'local contact alias recovery failed');
      }
    })();
  };

  /** The next link (or the new number) fetches WhatsApp's contact names again. */
  const forgetContactsSync = () => {
    runs.contacts.delete(inboxId);
    try {
      ctx.settings.set(contactsSyncedKey(inboxId), undefined);
    } catch (err) {
      log.warn({ err }, 'contacts resync marker not cleared');
    }
  };

  /** Timers of this connection (group names, contacts resync): cancelled when it drops or detaches. */
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  };
  const cancelTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  const stillOpen = (generation: number) =>
    !detached && generation === connectionGeneration && wa.status.state === 'open';

  /**
   * Group names WhatsApp has now, written over a stored group chat's name when they differ (a rename
   * made while the app was off never arrives as an event). Never creates a chat for an unknown group.
   */
  const refreshGroupNames = (generation: number) => {
    const list = wa.listGroupSubjects?.bind(wa);
    if (!list) return;
    const last = runs.groupNames.get(inboxId);
    if (last !== undefined && Date.now() - last < GROUP_NAMES_EVERY_MS) return;
    later(() => {
      if (!stillOpen(generation)) return;
      runs.groupNames.set(inboxId, Date.now());
      void (async () => {
        try {
          const subjects = await list();
          if (!stillOpen(generation)) return;
          let changed = 0;
          ctx.db.transaction(() => {
            for (const { jid, subject } of subjects) {
              const name = subject?.trim();
              if (!name || jidKind(jid) !== 'group') continue;
              // chats.get never returns a hidden chat, so the number before a relink is never touched.
              const chat = chats.get(chatKey(inboxId, jid));
              if (chat?.type !== 'group' || chat.name === name) continue;
              chats.upsertFromWa({ jid, type: 'group', name }, inboxId);
              changed++;
            }
          })();
          log.info({ inboxId, checked: subjects.length, changed }, 'group names refreshed');
        } catch (err) {
          if (err instanceof WaUnavailableError) return;
          log.warn({ inboxId, errName: (err as Error)?.name }, 'group names not refreshed');
        }
      })();
    }, GROUP_NAMES_DELAY_MS);
  };

  /**
   * WhatsApp's contact names fetched once per linked number (a link that missed the first contact
   * sync otherwise shows numbers for good); a failed try waits a day, a dropped connection retries.
   */
  const resyncContactsOnce = (generation: number) => {
    const resync = wa.resyncContacts?.bind(wa);
    if (!resync) return;
    if (ctx.settings.get<unknown>(contactsSyncedKey(inboxId), null) !== null) return;
    const last = runs.contacts.get(inboxId);
    if (last !== undefined && Date.now() - last < CONTACTS_RESYNC_RETRY_MS) return;
    later(() => {
      if (!stillOpen(generation)) return;
      const started = Date.now();
      runs.contacts.set(inboxId, started);
      void (async () => {
        try {
          await resync();
          ctx.settings.set(contactsSyncedKey(inboxId), started);
          log.info({ inboxId, ms: Date.now() - started }, 'contacts resynced');
        } catch (err) {
          // not connected any more: the next open tries again
          if (err instanceof WaUnavailableError) runs.contacts.delete(inboxId);
          log.warn({ inboxId, errName: (err as Error)?.name }, 'contacts resync failed');
        }
      })();
    }, CONTACTS_RESYNC_DELAY_MS);
  };

  /** Remembers the inbox's own number, so alias learning ignores it after an unlink too. */
  const rememberOwnJid = (s: WaStatus) => {
    const jid = s.me?.jid;
    if (!jid) return;
    try {
      const row = ctx.inboxes.repo.get(inboxId);
      if (row && row.own_jid !== jid) {
        ctx.inboxes.repo.setOwnJid(inboxId, jid);
        forgetContactsSync(); // another number: its contact names are fetched again
      }
    } catch (err) {
      log.warn({ err }, 'own number not saved');
    }
  };

  /** Hidden chats meet the number that linked now: the same number shows them, another archives them. */
  const meetHiddenChats = (s: WaStatus) => {
    const jid = s.me?.jid;
    if (!jid) return;
    try {
      getChatHide(ctx).onLinked(inboxId, jid);
    } catch (err) {
      log.error({ err }, 'hidden chats not checked on link');
    }
  };

  /**
   * The linked phone logged out (the admin's Log out or an unlink on the phone): the inbox's chats are
   * hidden. Never for a connection that is not linked by QR (Business API), nor for an adapter the
   * inbox already let go of (inbox removed or its type changed: that logout is ours).
   */
  const hideOnLogout = (before: WaStatus) => {
    if (!capabilitiesOf(wa).qrLink) return;
    try {
      if (ctx.inboxes.connections.adapter(inboxId) !== wa) return;
    } catch {
      return; // the inbox has no connection any more (removed)
    }
    try {
      // the number the connection reported last, for an inbox that has none saved
      getChatHide(ctx).hideInbox(inboxId, before.me?.jid ?? null);
    } catch (err) {
      log.error({ err }, 'chats not hidden on logout');
    }
  };

  /**
   * Events of a new link that arrive while chats are hidden and its number is still unknown (before
   * `open`) wait here: routed now, they would land in the old number's hidden chats (and be archived
   * with them). They run in order once the number decided (`onConnected`, or the next event with it).
   */
  const held: Array<() => void> = [];
  /** History events held now (bounded by HELD_EVENTS_MAX) and dropped past it, for this link. */
  let heldHistory = 0;
  let dropped = 0;
  const runHeld = () => {
    if (dropped) log.warn({ dropped }, 'history events dropped before the link opened');
    heldHistory = 0;
    dropped = 0;
    for (const run of held.splice(0)) run();
  };
  const linkDecided = () => {
    try {
      return getChatHide(ctx).linkDecided(inboxId, wa.status.me?.jid);
    } catch (err) {
      log.error({ err }, 'hidden chats not checked for an event');
      return true;
    }
  };
  /**
   * Runs `run` now, or holds it until the link's number is known. A history event past the limit is
   * dropped (fail closed: the old number's chats never receive it; WhatsApp keeps it on the phone).
   */
  const gate = (run: () => void, history: boolean) => {
    if (linkDecided()) {
      runHeld();
      run();
      return;
    }
    if (history) {
      if (heldHistory >= HELD_EVENTS_MAX) {
        dropped++;
        return;
      }
      heldHistory++;
    }
    held.push(run);
  };

  const onConnected = () => {
    meetHiddenChats(wa.status);
    runHeld();
    rememberOwnJid(wa.status);
    if (wa.status.me) {
      try {
        rememberOwnIdentity(ctx, inboxId, wa.status.me);
      } catch (err) {
        log.warn({ err }, 'own identity not saved');
      }
    }
    messages.queueFor(inboxId).onConnected();
    restoreContactAliases();
    refreshGroupNames(connectionGeneration);
    resyncContactsOnce(connectionGeneration);
  };

  const onMessage = (m: WaIncomingMessage, meta: { source: 'live' | 'history' }) =>
    gate(() => {
      messages
        .ingest(m, meta?.source ?? 'live', inboxId)
        .catch((err: unknown) => log.error({ err, id: m.id }, 'ingest failed'));
    }, meta?.source === 'history');
  const onReaction = (r: WaReaction, meta: { source: 'live' | 'history' }) =>
    gate(() => {
      try {
        messages.applyReaction(r, meta?.source ?? 'live', inboxId);
      } catch (err) {
        log.error({ err, id: r.targetId }, 'reaction not stored');
      }
    }, meta?.source === 'history');
  const onEdited = (e: WaMessageEdit, meta: { source: 'live' | 'history' }) =>
    gate(() => {
      try {
        messages.applyRemoteEdit(e, meta?.source ?? 'live', inboxId);
      } catch (err) {
        log.error({ err, id: e.targetId }, 'edit not stored');
      }
    }, meta?.source === 'history');
  const onDeleted = (r: WaMessageRevoke, meta: { source: 'live' | 'history' }) =>
    gate(() => {
      try {
        messages.applyRemoteDelete(r, meta?.source ?? 'live', inboxId);
      } catch (err) {
        log.error({ err, id: r.targetId }, 'delete not stored');
      }
    }, meta?.source === 'history');
  const onStatusUpdate = (u: WaMessageStatusUpdate) => {
    try {
      messages.applyStatus(u, inboxId);
    } catch (err) {
      log.error({ err, id: u.id }, 'applyStatus failed');
    }
  };
  const onChats = (list: WaChatInfo[]) =>
    gate(() => {
      try {
        // the phone still has these chats: a chat hidden on Log out comes back for the same number
        getChatHide(ctx).showIfHidden(
          inboxId,
          list.map((c) => c.jid),
        );
        ctx.db.transaction(() => {
          for (const c of list) chats.syncFromWa(c, inboxId);
        })();
      } catch (err) {
        log.error({ err }, 'chats upsert failed');
      }
    }, true);
  const onContacts = (list: WaContactInfo[]) => {
    try {
      chats.upsertContacts(list);
    } catch (err) {
      log.error({ err }, 'contacts upsert failed');
    }
  };
  const onContactAliases = (list: WaContactAlias[]) => {
    try {
      chats.upsertContactAliases(list);
    } catch (err) {
      log.error({ err }, 'contact aliases upsert failed');
    }
  };
  /** Diagnostics only: ids, reason and kinds, never the chat's digits or any text. */
  const onDropped = (d: WaDroppedMessage) => {
    log.warn(
      { inboxId, id: d.id, reason: d.reason, detail: d.detail, kind: d.kind ?? jidKind(d.chatJid) },
      'wa message dropped',
    );
  };
  let prev: WaStatus = wa.status;
  const onStatus = (s: WaStatus) => {
    const before = prev;
    prev = s;
    if (primary) {
      ctx.services.waStatus = s;
      ctx.bus.emit('wa:status', s);
    }
    ctx.bus.emit('inbox:status', { inboxId, status: s });
    // The own LID and name can arrive or change while open; keep the last ones for mentions.
    if (s.state === 'open' && s.me) {
      try {
        rememberOwnIdentity(ctx, inboxId, s.me);
      } catch (err) {
        log.warn({ err }, 'own identity not saved');
      }
    }
    if (s.state === 'open' && before.state !== 'open') onConnected();
    else if (s.state !== 'open') {
      connectionGeneration++;
      cancelTimers();
    }
    if (s.state === 'logged_out' && before.state !== 'logged_out') {
      hideOnLogout(before);
      if (capabilitiesOf(wa).qrLink) forgetContactsSync();
    }
  };

  if (primary) ctx.services.waStatus = wa.status;
  wa.on('message', onMessage);
  wa.on('reaction', onReaction);
  wa.on('messageEdited', onEdited);
  wa.on('messageDeleted', onDeleted);
  wa.on('messageStatus', onStatusUpdate);
  wa.on('chats', onChats);
  wa.on('contacts', onContacts);
  wa.on('contactAliases', onContactAliases);
  wa.on('status', onStatus);
  wa.on('messageDropped', onDropped);
  if (wa.status.state === 'open') onConnected();

  return () => {
    detached = true;
    connectionGeneration++;
    held.length = 0;
    cancelTimers();
    wa.off('message', onMessage);
    wa.off('reaction', onReaction);
    wa.off('messageEdited', onEdited);
    wa.off('messageDeleted', onDeleted);
    wa.off('messageStatus', onStatusUpdate);
    wa.off('chats', onChats);
    wa.off('contacts', onContacts);
    wa.off('contactAliases', onContactAliases);
    wa.off('status', onStatus);
    wa.off('messageDropped', onDropped);
  };
}
