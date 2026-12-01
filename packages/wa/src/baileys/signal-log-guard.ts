/**
 * The Signal library behind Baileys (libsignal `session_record.js`) prints whole sessions, with their
 * private, root and chain keys, through `console.info` when it opens or closes one. The Windows service
 * keeps the server's stdout in rolling files (WinSW) and the desktop keeps it in memory: those lines
 * must never print. Ported from EzyChat Cloud's bridge (`containers/whatsapp/bridge/src/main.mjs`).
 */
/** Lines libsignal starts with when it prints a session. */
const SIGNAL_SESSION_LINE =
  /^(?:Closing session|Opening session|Closing open session|Removing old closed session|Session already|Decrypted message with closed session|Migrating session|V1 session storage)/;
/** Key material named anywhere in a line. */
const SIGNAL_KEY_WORDS = /SessionEntry|privKey|rootKey|chainKey/;

const LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const INSTALLED = Symbol.for('ezychat.signalLogGuard');

/** True when a console call would print Signal session material. */
export function isSignalSecret(args: readonly unknown[]): boolean {
  return args.some((arg) =>
    typeof arg === 'string'
      ? SIGNAL_SESSION_LINE.test(arg) || SIGNAL_KEY_WORDS.test(arg)
      : (arg as { constructor?: { name?: string } } | null)?.constructor?.name === 'SessionEntry',
  );
}

/** Wraps `console.*` once per process so Signal session lines are dropped; everything else prints. */
export function installSignalLogGuard(target: Console = console): void {
  const marked = target as Console & { [INSTALLED]?: true };
  if (marked[INSTALLED]) return;
  marked[INSTALLED] = true;
  for (const level of LEVELS) {
    const original = target[level].bind(target);
    target[level] = (...args: unknown[]) => {
      if (isSignalSecret(args)) return;
      original(...args);
    };
  }
}
