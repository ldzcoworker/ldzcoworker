// =============================================================================
// Built-in Tools — Safe Core Toolset
// =============================================================================
// These validate the whole pipeline (registry → permission → approval →
// receipt → sandbox → result). None of them can touch the OS directly except
// through the root-confined WorkspaceFilesystem.

import { z } from 'zod';
import type { IToolDefinition } from './types.js';
import type { IFileSystemSandbox } from './sandbox.js';

const TEXT_LIMIT = 50_000;
const JSON_LIMIT = 100_000;
const CSV_LIMIT = 200_000;

// -----------------------------------------------------------------------------
// datetime.now
// -----------------------------------------------------------------------------

const datetimeNow: IToolDefinition = {
  name: 'datetime.now',
  version: '1.0.0',
  description: 'Return the current date and time in ISO-8601 format, optionally in a given IANA timezone.',
  category: 'utility',
  parameters: {
    type: 'object',
    properties: {
      timezone: { type: 'string', description: 'IANA timezone, e.g. "Asia/Bangkok"' },
    },
    additionalProperties: false,
  },
  inputSchema: z.object({ timezone: z.string().max(64).optional() }).strict(),
  permissions: {
    actions: ['read'],
    riskLevel: 'read',
    requiresApproval: false,
    idempotent: true,
    maxDurationMs: 1_000,
    maxOutputBytes: 2_048,
  },
  enabledByDefault: true,
  async handler(args) {
    const { timezone } = args as { timezone?: string };
    const now = new Date();
    let formatted = now.toISOString();
    if (timezone) {
      try {
        formatted = new Intl.DateTimeFormat('en-US', {
          timeZone: timezone,
          dateStyle: 'full',
          timeStyle: 'long',
        }).format(now);
      } catch {
        return { content: `Invalid timezone '${timezone}'. Expected an IANA name like "UTC".`, isError: true };
      }
    }
    return {
      content: JSON.stringify({ iso: now.toISOString(), formatted, timezone: timezone ?? 'UTC' }),
    };
  },
};

// -----------------------------------------------------------------------------
// text.transform
// -----------------------------------------------------------------------------

const textOps = ['uppercase', 'lowercase', 'trim', 'slugify', 'reverse'] as const;

const textTransform: IToolDefinition = {
  name: 'text.transform',
  version: '1.0.0',
  description: 'Apply a deterministic string transformation.',
  category: 'utility',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Input text (max 50k chars)' },
      op: { type: 'string', enum: [...textOps], description: 'Transformation to apply' },
    },
    required: ['text', 'op'],
    additionalProperties: false,
  },
  inputSchema: z
    .object({ text: z.string().max(TEXT_LIMIT), op: z.enum(textOps) })
    .strict(),
  permissions: {
    actions: ['read'],
    riskLevel: 'read',
    requiresApproval: false,
    idempotent: true,
    maxDurationMs: 1_000,
    maxOutputBytes: 128 * 1024,
  },
  enabledByDefault: true,
  async handler(args) {
    const { text, op } = args as { text: string; op: (typeof textOps)[number] };
    switch (op) {
      case 'uppercase':
        return { content: text.toUpperCase() };
      case 'lowercase':
        return { content: text.toLowerCase() };
      case 'trim':
        return { content: text.trim() };
      case 'slugify':
        return {
          content: text
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, ''),
        };
      case 'reverse':
        return { content: [...text].reverse().join('') };
      default:
        return { content: `Unsupported operation '${op}'`, isError: true };
    }
  },
};

// -----------------------------------------------------------------------------
// json.parse
// -----------------------------------------------------------------------------

const jsonParse: IToolDefinition = {
  name: 'json.parse',
  version: '1.0.0',
  description: 'Parse a JSON string and return a structural summary (type, keys, size).',
  category: 'data',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string', description: 'JSON string (max 100k chars)' } },
    required: ['text'],
    additionalProperties: false,
  },
  inputSchema: z.object({ text: z.string().max(JSON_LIMIT) }).strict(),
  permissions: {
    actions: ['read'],
    riskLevel: 'read',
    requiresApproval: false,
    idempotent: true,
    maxDurationMs: 1_000,
    maxOutputBytes: 16 * 1024,
  },
  enabledByDefault: true,
  async handler(args) {
    const { text } = args as { text: string };
    try {
      const parsed = JSON.parse(text);
      const summary = {
        type: Array.isArray(parsed) ? 'array' : typeof parsed,
        length: Array.isArray(parsed) ? parsed.length : undefined,
        keys:
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? Object.keys(parsed).slice(0, 100)
            : undefined,
        preview: JSON.stringify(parsed).slice(0, 2_000),
      };
      return { content: JSON.stringify(summary) };
    } catch (error) {
      return {
        content: `Invalid JSON: ${error instanceof Error ? error.message : 'parse error'}`,
        isError: true,
      };
    }
  },
};

// -----------------------------------------------------------------------------
// csv.parse
// -----------------------------------------------------------------------------

const csvParse: IToolDefinition = {
  name: 'csv.parse',
  version: '1.0.0',
  description: 'Parse CSV text into rows. Returns the header and up to 500 rows.',
  category: 'data',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'CSV content (max 200k chars)' },
      delimiter: { type: 'string', description: 'Field delimiter, default ","' },
      maxRows: { type: 'number', description: 'Maximum rows to return (1-500)' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  inputSchema: z
    .object({
      text: z.string().max(CSV_LIMIT),
      delimiter: z.string().min(1).max(4).optional(),
      maxRows: z.number().int().min(1).max(500).optional(),
    })
    .strict(),
  permissions: {
    actions: ['read'],
    riskLevel: 'read',
    requiresApproval: false,
    idempotent: true,
    maxDurationMs: 2_000,
    maxOutputBytes: 128 * 1024,
  },
  enabledByDefault: true,
  async handler(args) {
    const { text, delimiter = ',', maxRows = 100 } = args as {
      text: string;
      delimiter?: string;
      maxRows?: number;
    };

    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return { content: JSON.stringify({ header: [], rows: [], total: 0 }) };

    const split = (line: string) => line.split(delimiter).map((c) => c.trim());
    const header = split(lines[0]!);
    const rows = lines.slice(1, maxRows + 1).map(split);

    return {
      content: JSON.stringify({
        header,
        rows,
        total: lines.length - 1,
        truncated: lines.length - 1 > rows.length,
      }),
    };
  },
};

// -----------------------------------------------------------------------------
// filesystem tools
// -----------------------------------------------------------------------------

function sandboxFor(env: { filesystem?: IFileSystemSandbox }): IFileSystemSandbox | null {
  return env.filesystem ?? null;
}

const filesystemList: IToolDefinition = {
  name: 'filesystem.list',
  version: '1.0.0',
  description: 'List entries in a directory inside the workspace.',
  category: 'filesystem',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Relative directory path, default "."' } },
    additionalProperties: false,
  },
  inputSchema: z.object({ path: z.string().max(512).optional() }).strict(),
  permissions: {
    actions: ['read'],
    riskLevel: 'read',
    requiresApproval: false,
    idempotent: true,
    filesystem: true,
    maxDurationMs: 5_000,
    maxOutputBytes: 64 * 1024,
  },
  enabledByDefault: true,
  async handler(args, ctx) {
    const sandbox = sandboxFor(ctx.environment);
    if (!sandbox) return { content: 'Filesystem sandbox is not configured for this organization.', isError: true };

    const { path } = args as { path?: string };
    try {
      const result = await sandbox.list(path ?? '.');
      return { content: JSON.stringify(result) };
    } catch (error) {
      return { content: `filesystem.list failed: ${(error as Error).message}`, isError: true };
    }
  },
};

const filesystemRead: IToolDefinition = {
  name: 'filesystem.read',
  version: '1.0.0',
  description: 'Read a UTF-8 text file inside the workspace (bounded size).',
  category: 'filesystem',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path' },
      maxBytes: { type: 'number', description: 'Maximum bytes to read (<=262144)' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  inputSchema: z
    .object({ path: z.string().min(1).max(512), maxBytes: z.number().int().min(1).max(262_144).optional() })
    .strict(),
  permissions: {
    actions: ['read'],
    riskLevel: 'read',
    requiresApproval: false,
    idempotent: true,
    filesystem: true,
    maxDurationMs: 5_000,
    maxOutputBytes: 256 * 1024,
  },
  enabledByDefault: true,
  async handler(args, ctx) {
    const sandbox = sandboxFor(ctx.environment);
    if (!sandbox) return { content: 'Filesystem sandbox is not configured for this organization.', isError: true };

    const { path, maxBytes } = args as { path: string; maxBytes?: number };
    try {
      const result = await sandbox.read(path, maxBytes !== undefined ? { maxBytes } : {});
      return { content: JSON.stringify(result) };
    } catch (error) {
      return { content: `filesystem.read failed: ${(error as Error).message}`, isError: true };
    }
  },
};

const filesystemWrite: IToolDefinition = {
  name: 'filesystem.write',
  version: '1.0.0',
  description: 'Write a UTF-8 text file inside the workspace. Requires human approval.',
  category: 'filesystem',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path' },
      content: { type: 'string', description: 'File content (max 100k chars)' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  inputSchema: z
    .object({ path: z.string().min(1).max(512), content: z.string().max(100_000) })
    .strict(),
  permissions: {
    actions: ['write'],
    riskLevel: 'write_reversible',
    requiresApproval: true,
    idempotent: false,
    filesystem: true,
    maxDurationMs: 5_000,
    maxOutputBytes: 2_048,
  },
  enabledByDefault: true,
  async handler(args, ctx) {
    const sandbox = sandboxFor(ctx.environment);
    if (!sandbox) return { content: 'Filesystem sandbox is not configured for this organization.', isError: true };

    const { path, content } = args as { path: string; content: string };
    try {
      const result = await sandbox.write(path, content);
      return { content: JSON.stringify({ written: path, bytes: result.bytes }) };
    } catch (error) {
      return { content: `filesystem.write failed: ${(error as Error).message}`, isError: true };
    }
  },
};

/** All built-in tools, in registration order. */
export const BUILTIN_TOOLS: IToolDefinition[] = [
  datetimeNow,
  textTransform,
  jsonParse,
  csvParse,
  filesystemList,
  filesystemRead,
  filesystemWrite,
];
