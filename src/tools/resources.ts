import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import {
  RawResource,
  loadProject,
  saveProjectData,
  pickRandomColor,
  resolveResourceNames,
  getInitials,
} from '../projects.js';
import { ok, err, withErrorMapping, TextResult } from './result.js';

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function registerResourceTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'list_resources',
    {
      title: 'List resources',
      annotations: { readOnlyHint: true },
      description:
        'Returns the resources (people / teams) defined in a project (id, name, initials, color). Use this to map a resource NAME the user mentioned to its `id`, or to enumerate available resources before assigning them to tasks.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const project = await loadProject(projectId, principal.email);
        return ok({
          projectId: project.id,
          resourceCount: project.data.resources.length,
          resources: project.data.resources,
        });
      }),
  );

  server.registerTool(
    'add_resource',
    {
      title: 'Add resource to project',
      annotations: { destructiveHint: false },
      description:
        'Create a new resource (person / team) in the project. Idempotent: if a resource with the same name (case-insensitive) already exists, returns the existing one. If you only need to assign a resource to a task, prefer passing resourceNames/addResourceNames to update_task — it auto-creates missing resources in one step.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        name: z.string().min(1).max(80).describe('Resource display name, e.g. "Jane Doe"'),
        initials: z
          .string()
          .min(1)
          .max(3)
          .optional()
          .describe('1-3 character badge. Defaults to first letters of the first two words.'),
        color: z
          .string()
          .regex(HEX_COLOR, 'color must be a hex string like #3b82f6')
          .optional()
          .describe('Hex color. Defaults to a random color from the brand palette.'),
      },
    },
    async ({ projectId, name, initials, color }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const trimmed = name.trim();
        if (!trimmed) return err('name is required');

        let created = false;
        let resolved: RawResource | null = null;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const existing = project.data.resources.find(
            (r) => r.name.trim().toLowerCase() === trimmed.toLowerCase(),
          );
          if (existing) {
            resolved = existing;
            return {};
          }
          const resource: RawResource = {
            id: globalThis.crypto.randomUUID(),
            name: trimmed,
            initials: initials?.toUpperCase() ?? getInitials(trimmed),
            color: color ?? pickRandomColor(),
          };
          created = true;
          resolved = resource;
          return { resources: [...project.data.resources, resource] };
        });

        return ok({
          created,
          resource: resolved,
          totalResources: result.data.resources.length,
        });
      }),
  );

  server.registerTool(
    'delete_resource',
    {
      title: 'Delete resource',
      annotations: { destructiveHint: true },
      description:
        'Remove a resource from the project AND strip it from every task it was assigned to. Identify the resource by EITHER `resourceId` (preferred when you have it) OR `resourceName` (case-insensitive match). Deletion is irreversible — confirm with the user if any tasks were assigned to it.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        resourceId: z
          .string()
          .optional()
          .describe('Resource id (preferred). Resolve via list_resources.'),
        resourceName: z.string().optional().describe('Resource name (case-insensitive fallback).'),
      },
    },
    async ({ projectId, resourceId, resourceName }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        if (!resourceId && !resourceName) {
          return err('Either resourceId or resourceName is required');
        }

        let removedResource: RawResource | null = null;
        let tasksUpdated = 0;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const target = resourceId
            ? project.data.resources.find((r) => r.id === resourceId)
            : project.data.resources.find(
                (r) => r.name.trim().toLowerCase() === resourceName!.trim().toLowerCase(),
              );
          if (!target) {
            throw new Error(
              resourceId
                ? `Resource ${resourceId} not found in project ${projectId}`
                : `Resource named "${resourceName}" not found in project ${projectId}`,
            );
          }
          removedResource = target;

          const nextResources = project.data.resources.filter((r) => r.id !== target.id);
          const nextTasks = project.data.tasks.map((task) => {
            const ids = task.resourceIds ?? [];
            if (!ids.includes(target.id)) return task;
            tasksUpdated += 1;
            return { ...task, resourceIds: ids.filter((id) => id !== target.id) };
          });

          return { resources: nextResources, tasks: nextTasks };
        });

        return ok({
          removed: removedResource,
          tasksUpdated,
          remainingResources: result.data.resources.length,
        });
      }),
  );

  server.registerTool(
    'assign_resources',
    {
      title: 'Assign resources (bulk)',
      annotations: { destructiveHint: true },
      description:
        'Convenience tool for assigning resources to one or more tasks in a single call. Resource names that do not yet exist in the project are created automatically (with auto-derived initials and a random color). Mode `add` (default) appends without overwriting; mode `replace` overwrites the task resource list; mode `remove` strips these resources. For a single task you can also use update_task with addResourceNames / removeResourceNames / resourceNames.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        taskIds: z
          .array(z.string().min(1))
          .min(1)
          .describe('Task ids to update. Resolve via list_tasks_by_filter or list_tasks.'),
        resourceNames: z
          .array(z.string().min(1))
          .min(1)
          .describe('Resource names to apply. Missing resources are created automatically.'),
        mode: z.enum(['add', 'replace', 'remove']).optional().describe('Default: add'),
      },
    },
    async ({ projectId, taskIds, resourceNames, mode = 'add' }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const targetIds = new Set(taskIds);
        let createdResources: RawResource[] = [];
        const updatedTaskIds: string[] = [];
        const missingTaskIds: string[] = [];

        const result = await saveProjectData(projectId, principal.email, (project) => {
          for (const id of taskIds) {
            if (!project.data.tasks.some((t) => t.id === id)) missingTaskIds.push(id);
          }
          if (missingTaskIds.length > 0) {
            throw new Error(`Unknown taskId(s): ${missingTaskIds.join(', ')}`);
          }

          let nextProjectResources = project.data.resources;
          let appliedIds: string[] = [];
          let removalIds = new Set<string>();

          if (mode === 'remove') {
            const lower = new Set(resourceNames.map((n) => n.trim().toLowerCase()));
            removalIds = new Set(
              project.data.resources
                .filter((r) => lower.has(r.name.toLowerCase()))
                .map((r) => r.id),
            );
          } else {
            const r = resolveResourceNames(resourceNames, project.data.resources);
            createdResources = r.createdResources;
            nextProjectResources = r.nextResources;
            appliedIds = r.resourceIds;
          }

          const nextTasks = project.data.tasks.map((task) => {
            if (!targetIds.has(task.id)) return task;
            const current = task.resourceIds ?? [];
            let nextIds: string[];
            if (mode === 'replace') {
              nextIds = appliedIds;
            } else if (mode === 'remove') {
              nextIds = current.filter((id) => !removalIds.has(id));
            } else {
              nextIds = current.slice();
              for (const id of appliedIds) if (!nextIds.includes(id)) nextIds.push(id);
            }
            updatedTaskIds.push(task.id);
            return { ...task, resourceIds: nextIds };
          });

          return {
            tasks: nextTasks,
            ...(createdResources.length > 0 ? { resources: nextProjectResources } : {}),
          };
        });

        return ok({
          mode,
          updatedTaskIds,
          createdResources,
          totalResources: result.data.resources.length,
        });
      }),
  );
}
