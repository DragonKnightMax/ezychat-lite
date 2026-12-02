// In a group a write acts for the asking member only: another member's "yes" does not confirm it
// and another member's details do not fill it (confirmFirst and fromCustomer read one sender).
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectorTool } from '@ezychat/shared';
import { checkGuards } from '../src/connectors/mcp/guards.js';
import { customerTexts } from '../src/connectors/google-calendar/repo.js';
import { getMessages } from '../src/wa-bridge/index.js';
import { makeTestApp, type TestApp } from './helpers.js';

const group = '120363000000000001@g.us';
const aina = '60111@s.whatsapp.net';
const budi = '60222@s.whatsapp.net';

const tool: ConnectorTool = {
  name: 'create_booking',
  title: { en: 'Create booking' },
  description: { en: 'Create a booking' },
  access: 'write',
  guards: { confirmFirst: true, fromCustomer: ['email'] },
};

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

describe('guards in a group', () => {
  it("do not let one member's yes or details act for another", async () => {
    t = await makeTestApp();
    const db = t.ctx.db;
    const now = Date.now();
    const aiUser = t.ctx.services.auth!.createUser({
      username: 'aina-ai',
      displayName: 'Aina',
      role: 'admin',
      password: 'password123',
      mustChangePassword: false,
    }).id;
    const say = (id: string, senderJid: string, body: string, timestamp: number) =>
      getMessages(t.ctx).ingest(
        {
          id,
          chatJid: group,
          body,
          type: 'text',
          fromMe: false,
          senderJid,
          senderName: senderJid,
          timestamp,
          quotedId: null,
          media: null,
        },
        'live',
      );
    db.prepare(
      `INSERT INTO messages (id, chat_jid, from_me, sent_by_user_id, type, body, timestamp, created_at)
       VALUES ('ai-1', ?, 1, ?, 'text', 'Shall I book it?', ?, ?)`,
    ).run(group, aiUser, now - 3000, now - 3000);
    // Budi answers the proposal and gives his email; Aina says nothing yet.
    await say('b-1', budi, 'yes, my email is budi@example.com', now - 2000);
    const check = (asker: string[] | undefined, email: string) =>
      checkGuards({
        db,
        connectorId: 'cal',
        tool,
        args: { email },
        chatJid: group,
        aiUserId: aiUser,
        settings: {},
        settingDefs: [],
        timeZone: 'Asia/Kuala_Lumpur',
        now,
        askerJids: asker,
        customerTexts: () => customerTexts(db, group, 200, asker),
        savedContact: () => [],
      });
    // The old behaviour (any member): Budi's words satisfy a write for Aina.
    expect(check(undefined, 'budi@example.com')).toMatchObject({ ok: true });
    // For Aina: no confirmation of hers, and Budi's email is not hers.
    expect(check([aina], 'budi@example.com')).toEqual({ ok: false, reason: 'confirm_first' });
    await say('a-1', aina, 'ok go ahead', now - 1000);
    expect(check([aina], 'budi@example.com')).toMatchObject({
      ok: false,
      reason: 'from_customer',
      arg: 'email',
    });
    await say('a-2', aina, 'aina@example.com', now - 500);
    expect(check([aina], 'aina@example.com')).toEqual({ ok: true, consentMessageId: 'a-2' });
    expect(check([budi], 'budi@example.com')).toEqual({ ok: true, consentMessageId: 'b-1' });
  });
});
