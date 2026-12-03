// Per-turn file handles: the store, the file fields of a tool schema and the swap on call.
import { describe, expect, it } from 'vitest';
import { boundedInputSchema, interpretResult } from '../src/connectors/mcp/mcp.js';
import {
  FILE_MAX_BYTES,
  TurnFiles,
  fileFieldPlan,
  imagesOfResult,
  swapFileHandles,
} from '../src/ai/agent/turn-files.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(20),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);

describe('TurnFiles', () => {
  it('hands out opaque handles for images and resolves them in the same chat', () => {
    const files = new TurnFiles('a@s.whatsapp.net');
    const one = files.add(PNG);
    const two = files.add(JPEG);
    expect(one).toMatchObject({ handle: 'file_1', mime: 'image/png', size: PNG.length });
    expect(two?.handle).toBe('file_2');
    const got = files.resolve('file_2');
    expect(got.ok && got.mime).toBe('image/jpeg');
    expect(got.ok && got.bytes.equals(JPEG)).toBe(true);
  });

  it('refuses a non-image, an empty file and one over 5 MB', () => {
    const files = new TurnFiles('a@s.whatsapp.net');
    expect(files.add(Buffer.from('%PDF-1.4 hello'))).toBeNull();
    expect(files.add(Buffer.alloc(0))).toBeNull();
    expect(files.add(Buffer.concat([PNG, Buffer.alloc(FILE_MAX_BYTES)]))).toBeNull();
  });

  it('lists handles in order with type and size, and filters by asker', () => {
    const files = new TurnFiles('g@g.us');
    expect(files.listing()).toBe('');
    files.add(PNG, 'a@s.whatsapp.net');
    files.add(JPEG, 'b@s.whatsapp.net');
    files.add(PNG); // a tool's image: the next number, usable by anyone
    expect(files.listing()).toBe(
      'file_1 (image/png, 1 KB), file_2 (image/jpeg, 1 KB), file_3 (image/png, 1 KB)',
    );
    expect(files.listing('a@s.whatsapp.net')).toBe(
      'file_1 (image/png, 1 KB), file_3 (image/png, 1 KB)',
    );
    expect(files.listing(null)).toBe('file_3 (image/png, 1 KB)');
  });

  it('answers an unknown handle with a plain message', () => {
    const files = new TurnFiles('a@s.whatsapp.net');
    const got = files.resolve('file_9');
    expect(got.ok).toBe(false);
    expect(!got.ok && got.text).toMatch(/not a file of this chat|not available/i);
  });

  it('never resolves a handle of another turn or chat', () => {
    const mine = new TurnFiles('a@s.whatsapp.net');
    const other = new TurnFiles('b@s.whatsapp.net');
    other.add(PNG);
    expect(mine.resolve('file_1').ok).toBe(false);
    // a handle forged for another chat's store is refused by the chat check too
    expect(other.resolve('file_1', 'a@s.whatsapp.net').ok).toBe(false);
    expect(other.resolve('file_1', 'b@s.whatsapp.net').ok).toBe(true);
  });
});

describe('fileFieldPlan and swapFileHandles', () => {
  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      shot: { type: 'string', contentEncoding: 'base64', description: 'The screenshot' },
      content_type: { type: 'string' },
      extra: { type: 'string', contentEncoding: 'base64', contentMediaType: 'image/*' },
    },
    required: ['title', 'shot', 'content_type'],
  };

  it('shows the model a handle field and hides the type fields', () => {
    const plan = fileFieldPlan(schema);
    expect(plan.fields.map((f) => f.path)).toEqual([['shot'], ['extra']]);
    const model = plan.schema.properties as Record<string, { description?: string }>;
    expect(model.content_type).toBeUndefined();
    expect(model.shot!.description).toMatch(/file handle/i);
    expect(model.shot).not.toHaveProperty('contentEncoding');
    expect(plan.schema.required).toEqual(['title', 'shot']);
  });

  it('swaps in base64 bytes and fills the sibling content_type', () => {
    const plan = fileFieldPlan(schema);
    const files = new TurnFiles('c');
    files.add(PNG);
    files.add(JPEG);
    const out = swapFileHandles(plan, { title: 't', shot: 'file_1', extra: 'file_2' }, files, 'c');
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.args).toEqual({
      title: 't',
      shot: PNG.toString('base64'),
      content_type: 'image/png',
      extra: JPEG.toString('base64'),
    });
  });

  it('fills a content_type sibling and ignores a property-name look-alike', () => {
    const plan = fileFieldPlan({
      type: 'object',
      properties: {
        image_base64: { type: 'string' },
        image: { type: 'string', contentEncoding: 'base64' },
        content_type: { type: 'string' },
      },
    });
    expect(plan.fields.map((f) => f.path)).toEqual([['image']]);
    expect(Object.keys(plan.schema.properties as object)).toEqual(['image_base64', 'image']);
    const files = new TurnFiles('c');
    files.add(JPEG);
    const out = swapFileHandles(plan, { image: 'file_1' }, files, 'c');
    expect(out.ok && out.args).toEqual({
      image: JPEG.toString('base64'),
      content_type: 'image/jpeg',
    });
  });

  it('refuses a handle whose type does not fit the field contentMediaType', () => {
    const plan = fileFieldPlan({
      type: 'object',
      properties: {
        pic: { type: 'string', contentEncoding: 'base64', contentMediaType: 'image/png' },
      },
    });
    const files = new TurnFiles('c');
    files.add(JPEG);
    const out = swapFileHandles(plan, { pic: 'file_1' }, files, 'c');
    expect(!out.ok && out.text).toMatch(/image\/png/);
  });

  it('returns a message for an unknown handle and leaves schemas without file fields alone', () => {
    const plan = fileFieldPlan(schema);
    const out = swapFileHandles(plan, { title: 't', shot: 'file_7' }, new TurnFiles('c'), 'c');
    expect(out.ok).toBe(false);
    expect(fileFieldPlan({ type: 'object', properties: { a: { type: 'string' } } }).fields).toEqual(
      [],
    );
  });

  it('finds a file field inside a nested object and an array', () => {
    const plan = fileFieldPlan({
      type: 'object',
      properties: {
        post: {
          type: 'object',
          properties: {
            pics: { type: 'array', items: { type: 'string', contentEncoding: 'base64' } },
          },
        },
      },
    });
    expect(plan.fields).toHaveLength(1);
    const files = new TurnFiles('c');
    files.add(PNG);
    files.add(JPEG);
    const out = swapFileHandles(plan, { post: { pics: ['file_1', 'file_2'] } }, files, 'c');
    expect(out.ok && out.args).toEqual({
      post: { pics: [PNG.toString('base64'), JPEG.toString('base64')] },
    });
  });
});

describe('file fields in arrays, nullable fields and owners', () => {
  const attachments = {
    type: 'object',
    properties: {
      attachments: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            data: { type: 'string', contentEncoding: 'base64' },
            mime_type: { type: 'string' },
          },
          required: ['data', 'mime_type'],
        },
      },
    },
  };

  it('fills the type field of each array item from its own file', () => {
    const plan = fileFieldPlan(attachments);
    const items = (plan.schema.properties as Record<string, { items: { required: string[] } }>)
      .attachments!.items;
    expect(items.required).toEqual(['data']);
    const files = new TurnFiles('c');
    files.add(PNG);
    files.add(JPEG);
    const out = swapFileHandles(
      plan,
      { attachments: [{ data: 'file_1' }, { data: 'file_2' }] },
      files,
      'c',
    );
    expect(out.ok && out.args).toEqual({
      attachments: [
        { data: PNG.toString('base64'), mime_type: 'image/png' },
        { data: JPEG.toString('base64'), mime_type: 'image/jpeg' },
      ],
    });
  });

  it('counts a nullable base64 string as a file field and keeps null allowed', () => {
    const plan = fileFieldPlan({
      type: 'object',
      properties: {
        shot: { type: ['string', 'null'], contentEncoding: 'base64' },
        content_type: { type: 'string' },
      },
    });
    expect(plan.fields.map((f) => f.path)).toEqual([['shot']]);
    const shot = (plan.schema.properties as Record<string, { type: unknown }>).shot!;
    expect(shot.type).toEqual(['string', 'null']);
    const files = new TurnFiles('c');
    files.add(PNG);
    const given = swapFileHandles(plan, { shot: 'file_1' }, files, 'c');
    expect(given.ok && given.args).toEqual({
      shot: PNG.toString('base64'),
      content_type: 'image/png',
    });
  });

  it('treats null as "not given", not as an unknown handle', () => {
    const plan = fileFieldPlan({
      type: 'object',
      properties: { shot: { type: ['string', 'null'], contentEncoding: 'base64' } },
    });
    const out = swapFileHandles(plan, { shot: null }, new TurnFiles('c'), 'c');
    expect(out.ok && out.args).toEqual({ shot: null });
  });

  it('drops the length and pattern limits of the original base64 field', () => {
    const plan = fileFieldPlan({
      type: 'object',
      properties: {
        shot: {
          type: 'string',
          contentEncoding: 'base64',
          maxLength: 99,
          minLength: 4,
          pattern: '^[A-Za-z0-9+/=]+$',
        },
      },
    });
    const shot = (plan.schema.properties as Record<string, object>).shot!;
    expect(shot).not.toHaveProperty('maxLength');
    expect(shot).not.toHaveProperty('minLength');
    expect(shot).not.toHaveProperty('pattern');
  });

  it('lets the asking member use only their own images and tool results', () => {
    const files = new TurnFiles('g');
    files.add(PNG, 'a'); // file_1: A's
    files.add(JPEG, 'b'); // file_2: B's
    files.add(PNG); // file_3: a tool result, nobody's
    expect(files.resolve('file_1', 'g', 'a').ok).toBe(true);
    const other = files.resolve('file_2', 'g', 'a');
    expect(!other.ok && other.text).toMatch(/another member/i);
    expect(files.resolve('file_3', 'g', 'a').ok).toBe(true);
    expect(files.resolve('file_2', 'g').ok).toBe(true); // no asker rule: a read or a direct chat
    expect(files.list('a')).toBe('file_1, file_3');
    expect(files.list()).toBe('file_1, file_2, file_3');
  });
});

describe('imagesOfResult', () => {
  it('reads image content and an embedded image blob, ignores links and other blobs', () => {
    const found = imagesOfResult([
      { type: 'text', text: 'hi' },
      { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' },
      {
        type: 'resource',
        resource: { uri: 'x://a', blob: JPEG.toString('base64'), mimeType: 'image/jpeg' },
      },
      { type: 'resource', resource: { uri: 'x://b', blob: Buffer.from('zip').toString('base64') } },
      { type: 'resource_link', uri: 'https://example.com/a.png' },
    ]);
    expect(found.map((b) => b?.length)).toEqual([PNG.length, JPEG.length, 3]);
    expect(new TurnFiles('c').add(found[2]!)).toBeNull();
  });
});

describe('partner schema and result', () => {
  it('keeps the base64 marker and media type of a file field in the bounded schema', () => {
    const bounded = boundedInputSchema({
      type: 'object',
      properties: {
        shot: { type: 'string', contentEncoding: 'base64', contentMediaType: 'image/png' },
        name: { type: 'string', contentEncoding: '7bit' },
      },
    });
    expect(bounded!.properties).toEqual({
      shot: { type: 'string', contentEncoding: 'base64', contentMediaType: 'image/png' },
      name: { type: 'string' },
    });
  });

  it('keeps the images of a result, and an image-only result is not "nothing found"', () => {
    const only = interpretResult({
      content: [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }],
    });
    expect(only.kind).toBe('ok');
    expect(only.kind === 'ok' && only.images?.[0]?.equals(PNG)).toBe(true);
    const link = interpretResult({
      content: [{ type: 'resource_link', uri: 'https://example.com/a.png' }],
    });
    expect(link.kind).toBe('nothing_found');
  });
});

describe('group rules', () => {
  it('let the model use a change tool an admin allowed in groups, and still refuse everything else', async () => {
    const { GROUP_RULES } = await import('../src/ai/prompt.js');
    expect(GROUP_RULES).toMatch(/tool that makes a change/i);
    expect(GROUP_RULES).toMatch(/only when such a tool is offered/i);
  });
});
