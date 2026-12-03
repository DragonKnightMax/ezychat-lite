// File handles in an AI turn: inbound images and tool-result images become opaque handles, a tool's
// base64 field takes a handle, the group "Allow in group chats" switch and the extension API.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonSchema, tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { ConnectorEntry, type ConnectorTool } from '@ezychat/shared';
import { listAgents } from '../src/ai/agents.js';
import { agentTurnTools } from '../src/ai/agent/turn-tools.js';
import { FILE_HANDLE_FIELD_MARKER, FILE_MAX_BYTES } from '../src/ai/agent/turn-files.js';
import type { AgentToolsInput } from '../src/ai/agent/extension-tools.js';
import type { ServerExtension } from '../src/extensions.js';
import type { PartnerTool } from '../src/connectors/mcp/mcp.js';
import { setGroupWriteAllowed } from '../src/connectors/mcp/repo.js';
import type { TurnConnector } from '../src/connectors/mcp/service.js';
import { partnerEntries } from '../../../e2e/partner-mcp/list.mjs';
import { silentLogger } from '../src/logger.js';
import { makeTestApp, type TestApp } from './helpers.js';

const jid = '60123456789-1@g.us';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(30, 1),
]);

let t: TestApp;
let agentId: number;
const open: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
  for (const turn of open.splice(0)) await turn.dispose();
  await t?.close();
});

const SUBMIT: ConnectorTool = {
  name: 'submit_receipt',
  title: { en: 'Submit receipt' },
  description: { en: 'Submit a receipt picture.' },
  access: 'write',
} as ConnectorTool;
const SHOT: ConnectorTool = {
  name: 'get_shot',
  title: { en: 'Get screenshot' },
  description: { en: 'Returns a screenshot.' },
  access: 'read',
} as ConnectorTool;
const SCHEMAS: Record<string, PartnerTool> = {
  submit_receipt: {
    name: 'submit_receipt',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string' },
        image: { type: 'string', contentEncoding: 'base64' },
        content_type: { type: 'string' },
      },
      required: ['note', 'image', 'content_type'],
    },
  },
  get_shot: {
    name: 'get_shot',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
};

/** What the partner returns for `get_shot`, and the calls it received. */
let shotResult: unknown;
const sent: Array<{ name: string; args: Record<string, unknown> }> = [];
const textsAsked: unknown[][] = [];

async function setUp(extensions: ServerExtension[] = []) {
  sent.length = 0;
  textsAsked.length = 0;
  shotResult = { kind: 'ok', text: 'here', structured: undefined, images: [PNG] };
  t = await makeTestApp({ extensions });
  const auth = t.ctx.services.auth!;
  const admin = auth.createUser({
    username: 'admin',
    displayName: 'Admin',
    role: 'admin',
    password: 'password123',
    mustChangePassword: false,
  });
  const ai = t.ctx.services.ai!;
  const actor = { userId: admin.id, ip: null };
  ai.saveConnection({ mode: 'api', model: '', apiKey: 'test-api-key-123' }, actor);
  ai.saveMember({ displayName: 'Aina', enabled: false, instructions: '' }, actor);
  agentId = listAgents(t.ctx.db)[0]!.id;
  const base = ConnectorEntry.parse((partnerEntries('https://partner.example') as unknown[])[0]);
  const entry = ConnectorEntry.parse({
    ...base,
    id: 'pics',
    name: 'Pics',
    settings: [],
    tools: [SHOT, SUBMIT],
  });
  let groupAllowed = false;
  const connector = (): TurnConnector => ({
    row: { connectorId: 'pics' } as TurnConnector['row'],
    entry,
    tools: [SHOT, SUBMIT].map((def) => ({ def, partner: SCHEMAS[def.name]! })),
    settings: {},
    groupTools: groupAllowed ? { submit_receipt: true } : {},
  });
  t.ctx.services.connectorMcp = {
    turnConnectors: () => [connector()],
    timeZone: () => 'Asia/Kuala_Lumpur',
    now: () => Date.now(),
    openRow: async () => ({ close: async () => {} }) as never,
    markState: () => {},
    addActivity: () => {},
    recordCall: () => 1,
    releaseCall: () => {},
    recordValues: () => {},
    customerTexts: (...args: unknown[]) => {
      textsAsked.push(args);
      return [];
    },
    savedContact: () => [],
    lookupsAvailable: () => true,
    callTool: vi.fn(async (_open: unknown, name: string, args: Record<string, unknown>) => {
      sent.push({ name, args });
      return name === 'get_shot'
        ? shotResult
        : { kind: 'ok', text: 'saved', structured: undefined };
    }),
  } as unknown as typeof t.ctx.services.connectorMcp;
  return { allowGroup: (on: boolean) => (groupAllowed = on) };
}

async function turn(
  options: Parameters<typeof agentTurnTools>[3] extends infer O ? Partial<O> : never = {},
  input: Partial<AgentToolsInput> = {},
) {
  const controller = new AbortController();
  const result = await agentTurnTools(
    t.ctx,
    silentLogger(),
    { agent: 'sales', agentId, chatJid: jid, signal: controller.signal, ...input },
    { onFailure: () => {}, ...options },
  );
  open.push(result);
  const call = (name: string, args: object) =>
    (result.tools[name]!.execute as (a: object, o: object) => Promise<string>)(args, {
      toolCallId: 'c',
      messages: [],
      abortSignal: controller.signal,
    });
  return { ...result, call };
}

const aina = '60111@s.whatsapp.net';
const budi = '60222@s.whatsapp.net';
/** The sheet record of a group batch: the people who sent it. */
const from = (...personJids: string[]) => ({
  personJids,
  messageIds: ['m1'],
  filesGiven: true,
  fileNames: [],
});
const SUBMIT_NAME = 'pics__submit_receipt';
const SHOT_NAME = 'pics__get_shot';
const png = { mime: 'image/png', base64: PNG.toString('base64') };

describe('a WhatsApp image', () => {
  it('shows the model a handle field and sends the bytes plus the sniffed type', async () => {
    await setUp();
    const turnNow = await turn({ images: [png] });
    const submit = turnNow.tools[SUBMIT_NAME] as {
      description: string;
      inputSchema: { jsonSchema: { properties: Record<string, { description?: string }> } };
    };
    const props = submit.inputSchema.jsonSchema.properties;
    expect(props.content_type).toBeUndefined();
    expect(props.image!.description).toMatch(/file handle/i);
    expect(submit.description).toContain('Images in this chat: file_1');
    const out = await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_1' });
    expect(out).toContain('saved');
    expect(sent[0]!.args).toEqual({
      note: 'n',
      image: PNG.toString('base64'),
      content_type: 'image/png',
    });
  });

  it('answers an unknown handle with a message and never calls the partner', async () => {
    await setUp();
    const turnNow = await turn({ images: [png] });
    const out = await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_9' });
    expect(out).toMatch(/not available in this chat/);
    expect(sent).toEqual([]);
  });

  it('never carries a handle to another turn or chat', async () => {
    await setUp();
    await turn({ images: [png] });
    const other = await turn({}, { chatJid: '60999@s.whatsapp.net' });
    // the store of the new turn is empty: file_1 of the first turn is unknown here
    const out = await other.call(SUBMIT_NAME, { note: 'n', image: 'file_1' });
    expect(out).toMatch(/not available in this chat/);
    expect(sent).toEqual([]);
  });
});

describe('an image a tool returned', () => {
  it('becomes a handle the next tool call can use', async () => {
    await setUp();
    const turnNow = await turn();
    const shown = await turnNow.call(SHOT_NAME, {});
    expect(shown).toMatch(/\[image file_1 \(image\/png, 1 KB\)\]/);
    expect(shown).not.toContain(PNG.toString('base64'));
    await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_1' });
    expect(sent.at(-1)!.args.image).toBe(PNG.toString('base64'));
  });

  it('refuses an image that is over 5 MB or not JPEG/PNG/WebP', async () => {
    await setUp();
    const turnNow = await turn();
    shotResult = {
      kind: 'ok',
      text: 'x',
      structured: undefined,
      images: [Buffer.concat([PNG, Buffer.alloc(FILE_MAX_BYTES)]), Buffer.from('%PDF-1.4 x'), null],
    };
    const shown = await turnNow.call(SHOT_NAME, {});
    expect(shown.match(/cannot be used/g)).toHaveLength(3);
    const out = await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_1' });
    expect(out).toMatch(/not available in this chat/);
  });
});

describe('write tools in group chats', () => {
  it('leaves a write tool out of a group turn unless an admin allowed it', async () => {
    const ctl = await setUp();
    const off = await turn({ lookupsOnly: true, group: true, record: from(aina) });
    expect(Object.keys(off.tools)).toEqual([SHOT_NAME]);
    ctl.allowGroup(true);
    const on = await turn({ lookupsOnly: true, group: true, record: from(aina) });
    expect(Object.keys(on.tools).sort()).toEqual([SHOT_NAME, SUBMIT_NAME].sort());
    // a plain look-ups-only turn (scheduled task, preview) never gets it
    const plain = await turn({ lookupsOnly: true });
    expect(Object.keys(plain.tools)).toEqual([SHOT_NAME]);
  });

  it('never writes in Try it (no chat), even with the group switch on', async () => {
    const ctl = await setUp();
    ctl.allowGroup(true);
    const tryIt = await turn(
      { lookupsOnly: true, group: true, record: from(aina) },
      { chatJid: null },
    );
    const out = await tryIt.call(SUBMIT_NAME, { note: 'n', image: 'file_1' });
    expect(out).toMatch(/Test only/);
    expect(sent).toEqual([]);
  });
});

describe('a write in a group acts for the asking member only', () => {
  const two = { lookupsOnly: true, group: true, images: [png, png], imageSenders: [aina, budi] };

  it('refuses the image of another member and lists only the asking member images', async () => {
    const ctl = await setUp();
    ctl.allowGroup(true);
    const turnNow = await turn({ ...two, record: from(aina) });
    const submit = turnNow.tools[SUBMIT_NAME] as { description: string };
    expect(submit.description).toContain('Images in this chat: file_1.');
    const refused = await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_2' });
    expect(refused).toMatch(/another member/);
    expect(sent).toEqual([]);
    expect(await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_1' })).toContain('saved');
    expect(sent).toHaveLength(1);
  });

  it('keeps an image a tool returned in the same turn usable', async () => {
    const ctl = await setUp();
    ctl.allowGroup(true);
    const turnNow = await turn({ ...two, record: from(aina) });
    expect(await turnNow.call(SHOT_NAME, {})).toContain('[image file_3');
    expect(await turnNow.call(SUBMIT_NAME, { note: 'n', image: 'file_3' })).toContain('saved');
  });

  it('does not offer a write tool when the turn has not exactly one asking member', async () => {
    const ctl = await setUp();
    ctl.allowGroup(true);
    for (const record of [from(aina, budi), from(), undefined]) {
      const turnNow = await turn({ ...two, record });
      expect(Object.keys(turnNow.tools)).toEqual([SHOT_NAME]);
    }
  });

  it('hands the guards the asking member, so only their messages count', async () => {
    const ctl = await setUp();
    ctl.allowGroup(true);
    SUBMIT.guards = { fromCustomer: ['note'] };
    try {
      const turnNow = await turn({ ...two, record: from(aina) });
      await turnNow.call(SUBMIT_NAME, { note: 'hello there', image: 'file_1' });
      expect(textsAsked).toEqual([[jid, [aina]]]);
    } finally {
      delete SUBMIT.guards;
    }
  });
});

describe('the connector settings', () => {
  it('stores the switch per agent and tool, only for tools that change data', async () => {
    await setUp();
    setGroupWriteAllowed(t.ctx.db, 'pics', agentId, 'submit_receipt', true, 1);
    const row = t.ctx.db
      .prepare('SELECT tools_json FROM connector_agent_settings WHERE connector_id = ?')
      .get('pics') as { tools_json: string };
    expect(JSON.parse(row.tools_json).submit_receipt).toMatchObject({ group: true });
  });
});

describe('extensions', () => {
  const seen: AgentToolsInput[] = [];
  const extension: ServerExtension = {
    name: 'shots',
    async agentTools(_ctx, input) {
      seen.push(input);
      input.files!.add(PNG);
      return {
        tools: {
          shot_info: tool({
            description: 'Resolve a file handle',
            inputSchema: z.object({ handle: z.string() }),
            execute: async ({ handle }) => {
              const got = input.files!.resolve(handle);
              return got.ok ? `${got.mime}:${got.bytes.length}` : got.text;
            },
          }),
        } as ToolSet,
        info: {},
      };
    },
  };

  it('lets an extension register an image and resolve a handle through core', async () => {
    await setUp([extension]);
    seen.length = 0;
    const turnNow = await turn({ images: [png] });
    // the turn's own image is file_1, the extension's registration file_2
    expect(await turnNow.call('shot_info', { handle: 'file_2' })).toBe(`image/png:${PNG.length}`);
    expect(await turnNow.call('shot_info', { handle: 'file_1' })).toBe(`image/png:${PNG.length}`);
    expect(await turnNow.call('shot_info', { handle: 'file_7' })).toMatch(/not available/);
  });

  it('tells an extension which write tools an admin allowed in groups', async () => {
    await setUp([extension]);
    seen.length = 0;
    await turn({ lookupsOnly: true, group: true, record: from(aina) });
    const first = seen.at(-1)!;
    expect(first.group).toBe(true);
    expect(first.groupWriteAllowed!('post_claim')).toBe(false);
    setGroupWriteAllowed(t.ctx.db, 'ext:shots', agentId, 'post_claim', true, 1);
    await turn({ lookupsOnly: true, group: true, record: from(aina) });
    expect(seen.at(-1)!.groupWriteAllowed!('post_claim')).toBe(true);
    expect(seen.at(-1)!.groupWriteAllowed!('other')).toBe(false);
  });
});

describe('the handle list on an extension tool', () => {
  const handleField = {
    type: 'string' as const,
    description: `${FILE_HANDLE_FIELD_MARKER} (for example file_1): the picture.`,
  };
  const extension: ServerExtension = {
    name: 'shots',
    async agentTools(_ctx, input) {
      input.files!.add(PNG); // a tool's image: the next number after the turn's own
      return {
        tools: {
          send_shot: tool({
            description: 'Send a screenshot',
            inputSchema: jsonSchema({ type: 'object', properties: { image: handleField } }),
            execute: async () => 'ok',
          }),
          plain: tool({
            description: 'No files here',
            inputSchema: z.object({ q: z.string() }),
            execute: async () => 'ok',
          }),
        } as ToolSet,
        info: {},
      };
    },
  };
  const describe_ = (result: { tools: ToolSet }, name: string) =>
    (result.tools[name] as unknown as { description: string }).description;

  it('lists every handle, in order, with type and size, only on a tool with a handle field', async () => {
    await setUp([extension]);
    const result = await turn({ images: [png, png] });
    expect(describe_(result, 'send_shot')).toBe(
      `Send a screenshot
Images in this chat: file_1 (image/png, 1 KB), file_2 (image/png, 1 KB), file_3 (image/png, 1 KB).`,
    );
    expect(describe_(result, 'plain')).toBe('No files here');
  });

  it('adds nothing when the turn has no image', async () => {
    await setUp([
      {
        ...extension,
        async agentTools() {
          return {
            tools: {
              send_shot: tool({
                description: 'Send a screenshot',
                inputSchema: jsonSchema({ type: 'object', properties: { image: handleField } }),
                execute: async () => 'ok',
              }),
            } as ToolSet,
            info: {},
          };
        },
      },
    ]);
    const result = await turn();
    expect(describe_(result, 'send_shot')).toBe('Send a screenshot');
  });

  it('in a group lists only the asking member images and the ones a tool returned', async () => {
    await setUp([extension]);
    const result = await turn({
      images: [png, png],
      imageSenders: [aina, budi],
      group: true,
      lookupsOnly: true,
      record: from(aina),
    });
    expect(describe_(result, 'send_shot')).toBe(
      'Send a screenshot\nImages in this chat: file_1 (image/png, 1 KB), file_3 (image/png, 1 KB).',
    );
  });
});
