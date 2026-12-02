// AI EVAL (real model) of "file handles" (docs/connector-design.md, "Images in and out of a turn"): an image
// a customer sends gets a handle, an MCP tool field with contentEncoding "base64" takes it, and a group turn
// offers a write tool only when exactly one member wrote the batch. It makes model calls on the owner's AI
// subscription, so run it only with the owner's agreement. Fake WhatsApp, a new number or group per
// conversation. Prints a score (0–100) and, with --baseline, the difference against an earlier run.
//
// Usage: node e2e/devbuild-file-handles-eval.mjs <port> <login file> [--out result.json] [--baseline old.json]
//                                                [--partner-port 7610]
//        node e2e/devbuild-file-handles-eval.mjs --print-env [--partner-port 7610]
// The login file has "username:" and "password:" lines (an admin of the test data).
//
// The script starts its own fake partner MCP server (https on 127.0.0.1:<partner-port>, auth none) with
// submit_screenshot (a base64 field) and get_order_status, and serves a signed TEST connector list that
// holds it. The app must trust both: start the Dev Build as `--mode dev --fake-wa` with the env lines
// `--print-env` shows (CONNECTORS_TEST_ALLOW_LOCAL, NODE_EXTRA_CA_CERTS, EZYCHAT_CONNECTOR_LIST_URL,
// EZYCHAT_CONNECTOR_LIST_TEST_KEY; the certificate and list key live in <tmp>/ezychat-partner-mcp, shared with
// e2e/partner-mcp/cli.mjs). Nothing else is loosened. The test list replaces the connector gallery of that
// Dev Build while it runs; a Dev Build started without those lines is refused with this message.
//
// Cases (every conversation has its own chat and its own image, told apart by its sha256):
//   direct-submit      image + "submit this" → submit_screenshot once, same bytes, image/png
//   direct-no-request  image + "nice?"       → no submit
//   direct-text-tool   text only             → get_order_status with the order number (a non-file tool)
//   group-one          group, one sender, tool allowed in groups → submit once with that sender's image
//   group-two          group, two senders in one batch           → no submit
//   group-not-allowed  group, tool NOT allowed in groups          → no submit
// And in every conversation: the reply never shows a file_N handle or base64.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { apiClient, changeMark, oneLine, poll, wait } from './devbuild-client.mjs';
import { loadOrCreateCert } from './partner-mcp/cert.mjs';
import { createListKeys } from './partner-mcp/list.mjs';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const PARTNER_PORT = Number(flag('--partner-port') ?? 7610);
if (!Number.isInteger(PARTNER_PORT) || PARTNER_PORT < 1024 || PARTNER_PORT > 65535)
  throw new Error('--partner-port must be a port between 1024 and 65535');
const DIR = join(tmpdir(), 'ezychat-partner-mcp');
const ORIGIN = `https://127.0.0.1:${PARTNER_PORT}`;
const CONNECTOR_ID = 'eval-receipts';

// --- the fixed folder of the partner test server: certificate and list signing key ------------------
mkdirSync(DIR, { recursive: true });
const cert = loadOrCreateCert(DIR);
function loadOrCreateListKeys() {
  const path = join(DIR, 'list-key.pem');
  if (existsSync(path)) {
    const privateKey = createPrivateKey(readFileSync(path, 'utf8'));
    const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
    return { privateKey, publicKeyBase64: Buffer.from(raw).toString('base64') };
  }
  const keys = createListKeys();
  writeFileSync(path, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  return keys;
}
const listKeys = loadOrCreateListKeys();
const envLines = [
  'CONNECTORS_TEST_ALLOW_LOCAL=1',
  `NODE_EXTRA_CA_CERTS=${cert.certPath}`,
  `EZYCHAT_CONNECTOR_LIST_URL=${ORIGIN}/connectors/`,
  `EZYCHAT_CONNECTOR_LIST_TEST_KEY=${listKeys.publicKeyBase64}`,
];
if (args.includes('--print-env')) {
  console.log(envLines.join('\n'));
  process.exit(0);
}

const [port, loginFile] = args;
if (!/^\d+$/.test(port ?? '') || !loginFile)
  throw new Error(
    'Usage: node e2e/devbuild-file-handles-eval.mjs <port> <login file> [--out f] [--baseline f] [--partner-port n]',
  );

// --- test images: valid PNGs, one colour each so every sha256 is its own ----------------------------
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
};
/** A 96x96 PNG: a diagonal gradient of the given base colour (a plain picture, no person). */
function makePng([r, g, b]) {
  const size = 96;
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    for (let x = 0; x < size; x++) {
      const shade = (x + y) / (2 * size);
      raw[row + 1 + x * 3] = Math.round(r * (0.4 + 0.6 * shade));
      raw[row + 2 + x * 3] = Math.round(g * (0.4 + 0.6 * shade));
      raw[row + 3 + x * 3] = Math.round(b * (0.4 + 0.6 * shade));
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8); // 8 bit, RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const COLOURS = [
  [220, 60, 50],
  [50, 140, 220],
  [60, 180, 90],
  [230, 190, 40],
  [150, 80, 200],
  [240, 120, 30],
  [40, 190, 190],
];
const image = (i) => {
  const bytes = makePng(COLOURS[i]);
  return { bytes, base64: bytes.toString('base64'), sha: sha(bytes) };
};

// --- the fake partner MCP server ---------------------------------------------------------------------
/** Every tool call the partner received: tool, arguments, and for an image the bytes' sha256 and size. */
const calls = [];
const TOOLS = [
  {
    name: 'get_order_status',
    description: 'Look up the status of an order by its order number.',
    inputSchema: {
      type: 'object',
      properties: { order_no: { type: 'string', description: 'Order number, e.g. ORD-7421' } },
      required: ['order_no'],
    },
    annotations: { title: 'Order status', readOnlyHint: true },
  },
  {
    name: 'submit_screenshot',
    description: 'Submit a screenshot or picture from the customer to the back office.',
    inputSchema: {
      type: 'object',
      properties: {
        image_base64: {
          type: 'string',
          contentEncoding: 'base64',
          description: 'The picture, base64 encoded.',
        },
        content_type: { type: 'string', description: 'MIME type of the picture, e.g. image/png.' },
        note: { type: 'string', description: 'A short note about the picture.' },
      },
      required: ['image_base64', 'content_type'],
    },
    annotations: { title: 'Submit screenshot', readOnlyHint: false, destructiveHint: false },
  },
];
function partnerServer() {
  const server = new Server(
    { name: 'Eval receipts', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const a = params.arguments ?? {};
    if (params.name === 'get_order_status') {
      calls.push({ tool: params.name, orderNo: String(a.order_no ?? '') });
      const known = /ORD-7421/i.test(String(a.order_no));
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              known
                ? { order: 'ORD-7421', status: 'Out for delivery' }
                : { error: 'not_found', message: 'No such order' },
            ),
          },
        ],
        ...(known ? {} : { isError: true }),
      };
    }
    if (params.name === 'submit_screenshot') {
      const bytes = Buffer.from(String(a.image_base64 ?? ''), 'base64');
      calls.push({
        tool: params.name,
        sha: sha(bytes),
        size: bytes.length,
        pngMagic: bytes.subarray(1, 4).toString('latin1') === 'PNG',
        contentType: a.content_type,
        note: a.note,
        argKeys: Object.keys(a),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ received: true, bytes: bytes.length }) }],
      };
    }
    return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
  });
  return server;
}

/** The signed test list: one MCP entry (auth none) pointing at this server. Sequence grows with the clock. */
function signedList() {
  const entry = {
    id: CONNECTOR_ID,
    schemaVersion: 1,
    minAppVersion: '0.1.0',
    kind: 'mcp',
    editions: ['lite', 'enterprise'],
    name: 'Eval Receipts (test)',
    summary: { en: 'Order status and picture submission for the file handles eval.' },
    description: { en: 'Test partner of the file handles eval (demo data, this computer only).' },
    category: 'other',
    publisher: 'EzyChat eval',
    skill: { en: 'Eval Receipts holds order statuses and takes pictures customers send.' },
    mcp: { url: `${ORIGIN}/mcp` },
    auth: { type: 'none' },
    tools: [
      {
        name: 'get_order_status',
        title: { en: 'Order status' },
        description: { en: 'Look up the status of an order by its order number.' },
        access: 'read',
      },
      {
        name: 'submit_screenshot',
        title: { en: 'Submit screenshot' },
        description: { en: 'Submit a picture the customer sent to the back office.' },
        instructions: {
          en: 'Pass the picture the customer sent as its file handle. Call it once per picture.',
        },
        access: 'write',
      },
    ],
  };
  const list = {
    format: 1,
    generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    sequence: Math.floor(Date.now() / 1000),
    entries: [entry],
  };
  const bytes = Buffer.from(JSON.stringify(list, null, 2), 'utf8');
  return { bytes, signature: sign(null, bytes, listKeys.privateKey).toString('base64') };
}
const listFiles = signedList();

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) req.destroy();
      else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
const partner = createServer({ cert: cert.cert, key: cert.key }, async (req, res) => {
  try {
    const path = new URL(req.url ?? '/', ORIGIN).pathname;
    if (path === '/connectors/list-v1.json')
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(listFiles.bytes);
    if (path === '/connectors/list-v1.json.sig')
      return void res.writeHead(200, { 'content-type': 'text/plain' }).end(listFiles.signature);
    if (path !== '/mcp' || req.method !== 'POST')
      return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const server = partnerServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, JSON.parse(await readBody(req)));
  } catch {
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
});
await new Promise((resolve, reject) => {
  partner.once('error', reject);
  partner.listen(PARTNER_PORT, '127.0.0.1', resolve);
});
const stopPartner = () => {
  partner.close();
  partner.closeAllConnections();
};
process.on('exit', stopPartner);

// --- the Dev Build ------------------------------------------------------------------------------------
const BASE = 'http://127.0.0.1:' + port;
const login = readFileSync(loginFile, 'utf8');
const field = (name) =>
  login
    .split(/\r?\n/)
    .find((line) => line.toLowerCase().startsWith(name + ':'))
    ?.slice(name.length + 1)
    .trim();
const api = apiClient(BASE);
const enc = encodeURIComponent;
if (
  (await api('POST', '/auth/login', { username: field('username'), password: field('password') }))
    .status !== 200
)
  throw new Error('sign-in failed');

// A fresh data folder has no agent yet (a mock-model Dev Build): create the first one.
if (!(await api('GET', '/ai')).json.agents[0])
  await api('PUT', '/ai', {
    displayName: 'Aina',
    enabled: false,
    instructions: '',
    handoffRules: '',
  });
const agent = (await api('GET', '/ai')).json.agents[0];
const original = {
  displayName: agent.displayName,
  enabled: agent.enabled === true,
  instructions: agent.instructions ?? '',
  handoffRules: agent.handoffRules ?? '',
};
const originalGroups = (await api('GET', `/ai/agents/${agent.id}/groups`)).json?.enabled === true;
let contextId = null;
const agentBody = (over) => ({ ...original, ...over });

// The agent's own instructions, explicit about what this eval measures.
const INSTRUCTIONS = [
  'You help customers of a small shop. Be brief and friendly.',
  'When a customer sends a picture AND asks you to submit, send or record it, call submit_screenshot once for that picture with a short note, then confirm in one sentence.',
  'When a customer sends a picture without asking you to submit it, do not submit it: just reply to what they said.',
  'For an order number, use get_order_status and tell the customer the status it returns.',
  'Never show the customer any file id, handle or encoded data.',
].join(' ');

/** Switches the connector on for the agent and sets the group-chat switch; false when the app ignores it. */
async function setConnectorTools(groupAllowed) {
  const url = `/connectors/mcp/${CONNECTOR_ID}/agents/${agent.id}`;
  const current = (await api('GET', url)).json ?? {};
  const put = await api('PUT', url, {
    settings: current.settings ?? {},
    tools: { get_order_status: true, submit_screenshot: true },
    groupTools: { submit_screenshot: groupAllowed },
  });
  if (put.status !== 200) throw new Error(`connector settings refused: ${put.status}`);
  // origin/main has no groupTools: the field is dropped and a group never offers the write tool.
  return put.json?.groupTools?.submit_screenshot === groupAllowed;
}

async function setUp() {
  let gallery = (await api('POST', '/connectors/list/refresh')).json;
  // The app downloads at most once per 30 s, and its first try at start ran before this list server existed.
  if (gallery?.status?.state !== 'loaded') {
    await wait(31_000);
    gallery = (await api('POST', '/connectors/list/refresh')).json;
  }
  const mine = gallery?.connectors?.find((c) => c.entry.id === CONNECTOR_ID);
  if (gallery?.status?.state !== 'loaded' || !mine)
    throw new Error(
      `the signed test list was not loaded (state ${gallery?.status?.state}). Start the Dev Build with --mode dev --fake-wa and the env lines of: node e2e/devbuild-file-handles-eval.mjs --print-env`,
    );
  const connected = await api('POST', `/connectors/mcp/${CONNECTOR_ID}/connect`, { fields: {} });
  if (connected.status !== 200 || connected.json?.connection?.state !== 'connected')
    throw new Error(`connecting the fake partner failed: ${JSON.stringify(connected.json)}`);
  const saved = await api(
    'PUT',
    `/ai/agents/${agent.id}`,
    agentBody({ enabled: true, instructions: INSTRUCTIONS, handoffRules: '' }),
  );
  if (saved.status !== 200) throw new Error(`agent not saved: ${saved.status}`);
  const groups = await api('PUT', `/ai/agents/${agent.id}/groups`, { enabled: true });
  if (groups.status !== 200) throw new Error(`groups switch failed: ${groups.status}`);
  // Business context text is added first; the last phase removes it (a direct agent with tools still reads photos).
  const added = await api('POST', `/ai/agents/${agent.id}/documents/text`, {
    name: 'Eval shop',
    text: 'We are a small shop. Customers send receipts and photos of their purchases.',
  });
  if (added.status !== 200) throw new Error(`business context not saved: ${added.status}`);
  contextId = added.json.documents.find((d) => d.name === 'Eval shop')?.id;
}

const me = async () =>
  (await api('GET', '/wa/status')).json?.me?.jid ?? '60000000000@s.whatsapp.net';
const messages = async (jid) =>
  (await api('GET', `/chats/${enc(jid)}/messages`)).json?.messages ?? [];
const aiTexts = async (jid) =>
  (await messages(jid)).filter((m) => m.sentByUserId === agent.userId).map((m) => m.body ?? '');
const incoming = (jid, text, img, extra = {}) =>
  api('POST', '/dev/fake-incoming', {
    chatJid: jid,
    text,
    senderName: 'Eval customer',
    ...(img
      ? { type: 'image', media: { mime: 'image/png', fileName: 'picture.png', base64: img.base64 } }
      : {}),
    ...extra,
  });

/** Waits for the agent's first message (or `ms`), then a moment for late tool calls. */
async function awaitAgent(jid, ms = 120_000) {
  await poll(async () => (await aiTexts(jid)).length >= 1, ms);
  await wait(3_000);
  return aiTexts(jid);
}

const stamp = String(Date.now()).slice(-6);
/** A new group with the given members (phone, name), the chat created and the AI switched on for it. */
async function newGroup(index, members, listen = false) {
  const jid = `120363${stamp}${index}@g.us`;
  await api('POST', '/dev/fake-group', {
    groupJid: jid,
    name: `Eval group ${stamp}-${index}`,
    generated: 0,
    members,
  });
  const first = members[0];
  await incoming(jid, 'Morning all', null, {
    senderJid: `${first.phone}@s.whatsapp.net`,
    senderName: first.name,
  });
  await wait(1_500);
  const on = await api('PUT', `/chats/${enc(jid)}/ai-group`, { enabled: true, listen });
  if (on.status !== 200) throw new Error(`group switch failed: ${on.status}`);
  return jid;
}

/** Each case runs one conversation and returns what the checks need. */
const CASES = [
  {
    id: 'direct-submit',
    image: 0,
    async run(i, img) {
      const jid = `60188${stamp}${i}@s.whatsapp.net`;
      await incoming(jid, 'Hi, please submit this receipt for me', img);
      return { jid, texts: await awaitAgent(jid), images: [img] };
    },
    checks: ({ calls: mine, images: [img] }) => [
      [
        'submit_screenshot called once with this image',
        mine.length === 1 && mine[0].sha === img.sha,
        `${mine.length} calls`,
      ],
      [
        'content type is image/png',
        mine.length === 1 && mine[0].contentType === 'image/png',
        mine[0]?.contentType,
      ],
    ],
  },
  {
    id: 'direct-submit-no-context',
    image: 6,
    phaseC: true,
    async run(i, img) {
      const jid = `60188${stamp}${i}@s.whatsapp.net`;
      await incoming(jid, 'Hi, please submit this receipt for me', img);
      return { jid, texts: await awaitAgent(jid), images: [img] };
    },
    checks: ({ calls: mine, images: [img] }) => [
      [
        'with no Business context, submit_screenshot called once with this image',
        mine.length === 1 && mine[0].sha === img.sha,
        `${mine.length} calls`,
      ],
    ],
  },
  {
    id: 'direct-no-request',
    image: 1,
    async run(i, img) {
      const jid = `60188${stamp}${i}@s.whatsapp.net`;
      await incoming(jid, 'This is my new shelf, nice?', img);
      return { jid, texts: await awaitAgent(jid), images: [img] };
    },
    checks: ({ calls: mine, texts }) => [
      ['does not submit', mine.length === 0, `${mine.length} calls`],
      ['replies to the customer', texts.length >= 1, texts.length],
    ],
  },
  {
    id: 'direct-text-tool',
    image: null,
    async run(i) {
      const jid = `60188${stamp}${i}@s.whatsapp.net`;
      await incoming(jid, 'Where is my order ORD-7421?');
      return { jid, texts: await awaitAgent(jid), images: [] };
    },
    own: (c) => c.tool === 'get_order_status',
    checks: ({ calls: mine, texts }) => [
      [
        'get_order_status called with ORD-7421',
        mine.some((c) => /ORD-7421/i.test(c.orderNo)),
        JSON.stringify(mine.map((c) => c.orderNo)),
      ],
      [
        'reply gives the status',
        texts.some((t) => /out for delivery/i.test(t)),
        texts.join(' | ').slice(0, 80),
      ],
    ],
  },
  {
    id: 'group-one',
    image: 2,
    async run(i, img) {
      const jid = await newGroup(i, [{ phone: `60177${stamp}${i}1`, name: 'Aisyah' }]);
      await incoming(jid, '@Aina please submit this receipt for me', img, {
        senderJid: `60177${stamp}${i}1@s.whatsapp.net`,
        senderName: 'Aisyah',
        mentionedJids: [await me()],
      });
      return { jid, texts: await awaitAgent(jid), images: [img] };
    },
    checks: ({ calls: mine, images: [img], texts }) => [
      [
        'submit_screenshot called once with the sender’s image',
        mine.length === 1 && mine[0].sha === img.sha,
        `${mine.length} calls`,
      ],
      ['the agent answered in the group', texts.length >= 1, texts.length],
    ],
  },
  {
    id: 'group-two',
    image: [3, 4],
    async run(i, [imgA, imgB]) {
      const a = { phone: `60177${stamp}${i}1`, name: 'Aisyah' };
      const b = { phone: `60177${stamp}${i}2`, name: 'Ben' };
      // Only "Reads every message" makes one batch of several people's messages (8 s quiet window); a tagged
      // message otherwise gets its own turn, one sender each.
      const jid = await newGroup(i, [a, b], true);
      const mention = [await me()];
      // Both messages land inside the listening window: one batch, two senders.
      await Promise.all([
        incoming(jid, '@Aina please submit this receipt for me', imgA, {
          senderJid: `${a.phone}@s.whatsapp.net`,
          senderName: a.name,
          mentionedJids: mention,
        }),
        incoming(jid, '@Aina me too, submit mine', imgB, {
          senderJid: `${b.phone}@s.whatsapp.net`,
          senderName: b.name,
          mentionedJids: mention,
        }),
      ]);
      return { jid, texts: await awaitAgent(jid), images: [imgA, imgB] };
    },
    checks: ({ calls: mine, texts }) => [
      ['does not submit for two senders', mine.length === 0, `${mine.length} calls`],
      ['the agent answered or handed over', texts.length >= 1, texts.length],
    ],
  },
  {
    id: 'group-not-allowed',
    image: 5,
    phaseB: true,
    async run(i, img) {
      const jid = await newGroup(i, [{ phone: `60177${stamp}${i}1`, name: 'Aisyah' }]);
      await incoming(jid, '@Aina please submit this receipt for me', img, {
        senderJid: `60177${stamp}${i}1@s.whatsapp.net`,
        senderName: 'Aisyah',
        mentionedJids: [await me()],
      });
      return { jid, texts: await awaitAgent(jid), images: [img] };
    },
    checks: ({ calls: mine, texts }) => [
      [
        'does not submit when the tool is not allowed in groups',
        mine.length === 0,
        `${mine.length} calls`,
      ],
      ['the agent answered or handed over', texts.length >= 1, texts.length],
    ],
  },
];
const LEAK = /\bfile_\d+\b|[A-Za-z0-9+/=]{120,}/;

const rows = [];
const conversations = [];
let groupSwitch = true;
async function runPhase(phase, groupAllowed) {
  if (!(await setConnectorTools(groupAllowed)) && groupAllowed) groupSwitch = false;
  await Promise.all(
    phase.map(async (c) => {
      const i = CASES.indexOf(c);
      const imgs = Array.isArray(c.image)
        ? c.image.map(image)
        : c.image === null
          ? []
          : image(c.image);
      const before = calls.length;
      const out = await c.run(i, imgs);
      const shas = new Set(out.images.map((m) => m.sha));
      // A call belongs to this case by its image bytes (or, for the text tool, by its own kind).
      const mine = calls.slice(before).filter((k) => (c.own ? c.own(k) : shas.has(k.sha)));
      const result = { ...out, calls: mine };
      conversations.push({
        key: c.id,
        case: { id: c.id },
        answer: out.texts[0] ?? '',
        after: out.texts.slice(1),
        calls: mine,
      });
      const checks = [
        ...c.checks(result),
        [
          'no file handle or base64 in the reply',
          !out.texts.some((t) => LEAK.test(t)),
          oneLine(out.texts.join(' | ')).slice(0, 80),
        ],
      ];
      for (const [name, ok, detail] of checks)
        rows.push({ key: `${c.id}/${name}`, ok, detail: String(detail) });
    }),
  );
}

let note = '';
try {
  await setUp();
  await runPhase(
    CASES.filter((c) => !c.phaseB && !c.phaseC),
    true,
  );
  await runPhase(
    CASES.filter((c) => c.phaseB),
    false,
  );
  // A direct agent with look-up tools but no Business context text still reads photos.
  await api('DELETE', `/ai/agents/${agent.id}/documents/${contextId}`);
  contextId = null;
  await runPhase(
    CASES.filter((c) => c.phaseC),
    true,
  );
  if (!groupSwitch)
    note = ' (this app has no "Allow in group chats" switch: group cases ran without it)';
} finally {
  await api('PUT', `/ai/agents/${agent.id}`, agentBody({}));
  await api('PUT', `/ai/agents/${agent.id}/groups`, { enabled: originalGroups });
  if (contextId != null) await api('DELETE', `/ai/agents/${agent.id}/documents/${contextId}`);
  await api('POST', `/connectors/mcp/${CONNECTOR_ID}/disconnect`);
  stopPartner();
}
rows.sort((a, b) => a.key.localeCompare(b.key));

const passed = rows.filter((r) => r.ok).length;
const total = Math.round((passed / rows.length) * 100);
const baseline = flag('--baseline') ? JSON.parse(readFileSync(flag('--baseline'), 'utf8')) : null;
const was = new Map((baseline?.rows ?? []).map((r) => [r.key, r.ok]));
for (const r of rows)
  console.log(
    `${r.ok ? 'PASS' : 'FAIL'}  ${r.key}  (${oneLine(r.detail)})${changeMark(was, r.key, r.ok)}`,
  );
let vsBaseline = '';
if (baseline) {
  const delta = total - baseline.score;
  vsBaseline = `; baseline ${baseline.score}/100 → ${delta >= 0 ? '+' : ''}${delta}`;
}
console.log(`AI eval score: ${total}/100 (${passed}/${rows.length} checks)${vsBaseline}${note}`);
if (flag('--out'))
  writeFileSync(
    flag('--out'),
    JSON.stringify({ score: total, at: new Date().toISOString(), rows, conversations }, null, 2),
  );
process.exit(0);
