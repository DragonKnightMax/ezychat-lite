import { describe, expect, it, vi } from 'vitest';
import { installSignalLogGuard, isSignalSecret } from './signal-log-guard.js';

class SessionEntry {}

function fakeConsole() {
  const out = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { out, target: { ...out } as unknown as Console };
}

describe('signal log guard', () => {
  it('drops the lines libsignal prints with session keys, at every level', () => {
    const { out, target } = fakeConsole();
    installSignalLogGuard(target);
    target.info('Closing session:', { rootKey: 'x' });
    target.info('Opening session:', {});
    target.log('Removing old closed session:', {});
    target.warn('Migrating session to:', 2);
    target.error({ a: 1 }, 'has chainKey inside');
    target.debug(new SessionEntry());
    expect(out.info).not.toHaveBeenCalled();
    expect(out.log).not.toHaveBeenCalled();
    expect(out.warn).not.toHaveBeenCalled();
    expect(out.error).not.toHaveBeenCalled();
    expect(out.debug).not.toHaveBeenCalled();
  });

  it('prints everything else unchanged and installs only once', () => {
    const { out, target } = fakeConsole();
    installSignalLogGuard(target);
    installSignalLogGuard(target);
    target.info('server started', 7420);
    target.error(new Error('boom'));
    expect(out.info).toHaveBeenCalledOnce();
    expect(out.info).toHaveBeenCalledWith('server started', 7420);
    expect(out.error).toHaveBeenCalledOnce();
  });

  it('isSignalSecret matches strings and SessionEntry objects only', () => {
    expect(isSignalSecret(['Session already closed'])).toBe(true);
    expect(isSignalSecret([new SessionEntry()])).toBe(true);
    expect(isSignalSecret(['hello', 3, null, undefined])).toBe(false);
  });
});
