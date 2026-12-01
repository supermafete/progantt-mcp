import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import {
  RawTag,
  loadProject,
  saveProjectData,
  pickRandomColor,
  resolveTagNames,
} from '../projects.js';
import { ok, err, withErrorMapping, TextResult } from './result.js';

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function registerTagTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'list_tags',
    {
      title: 'List tags',
      annotations: { readOnlyHint: true },
      description:
        'Returns the tags defined in a project (id, name, color). Use this to map a tag NAME the user mentioned to its `id`, or to enumerate the available tags before assigning them to tasks.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const project = await loadProject(projectId, principal.email);
        return ok({
          projectId: project.id,
          tagCount: project.data.tags.length,
          tags: project.data.tags,
        });
      }),
  );

  server.registerTool(
    'add_tag',
    {
      title: 'Add tag to project',
      annotations: { destructiveHint: false },
      description:
        'Create a new tag in the project. Idempotent: if a tag with the same name (case-insensitive) already exists, returns the existing one without creating a duplicate. If you only need to assign a tag to a task, prefer passing tagNames/addTagNames to update_task — it auto-creates missing tags in one step.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        name: z.string().min(1).max(60).describe('Tag display name'),
        color: z
          .string()
          .regex(HEX_COLOR, 'color must be a hex string like #3b82f6')
          .optional()
          .describe('Hex color. Defaults to a random color from the brand palette.'),
      },
    },
    async ({ projectId, name, color }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const trimmed = name.trim();
        if (!trimmed) return err('name is required');

        let created = false;
        let resolved: RawTag | null = null;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const existing = project.data.tags.find(
            (t) => t.name.trim().toLowerCase() === trimmed.toLowerCase(),
          );
          if (existing) {
            resolved = existing;
            return {}; // no-op; existing tag returned
          }
          const tag: RawTag = {
            id: globalThis.crypto.randomUUID(),
            name: trimmed,
            color: color ?? pickRandomColor(),
          };
          created = true;
          resolved = tag;
          return { tags: [...project.data.tags, tag] };
        });

        return ok({
          created,
          tag: resolved,
          totalTags: result.data.tags.length,
        });
      }),
  );

  server.registerTool(
    'delete_tag',
    {
      title: 'Delete tag',
      annotations: { destructiveHint: true },
      description:
        'Remove a tag from the project AND strip it from every task that had it. Identify the tag by EITHER `tagId` (preferred when you have it) OR `tagName` (case-insensitive match). Deletion is irreversible — confirm with the user if any tasks were tagged with it.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        tagId: z.string().optional().describe('Tag id (preferred). Resolve via list_tags.'),
        tagName: z.string().optional().describe('Tag name (case-insensitive fallback).'),
      },
    },
    async ({ projectId, tagId, tagName }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        if (!tagId && !tagName) {
          return err('Either tagId or tagName is required');
        }

        let removedTag: RawTag | null = null;
        let tasksUpdated = 0;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const target = tagId
            ? project.data.tags.find((t) => t.id === tagId)
            : project.data.tags.find(
                (t) => t.name.trim().toLowerCase() === tagName!.trim().toLowerCase(),
              );
          if (!target) {
            throw new Error(
              tagId
                ? `Tag ${tagId} not found in project ${projectId}`
                : `Tag named "${tagName}" not found in project ${projectId}`,
            );
          }
          removedTag = target;

          const nextTags = project.data.tags.filter((t) => t.id !== target.id);
          const nextTasks = project.data.tasks.map((task) => {
            const ids = task.tagIds ?? [];
            if (!ids.includes(target.id)) return task;
            tasksUpdated += 1;
            return { ...task, tagIds: ids.filter((id) => id !== target.id) };
          });

          return { tags: nextTags, tasks: nextTasks };
        });

        return ok({
          removed: removedTag,
          tasksUpdated,
          remainingTags: result.data.tags.length,
        });
      }),
  );

  server.registerTool(
    'tag_tasks',
    {
      title: 'Tag tasks (bulk assign)',
      annotations: { destructiveHint: true },
      description:
        'Convenience tool for assigning tags to one or more tasks in a single call. Tag names that do not yet exist in the project are created automatically. Mode `add` (default) appends without overwriting existing tags; mode `replace` overwrites the task tag list; mode `remove` strips these tags. For a single task you can also use update_task with addTagNames / removeTagNames / tagNames.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        taskIds: z
          .array(z.string().min(1))
          .min(1)
          .describe('Task ids to update. Resolve via list_tasks_by_filter or list_tasks.'),
        tagNames: z
          .array(z.string().min(1))
          .min(1)
          .describe('Tag names to apply. Missing tags are created automatically.'),
        mode: z.enum(['add', 'replace', 'remove']).optional().describe('Default: add'),
      },
    },
    async ({ projectId, taskIds, tagNames, mode = 'add' }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const targetIds = new Set(taskIds);
        let createdTags: RawTag[] = [];
        const updatedTaskIds: string[] = [];
        const missingTaskIds: string[] = [];

        const result = await saveProjectData(projectId, principal.email, (project) => {
          for (const id of taskIds) {
            if (!project.data.tasks.some((t) => t.id === id)) missingTaskIds.push(id);
          }
          if (missingTaskIds.length > 0) {
            throw new Error(`Unknown taskId(s): ${missingTaskIds.join(', ')}`);
          }

          let nextProjectTags = project.data.tags;
          let appliedIds: string[] = [];
          let removalIds = new Set<string>();

          if (mode === 'remove') {
            const lower = new Set(tagNames.map((n) => n.trim().toLowerCase()));
            removalIds = new Set(
              project.data.tags.filter((t) => lower.has(t.name.toLowerCase())).map((t) => t.id),
            );
          } else {
            const r = resolveTagNames(tagNames, project.data.tags);
            createdTags = r.createdTags;
            nextProjectTags = r.nextTags;
            appliedIds = r.tagIds;
          }

          const nextTasks = project.data.tasks.map((task) => {
            if (!targetIds.has(task.id)) return task;
            const current = task.tagIds ?? [];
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
            return { ...task, tagIds: nextIds };
          });

          return {
            tasks: nextTasks,
            ...(createdTags.length > 0 ? { tags: nextProjectTags } : {}),
          };
        });

        return ok({
          mode,
          updatedTaskIds,
          createdTags,
          totalTags: result.data.tags.length,
        });
      }),
  );
}
