import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';

export interface ToolResult { text: string; isError?: boolean }
export type Access = 'read' | 'write';

const project = z.string().max(200).optional()
  .describe('Project name from project_info. Only needed when more than one project is shared.');
const path = z.string().min(1).max(1000).describe('File path relative to the project folder, with forward slashes.');
const memoryId = z.string().regex(/^m[0-9a-f]{6}$/);
const memoryText = z.string().min(1).max(500);
const version = z.string().max(64).describe('The version that read_file returned. Rejected if the file has changed since.');

/** One definition list for the relay, the IDE server and the agent's own argument validation. */
export const TOOLS = {
  project_info: {
    title: 'Project overview', access: 'read',
    description: 'Shows the shared projects, or for one project its git branch, available checks, project memory and handoff notes left by earlier AI sessions. Call this first in every new chat.',
    schema: z.object({ project }),
  },
  list_files: {
    title: 'List files', access: 'read',
    description: 'Lists project files, leaving out git-ignored and secret files.',
    schema: z.object({
      project,
      path: z.string().max(1000).default('.').describe('Folder to list.'),
      glob: z.string().max(200).optional().describe('Filter such as "src/**/*.ts", relative to the project folder.'),
    }),
  },
  read_file: {
    title: 'Read file', access: 'read',
    description: 'Reads a text file with line numbers and returns the version needed to change it. Long files are returned in parts. For more than one file use read_files.',
    schema: z.object({
      project, path,
      start_line: z.number().int().min(1).default(1),
      max_lines: z.number().int().min(1).max(2000).default(600),
    }),
  },
  read_files: {
    title: 'Read several files', access: 'read',
    description: 'Reads up to 20 text files in one request, each with line numbers and the version needed to change it. Prefer this to repeated read_file calls, because the user may have to approve every call. Very long files are cut; continue those with read_file.',
    schema: z.object({ project, paths: z.array(path).min(1).max(20).describe('File paths relative to the project folder, with forward slashes.') }),
  },
  search_files: {
    title: 'Search files', access: 'read',
    description: 'Searches file contents and returns matching lines with their file and line number.',
    schema: z.object({
      project,
      query: z.string().min(1).max(500),
      regex: z.boolean().default(false).describe('Treat query as a JavaScript regular expression.'),
      case_sensitive: z.boolean().default(false),
      glob: z.string().max(200).optional().describe('Only search files matching this, such as "**/*.py".'),
    }),
  },
  edit_file: {
    title: 'Edit file', access: 'write', destructive: true,
    description: 'Replaces line ranges in an existing file. All line numbers refer to the file as read, before any of these edits. Can be undone with undo_change.',
    schema: z.object({
      project, path, version,
      edits: z.array(z.object({
        start_line: z.number().int().min(1),
        end_line: z.number().int().min(0).describe('Last line replaced. Use start_line - 1 to insert before start_line without replacing anything.'),
        new_text: z.string().max(500_000).describe('Replacement text without line numbers. Empty deletes the lines.'),
      })).min(1).max(100),
    }),
  },
  write_file: {
    title: 'Create or replace file', access: 'write', destructive: true,
    description: 'Creates a file, or replaces all of an existing one when its version is given. Can be undone with undo_change.',
    schema: z.object({ project, path, content: z.string().max(1_000_000), version: version.optional() }),
  },
  delete_file: {
    title: 'Delete file', access: 'write', destructive: true,
    description: 'Deletes one file after saving a copy. Can be undone with undo_change.',
    schema: z.object({ project, path, version }),
  },
  view_git: {
    title: 'View git state', access: 'read',
    description: 'Shows git status, unstaged diff, staged diff or recent commits. Does not change the repository.',
    schema: z.object({ project, view: z.enum(['status', 'diff', 'staged', 'log']), path: path.optional() }),
  },
  run_check: {
    title: 'Run a check', access: 'write', destructive: false,
    description: 'Runs one of the checks the user set up, such as tests or a build, in a sandbox without internet access. project_info lists the names.',
    schema: z.object({ project, name: z.string().min(1).max(60) }),
  },
  list_changes: {
    title: 'List changes', access: 'read',
    description: 'Lists recent file changes made through CodeBridge, newest first, with the IDs used by undo_change.',
    schema: z.object({ project, limit: z.number().int().min(1).max(100).default(20) }),
  },
  undo_change: {
    title: 'Undo a change', access: 'write', destructive: true,
    description: 'Restores a file to how it was before one change. Refused if the file has been changed again since.',
    schema: z.object({ project, change_id: z.string().regex(/^[a-z0-9-]{1,60}$/) }),
  },
  update_memory: {
    title: 'Update project memory', access: 'write', destructive: true,
    description: 'Saves lasting knowledge about the project that every AI app will see: decisions with their reason (such as "Use MongoDB, because the owner prefers Atlas") and facts that are hard to find in the code (such as "Staging resets every night"). Send all changes in one call, at most 10. Do not save progress (use save_handoff), secrets, or anything the code already shows.',
    schema: z.object({
      project,
      add: z.array(z.object({ kind: z.enum(['decision', 'fact']), text: memoryText })).max(10).default([]),
      replace: z.array(z.object({ id: memoryId, text: memoryText })).max(10).default([]).describe('Corrects items, using the IDs that project_info shows.'),
      remove: z.array(memoryId).max(10).default([]).describe('IDs of items that are no longer true.'),
    }),
  },
  save_handoff: {
    title: 'Save handoff note', access: 'write', destructive: false,
    description: 'Saves a note on the user\'s computer so another AI chat or IDE can continue the work. project_info shows it.',
    schema: z.object({
      project,
      summary: z.string().min(1).max(3000).describe('What was done and the current state.'),
      decisions: z.string().max(2000).optional(),
      next_steps: z.string().max(2000).optional(),
    }),
  },
} as const satisfies Record<string, {
  title: string; access: Access; destructive?: boolean; description: string; schema: z.ZodObject;
}>;

export type ToolName = keyof typeof TOOLS;
export const isToolName = (n: string): n is ToolName => Object.hasOwn(TOOLS, n);

export function buildMcpServer(
  access: Access,
  call: (tool: ToolName, args: Record<string, unknown>) => Promise<ToolResult>,
): McpServer {
  const server = new McpServer({ name: 'codebridge', version: '0.1.0' }, {
    instructions: `Call project_info before other tools. It holds what earlier AI sessions and the user decided.${access === 'write' ? ' When something lasting is decided, save it with update_memory.' : ''}`,
  });
  for (const [name, t] of Object.entries(TOOLS) as [ToolName, (typeof TOOLS)[ToolName]][]) {
    if (access === 'read' && t.access === 'write') continue;
    server.registerTool(name, {
      title: t.title,
      description: t.description,
      inputSchema: t.schema as z.ZodObject,
      annotations: {
        title: t.title,
        readOnlyHint: t.access === 'read',
        destructiveHint: 'destructive' in t ? t.destructive : false,
        openWorldHint: false,
      },
    }, async (args: Record<string, unknown>) => {
      const r = await call(name, args);
      return { content: [{ type: 'text' as const, text: r.text }], isError: r.isError ?? false };
    });
  }
  return server;
}
