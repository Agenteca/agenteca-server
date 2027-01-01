import { z } from '@hono/zod-openapi';
import type { User } from './extensions.js';

/** What several groups of routes answer with. */

export const ErrorSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string() }) })
  .openapi('Error');
export const RoleSchema = z.enum(['admin', 'editor', 'reader']).openapi('Role');
export const ToolSchema = z
  .enum([
    'claude',
    'codex',
    'copilot',
    'cursor',
    'opencode',
    'antigravity',
    'codebuddy',
    'deepseek',
    'gemini',
    'junie',
    'kimi',
    'mistral',
    'qoder',
    'qwen',
    'trae',
    'zcode',
    'agent-skills',
  ])
  .openapi('Tool', {
    description:
      'An assistant; `agent-skills` is any other one that reads the shared folder `.agents/skills` (Windsurf, Kiro, Zed, Cline…).',
  });
/** How many of these tools are one assistant each: what a badge, the site and the quality of a package count. */
export const namedTools = (tools: readonly string[]): number =>
  tools.filter((x) => x !== 'agent-skills').length;
export const OwnerSchema = z
  .object({ login: z.string().nullable(), name: z.string().nullable(), avatarUrl: z.string().nullable() })
  .openapi('Owner');
export const ContentCountsSchema = z
  .object({
    skills: z.number().int(),
    agents: z.number().int(),
    commands: z.number().int(),
    instructions: z.number().int(),
    hooks: z.number().int(),
    mcpServers: z.number().int(),
  })
  .openapi('ContentCounts');
export const FindingSchema = z
  .object({
    ruleId: z.string(),
    severity: z.enum(['critical', 'warning', 'info']),
    path: z.string(),
    line: z.number().int(),
    column: z.number().int(),
    message: z.string(),
  })
  .openapi('Finding');
export const ContentsSchema = z.object({
  skills: z.array(
    z.object({ name: z.string(), description: z.string().optional(), files: z.array(z.string()) }),
  ),
  agents: z.array(z.string()),
  commands: z.array(z.string()),
  instructions: z.array(z.string()),
  hooks: z.array(
    z.object({
      name: z.string(),
      events: z.array(z.string()),
      notInstalled: z.enum(['all', 'some']).optional().openapi({
        description: 'What ahub leaves out, since it starts a script of the package by itself',
      }),
    }),
  ),
  workflows: z
    .array(z.string())
    .optional()
    .openapi({ description: 'Scripts that chain its agents, installed for Claude Code only' }),
  mcpServers: z.array(
    z.object({
      name: z.string(),
      transport: z.string().optional(),
      command: z.string().optional(),
      args: z.array(z.string()).optional(),
      url: z.string().optional(),
    }),
  ),
});
/** Whether at least a part of a hook is installed. */
export const isInstalled = (hook: { notInstalled?: 'all' | 'some' | undefined }): boolean =>
  hook.notInstalled !== 'all';
export const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
});
export const errors = {
  400: json(ErrorSchema, 'Invalid request'),
  401: json(ErrorSchema, 'Authentication required'),
  429: json(ErrorSchema, 'Too many requests'),
  502: json(ErrorSchema, 'GitHub unavailable'),
  403: json(ErrorSchema, 'Insufficient rights'),
  404: json(ErrorSchema, 'Not found'),
  409: json(ErrorSchema, 'Conflict'),
  422: json(ErrorSchema, 'Unprocessable content'),
};
/** What a sign-in is checked with, as the site draws it: 256 bits at least. */
export const Random = z.string().regex(/^[\w-]{43,128}$/);
export const security = [{ bearerAuth: [] }];

/** What the authentication leaves for the routes. */
export type Env = {
  Variables: {
    user: User | null;
    tokenHash: string | undefined;
    /** Counts a request that asks for a lot as several, for the address it comes from. */
    spend: (more: number) => void;
  };
};
