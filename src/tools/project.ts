import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import { createProject } from '../projects.js';
import { ok, withErrorMapping } from './result.js';

/**
 * Project-level tools. Creation only: there is deliberately no delete_project
 * tool — removing a project is a destructive, non-recoverable action that
 * stays in the web UI, behind its own confirmation.
 */
export function registerProjectTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'create_project',
    {
      title: 'Create project',
      annotations: { destructiveHint: false },
      description:
        'Creates a new, empty Progantt project (Gantt chart) owned by the authenticated user, who becomes its only collaborator with the editor role. Returns the new project summary, including the `id` needed by every other tool. The project starts with no tasks, milestones, resources or tags — add content with bulk_add_tasks (or add_task), add_milestone, add_resource and add_tag. There is no counterpart tool for deleting a project.',
      inputSchema: {
        title: z
          .string()
          .min(1)
          .max(200)
          .describe('User-visible project title, e.g. "Q3 platform migration"'),
      },
    },
    async ({ title }) =>
      withErrorMapping(async () => {
        const project = await createProject(title.trim(), principal.uid, principal.email);
        return ok({ project });
      }),
  );
}
