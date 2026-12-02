import type { Logger } from 'pino';
import type { AppContext } from '../../context.js';
import {
  BOOK_APPOINTMENT,
  calendarAgentTools,
  calendarLookupsAvailable,
} from '../../connectors/google-calendar/tools.js';
import type { SheetRecordContext } from '../../connectors/google-sheets/record.js';
import { driveAgentTools, driveLookupsAvailable } from '../../connectors/google-drive/tools.js';
import { githubAgentTools, githubLookupsAvailable } from '../../connectors/github/tools.js';
import { sheetsAgentTools, sheetsLookupsAvailable } from '../../connectors/google-sheets/tools.js';
import { sqlAgentTools, sqlLookupsAvailable } from '../../connectors/sql-account/tools.js';
import {
  mcpConnectorAgentTools,
  mcpConnectorLookupsAvailable,
} from '../../connectors/mcp/tools.js';
import type { AiPromptImage } from '../provider-types.js';
import { agentTurnFiles, TurnFiles } from './turn-files.js';
import {
  extensionAgentTools,
  extensionLookupsAvailable,
  type AgentKind,
  type AgentToolsInput,
  type ExtensionToolsTurn,
} from './extension-tools.js';

/**
 * Every look-up source an agent may use besides its Business context: core connectors (Google
 * Calendar with Check free times on, Google Sheets with a tab on Read, Google Drive with picked files to
 * read, GitHub with a chosen repository) and extension look-ups (`hasAgentLookups`).
 */
export function agentLookupsAvailable(
  ctx: AppContext,
  agent: AgentKind,
  agentId?: number | null,
): boolean {
  return (
    calendarLookupsAvailable(ctx, agentId) ||
    sheetsLookupsAvailable(ctx, agentId) ||
    sqlLookupsAvailable(ctx, agentId) ||
    driveLookupsAvailable(ctx, agentId) ||
    githubLookupsAvailable(ctx, agentId) ||
    mcpConnectorLookupsAvailable(ctx, agentId) ||
    extensionLookupsAvailable(ctx, agent, agentId ?? undefined)
  );
}

/**
 * The tools of one AI agent turn besides the core read tools: core connector tools first, then
 * every extension's. Failures of either end the turn (the caller hands over with `lookup_failed`).
 * `lookupsOnly` (a WhatsApp group answer): no calendar booking and no connector write tool unless an
 * admin allowed that tool in group chats (`group: true`, per agent and tool); a sheet
 * row (`add_sheet_row`) and saving a member's file (`save_file_to_drive`) are the writes a group turn
 * keeps (both only for the batch's senders). A connector write tool in a group acts only for
 * the member the turn answers (`asker`: the batch's single sender, else no write tool is offered):
 * only their images, and the consent guards read only their messages. Extensions read `input.lookupsOnly`: it reaches them
 * as `false` only when the caller said `false`, the core turn is not `lookupsOnly` and there is a
 * chat (a live direct-chat reply); every other turn tells them `true` (fail closed). `record` says
 * whose values a sheet row may hold (none given: the direct chat's customer and its newest message,
 * no files).
 */
export async function agentTurnTools(
  ctx: AppContext,
  log: Logger,
  input: AgentToolsInput,
  options: {
    onFailure: () => void;
    onCall?: (name: string) => void;
    lookupsOnly?: boolean;
    /** A WhatsApp group answer in a chat (not Try it): admin-allowed write tools stay offered. */
    group?: boolean;
    /** The customer images shown to the model this turn: they become `file_1`, `file_2`, … (oldest first). */
    images?: readonly AiPromptImage[];
    /** In a group: who sent each image (resolved JID, same order as `images`). */
    imageSenders?: readonly (string | null)[];
    record?: SheetRecordContext;
  },
): Promise<ExtensionToolsTurn> {
  // One file store per turn and chat: handles never outlive the turn or reach another chat.
  const files = new TurnFiles(input.chatJid);
  // A group answer: an image belongs to the member who sent it ('?' = unknown, nobody's).
  (options.images ?? []).forEach((image, i) =>
    files.add(
      Buffer.from(image.base64, 'base64'),
      options.group ? (options.imageSenders?.[i] ?? '?') : undefined,
    ),
  );
  // A group write acts for the member being answered only: exactly one sender in the batch, else none.
  const senders = options.record?.personJids;
  const asker = options.group ? (senders?.length === 1 ? senders[0]! : null) : undefined;
  input = { ...input, files: agentTurnFiles(files, asker), group: !!options.group, asker };
  const calendar = calendarAgentTools(ctx, log, input, options);
  if (options.lookupsOnly) delete calendar.tools[BOOK_APPOINTMENT];
  const sheets = await sheetsAgentTools(ctx, log, input, options);
  const sql = await sqlAgentTools(ctx, log, input, options);
  const drive = driveAgentTools(ctx, log, input, options);
  // Look-ups only, so group turns keep them too.
  const github = githubAgentTools(ctx, log, input, options);
  const listed = await mcpConnectorAgentTools(ctx, log, input, { ...options, files, asker });
  const writesAllowed =
    input.lookupsOnly === false && !options.lookupsOnly && input.chatJid !== null;
  const extension = await extensionAgentTools(
    ctx,
    log,
    { ...input, lookupsOnly: !writesAllowed },
    options,
  );
  return {
    tools: {
      ...extension.tools,
      ...listed.tools,
      ...sql.tools,
      ...github.tools,
      ...drive.tools,
      ...sheets.tools,
      ...calendar.tools,
    },
    failed: () =>
      calendar.failed() ||
      sheets.failed() ||
      sql.failed() ||
      drive.failed() ||
      github.failed() ||
      listed.failed() ||
      extension.failed(),
    used: () => [
      ...calendar.used(),
      ...sheets.used(),
      ...sql.used(),
      ...drive.used(),
      ...github.used(),
      ...listed.used(),
      ...extension.used(),
    ],
    calls: () => [
      ...calendar.calls(),
      ...sheets.calls(),
      ...sql.calls(),
      ...drive.calls(),
      ...github.calls(),
      ...listed.calls(),
      ...extension.calls(),
    ],
    dispose: async () => {
      await calendar.dispose();
      await sheets.dispose();
      await sql.dispose();
      await drive.dispose();
      await github.dispose();
      await listed.dispose();
      await extension.dispose();
    },
  };
}
