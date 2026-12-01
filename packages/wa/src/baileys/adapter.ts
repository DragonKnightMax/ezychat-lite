import { validateMediaDownloadOptions } from '../media-download.js';
import { EventEmitter } from 'node:events';
import {
  Browsers,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  makeWASocket,
  normalizeMessageContent,
  proto,
  type AnyMessageContent,
  type BaileysEventMap,
  type Chat,
  type Contact,
  type GroupMetadata,
  type MessageUpsertType,
  type MessageUserReceiptUpdate,
  type SignalKeyStore,
  type WAMessageUpdate,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from 'baileys';
import { pino, type Logger } from 'pino';
import type { WaStatus } from '@ezychat/shared';
import {
  QR_EXPIRED_STOP_AFTER,
  WA_ERROR,
  WaUnavailableError,
  type SendResult,
  type WaDroppedMessage,
  type WaAdapter,
  type WaAdapterEvents,
  type WaAdapterOptions,
  type WaMediaDownloadOptions,
  type WaChatInfo,
  type WaContactInfo,
  type WaAliasSource,
  type WaContactAlias,
  type WaGroupInfo,
  type WaGroupInvite,
  type WaGroupJoinRequest,
  type WaGroupSettings,
  type WaMessageStatusUpdate,
  type WaParticipantResult,
  type WaMessageTarget,
  type WaReactionTarget,
  type WaSendFile,
  type WaSendOptions,
} from '../types.js';
import { createAuthStore, type AuthStore } from './auth-store.js';
import { DisconnectCode, backoffMs, classifyDisconnect } from './disconnect.js';
import { installSignalLogGuard } from './signal-log-guard.js';
import { Lru } from './lru.js';
import { createWaVersionSource, fetchNewestWaVersion } from './wa-version.js';
import { downloadBoundedMessage } from './bounded-download.js';
import { MediaCache } from './media-cache.js';
import { decodeMediaRef } from './media-ref.js';
import { jidType, mapStoredReactions, mapWAMessage, mapWAReaction, toMs } from './mapping.js';
import { quotedForChat, quotedFromRef } from './quoted.js';
import { mapWAProtocol } from './protocol.js';
import { contactAliasPair, normalizeContactJid } from './contact-aliases.js';
import { checkedNumberJid } from './number-check.js';
import { profilePhoto } from './photos.js';
import { aboutFromStatusResult, mapGroupMetadata } from './groups.js';
import {
  inviteLink,
  iqErrorCode,
  mapJoinRequests,
  mapParticipantEntry,
  pickParticipantEntry,
  settingCalls,
} from './group-admin.js';

/** Message kinds that never show in the inbox and are not a lost message (no `messageDropped` for them). */
const QUIET_KINDS = new Set([
  'protocolMessage',
  'senderKeyDistributionMessage',
  'pollUpdateMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'encReactionMessage',
  'encEventResponseMessage',
  'reactionMessage',
]);

/** The app-state collection that carries contact names (contactAction, lidContactAction). */
export const CONTACT_COLLECTION = 'critical_unblock_low' as const;

/** How long `resyncContacts` waits for WhatsApp's answer. */
export const CONTACT_RESYNC_TIMEOUT_MS = 60_000;

/** A pairing code asked for this recently means a person is linking: QR expiries are not counted. */
export const PAIRING_ACTIVE_MS = 3 * 60_000;

type ILogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;

/**
 * Upload time allowed for one file (Baileys has none by default): a 70 MB video on a slow line is not
 * cut off (design docs/features/forward-message/design.md → Large files).
 */
export const MEDIA_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/** WhatsApp's "Forwarded" mark for a send that asks for it (`WaSendOptions.forwarded`). */
export function forwardedContext(
  opts: WaSendOptions | undefined,
): { contextInfo: proto.IContextInfo } | Record<string, never> {
  const score = opts?.forwarded?.score;
  if (score === undefined || !Number.isFinite(score) || score < 1) return {};
  return { contextInfo: { isForwarded: true, forwardingScore: Math.floor(score) } };
}

/**
 * The content of one file send: given by `path`, Baileys reads it from disk (streamed, and its media
 * cache can re-use one upload for several chats); `asDocument` sends any file as a document.
 */
export function mediaContent(file: WaSendFile, opts?: WaSendOptions): AnyMessageContent {
  const { mime, fileName, caption } = file;
  const source = file.path ? { url: file.path } : file.buffer;
  const withCaption = caption ? { caption } : {};
  const fwd = forwardedContext(opts);
  let content: AnyMessageContent;
  if (file.asDocument) {
    content = { document: source, mimetype: mime, fileName, ...withCaption };
  } else if (mime.startsWith('image/') && mime !== 'image/webp') {
    content = { image: source, mimetype: mime, ...withCaption };
  } else if (mime === 'image/webp') {
    content = { sticker: source, mimetype: mime };
  } else if (mime.startsWith('video/')) {
    content = { video: source, mimetype: mime, ...withCaption };
  } else if (file.voiceNote) {
    // Seconds and waveform are given, so Baileys needs neither music-metadata nor audio-decode.
    // Baileys copies `waveform` into the audio message but leaves it out of its content type.
    const voice: AnyMessageContent & { waveform: Uint8Array } = {
      audio: source,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      seconds: file.voiceNote.seconds,
      waveform: file.voiceNote.waveform,
    };
    content = voice;
  } else if (mime.startsWith('audio/')) {
    content = { audio: source, mimetype: mime };
  } else {
    content = { document: source, mimetype: mime, fileName, ...withCaption };
  }
  return { ...content, ...fwd } as AnyMessageContent;
}

const RAW_CACHE_MAX = 2000;
/** How long an edit or delete this adapter sent waits for WhatsApp's echo of it. */
const OWN_CHANGE_TTL_MS = 60_000;
const DAY_MS = 86_400_000;

// libsignal prints session keys with console.*: drop those lines before any socket opens.
installSignalLogGuard();

/** One per process: every inbox and reconnect shares the looked-up WhatsApp Web version. */
const waVersion = createWaVersionSource({
  fetchLatest: () =>
    fetchNewestWaVersion({
      waWeb: () => fetchLatestWaWebVersion({}),
      baileys: () => fetchLatestBaileysVersion(),
    }),
});

/** The version a connect would announce now (the WhatsApp canary uses the same one as real inboxes). */
export const currentWaVersion = (): [number, number, number] | undefined => waVersion.current();
/** Refreshes the shared version unless it is cached (`force`, `refused`: see `WaVersionSource`); never rejects. */
export const refreshWaVersion = (opts?: { force?: boolean; refused?: string }) =>
  waVersion.refresh(opts);

/** Waits for `p` at most `ms` (never rejects). */
async function boundedWait(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  await Promise.race([
    p.then(
      () => undefined,
      () => undefined,
    ),
    bound,
  ]);
  clearTimeout(timer);
}

type BoomLike = { output?: { statusCode?: number }; message?: string };

/** Boom status codes Baileys uses when the socket is closed / lost / replaced / unavailable. */
const CONNECTION_STATUS_CODES = new Set([408, 428, 440, 503]);

/** True when a send error means "the connection went away" (retry later) rather than a real rejection. */
export function isConnectionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as BoomLike & { isBoom?: boolean };
  const code = e.output?.statusCode;
  if (code !== undefined && CONNECTION_STATUS_CODES.has(code)) return true;
  return /connection (closed|lost|terminated)|socket (closed|hang up)|not open/i.test(
    String(e.message ?? ''),
  );
}

/** Per-participant group receipt → our status (read wins over delivered). */
export function receiptStatus(
  r: MessageUserReceiptUpdate['receipt'],
): WaMessageStatusUpdate['status'] | null {
  if (r.readTimestamp || r.playedTimestamp) return 'read';
  if (r.receiptTimestamp) return 'delivered';
  return null;
}

/** proto.WebMessageInfo.Status → our status. */
function mapAck(status: number | null | undefined): WaMessageStatusUpdate['status'] | null {
  switch (status) {
    case proto.WebMessageInfo.Status.ERROR:
      return 'failed';
    case proto.WebMessageInfo.Status.SERVER_ACK:
      return 'sent';
    case proto.WebMessageInfo.Status.DELIVERY_ACK:
      return 'delivered';
    case proto.WebMessageInfo.Status.READ:
    case proto.WebMessageInfo.Status.PLAYED:
      return 'read';
    default:
      return null;
  }
}

/**
 * Real WhatsApp connection via Baileys (WhatsApp Web multi-device protocol).
 * This is the only module in the repo allowed to import `baileys`.
 */
/**
 * Browser identity sent at registration. WhatsApp terminates the registration (428 before any QR)
 * for 'Desktop' identities such as Browsers.appropriate('Desktop'); a Chrome web client is accepted
 * and is also required for phone-number pairing codes.
 */
export const WA_BROWSER = Browsers.ubuntu('Chrome');

/** Digits only, with country code (8–15 digits, E.164 without '+'). */
export function normalizePairingPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new Error('Enter the phone number with country code, e.g. +60 12-345 6789');
  }
  return digits;
}

const PAIRING_READY_TIMEOUT_MS = 20_000;

/**
 * Time one connect attempt may take to open or offer a QR code. A socket that does neither (no
 * open, no close, no error) is closed and the connect retried with the normal backoff.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 60_000;

/** How long the first connect of the process waits for the WhatsApp Web version lookup. */
export const FIRST_VERSION_WAIT_MS = 6_000;

export class BaileysAdapter extends EventEmitter implements WaAdapter {
  private _status: WaStatus = { state: 'disconnected', me: null, qr: null, lastError: null };
  private sock: WASocket | null = null;
  private readonly auth: AuthStore;
  private readonly logger: Logger;
  private readonly historyDaysOpt: WaAdapterOptions['historyDays'];
  private raw = new Lru<string, WAMessage>(RAW_CACHE_MAX);
  /** Uploaded files re-used for later copies on this number (Baileys `mediaCache`). */
  private readonly mediaCache = new MediaCache();
  /**
   * Target ids of edits and deletes this adapter sent → when: WhatsApp echoes them back like the
   * phone's own, and the core already recorded them with the teammate who made them.
   */
  private readonly ownChanges = new Map<string, number>();
  private attempt = 0;
  /** The WhatsApp Web version the current socket announced (logged with every close). */
  private announcedVersion = 'bundled';
  /** The same version as a triple; undefined = Baileys' bundled one. */
  private announcedTriple: [number, number, number] | undefined;
  private readonly onWaVersionAccepted: WaAdapterOptions['onWaVersionAccepted'];
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** Ends a connect attempt that neither opens nor offers a QR code (CONNECT_ATTEMPT_TIMEOUT_MS). */
  private connectTimer: NodeJS.Timeout | null = null;
  /** true when the socket was closed on purpose (disconnect/logout/replaced/blocked). */
  private stopped = true;
  private connecting: Promise<void> | null = null;
  private signalKeys: SignalKeyStore | null = null;
  private readonly contactAliases = new Map<string, string>();
  /** Invalidates local-key reads when a socket closes or the linked account changes. */
  private aliasGeneration = 0;
  /** Closes of an unscanned QR code since the last open or public connect (QR_EXPIRED_STOP_AFTER). */
  private qrExpiries = 0;
  /** When a pairing code was last asked for (epoch ms); 0 = never. */
  private pairingRequestedAt = 0;
  /** True while resyncContacts runs. */
  private resyncing = false;
  /**
   * Bumped by every public connect, logout and disconnect. A connect still loading the login, or a
   * 401 wipe still copying its backup, checks it and gives up when someone started something newer,
   * so a wiped login is never reused and a new link's folder is never deleted.
   */
  private lifecycle = 0;
  /** `lifecycle` when the in-flight `connecting` started. */
  private connectingLifecycle = -1;
  /** The announced version a 405 already forced a version lookup for. */
  private forcedFor: string | null = null;

  constructor(opts: WaAdapterOptions) {
    super();
    this.auth = createAuthStore(opts.authDir, opts.authStorage);
    this.historyDaysOpt = opts.historyDays;
    this.logger = opts.logger ?? pino({ level: 'silent' });
    this.onWaVersionAccepted = opts.onWaVersionAccepted;
    waVersion.seed(opts.initialWaVersion);
  }

  /** current history_days (re-read each time so a settings change applies on the next relink) */
  private get historyDays(): number {
    const v =
      typeof this.historyDaysOpt === 'function' ? this.historyDaysOpt() : this.historyDaysOpt;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  }

  get status(): WaStatus {
    return this._status;
  }

  override on<K extends keyof WaAdapterEvents>(
    ev: K,
    fn: (...a: WaAdapterEvents[K]) => void,
  ): this {
    return super.on(ev, fn as (...a: unknown[]) => void);
  }

  override off<K extends keyof WaAdapterEvents>(
    ev: K,
    fn: (...a: WaAdapterEvents[K]) => void,
  ): this {
    return super.off(ev, fn as (...a: unknown[]) => void);
  }

  private emitTyped<K extends keyof WaAdapterEvents>(ev: K, ...args: WaAdapterEvents[K]): void {
    try {
      this.emit(ev, ...args);
    } catch (err) {
      this.logger.error({ err, ev }, 'wa listener threw');
    }
  }

  private setStatus(patch: Partial<WaStatus>): void {
    this._status = { ...this._status, ...patch };
    this.emitTyped('status', this._status);
  }

  // ---------------------------------------------------------------- lifecycle

  /** Called from outside: a person or the app asked for a connection, so the QR expiry count starts fresh. */
  async connect(): Promise<void> {
    this.qrExpiries = 0;
    this.lifecycle++;
    return this.start();
  }

  /** The connect used by reconnects: keeps the QR expiry count. */
  private async start(): Promise<void> {
    this.stopped = false;
    if (this.sock) return;
    if (this.connecting) {
      if (this.connectingLifecycle === this.lifecycle) return this.connecting;
      // An older connect is still loading a login that a logout may have wiped: let it give up first.
      await this.connecting.catch(() => undefined);
      // Another call may have started a newer connect while this one waited.
      const newer = this.connecting as Promise<void> | null;
      if (this.sock || newer) return newer ?? undefined;
    }
    this.clearReconnect();
    const lifecycle = this.lifecycle;
    this.connectingLifecycle = lifecycle;
    this.connecting = this.open(lifecycle)
      .catch((err: unknown) => {
        // A connect that fails before any socket (auth folder locked, disk error) would otherwise
        // stay "connecting" forever: no close event, no timer. Retry with the normal backoff.
        if (
          !this.stopped &&
          !this.sock &&
          (err as { code?: unknown })?.code === 'AUTH_CREDS_CORRUPT'
        ) {
          // Retrying cannot repair damaged login files: stop until a person links again.
          this.stopped = true;
          this.clearReconnect();
          this.logger.error({ err }, 'wa login files damaged');
          this.setStatus({ state: 'disconnected', qr: null, lastError: WA_ERROR.authCorrupt });
        } else if (!this.stopped && !this.sock) {
          this.logger.error({ err, attempt: this.attempt }, 'wa connect failed');
          this.setStatus({
            state: 'disconnected',
            lastError: String((err as Error)?.message ?? err),
          });
          this.scheduleReconnect();
        }
        throw err;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.lifecycle++;
    this.clearReconnect();
    await this.closeSocket();
    this.setStatus({ state: 'disconnected', qr: null });
  }

  async logout(): Promise<void> {
    this.stopped = true;
    this.lifecycle++;
    this.qrExpiries = 0;
    this.clearContactAliases();
    this.clearReconnect();
    const sock = this.sock;
    if (sock) {
      try {
        await sock.logout();
      } catch (err) {
        this.logger.warn({ err }, 'wa logout request failed; wiping auth anyway');
      }
    }
    await this.closeSocket();
    await this.auth.wipe();
    this.setStatus({ state: 'logged_out', me: null, qr: null });
  }

  async takeover(): Promise<void> {
    this.attempt = 0;
    await this.closeSocket();
    await this.connect();
  }

  /**
   * Link by phone number instead of QR: returns the 8-character code the user types in
   * WhatsApp → Linked devices → Link with phone number instead.
   */
  async requestPairingCode(phone: string): Promise<string> {
    const digits = normalizePairingPhone(phone);
    if (this._status.state === 'open') throw new Error('A WhatsApp number is already linked');
    this.pairingRequestedAt = Date.now();
    await this.connect();
    await this.waitForPairingReady();
    const sock = this.sock;
    if (!sock) throw new WaUnavailableError();
    return sock.requestPairingCode(digits);
  }

  /** The socket can request a code once the server has offered a QR (i.e. registration started). */
  private waitForPairingReady(): Promise<void> {
    if (this.sock && this._status.state === 'qr') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('status', onStatus);
        reject(new WaUnavailableError());
      }, PAIRING_READY_TIMEOUT_MS);
      const onStatus = (s: WaStatus) => {
        if (s.state === 'qr' && this.sock) {
          clearTimeout(timer);
          this.off('status', onStatus);
          resolve();
        }
      };
      this.on('status', onStatus);
    });
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  /** Started for each new socket; cleared on open, QR, close, disconnect, logout and takeover. */
  private startConnectTimer(sock: WASocket): void {
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.stopped || this.sock !== sock) return;
      this.logger.warn(
        { ms: CONNECT_ATTEMPT_TIMEOUT_MS, attempt: this.attempt },
        'wa connect attempt timed out',
      );
      // closeSocket drops this socket's connection.update listener first: its late events change nothing.
      void this.closeSocket();
      this.setStatus({ state: 'connecting', lastError: 'connect attempt timed out' });
      this.scheduleReconnect();
    }, CONNECT_ATTEMPT_TIMEOUT_MS);
    this.connectTimer.unref?.();
  }

  private async closeSocket(): Promise<void> {
    this.clearConnectTimer();
    this.signalKeys = null;
    this.aliasGeneration++;
    const sock = this.sock;
    this.sock = null;
    if (!sock) return;
    sock.ev.removeAllListeners('connection.update');
    try {
      await sock.end(undefined);
    } catch {
      /* already closed */
    }
  }

  private scheduleReconnect(immediate = false): void {
    if (this.stopped) return;
    this.clearReconnect();
    const delay = immediate ? 0 : backoffMs(this.attempt++);
    this.logger.info({ delay, attempt: this.attempt }, 'wa reconnect scheduled');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // start() sets the status and schedules the next try itself (or stops, e.g. damaged login
      // files): handling it here again would overwrite that status and double the backoff.
      this.start().catch((err: unknown) => {
        this.logger.debug({ err }, 'wa reconnect failed');
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async open(lifecycle = this.lifecycle): Promise<void> {
    this.setStatus({ state: 'connecting', qr: null });
    const { state, saveCreds } = await this.auth.load();

    // Never wait long for the lookup: connect with the version we have, refresh it for next time.
    // Only the first connect of the process (no version yet) waits a few seconds, because Baileys'
    // bundled version may be one WhatsApp already refuses (405, 2026-12-01: 4 h down until a restart).
    const lookup = waVersion.refresh().then((r) => {
      if (r.error) this.logger.warn({ err: r.error }, 'could not fetch latest WA version');
      return r;
    });
    if (!waVersion.current()) await boundedWait(lookup, FIRST_VERSION_WAIT_MS);
    const version = waVersion.current();
    this.announcedVersion = version ? version.join('.') : 'bundled';
    this.announcedTriple = version ? [version[0], version[1], version[2]] : undefined;

    // disconnect(), logout() or a newer connect() happened while loading: never build a socket from
    // a login that may have been wiped meanwhile.
    if (this.stopped || lifecycle !== this.lifecycle) return;

    const blog = this.logger.child({ module: 'baileys' }) as unknown as ILogger;
    const keys = makeCacheableSignalKeyStore(state.keys, blog);
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: state.creds, keys },
      logger: blog,
      browser: WA_BROWSER,
      syncFullHistory: this.historyDays > 0,
      markOnlineOnConnect: false,
      // Per-message filtering by historyDays happens in onHistory/ingest.
      shouldSyncHistoryMessage: () => this.historyDays > 0,
      getMessage: async (key) =>
        key.id ? (this.raw.get(key.id)?.message ?? undefined) : undefined,
      // One upload for several copies of a file on this number (forward to several chats).
      mediaCache: this.mediaCache,
    });
    this.sock = sock;
    this.signalKeys = keys;
    this.aliasGeneration++;
    this.startConnectTimer(sock);

    const alive = () => !this.stopped && this.sock === sock;

    sock.ev.on('creds.update', () => {
      if (!alive()) return;
      saveCreds().catch((err) => this.logger.error({ err }, 'saveCreds failed'));
    });

    sock.ev.on('connection.update', (u) => {
      if (!alive()) return;
      this.onConnectionUpdate(sock, u);
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (!alive()) return;
      this.handleUpsert(messages, type);
    });

    sock.ev.on('messaging-history.set', (h) => {
      if (!alive()) return;
      this.onHistory(h);
    });

    sock.ev.on('messages.update', (updates) => {
      if (!alive()) return;
      this.handleMessageUpdates(updates);
    });

    // Group chats: delivered/read arrive as per-participant receipts, not messages.update.
    sock.ev.on('message-receipt.update', (updates) => {
      if (!alive()) return;
      this.handleReceipts(updates);
    });

    sock.ev.on('contacts.upsert', (cs) => alive() && this.emitContacts(cs));
    sock.ev.on('contacts.update', (cs) => alive() && this.emitContacts(cs));
    sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
      if (alive()) this.emitAliasPairs([[lid, pn]], 'lid-mapping');
    });
    sock.ev.on('chats.upsert', (cs) => alive() && this.emitChats(cs));
    sock.ev.on('groups.upsert', (gs) => alive() && this.emitGroups(gs));
    sock.ev.on('groups.update', (gs) => {
      if (!alive()) return;
      this.emitGroups(gs);
      for (const g of gs) if (g.id) this.emitTyped('groupChanged', { groupJid: g.id });
    });
    sock.ev.on('group-participants.update', ({ id }) => {
      if (alive() && id) this.emitTyped('groupChanged', { groupJid: id });
    });
    // Someone asked to join, withdrew, or an admin decided: the pending request list changed.
    sock.ev.on('group.join-request', ({ id }) => {
      if (alive() && id) this.emitTyped('groupChanged', { groupJid: id });
    });
  }

  private onConnectionUpdate(sock: WASocket, u: BaileysEventMap['connection.update']): void {
    if (u.qr) {
      // The server is talking to us again; don't let earlier failures stretch the next retry.
      // A person may take minutes to scan or type a code: the attempt no longer has a time limit.
      this.clearConnectTimer();
      this.attempt = 0;
      this.setStatus({ state: 'qr', qr: u.qr });
    }
    if (u.connection === 'connecting' && this._status.state !== 'qr') {
      this.setStatus({ state: 'connecting' });
    }
    if (u.connection === 'open') this.onOpen(sock);
    if (u.connection === 'close') {
      const err = u.lastDisconnect?.error as BoomLike | undefined;
      const code = err?.output?.statusCode;
      const message = err?.message ?? (code ? `closed (${code})` : 'connection closed');
      const wasQr = this._status.state === 'qr';
      this.clearConnectTimer();
      this.sock = null;
      this.signalKeys = null;
      this.aliasGeneration++;
      void this.handleClose(code, message, wasQr);
    }
  }

  /** WhatsApp accepted the connect: the retry counters start again and the status carries the linked number. */
  private onOpen(sock: WASocket): void {
    this.clearConnectTimer();
    this.logger.info(
      { waVersion: this.announcedVersion, afterAttempts: this.attempt },
      'wa connection open',
    );
    this.attempt = 0;
    this.qrExpiries = 0;
    if (this.announcedTriple) {
      // WhatsApp accepted this version: the host saves it for the first connect after a restart.
      try {
        this.onWaVersionAccepted?.(this.announcedTriple);
      } catch (err) {
        this.logger.warn({ err }, 'saving the accepted WA version failed');
      }
    }
    const user = sock.user;
    this.setStatus({
      state: 'open',
      qr: null,
      lastError: null,
      me: user
        ? {
            jid: jidNormalizedUser(user.id),
            name: user.name ?? user.notify ?? null,
            lid: user.lid ? jidNormalizedUser(user.lid) : null,
          }
        : null,
    });
  }

  private async handleClose(
    code: number | undefined,
    message: string,
    wasQr = false,
  ): Promise<void> {
    if (this.stopped) {
      this.setStatus({ state: 'disconnected', qr: null });
      return;
    }
    const action = classifyDisconnect(code);
    this.logger.warn(
      { code, action, message, waVersion: this.announcedVersion, attempt: this.attempt },
      'wa connection closed',
    );
    if (this.qrExpired(code, wasQr)) return;
    switch (action) {
      case 'reconnect':
        if (code === DisconnectCode.connectionFailure) {
          this.setStatus({ state: 'connecting', lastError: WA_ERROR.versionRefused });
          // WhatsApp refused the announced version: look it up again (skipping the cache) before
          // the next attempt, instead of retrying a refused version for hours.
          // Force the lookup once per refused version: a 405 for another reason must not look the
          // version up on every retry. A lookup that failed does not count: the next 405 forces again,
          // else one network hiccup would leave the refused version in place until the cache runs out.
          const refused = this.announcedVersion;
          const force = this.forcedFor !== refused;
          const { version, error } = await waVersion.refresh({ force, refused });
          if (!error) this.forcedFor = refused;
          this.logger.warn(
            { refused, next: version?.join('.') ?? 'bundled', err: error },
            'wa version refused, looked it up again',
          );
          if (this.stopped) return;
        } else {
          this.setStatus({ state: 'connecting', lastError: message });
        }
        // 515 restartRequired is expected right after pairing: reconnect at once.
        this.scheduleReconnect(code === 515);
        return;
      case 'logged_out': {
        this.stopped = true;
        this.clearContactAliases();
        const lifecycle = this.lifecycle;
        // Keep a copy first: a wrong 401 must never lose a login for good (kept: the last 3).
        await this.auth
          .backup()
          .then((bak) => this.logger.warn({ bak }, 'logged out: auth backed up before wipe'))
          .catch((e) => this.logger.error({ err: e }, 'auth backup before wipe failed'));
        if (lifecycle !== this.lifecycle) {
          // A relink or connect started while the backup was copied: its new login lives in the same
          // folder now, and a logout wipes by itself. Never delete it from here.
          this.logger.warn({}, 'logged out: a new link started during the backup, wipe skipped');
          return;
        }
        await this.auth.wipe().catch((e) => this.logger.error({ err: e }, 'auth wipe failed'));
        this.setStatus({ state: 'logged_out', me: null, qr: null, lastError: message });
        return;
      }
      case 'replaced':
        this.stopped = true;
        this.setStatus({ state: 'replaced', qr: null, lastError: message });
        return;
      case 'blocked':
        this.stopped = true;
        this.setStatus({ state: 'blocked', qr: null, lastError: message });
        return;
    }
  }

  /**
   * A QR code nobody scanned ran out (WhatsApp ends the QR session with 408). After
   * QR_EXPIRED_STOP_AFTER of them in a row the adapter stops: registering again and again while
   * nobody links is a ban risk. Not counted while a person is linking with a pairing code.
   */
  private qrExpired(code: number | undefined, wasQr: boolean): boolean {
    if (!wasQr || code !== DisconnectCode.timedOut) return false;
    if (Date.now() - this.pairingRequestedAt < PAIRING_ACTIVE_MS) return false;
    this.qrExpiries++;
    if (this.qrExpiries < QR_EXPIRED_STOP_AFTER) return false;
    this.stopped = true;
    this.clearReconnect();
    this.logger.warn({ qrExpiries: this.qrExpiries }, 'wa qr expired, stopped asking for codes');
    this.setStatus({ state: 'disconnected', qr: null, lastError: WA_ERROR.qrExpired });
    return true;
  }

  // ---------------------------------------------------------------- inbound

  private historyCutoff(): number {
    return this.historyDays > 0 ? Date.now() - this.historyDays * DAY_MS : Number.POSITIVE_INFINITY;
  }

  /**
   * messages.upsert. 'notify' = live; 'append' = messages queued while we were offline (or our own
   * sends / notifications) — also live: they are new to us, must bump unread / reopen / notify, and
   * must never be dropped by the history cutoff. Only messaging-history.set is history.
   * @internal exposed for tests
   */
  handleUpsert(messages: WAMessage[], _type: MessageUpsertType): void {
    for (const m of messages) this.ingest(m, 'live');
  }

  /** @internal exposed for tests */
  handleMessageUpdates(updates: WAMessageUpdate[]): void {
    for (const { key, update } of updates) {
      if (!key.id || !key.remoteJid || !key.fromMe) continue;
      const status = mapAck(update.status);
      if (!status) continue;
      const code = status === 'failed' ? update.messageStubParameters?.[0] : undefined;
      this.emitTyped('messageStatus', {
        id: key.id,
        chatJid: key.remoteJid,
        status,
        ...(typeof code === 'string' && code ? { error: code } : {}),
      });
    }
  }

  /** @internal exposed for tests */
  handleReceipts(updates: MessageUserReceiptUpdate[]): void {
    for (const { key, receipt } of updates) {
      if (!key.id || !key.remoteJid || !key.fromMe) continue;
      const status = receiptStatus(receipt);
      if (status) this.emitTyped('messageStatus', { id: key.id, chatJid: key.remoteJid, status });
    }
  }

  private ingest(m: WAMessage, source: 'live' | 'history'): void {
    this.emitAliasPairs(
      [
        [m.key?.remoteJid, m.key?.remoteJidAlt],
        [m.key?.participant, m.key?.participantAlt],
      ],
      source === 'history' ? 'history' : 'message',
    );
    const id = m.key?.id;
    if (!id) return;
    // A reaction arrives as its own message in messages.upsert (live) and in history batches.
    // Baileys also emits messages.reaction for the same live reaction: that event is not
    // subscribed, so a reaction is counted once.
    const reaction = mapWAReaction(m);
    if (reaction) {
      if (source === 'history' && reaction.timestamp < this.historyCutoff()) return;
      this.emitTyped('reaction', reaction, { source });
      return;
    }
    // Edits and deletes arrive as protocol messages naming the changed message. Baileys also
    // reports them as messages.update; only this path is read, so each change counts once.
    const change = mapWAProtocol(m);
    if (change) {
      const { targetId, fromMe, timestamp } = change.kind === 'edit' ? change.edit : change.revoke;
      if (source === 'history' && timestamp < this.historyCutoff()) return;
      if (fromMe && this.takeOwnChange(targetId)) return;
      if (change.kind === 'edit') this.emitTyped('messageEdited', change.edit, { source });
      else this.emitTyped('messageDeleted', change.revoke, { source });
      return;
    }
    if (m.message) this.raw.set(id, m);
    // History sync keeps earlier reactions on the reacted message itself.
    if (source === 'history')
      for (const r of mapStoredReactions(m)) this.emitTyped('reaction', r, { source });
    const mapped = mapWAMessage(
      m,
      (raw) => this.download(raw),
      (raw, options) => this.downloadBounded(raw, options),
    );
    if (!mapped) {
      if (source === 'live') this.reportDropped(m, id);
      return;
    }
    if (source === 'history' && mapped.timestamp < this.historyCutoff()) return;
    this.emitTyped('message', mapped, { source });
  }

  /**
   * Diagnostics: a live message from someone else that mapWAMessage did not turn into an inbox
   * message. Baileys' own log (where a decrypt failure is written) is silent, so this is the only
   * trace. Status updates, channels, group system notices and our own messages are not reported.
   */
  private reportDropped(m: WAMessage, id: string): void {
    if (m.key?.fromMe) return;
    const chatJid = m.key?.remoteJid ?? '';
    const kind = addressKind(chatJid);
    if (kind === 'broadcast' || kind === 'newsletter') return;
    const ciphertext = m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT;
    if (!ciphertext && kind === 'group') return;
    // A system notice (missed call, security code change, …) is not a lost message.
    if (!ciphertext && m.messageStubType) return;
    const found = droppedReason(m, kind, ciphertext);
    if (!found) return;
    const { reason, detail } = found;
    this.emitTyped('messageDropped', {
      id,
      chatJid,
      reason,
      kind,
      source: 'live',
      ...(detail ? { detail } : {}),
    });
  }

  /** @internal exposed for tests */
  onHistory(h: BaileysEventMap['messaging-history.set']): void {
    this.emitAliasPairs(
      (h.lidPnMappings ?? []).map(({ lid, pn }) => [lid, pn]),
      'history',
    );
    if (h.contacts?.length) this.emitContacts(h.contacts);
    if (h.chats?.length) this.emitChats(h.chats);
    const cutoff = this.historyCutoff();
    for (const m of h.messages ?? []) {
      if (toMs(m.messageTimestamp as number | null | undefined, 0) < cutoff) continue;
      this.ingest(m, 'history');
    }
  }

  private emitContacts(cs: Array<Partial<Contact>>): void {
    this.emitAliasPairs(
      cs.flatMap((c) => [
        [c.id, c.lid],
        [c.id, c.phoneNumber],
        [c.lid, c.phoneNumber],
      ]),
      'contacts',
    );
    const out: WaContactInfo[] = [];
    for (const c of cs) {
      const jid = normalizeContactJid(c.id);
      if (!jid) continue;
      const alias = this.contactAliases.get(jid);
      out.push({
        jid,
        pushName: c.notify?.trim() || c.verifiedName?.trim() || null,
        savedName: c.name?.trim() || null,
        ...(alias ? { aliases: [alias] } : {}),
      });
    }
    if (out.length) this.emitTyped('contacts', out);
    // The synchronous name event is stored first; late local mappings then connect it to the chat.
    const generation = this.aliasGeneration;
    void this.getContactAliases(out.map((c) => c.jid))
      .then((aliases) => {
        if (generation === this.aliasGeneration && aliases.length)
          this.emitTyped('contactAliases', aliases);
      })
      .catch(() => {
        this.logger.warn({ contactCount: out.length }, 'local contact alias lookup failed');
      });
  }

  private clearContactAliases(): void {
    this.contactAliases.clear();
    this.raw = new Lru<string, WAMessage>(RAW_CACHE_MAX);
    this.signalKeys = null;
    this.aliasGeneration++;
  }

  /** Cache and emit only explicit PN/LID associations; reject contradictory associations. */
  private emitAliasPairs(pairs: Array<[unknown, unknown]>, source: WaAliasSource): void {
    const out: WaContactAlias[] = [];
    for (const [first, second] of pairs) {
      const pair = contactAliasPair(first, second);
      if (pair && this.rememberAlias(pair)) out.push({ ...pair, source });
    }
    if (out.length) {
      this.logger.debug({ mappingCount: out.length, source }, 'contact aliases received');
      this.emitTyped('contactAliases', out);
    }
  }

  private rememberAlias({ jid, alias }: WaContactAlias): boolean {
    const oldAlias = this.contactAliases.get(jid);
    const oldJid = this.contactAliases.get(alias);
    if ((oldAlias && oldAlias !== alias) || (oldJid && oldJid !== jid)) return false;
    if (oldAlias === alias && oldJid === jid) return false;
    this.contactAliases.set(jid, alias);
    this.contactAliases.set(alias, jid);
    return true;
  }

  async getContactAliases(jids: string[]): Promise<WaContactAlias[]> {
    const normalized = [
      ...new Set(jids.map(normalizeContactJid).filter((jid): jid is string => !!jid)),
    ];
    const keys = this.signalKeys;
    const generation = this.aliasGeneration;
    const pending = normalized.filter((jid) => !this.contactAliases.has(jid));
    // keys.get reads files concurrently: bound each batch for large imported address books.
    if (keys) {
      for (let start = 0; start < pending.length; start += 256) {
        const batch = pending.slice(start, start + 256);
        const ids = batch.map((jid) =>
          jid.endsWith('@lid') ? `${jid.split('@')[0]}_reverse` : jid.split('@')[0]!,
        );
        const stored = await keys.get('lid-mapping', ids);
        if (generation !== this.aliasGeneration || keys !== this.signalKeys) return [];
        for (let i = 0; i < batch.length; i++) {
          const jid = batch[i]!;
          const user = stored[ids[i]!];
          if (typeof user !== 'string' || !/^\d+$/.test(user)) continue;
          const pair = contactAliasPair(
            jid,
            `${user}@${jid.endsWith('@lid') ? 's.whatsapp.net' : 'lid'}`,
          );
          if (pair) this.rememberAlias(pair);
        }
      }
    }
    const out = new Map<string, WaContactAlias>();
    for (const jid of normalized) {
      const alias = this.contactAliases.get(jid);
      const pair = contactAliasPair(jid, alias);
      if (pair) out.set(pair.jid, { ...pair, source: 'keystore' });
    }
    return [...out.values()];
  }

  private emitChats(cs: Array<Partial<Chat>>): void {
    const out: WaChatInfo[] = [];
    for (const c of cs) {
      if (!c.id) continue;
      const t = jidType(c.id);
      if (t === 'other') continue;
      out.push({ jid: c.id, type: t, name: c.name ?? null });
    }
    if (out.length) this.emitTyped('chats', out);
  }

  private emitGroups(gs: Array<Partial<GroupMetadata>>): void {
    const out: WaChatInfo[] = [];
    for (const g of gs) {
      if (!g.id || jidType(g.id) !== 'group') continue;
      out.push({ jid: g.id, type: 'group', name: g.subject ?? null });
    }
    if (out.length) this.emitTyped('chats', out);
  }

  private async download(raw: WAMessage): Promise<Buffer> {
    const sock = this.sock;
    const buf = await downloadMediaMessage(
      raw,
      'buffer',
      {},
      sock
        ? { reuploadRequest: sock.updateMediaMessage, logger: this.logger as unknown as ILogger }
        : undefined,
    );
    return buf as Buffer;
  }

  private downloadBounded(raw: WAMessage, options: WaMediaDownloadOptions): Promise<Buffer> {
    const sock = this.sock;
    return downloadBoundedMessage(
      raw,
      options,
      sock ? { reuploadRequest: sock.updateMediaMessage } : undefined,
    );
  }

  // ---------------------------------------------------------------- outbound

  private requireOpen(): WASocket {
    if (!this.sock || this._status.state !== 'open') throw new WaUnavailableError();
    return this.sock;
  }

  private async send(
    chatJid: string,
    content: AnyMessageContent,
    opts?: WaSendOptions,
    /** keep the sent message for quotes and media (not for reactions) */
    cache = true,
    /** media sends: Baileys' upload options */
    extra?: { mediaUploadTimeoutMs?: number },
  ): Promise<SendResult> {
    const sock = this.requireOpen();
    // The live cache is small and cleared on reconnect; rebuild older quotes from the saved copy.
    // Either way the quote points at the chat the reply goes to (phone number or WhatsApp ID).
    const cached = opts?.quotedId ? this.raw.get(opts.quotedId) : undefined;
    const quoted = cached
      ? quotedForChat(cached, chatJid)
      : opts?.quotedId && opts.quoted
        ? quotedFromRef(opts.quoted, chatJid)
        : undefined;
    let res: WAMessage | undefined;
    try {
      const options = {
        ...(quoted ? { quoted } : {}),
        ...(opts?.messageId ? { messageId: opts.messageId } : {}),
        ...(extra ?? {}),
      };
      res = await sock.sendMessage(
        chatJid,
        content,
        Object.keys(options).length ? options : undefined,
      );
    } catch (err) {
      // connection dropped mid-send: report as unavailable so the queue keeps the job pending
      if (isConnectionError(err) || this.sock !== sock || this._status.state !== 'open') {
        throw new WaUnavailableError(
          `WhatsApp connection lost: ${String((err as Error)?.message ?? err)}`,
        );
      }
      throw err;
    }
    const id = res?.key?.id;
    if (!res || !id) throw new Error('send returned no message id');
    if (cache) this.raw.set(id, res);
    return { id, timestamp: toMs(res.messageTimestamp as number | null | undefined) };
  }

  sendText(chatJid: string, text: string, opts?: WaSendOptions): Promise<SendResult> {
    // A tag is `@<number>` in the text plus the member's address in `mentions` (contextInfo).
    const mentions = opts?.mentions?.length ? { mentions: [...opts.mentions] } : {};
    // Baileys merges this contextInfo with the one it builds for the mentions.
    return this.send(chatJid, { text, ...mentions, ...forwardedContext(opts) }, opts);
  }

  sendMedia(chatJid: string, file: WaSendFile, opts?: WaSendOptions): Promise<SendResult> {
    return this.send(chatJid, mediaContent(file, opts), opts, true, {
      mediaUploadTimeoutMs: MEDIA_UPLOAD_TIMEOUT_MS,
    });
  }

  /** The key WhatsApp matches a message by; the cached key carries the group author as delivered. */
  private targetKey(chatJid: string, target: WaMessageTarget): WAMessageKey {
    const participant = this.raw.get(target.id)?.key?.participant ?? target.participant;
    return {
      remoteJid: chatJid,
      id: target.id,
      fromMe: target.fromMe,
      ...(participant && chatJid.endsWith('@g.us') ? { participant } : {}),
    };
  }

  sendReaction(chatJid: string, target: WaReactionTarget, emoji: string): Promise<SendResult> {
    return this.send(
      chatJid,
      { react: { text: emoji, key: this.targetKey(chatJid, target) } },
      undefined,
      false,
    );
  }

  /** Remember an edit/delete we send, so its echo is not reported as the phone's. */
  private markOwnChange(targetId: string): void {
    const t = Date.now();
    for (const [id, at] of this.ownChanges)
      if (t - at > OWN_CHANGE_TTL_MS) this.ownChanges.delete(id);
    this.ownChanges.set(targetId, t);
  }

  /** True (and forgotten) when a fromMe change of `targetId` is the echo of our own. */
  private takeOwnChange(targetId: string): boolean {
    const at = this.ownChanges.get(targetId);
    if (at === undefined) return false;
    this.ownChanges.delete(targetId);
    return Date.now() - at <= OWN_CHANGE_TTL_MS;
  }

  private async sendChange(
    chatJid: string,
    target: WaMessageTarget,
    content: AnyMessageContent,
  ): Promise<SendResult> {
    this.markOwnChange(target.id);
    try {
      return await this.send(chatJid, content, undefined, false);
    } catch (err) {
      this.ownChanges.delete(target.id);
      throw err;
    }
  }

  editText(chatJid: string, target: WaMessageTarget, text: string): Promise<SendResult> {
    const key = this.targetKey(chatJid, target);
    const cached = this.raw.get(target.id);
    return this.sendChange(chatJid, target, { text, edit: key }).then((r) => {
      // Later quotes of the message show the new text.
      const m = cached?.message;
      if (m?.conversation != null) m.conversation = text;
      else if (m?.extendedTextMessage) m.extendedTextMessage.text = text;
      return r;
    });
  }

  deleteForEveryone(chatJid: string, target: WaMessageTarget): Promise<SendResult> {
    return this.sendChange(chatJid, target, { delete: this.targetKey(chatJid, target) });
  }

  async deleteForMe(chatJid: string, target: WaMessageTarget, timestamp: number): Promise<void> {
    const sock = this.requireOpen();
    try {
      await sock.chatModify(
        {
          deleteForMe: {
            deleteMedia: true,
            key: this.targetKey(chatJid, target),
            timestamp: Math.floor(timestamp / 1000),
          },
        },
        chatJid,
      );
    } catch (err) {
      if (isConnectionError(err) || this.sock !== sock || this._status.state !== 'open')
        throw new WaUnavailableError(
          `WhatsApp connection lost: ${String((err as Error)?.message ?? err)}`,
        );
      throw err;
    }
  }

  async markRead(chatJid: string, messageIds: string[]): Promise<void> {
    const sock = this.requireOpen();
    const keys: WAMessageKey[] = messageIds.map((id) => {
      const raw = this.raw.get(id);
      return raw?.key
        ? { remoteJid: chatJid, id, fromMe: false, participant: raw.key.participant ?? undefined }
        : { remoteJid: chatJid, id, fromMe: false };
    });
    if (keys.length) await sock.readMessages(keys);
  }

  async sendPresence(chatJid: string, presence: 'composing' | 'paused'): Promise<void> {
    const sock = this.requireOpen();
    await sock.sendPresenceUpdate(presence, chatJid);
  }

  async downloadMedia(messageId: string, ref?: string | null): Promise<Buffer | null> {
    const raw = this.raw.get(messageId) ?? (ref ? decodeMediaRef(ref) : null);
    if (!raw) return null;
    try {
      return await this.download(raw);
    } catch (err) {
      this.logger.warn({ err, messageId }, 'media download failed');
      return null;
    }
  }

  async getGroupInfo(groupJid: string): Promise<WaGroupInfo> {
    const sock = this.requireOpen();
    return mapGroupMetadata(await sock.groupMetadata(groupJid));
  }

  /** Subjects of every group this number is in, with one query (Baileys groupFetchAllParticipating). */
  async listGroupSubjects(): Promise<Array<{ jid: string; subject: string }>> {
    const all = await this.groupCall((sock) => sock.groupFetchAllParticipating());
    return Object.values(all).flatMap((g) => {
      const subject = g?.subject?.trim();
      return g?.id && jidType(g.id) === 'group' && subject ? [{ jid: g.id, subject }] : [];
    });
  }

  /**
   * Contact-name recovery: Baileys commits the app-state version of the contact collection before it
   * hands the contacts out, so names lost once are never asked for again (a reconnect asks only for
   * newer patches). This clears the stored version of `critical_unblock_low` only (never the archive,
   * pin, read or setting collections), asks WhatsApp for it again from a snapshot and resolves after
   * Baileys released the buffered `contacts` events. Throws WaUnavailableError offline or while the
   * first sync still holds the event buffer, and an Error on timeout or when a resync already runs.
   */
  async resyncContacts(timeoutMs = CONTACT_RESYNC_TIMEOUT_MS): Promise<void> {
    const sock = this.requireOpen();
    const keys = this.signalKeys;
    if (!keys) throw new WaUnavailableError();
    if (this.resyncing) throw new Error('contact_resync_running');
    if (sock.ev.isBuffering())
      throw new WaUnavailableError('WhatsApp is still sending the first sync');
    const deadline = Date.now() + timeoutMs;
    this.resyncing = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = (async () => {
        await keys.set({ 'app-state-sync-version': { [CONTACT_COLLECTION]: null } });
        await sock.resyncAppState([CONTACT_COLLECTION], true);
        // Baileys releases the buffered events shortly after the call (setTimeout flush).
        while (sock.ev.isBuffering() && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        if (sock.ev.isBuffering()) throw new Error('contact_resync_timeout');
      })();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('contact_resync_timeout')), timeoutMs);
      });
      // Free the flag only when the work itself ends, never on the timeout while it still runs.
      void work.then(
        () => (this.resyncing = false),
        () => (this.resyncing = false),
      );
      await Promise.race([work, timeout]);
      if (this.sock !== sock || this._status.state !== 'open') throw new WaUnavailableError();
      this.logger.info({}, 'contact names resynced');
    } catch (err) {
      if (isConnectionError(err) || this.sock !== sock) throw new WaUnavailableError();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run one group query on the open socket. A dropped connection becomes WaUnavailableError;
   * WhatsApp's own refusals (Baileys Boom, `data` = code) pass through. Emits nothing: WhatsApp's
   * notifications of the change raise `groupChanged`.
   */
  private async groupCall<T>(run: (sock: WASocket) => Promise<T>): Promise<T> {
    const sock = this.requireOpen();
    try {
      return await run(sock);
    } catch (err) {
      if (isConnectionError(err) || this.sock !== sock || this._status.state !== 'open')
        throw new WaUnavailableError(
          `WhatsApp connection lost: ${String((err as Error)?.message ?? err)}`,
        );
      throw err;
    }
  }

  async setGroupSubject(groupJid: string, subject: string): Promise<void> {
    await this.groupCall((sock) => sock.groupUpdateSubject(groupJid, subject));
    this.logger.info({ op: 'subject' }, 'group change');
  }

  async setGroupDescription(groupJid: string, description: string | null): Promise<void> {
    // Baileys reads the current description id itself and deletes it when given none.
    await this.groupCall((sock) => sock.groupUpdateDescription(groupJid, description || undefined));
    this.logger.info({ op: 'description', cleared: !description }, 'group change');
  }

  /** One person only (the tuple type); a whole-request 401/403 is that person's "not allowed". */
  private async participantCall(
    personJid: string,
    run: (sock: WASocket, jid: string) => Promise<unknown>,
    op: string,
  ): Promise<WaParticipantResult> {
    const jid = normalizeContactJid(personJid) ?? personJid;
    let result: WaParticipantResult;
    try {
      result = mapParticipantEntry(
        jid,
        pickParticipantEntry(jid, await this.groupCall((s) => run(s, jid))),
      );
    } catch (err) {
      const code = iqErrorCode(err);
      if (err instanceof WaUnavailableError || (code !== 401 && code !== 403)) throw err;
      result = { jid, status: 'not_allowed' };
    }
    // The outcome only, never the number.
    this.logger.info({ op, status: result.status }, 'group member change');
    return result;
  }

  async updateGroupMembers(
    groupJid: string,
    jids: [string],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<WaParticipantResult[]> {
    const [person] = jids;
    return [
      await this.participantCall(
        person,
        (sock, jid) => sock.groupParticipantsUpdate(groupJid, [jid], action),
        action,
      ),
    ];
  }

  async sendGroupInvite(groupJid: string, toJid: string, invite: WaGroupInvite): Promise<void> {
    const to = normalizeContactJid(toJid) ?? toJid;
    // The invite card shows the group's name; read it fresh (a rename may be seconds old).
    const meta = await this.groupCall((sock) => sock.groupMetadata(groupJid));
    await this.send(
      to,
      {
        groupInvite: {
          inviteCode: invite.code,
          inviteExpiration: Math.floor(invite.expiresAt / 1000),
          text: '',
          jid: groupJid,
          subject: meta.subject ?? '',
        },
      },
      undefined,
      false,
    );
    this.logger.info({ op: 'invite' }, 'group change');
  }

  async getGroupInviteLink(groupJid: string): Promise<string> {
    return inviteLink(await this.groupCall((sock) => sock.groupInviteCode(groupJid)));
  }

  async resetGroupInviteLink(groupJid: string): Promise<string> {
    const link = inviteLink(await this.groupCall((sock) => sock.groupRevokeInvite(groupJid)));
    this.logger.info({ op: 'reset_link' }, 'group change');
    return link;
  }

  async setGroupSettings(groupJid: string, settings: Partial<WaGroupSettings>): Promise<void> {
    // One query per setting, in a fixed order; the first refusal stops the rest.
    for (const call of settingCalls(settings)) {
      await this.groupCall((sock) => {
        switch (call.fn) {
          case 'groupSettingUpdate':
            return sock.groupSettingUpdate(groupJid, call.arg);
          case 'groupMemberAddMode':
            return sock.groupMemberAddMode(groupJid, call.arg);
          case 'groupJoinApprovalMode':
            return sock.groupJoinApprovalMode(groupJid, call.arg);
        }
      });
      this.logger.info({ op: 'setting', setting: call.arg }, 'group change');
    }
  }

  async listGroupJoinRequests(groupJid: string): Promise<WaGroupJoinRequest[]> {
    return mapJoinRequests(
      await this.groupCall((sock) => sock.groupRequestParticipantsList(groupJid)),
    );
  }

  decideGroupJoinRequest(
    groupJid: string,
    jid: string,
    approve: boolean,
  ): Promise<WaParticipantResult> {
    return this.participantCall(
      jid,
      (sock, person) =>
        sock.groupRequestParticipantsUpdate(groupJid, [person], approve ? 'approve' : 'reject'),
      approve ? 'approve' : 'reject',
    );
  }

  async checkNumber(phone: string): Promise<string | null> {
    const sock = this.requireOpen();
    const jid = await checkedNumberJid(phone, (j) => sock.onWhatsApp(j));
    // Result only, never the number: whether WhatsApp knows it.
    this.logger.info({ found: jid !== null }, 'number check');
    return jid;
  }

  async setBlocked(jid: string, blocked: boolean): Promise<void> {
    const sock = this.requireOpen();
    await sock.updateBlockStatus(jid, blocked ? 'block' : 'unblock');
    // The action only, never the number.
    this.logger.info({ blocked }, 'block status');
  }

  async getAbout(jid: string): Promise<string | null> {
    if (!this.sock || this._status.state !== 'open') throw new WaUnavailableError();
    const kind = jid.endsWith('@lid') ? 'lid' : 'pn';
    try {
      const list = await this.sock.fetchStatus(jid);
      const about = aboutFromStatusResult(list);
      // Shape only, never the text: tells "WhatsApp returned nothing" apart from a parsing problem.
      const first = Array.isArray(list)
        ? (list[0] as { status?: { status?: unknown } } | undefined)
        : undefined;
      const inner = first?.status?.status;
      this.logger.info(
        {
          kind,
          entries: Array.isArray(list) ? list.length : null,
          // '' = hidden by the person's privacy settings (code 401), null = none set
          status: inner === '' ? 'private' : inner === null ? 'none' : typeof inner,
          found: about !== null,
        },
        'about read',
      );
      return about;
    } catch (err) {
      // Thrown, not null: a failed lookup must never be remembered as "no About".
      this.logger.warn({ err, kind }, 'about unavailable');
      throw err;
    }
  }

  async downloadMediaBounded(
    messageId: string,
    options: WaMediaDownloadOptions,
  ): Promise<Buffer | null> {
    validateMediaDownloadOptions(options);
    const raw = this.raw.get(messageId);
    return raw ? this.downloadBounded(raw, options) : null;
  }

  async getProfilePicture(jid: string): Promise<string | null> {
    // Offline is a failed lookup, never "no photo".
    if (!this.sock || this._status.state !== 'open') throw new WaUnavailableError();
    const sock = this.sock;
    return profilePhoto(() => sock.profilePictureUrl(jid, 'preview'));
  }
}

/** The kind of a chat address for diagnostics, never the address itself. */
export function addressKind(jid: string): string {
  if (jid.endsWith('@s.whatsapp.net')) return 'phone';
  if (jid.endsWith('@lid')) return 'lid';
  if (jid.endsWith('@hosted')) return 'hosted';
  if (jid.endsWith('@hosted.lid')) return 'hosted_lid';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.endsWith('@broadcast')) return 'broadcast';
  if (jid.endsWith('@newsletter')) return 'newsletter';
  return 'other';
}

/** Why a live message could not be shown, or null for housekeeping that is not a lost message. */
function droppedReason(
  m: WAMessage,
  kind: string,
  ciphertext: boolean,
): { reason: WaDroppedMessage['reason']; detail?: string } | null {
  if (ciphertext) return { reason: 'ciphertext', detail: ciphertextDetail(m) };
  if (kind !== 'phone' && kind !== 'lid') return { reason: 'chat_kind' };
  const content = normalizeMessageContent(m.message) as Record<string, unknown> | undefined;
  if (!content) return { reason: 'empty' };
  const kinds = Object.keys(content).filter(
    (k) => content[k] != null && k !== 'messageContextInfo',
  );
  // Housekeeping a phone sends with nothing to show (key sharing, poll votes, keep/pin, …).
  if (kinds.length > 0 && kinds.every((k) => QUIET_KINDS.has(k))) return null;
  if (!kinds.length) return { reason: 'empty' };
  return { reason: 'unsupported', detail: kinds.slice(0, 3).join(',').slice(0, 120) };
}

function ciphertextDetail(m: WAMessage): string {
  const why = String(m.messageStubParameters?.[0] ?? '');
  if (why.startsWith('Key used already')) return 'missing_keys';
  if (why.startsWith('Message absent')) return 'no_message';
  return 'other';
}
