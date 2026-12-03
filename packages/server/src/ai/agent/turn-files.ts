import { AI_MAX_IMAGE_BYTES, sniffImageMime } from '../images.js';

/** The largest image a handle may stand for, in or out (one constant for both directions). */
export const FILE_MAX_BYTES = AI_MAX_IMAGE_BYTES;

export interface FileInfo {
  /** Opaque, valid for this turn and chat only (`file_1`, `file_2`, …). */
  handle: string;
  mime: string;
  size: number;
}

export type Resolved =
  { ok: true; bytes: Buffer; mime: string; handle: string } | { ok: false; text: string };

const OTHER_MEMBER_TEXT =
  'Not done: that image was sent by another member of this group. A change you make here is only ' +
  "for the member you are answering: use only that member's images (see the list) or one a tool returned.";
const UNKNOWN_TEXT =
  'Not done: that file handle is not available in this chat. Use only a handle shown to you in ' +
  'this conversation (for example file_1) and call the tool again.';

/**
 * The images of ONE answer in ONE chat. Bytes stay here; the model sees only handles. Never shared
 * between turns or chats, never persisted, never fetched from a URL a tool returns.
 */
export class TurnFiles {
  private readonly files = new Map<string, { bytes: Buffer; mime: string; owner?: string }>();
  constructor(readonly chatJid: string | null) {}

  /**
   * Keeps a JPEG/PNG/WebP of at most FILE_MAX_BYTES (type read from the bytes), else null. `owner`
   * is the group member (resolved JID) who sent it; none = a tool's image, usable by anyone.
   */
  add(bytes: Buffer, owner?: string): FileInfo | null {
    if (bytes.length === 0 || bytes.length > FILE_MAX_BYTES) return null;
    const mime = sniffImageMime(bytes);
    if (!mime) return null;
    const handle = `file_${this.files.size + 1}`;
    this.files.set(handle, { bytes, mime, owner });
    return { handle, mime, size: bytes.length };
  }

  get size(): number {
    return this.files.size;
  }

  /** "file_1, file_2": the handles in the order the images were shown; with `asker`, only the ones that member may use. */
  list(asker?: string | null): string {
    return [...this.files]
      .filter(([, file]) => asker === undefined || !file.owner || file.owner === asker)
      .map(([handle]) => handle)
      .join(', ');
  }

  /**
   * "file_1 (image/jpeg, 84 KB), file_2 (…)": what the model may pass, with type and size; empty
   * when there is none. `asker` filters like `list`.
   */
  listing(asker?: string | null): string {
    return [...this.files]
      .filter(([, file]) => asker === undefined || !file.owner || file.owner === asker)
      .map(([handle, file]) => describeFile({ handle, mime: file.mime, size: file.bytes.length }))
      .join(', ');
  }

  /**
   * `chatJid` is the chat the caller acts in: a store of another chat resolves nothing. `asker`
   * (a group write: the member being answered, resolved JID; null = unknown) refuses an image
   * another member sent. Left out: no member rule (a direct chat, a look-up).
   */
  resolve(handle: unknown, chatJid: string | null = this.chatJid, asker?: string | null): Resolved {
    const key = typeof handle === 'string' ? handle.trim() : '';
    const file = this.files.get(key);
    if (!file || chatJid !== this.chatJid) return { ok: false, text: UNKNOWN_TEXT };
    if (asker !== undefined && file.owner && file.owner !== asker)
      return { ok: false, text: OTHER_MEMBER_TEXT };
    return { ok: true, bytes: file.bytes, mime: file.mime, handle: key };
  }
}

/** "file_1 (image/png, 12 KB)" for the model. */
export function describeFile(info: FileInfo): string {
  return `${info.handle} (${info.mime}, ${Math.max(1, Math.round(info.size / 1024))} KB)`;
}

/** What an extension gets for a turn (the same store, bound to this turn's chat). */
export interface AgentTurnFiles {
  /** Registers an image the extension received; null when it is not a JPEG/PNG/WebP ≤ 5 MB. */
  add(bytes: Buffer): FileInfo | null;
  /** The bytes behind a handle of this turn and chat. */
  resolve(handle: unknown): Resolved;
  /**
   * The handles this turn holds, "file_1 (image/jpeg, 84 KB), …" (a group turn: only the ones the
   * asker may use). The core adds it to the description of a tool whose input has a field that
   * starts with `FILE_HANDLE_FIELD_MARKER`.
   */
  listing(): string;
}

/** `asker` (a group turn): the member being answered; `resolve` then refuses other members' images. */
export function agentTurnFiles(files: TurnFiles, asker?: string | null): AgentTurnFiles {
  return {
    add: (bytes) => files.add(bytes),
    resolve: (handle) => files.resolve(handle, undefined, asker),
    listing: () => files.listing(asker),
  };
}

// ── file fields of a tool schema ───────────────────────────────────────────────────────────────

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => !!v && typeof v === 'object' && !Array.isArray(v);
/** A path into the arguments: a property name, or '[]' for every item of an array. */
type Path = string[];

export interface FileField {
  path: Path;
  /** The field's own `contentMediaType`, if any: the sniffed type must fit it. */
  mediaType: string | null;
}
export interface TypeField {
  /** Path of the object that holds both the type field and the file field. */
  parent: Path;
  prop: string;
}
export interface FilePlan {
  /** The schema the model sees (file fields are handle strings, type fields are gone). */
  schema: Node;
  fields: FileField[];
  typeFields: TypeField[];
}

/** A string schema marked base64 (also `["string","null"]`): a file field. */
const isFileNode = (node: Node) =>
  node.contentEncoding === 'base64' &&
  (node.type === 'string' ||
    (Array.isArray(node.type) &&
      node.type.includes('string') &&
      node.type.every((t) => t === 'string' || t === 'null')));

/** The only sibling names core fills (no guessing from other names such as `*_base64`). */
const TYPE_PROPS = ['content_type', 'mime_type'];
/** An extension's handle field description starts with this; the core then lists the turn's handles on the tool. */
export const FILE_HANDLE_FIELD_MARKER = 'File handle of an image';
const HANDLE_TEXT =
  FILE_HANDLE_FIELD_MARKER +
  ' (for example file_1): one shown to you in this conversation or returned by a tool. Never write the image itself.';

/**
 * Finds every string property marked `contentEncoding: "base64"` and rewrites the schema for the
 * model: a handle string instead, and the object's `content_type` / `mime_type` string property
 * hidden (core fills it, for each item of an array too).
 */
export function fileFieldPlan(schema: Node): FilePlan {
  const fields: FileField[] = [];
  const typeFields: TypeField[] = [];
  const walk = (node: Node, path: Path): Node => {
    if (isFileNode(node)) {
      const {
        contentEncoding: _encoding,
        contentMediaType,
        maxLength: _max,
        minLength: _min,
        pattern: _pattern,
        ...rest
      } = node;
      fields.push({
        path,
        mediaType: typeof contentMediaType === 'string' ? contentMediaType : null,
      });
      const own = typeof rest.description === 'string' ? `${rest.description} ` : '';
      return { ...rest, description: `${own}${HANDLE_TEXT}`.slice(0, 600) };
    }
    const out: Node = { ...node };
    if (isNode(node.properties)) {
      const props: Node = {};
      for (const [key, child] of Object.entries(node.properties))
        props[key] = isNode(child) ? walk(child, [...path, key]) : child;
      out.properties = props;
      const holdsFile = fields.some(
        (f) =>
          f.path.length === path.length + 1 && f.path.slice(0, -1).join('/') === path.join('/'),
      );
      const prop = TYPE_PROPS.find((p) => isNode(props[p]) && props[p].type === 'string');
      if (holdsFile && prop) {
        typeFields.push({ parent: path, prop });
        delete props[prop];
        if (Array.isArray(node.required)) out.required = node.required.filter((r) => r !== prop);
      }
    }
    if (isNode(node.items)) out.items = walk(node.items, [...path, '[]']);
    return out;
  };
  return { schema: walk(schema, []), fields, typeFields };
}

const mediaFits = (declared: string | null, mime: string) =>
  !declared ||
  declared === mime ||
  (declared.endsWith('/*') && mime.startsWith(declared.slice(0, -1)));

/**
 * Replaces each handle in the model's arguments with the file's base64 bytes and fills the hidden
 * type fields. `asker`: see `TurnFiles.resolve`. A handle that is unknown, of another chat or turn, or whose type does not fit the
 * field's `contentMediaType` returns a plain message for the model instead.
 */
export function swapFileHandles(
  plan: FilePlan,
  args: Record<string, unknown>,
  files: TurnFiles,
  chatJid: string | null,
  asker?: string | null,
): { ok: true; args: Record<string, unknown> } | { ok: false; text: string } {
  const root = structuredClone(args);
  // The type of each file's own object, keyed by that object's concrete path (array index included).
  const mimes = new Map<string, string>();
  let problem: string | null = null;
  const visit = (value: unknown, path: Path, field: FileField, at: Path): unknown => {
    if (problem) return value;
    if (path.length === 0) {
      // null: the optional field was not given.
      if (value === null) return value;
      const got = files.resolve(value, chatJid, asker);
      if (!got.ok) {
        problem = got.text;
        return value;
      }
      if (!mediaFits(field.mediaType, got.mime)) {
        problem = `Not done: this field takes ${field.mediaType}, but ${got.handle} is ${got.mime}. Use a file of the right type.`;
        return value;
      }
      const parent = JSON.stringify(at.slice(0, -1));
      if (!mimes.has(parent)) mimes.set(parent, got.mime);
      return got.bytes.toString('base64');
    }
    const [head, ...rest] = path as [string, ...string[]];
    if (head === '[]')
      return Array.isArray(value)
        ? value.map((item, i) => visit(item, rest, field, [...at, String(i)]))
        : value;
    if (!isNode(value) || value[head] === undefined) return value;
    value[head] = visit(value[head], rest, field, [...at, head]);
    return value;
  };
  for (const field of plan.fields) visit(root, field.path, field, []);
  if (problem) return { ok: false, text: problem };
  const fill = (node: unknown, path: Path, at: Path, prop: string): void => {
    if (path.length === 0) {
      const mime = mimes.get(JSON.stringify(at));
      if (mime && isNode(node)) node[prop] = mime;
      return;
    }
    const [head, ...rest] = path as [string, ...string[]];
    if (head === '[]') {
      if (Array.isArray(node))
        node.forEach((item, i) => fill(item, rest, [...at, String(i)], prop));
    } else if (isNode(node)) fill(node[head], rest, [...at, head], prop);
  };
  for (const type of plan.typeFields) fill(root, type.parent, [], type.prop);
  return { ok: true, args: root };
}

/** Files of an MCP tool result: `image` content and an embedded `resource` blob (null = too large). Links are never fetched. */
export function imagesOfResult(content: unknown): Array<Buffer | null> {
  const out: Array<Buffer | null> = [];
  for (const item of Array.isArray(content) ? content : []) {
    const part = item as { type?: unknown; data?: unknown; resource?: { blob?: unknown } };
    const raw =
      part?.type === 'image'
        ? part.data
        : part?.type === 'resource'
          ? part.resource?.blob
          : undefined;
    // 1.4: base64 is 4/3 of the bytes, so a longer string is over the limit before decoding.
    if (typeof raw === 'string' && raw.length > 0)
      out.push(raw.length <= FILE_MAX_BYTES * 1.4 ? Buffer.from(raw, 'base64') : null);
  }
  return out;
}
