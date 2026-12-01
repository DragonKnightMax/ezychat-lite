import { describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import {
  ownIdentityKey,
  rememberOwnIdentity,
  savedOwnIdentity,
  type OwnIdentity,
} from './own-identity.js';

function fakeCtx() {
  const store = new Map<string, unknown>();
  let writes = 0;
  const settings = {
    get: <T>(key: string, fallback: T) => (store.has(key) ? (store.get(key) as T) : fallback),
    set: (key: string, value: unknown) => {
      writes++;
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    },
  };
  return { ctx: { settings } as unknown as AppContext, store, writes: () => writes };
}

describe('rememberOwnIdentity', () => {
  it('saves the LID and name, keeps the last known ones when a status lacks them', () => {
    const { ctx, store } = fakeCtx();
    const A = '60199621691:22@s.whatsapp.net';
    rememberOwnIdentity(ctx, 2, { jid: A, lid: '81071886581878@lid', name: ' Jazz Tong ' });
    expect(store.get(ownIdentityKey(2))).toEqual({
      jid: '60199621691@s.whatsapp.net',
      lid: '81071886581878@lid',
      name: 'Jazz Tong',
    });
    rememberOwnIdentity(ctx, 2, { jid: A, lid: null, name: '  ' });
    expect(store.get(ownIdentityKey(2))).toEqual<OwnIdentity>({
      jid: '60199621691@s.whatsapp.net',
      lid: '81071886581878@lid',
      name: 'Jazz Tong',
    });
  });

  it('another number never inherits the old LID or name, and the old ones are not used for it', () => {
    const { ctx, store } = fakeCtx();
    rememberOwnIdentity(ctx, 2, { jid: '601111@s.whatsapp.net', lid: 'a@lid', name: 'Shop A' });
    // relinked to number B; its status has no LID or name yet
    rememberOwnIdentity(ctx, 2, { jid: '602222@s.whatsapp.net', lid: null, name: null });
    expect(store.get(ownIdentityKey(2))).toEqual({
      jid: '602222@s.whatsapp.net',
      lid: null,
      name: null,
    });
    rememberOwnIdentity(ctx, 3, { jid: '601111@s.whatsapp.net', lid: 'a@lid', name: 'Shop A' });
    expect(savedOwnIdentity(ctx, 3, '601111:4@s.whatsapp.net')?.name).toBe('Shop A');
    expect(savedOwnIdentity(ctx, 3, '609999@s.whatsapp.net')).toBeNull();
    expect(savedOwnIdentity(ctx, 9, '601111@s.whatsapp.net')).toBeNull();
  });

  it('writes nothing when nothing changed', () => {
    const { ctx, writes } = fakeCtx();
    rememberOwnIdentity(ctx, 1, { jid: '6011@s.whatsapp.net', lid: '1@lid', name: 'A' });
    rememberOwnIdentity(ctx, 1, { jid: '6011@s.whatsapp.net', lid: '1@lid', name: 'A' });
    expect(writes()).toBe(1);
  });
});
