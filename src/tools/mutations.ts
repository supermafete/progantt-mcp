import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import {
  RawTask,
  RawTag,
  RawResource,
  saveProjectData,
  loadProject,
  resolveTagNames,
  resolveResourceNames,
  detectCycle,
  serializeTask,
  getDescendantIds,
  DEFAULT_TASK_COLOR,
  DEFAULT_TASK_DURATION_DAYS,
} from '../projects.js';
import { ok, err, withErrorMapping, TextResult } from './result.js';

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const isoDate = z
  .string()
  .refine((v) => !Number.isNaN(new Date(v).getTime()), { message: 'must be a valid ISO date' })
  .describe('ISO 8601 date string, e.g. "2026-05-15" or "2026-05-15T00:00:00Z"');

const colorSchema = z
  .string()
  .regex(HEX_COLOR, 'color must be a hex string like #64748b')
  .describe(
    'Hex color (3 or 6 digits), e.g. "#3b82f6". Brand palette: #64748b slate, #ef4444 red, #f97316 orange, #f59e0b amber, #eab308 yellow, #84cc16 lime, #22c55e green, #10b981 emerald, #14b8a6 teal, #06b6d4 cyan, #0ea5e9 sky, #3b82f6 blue, #6366f1 indigo, #8b5cf6 violet, #a855f7 purple, #d946ef fuchsia, #ec4899 pink, #f43f5e rose.',
  );

export function registerMutationTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'add_task',
    {
      title: 'Add task',
      annotations: { destructiveHint: false },
      description:
        'Create a new task in a Progantt project. Only `title` is required; missing fields get defaults (start = today 00:00 UTC — unlike the web UI, which uses the local midnight of the browser — duration = 3 days, progress = 0, color = #64748b, no resources / tags / dependencies). Resolve `projectId` first via list_projects. For tags and resources, prefer the `*Names` variants (string lists) — any name that does not yet exist in the project is created automatically. The `*Ids` variants are also accepted for things you already resolved.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        title: z.string().min(1).max(200).describe('User-visible task title'),
        start: isoDate.optional().describe('ISO date. Defaults to today 00:00 UTC'),
        durationDays: z.number().int().positive().max(3650).optional(),
        progress: z.number().min(0).max(100).optional(),
        color: colorSchema.optional(),
        dependencies: z
          .array(z.string())
          .optional()
          .describe('Task ids (NOT titles) of prerequisite tasks. Resolve via get_project.'),
        resourceIds: z
          .array(z.string())
          .optional()
          .describe('Resource ids (NOT names). Resolve via list_resources or get_project.'),
        resourceNames: z
          .array(z.string())
          .optional()
          .describe(
            'Resource names. Case-insensitive. Resources that do not yet exist are created automatically (random color, auto-derived initials). Merged with `resourceIds`.',
          ),
        tagIds: z
          .array(z.string())
          .optional()
          .describe('Tag ids (NOT names). Resolve via get_project or list_tags.'),
        tagNames: z
          .array(z.string())
          .optional()
          .describe(
            'Tag names. Case-insensitive. Tags that do not yet exist in the project will be created automatically with a random color. Merged with `tagIds`.',
          ),
        notes: z.string().optional(),
        parentTaskId: z
          .string()
          .optional()
          .describe(
            'Nest the new task as a SUBTASK under this existing task. If the parent is a normal task it is promoted to a group (its bar becomes derived from its subtasks). This is hierarchy, NOT a dependency — never use `dependencies` to nest.',
          ),
      },
    },
    async (args) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const id = crypto.randomUUID();
        const start = args.start ? new Date(args.start) : todayMidnight();
        let createdTags: RawTag[] = [];
        let createdResources: RawResource[] = [];

        const result = await saveProjectData(
          args.projectId,
          principal.email,
          (project) => {
            const tagResolution = resolveTagNames(args.tagNames ?? [], project.data.tags);
            createdTags = tagResolution.createdTags;
            const finalTagIds = mergeUnique(args.tagIds ?? [], tagResolution.tagIds);

            const resourceResolution = resolveResourceNames(
              args.resourceNames ?? [],
              project.data.resources,
            );
            createdResources = resourceResolution.createdResources;
            const finalResourceIds = mergeUnique(
              args.resourceIds ?? [],
              resourceResolution.resourceIds,
            );

            const referenceError = validateReferences(
              {
                dependencies: args.dependencies,
                resourceIds: finalResourceIds,
                tagIds: finalTagIds,
              },
              project.data.tasks,
              {
                data: {
                  resources: resourceResolution.nextResources,
                  tags: tagResolution.nextTags,
                },
              },
            );
            if (referenceError) throw new Error(referenceError);

            if (args.parentTaskId && !project.data.tasks.some((t) => t.id === args.parentTaskId)) {
              throw new Error(
                `Parent task ${args.parentTaskId} not found in project ${args.projectId}`,
              );
            }

            const newTask: RawTask = {
              id,
              title: args.title,
              start,
              duration: args.durationDays ?? DEFAULT_TASK_DURATION_DAYS,
              progress: args.progress ?? 0,
              color: args.color ?? DEFAULT_TASK_COLOR,
              dependencies: args.dependencies ?? [],
              resourceIds: finalResourceIds,
              tagIds: finalTagIds,
              ...(args.notes ? { notes: args.notes } : {}),
              ...(args.parentTaskId ? { parentId: args.parentTaskId } : {}),
            };
            // Adding a subtask under a normal task promotes that task to a group.
            const baseTasks = args.parentTaskId
              ? project.data.tasks.map((t) =>
                  t.id === args.parentTaskId && !t.isGroup ? { ...t, isGroup: true } : t,
                )
              : project.data.tasks;
            const nextTasks = [...baseTasks, newTask];
            assertNoCycle(nextTasks);
            return {
              tasks: nextTasks,
              ...(createdTags.length > 0 ? { tags: tagResolution.nextTags } : {}),
              ...(createdResources.length > 0 ? { resources: resourceResolution.nextResources } : {}),
            };
          },
        );

        const created = result.data.tasks.find((t) => t.id === id);
        if (!created) return err('Task creation failed (not found after write)');
        return ok({
          created: serializeTask(created),
          totalTasks: result.data.tasks.length,
          createdTags,
          createdResources,
        });
      }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      annotations: { destructiveHint: true },
      description:
        'Update one or more fields of an existing task in a Progantt project IN A SINGLE CALL. If the user asks to change several things on the same task ("set progress to 50, rename it to X, tag it as urgent, assign Maria"), pack ALL of them into ONE update_task invocation — never split it into one call per field. Only the fields you pass are changed; the rest are preserved. Arrays REPLACE the current value (read the task first if you want to add/remove a single entry). For tags, prefer `tagNames` (replace) / `addTagNames` (append, recommended for "tag this as X") / `removeTagNames`; missing tags are auto-created. For resources, prefer `resourceNames` / `addResourceNames` / `removeResourceNames`; missing resources are auto-created with auto-derived initials. REQUIRED WORKFLOW: (1) list_projects → projectId; (2) list_tasks_by_filter with textSearch → taskId. Never guess ids. Ask to disambiguate if multiple matches.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        taskId: z
          .string()
          .min(1)
          .describe(
            'Task id, resolved from list_tasks_by_filter or get_project. NOT the title.',
          ),
        title: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('New user-visible title (only if you want to rename it)'),
        start: isoDate.optional(),
        durationDays: z.number().int().positive().max(3650).optional(),
        progress: z.number().min(0).max(100).optional(),
        color: colorSchema.optional(),
        dependencies: z.array(z.string()).optional(),
        resourceIds: z
          .array(z.string())
          .optional()
          .describe('Replaces the current resource list with these ids.'),
        resourceNames: z
          .array(z.string())
          .optional()
          .describe(
            'Replaces the current resource list with these names. Missing resources are created automatically.',
          ),
        addResourceNames: z
          .array(z.string())
          .optional()
          .describe(
            'Appends these resource names to whatever the task already has (auto-creates missing). Use this when the user says "assign X to this task".',
          ),
        removeResourceNames: z
          .array(z.string())
          .optional()
          .describe('Removes these resource names from the task (case-insensitive).'),
        tagIds: z
          .array(z.string())
          .optional()
          .describe('Replaces the current tag list with these ids.'),
        tagNames: z
          .array(z.string())
          .optional()
          .describe(
            'Replaces the current tag list with these names. Missing tags are created automatically.',
          ),
        addTagNames: z
          .array(z.string())
          .optional()
          .describe(
            'Appends these tag names to whatever the task already has (auto-creates missing). Use this when the user says "tag this task as X".',
          ),
        removeTagNames: z
          .array(z.string())
          .optional()
          .describe('Removes these tag names from the task (case-insensitive).'),
        notes: z.string().nullable().optional().describe('Pass null to clear notes'),
        collapsed: z
          .boolean()
          .optional()
          .describe(
            'For group tasks only: collapse (true) or expand (false) the group so its subtasks are hidden/shown in the UI. Purely visual.',
          ),
      },
    },
    async (args) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const { projectId, taskId, ...patch } = args;
        if (!hasAnyPatchField(patch)) {
          return err('At least one updatable field must be provided');
        }
        if (
          (patch.tagIds !== undefined || patch.tagNames !== undefined) &&
          (patch.addTagNames !== undefined || patch.removeTagNames !== undefined)
        ) {
          return err(
            'Use either {tagIds | tagNames} (replace) or {addTagNames, removeTagNames} (incremental), not both.',
          );
        }
        if (
          (patch.resourceIds !== undefined || patch.resourceNames !== undefined) &&
          (patch.addResourceNames !== undefined || patch.removeResourceNames !== undefined)
        ) {
          return err(
            'Use either {resourceIds | resourceNames} (replace) or {addResourceNames, removeResourceNames} (incremental), not both.',
          );
        }

        let createdTags: RawTag[] = [];
        let createdResources: RawResource[] = [];

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const idx = project.data.tasks.findIndex((t) => t.id === taskId);
          if (idx < 0) throw new Error(`Task ${taskId} not found in project ${projectId}`);
          const current = project.data.tasks[idx];

          // Group summary bars are DERIVED from their subtasks — reject direct edits
          // to those fields (mirrors the read-only cells in the web UI). Change the
          // subtasks instead, or use set_task_parent to restructure.
          if (
            current.isGroup &&
            (patch.start !== undefined ||
              patch.durationDays !== undefined ||
              patch.progress !== undefined)
          ) {
            throw new Error(
              `Task ${taskId} is a group; its start, duration and progress are derived from its subtasks and cannot be set directly. Edit the subtasks instead.`,
            );
          }

          // Resolve tag updates first so we know the post-write tag inventory.
          let nextProjectTags = project.data.tags;
          let nextTaskTagIds = current.tagIds ?? [];

          if (patch.tagIds !== undefined) {
            nextTaskTagIds = patch.tagIds;
          } else if (patch.tagNames !== undefined) {
            const r = resolveTagNames(patch.tagNames, project.data.tags);
            createdTags = r.createdTags;
            nextProjectTags = r.nextTags;
            nextTaskTagIds = r.tagIds;
          } else if (patch.addTagNames || patch.removeTagNames) {
            let working = nextTaskTagIds.slice();
            if (patch.addTagNames?.length) {
              const r = resolveTagNames(patch.addTagNames, project.data.tags);
              createdTags = r.createdTags;
              nextProjectTags = r.nextTags;
              for (const id of r.tagIds) if (!working.includes(id)) working.push(id);
            }
            if (patch.removeTagNames?.length) {
              const lower = new Set(
                patch.removeTagNames.map((n) => n.trim().toLowerCase()).filter(Boolean),
              );
              const removalIds = new Set(
                nextProjectTags.filter((t) => lower.has(t.name.toLowerCase())).map((t) => t.id),
              );
              working = working.filter((id) => !removalIds.has(id));
            }
            nextTaskTagIds = working;
          }

          // Same dance for resources.
          let nextProjectResources = project.data.resources;
          let nextTaskResourceIds = current.resourceIds ?? [];

          if (patch.resourceIds !== undefined) {
            nextTaskResourceIds = patch.resourceIds;
          } else if (patch.resourceNames !== undefined) {
            const r = resolveResourceNames(patch.resourceNames, project.data.resources);
            createdResources = r.createdResources;
            nextProjectResources = r.nextResources;
            nextTaskResourceIds = r.resourceIds;
          } else if (patch.addResourceNames || patch.removeResourceNames) {
            let working = nextTaskResourceIds.slice();
            if (patch.addResourceNames?.length) {
              const r = resolveResourceNames(patch.addResourceNames, project.data.resources);
              createdResources = r.createdResources;
              nextProjectResources = r.nextResources;
              for (const id of r.resourceIds) if (!working.includes(id)) working.push(id);
            }
            if (patch.removeResourceNames?.length) {
              const lower = new Set(
                patch.removeResourceNames.map((n) => n.trim().toLowerCase()).filter(Boolean),
              );
              const removalIds = new Set(
                nextProjectResources
                  .filter((r) => lower.has(r.name.toLowerCase()))
                  .map((r) => r.id),
              );
              working = working.filter((id) => !removalIds.has(id));
            }
            nextTaskResourceIds = working;
          }

          const referenceError = validateReferences(
            {
              dependencies: patch.dependencies,
              resourceIds: nextTaskResourceIds,
              tagIds: nextTaskTagIds,
            },
            project.data.tasks,
            { data: { resources: nextProjectResources, tags: nextProjectTags } },
            taskId,
          );
          if (referenceError) throw new Error(referenceError);

          const updated: RawTask = {
            ...current,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.start !== undefined ? { start: new Date(patch.start) } : {}),
            ...(patch.durationDays !== undefined ? { duration: patch.durationDays } : {}),
            ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
            ...(patch.color !== undefined ? { color: patch.color } : {}),
            ...(patch.dependencies !== undefined ? { dependencies: patch.dependencies } : {}),
            resourceIds: nextTaskResourceIds,
            tagIds: nextTaskTagIds,
            ...(patch.notes === null
              ? { notes: undefined }
              : patch.notes !== undefined
                ? { notes: patch.notes }
                : {}),
            ...(patch.collapsed !== undefined ? { collapsed: patch.collapsed } : {}),
          };
          const nextTasks = project.data.tasks.slice();
          nextTasks[idx] = updated;
          assertNoCycle(nextTasks);

          return {
            tasks: nextTasks,
            ...(createdTags.length > 0 ? { tags: nextProjectTags } : {}),
            ...(createdResources.length > 0 ? { resources: nextProjectResources } : {}),
          };
        });

        const updated = result.data.tasks.find((t) => t.id === taskId);
        if (!updated) return err('Task disappeared during update');
        return ok({ updated: serializeTask(updated), createdTags, createdResources });
      }),
  );

  server.registerTool(
    'move_task',
    {
      title: 'Move task (reorder)',
      annotations: { destructiveHint: true },
      description:
        'Change the visual order of a task within its project. Tasks render in the order they appear in `data.tasks` — moving a task changes ONLY its position in that array, not its dates, progress, dependencies, or any other field. Specify EXACTLY ONE positioning argument: `beforeTaskId`, `afterTaskId`, `toStart`, or `toEnd`. Resolve task ids via list_tasks_by_filter.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        taskId: z.string().min(1).describe('Id of the task to move.'),
        beforeTaskId: z
          .string()
          .optional()
          .describe('Place taskId immediately ABOVE this task in the list.'),
        afterTaskId: z
          .string()
          .optional()
          .describe('Place taskId immediately BELOW this task in the list.'),
        toStart: z.boolean().optional().describe('Move taskId to the top of the list.'),
        toEnd: z.boolean().optional().describe('Move taskId to the bottom of the list.'),
      },
    },
    async ({ projectId, taskId, beforeTaskId, afterTaskId, toStart, toEnd }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const positioners = [
          beforeTaskId ? 'beforeTaskId' : null,
          afterTaskId ? 'afterTaskId' : null,
          toStart ? 'toStart' : null,
          toEnd ? 'toEnd' : null,
        ].filter(Boolean);
        if (positioners.length === 0) {
          return err(
            'Provide exactly one of beforeTaskId, afterTaskId, toStart, toEnd to specify the new position.',
          );
        }
        if (positioners.length > 1) {
          return err(
            `Provide exactly one positioning argument, got ${positioners.length}: ${positioners.join(', ')}`,
          );
        }
        if ((beforeTaskId && beforeTaskId === taskId) || (afterTaskId && afterTaskId === taskId)) {
          return err('Cannot position a task relative to itself.');
        }

        let oldIndex = -1;
        let newIndex = -1;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const tasks = project.data.tasks;
          oldIndex = tasks.findIndex((t) => t.id === taskId);
          if (oldIndex < 0) throw new Error(`Task ${taskId} not found in project ${projectId}`);

          const without = tasks.slice();
          const [moved] = without.splice(oldIndex, 1);

          if (toStart) {
            newIndex = 0;
          } else if (toEnd) {
            newIndex = without.length;
          } else {
            const anchorId = beforeTaskId ?? afterTaskId!;
            const anchorIndex = without.findIndex((t) => t.id === anchorId);
            if (anchorIndex < 0) {
              throw new Error(`Anchor task ${anchorId} not found in project ${projectId}`);
            }
            newIndex = beforeTaskId ? anchorIndex : anchorIndex + 1;
          }

          const next = without.slice();
          next.splice(newIndex, 0, moved);
          return { tasks: next };
        });

        return ok({
          taskId,
          oldIndex,
          newIndex,
          totalTasks: result.data.tasks.length,
          order: result.data.tasks.map((t) => ({ id: t.id, title: t.title })),
        });
      }),
  );

  server.registerTool(
    'delete_task',
    {
      title: 'Delete task',
      annotations: { destructiveHint: true },
      description:
        'Remove a task from a project, and strip this task id from any other task that depended on it. REQUIRED WORKFLOW: resolve `projectId` via list_projects and `taskId` via list_tasks_by_filter (textSearch on the title). If multiple tasks match, ask the user to disambiguate before deleting — deletion is irreversible. ' +
        'AMBIGUOUS CASE: if the task is a GROUP with subtasks, you MUST decide what happens to the subtasks. Called without `childrenPolicy` on such a task, this tool returns a decisionRequired response instead of guessing. ASK THE USER, then call again with `childrenPolicy`: "cascade" (delete the group AND all its subtasks/descendants) or "promote" (delete only the group; its subtasks move up to the group\'s own parent / top level). Subtask deletion is unrelated to dependencies.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        taskId: z
          .string()
          .min(1)
          .describe('Task id, resolved from list_tasks_by_filter or get_project. NOT the title.'),
        childrenPolicy: z
          .enum(['cascade', 'promote'])
          .optional()
          .describe(
            'Required only when the task is a group with subtasks. "cascade": delete the group and all descendants. "promote": keep the subtasks, moving them up to the group\'s parent. Ask the user first.',
          ),
      },
    },
    async ({ projectId, taskId, childrenPolicy }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        // Pre-read to surface the ambiguous "delete a group with subtasks" case.
        const project = await loadProject(projectId, principal.email);
        const target = project.data.tasks.find((t) => t.id === taskId);
        if (!target) return err(`Task ${taskId} not found in project ${projectId}`);
        const descendantIds = getDescendantIds(project.data.tasks, taskId);
        if (descendantIds.length > 0 && !childrenPolicy) {
          const directChildren = project.data.tasks.filter((t) => t.parentId === taskId);
          return ok({
            decisionRequired: true,
            reason: `"${target.title}" is a group with ${directChildren.length} direct subtask(s) (${descendantIds.length} total descendant(s)). Deleting it is ambiguous. ASK THE USER which they want, then call delete_task again with childrenPolicy set.`,
            options: [
              {
                childrenPolicy: 'cascade',
                effect: `Delete "${target.title}" AND all ${descendantIds.length} of its subtasks/descendants.`,
              },
              {
                childrenPolicy: 'promote',
                effect: `Delete only "${target.title}"; its ${directChildren.length} direct subtask(s) move up to ${target.parentId ? 'the parent group' : 'the top level'} and are kept.`,
              },
            ],
          });
        }

        let dependentsCleaned = 0;
        let removedCount = 0;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const current = project.data.tasks.find((t) => t.id === taskId);
          if (!current) throw new Error(`Task ${taskId} not found in project ${projectId}`);

          const descendants = getDescendantIds(project.data.tasks, taskId);

          if (childrenPolicy === 'promote' && descendants.length > 0) {
            // Remove only the group; re-parent its DIRECT children to the group's
            // own parent (or top level if it had none).
            removedCount = 1;
            const next = project.data.tasks
              .filter((t) => t.id !== taskId)
              .map((t) => {
                let out = t;
                if (t.parentId === taskId) {
                  const { parentId, ...rest } = t;
                  out = current.parentId ? { ...rest, parentId: current.parentId } : rest;
                }
                const deps = out.dependencies ?? [];
                if (deps.includes(taskId)) {
                  dependentsCleaned += 1;
                  out = { ...out, dependencies: deps.filter((d) => d !== taskId) };
                }
                return out;
              });
            return { tasks: next };
          }

          // cascade (default for groups when explicitly chosen) — also the path for
          // leaf tasks (no descendants). Remove the task and every descendant, then
          // scrub any dependency pointing at a removed id.
          const toRemove = new Set<string>([taskId, ...descendants]);
          removedCount = toRemove.size;
          const next = project.data.tasks
            .filter((t) => !toRemove.has(t.id))
            .map((t) => {
              const deps = t.dependencies ?? [];
              if (!deps.some((d) => toRemove.has(d))) return t;
              dependentsCleaned += 1;
              return { ...t, dependencies: deps.filter((d) => !toRemove.has(d)) };
            });
          return { tasks: next };
        });

        return ok({
          removed: true,
          taskId,
          removedCount,
          childrenPolicy: descendantIds.length > 0 ? childrenPolicy : null,
          dependentsCleaned,
          remainingTasks: result.data.tasks.length,
        });
      }),
  );
}

function mergeUnique(a: string[], b: string[]): string[] {
  const out = a.slice();
  for (const x of b) if (!out.includes(x)) out.push(x);
  return out;
}

const bulkTaskSpec = z
  .object({
    tempId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'Short label like "design" or "auth", scoped to this bulk call only. Other tasks in the same call can reference this label inside their `dependencies` array to express ordering. The server replaces it with a real uuid and never persists the tempId.',
      ),
    title: z
      .string()
      .min(1)
      .max(200)
      .describe('User-visible task title. REQUIRED. Example: "Design wireframes".'),
    start: isoDate
      .optional()
      .describe('Start date (ISO). Defaults to today 00:00 UTC if omitted.'),
    durationDays: z
      .number()
      .int()
      .positive()
      .max(3650)
      .optional()
      .describe('Duration in calendar days (integer ≥ 1). Defaults to 3.'),
    progress: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe('Completion percent 0-100. Defaults to 0.'),
    color: colorSchema.optional().describe('Hex color for the bar. Defaults to #64748b (slate).'),
    dependencies: z
      .array(z.string())
      .optional()
      .describe(
        'Prerequisite tasks. Each entry is EITHER a real task id from the project OR a `tempId` of another task in this same bulk call. Example: ["design", "discovery"] where both are tempIds.',
      ),
    resourceIds: z
      .array(z.string())
      .optional()
      .describe('Resource ids if you already resolved them via list_resources.'),
    resourceNames: z
      .array(z.string())
      .optional()
      .describe(
        'Resource names. Case-insensitive. Resources missing from the project are CREATED automatically (auto-derived initials, random color). Example: ["Maria", "Backend Team"].',
      ),
    tagIds: z.array(z.string()).optional().describe('Tag ids if you already have them.'),
    tagNames: z
      .array(z.string())
      .optional()
      .describe(
        'Tag names. Case-insensitive. Tags missing from the project are CREATED automatically — no need to call add_tag first. Example: ["backend", "urgent"].',
      ),
    notes: z.string().optional().describe('Free-form notes / description. Optional.'),
    parentTempId: z
      .string()
      .optional()
      .describe(
        'Nest this task as a SUBTASK under another task: EITHER a `tempId` from THIS same call OR a real existing task id. Any task referenced as a parent automatically becomes a group. This is hierarchy, NOT a dependency.',
      ),
    isGroup: z
      .boolean()
      .optional()
      .describe(
        'Mark this task as a group/parent. Usually unnecessary — a task referenced by another task\'s parentTempId is promoted to a group automatically. A group\'s start/duration/progress are derived from its subtasks.',
      ),
  })
  .describe('A single task spec inside a bulk_add_tasks call.');

export function registerBulkTaskTool(server: McpServer, principal: Principal) {
  server.registerTool(
    'bulk_add_tasks',
    {
      title: 'Bulk add tasks',
      annotations: { destructiveHint: false },
      description: `Create many tasks in a Progantt project in a SINGLE atomic transaction. Use it when the user wants to add more than one task to a Progantt project — e.g. to draft or scaffold a plan in it. Prefer it over calling add_task once per task.

⚠ ARGUMENTS MUST BE STRICT JSON. No // or /* */ comments, no trailing commas, no JS-style values. If you want to explain a choice, put it in your reply text — never inside the tool arguments.

EVERY TASK SUPPORTS THESE FIELDS (only \`title\` is required):
  - title          string                     User-visible name. REQUIRED.
  - tempId         string                     Short label (e.g. "design", "auth"). Use it as a key inside other tasks' \`dependencies\` to chain them in this same call.
  - start          ISO date                   e.g. "2026-05-15". Defaults to today 00:00 UTC.
  - durationDays   integer ≥ 1                Defaults to 3.
  - progress       number 0-100               Defaults to 0.
  - color          hex string                 e.g. "#3b82f6". Defaults to #64748b.
  - dependencies   string[]                   Each entry is a real task id OR a tempId from THIS call.
  - tagNames       string[]                   Tag names; missing tags are CREATED automatically. Preferred over tagIds.
  - tagIds         string[]                   Tag ids if you already resolved them.
  - resourceNames  string[]                   Resource names; missing resources are CREATED automatically. Preferred over resourceIds.
  - resourceIds    string[]                   Resource ids if you already resolved them.
  - notes          string                     Free-form description.
  - parentTempId   string                     Nest as a SUBTASK under a tempId from this call OR a real task id. The parent becomes a group automatically. This is hierarchy, NOT a dependency.
  - isGroup        boolean                    Rarely needed — a task referenced via parentTempId is promoted to a group automatically.

SUBTASKS vs DEPENDENCIES: parentTempId builds parent/subtask hierarchy (a group's dates roll up from its children). dependencies express ordering (X finishes before Y). They are INDEPENDENT — never use one to fake the other. To scaffold phases with subtasks, give each phase a tempId and point its subtasks' parentTempId at it.

EXAMPLE — high-level plan for a SaaS project, with dependencies, tags and resources:
{
  "projectId": "<projectId from list_projects>",
  "tasks": [
    { "tempId": "discovery", "title": "User research & discovery", "durationDays": 10, "color": "#0ea5e9", "tagNames": ["product"], "resourceNames": ["Maria"] },
    { "tempId": "design",    "title": "UX/UI design",              "durationDays": 14, "color": "#8b5cf6", "tagNames": ["design"],  "resourceNames": ["Maria"],          "dependencies": ["discovery"] },
    { "tempId": "auth",      "title": "Auth & user management",    "durationDays": 10, "color": "#22c55e", "tagNames": ["backend"], "resourceNames": ["Backend Team"],   "dependencies": ["design"] },
    { "tempId": "billing",   "title": "Stripe integration",        "durationDays": 12, "color": "#22c55e", "tagNames": ["backend"], "resourceNames": ["Backend Team"],   "dependencies": ["auth"] },
    { "tempId": "frontend",  "title": "App shell & marketing site", "durationDays": 14, "color": "#3b82f6", "tagNames": ["frontend"], "resourceNames": ["Frontend Team"], "dependencies": ["design"] },
    { "tempId": "qa",        "title": "QA & integration testing",  "durationDays": 7,  "color": "#f59e0b", "tagNames": ["qa"],       "resourceNames": ["QA Team"],       "dependencies": ["auth", "billing", "frontend"] },
    { "tempId": "launch",    "title": "Launch & monitoring",       "durationDays": 5,  "color": "#ef4444", "tagNames": ["release"],  "resourceNames": ["DevOps"],        "dependencies": ["qa"] }
  ]
}

The whole batch is REJECTED (no partial writes) if it would introduce a dependency cycle, reference an unknown task / resource id, or repeat a tempId.`,
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects.'),
        tasks: z
          .array(bulkTaskSpec)
          .min(1)
          .max(100)
          .describe('1-100 task specs. See the tool description for the full field list and an example payload.'),
      },
    },
    async ({ projectId, tasks: specs }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        // Validate tempId uniqueness up front (cheap, before opening a tx).
        const tempIdSet = new Set<string>();
        for (const s of specs) {
          if (!s.tempId) continue;
          if (tempIdSet.has(s.tempId)) {
            return err(`Duplicate tempId: "${s.tempId}". Each tempId must be unique in the call.`);
          }
          tempIdSet.add(s.tempId);
        }

        // Allocate real uuids for every spec.
        const realIds: string[] = specs.map(() => globalThis.crypto.randomUUID());
        const tempIdMap: Record<string, string> = {};
        specs.forEach((s, i) => {
          if (s.tempId) tempIdMap[s.tempId] = realIds[i];
        });

        let createdTags: RawTag[] = [];
        let createdResources: RawResource[] = [];

        const result = await saveProjectData(projectId, principal.email, (project) => {
          // Resolve all tag names across the whole batch in one pass so we
          // don't create duplicates within the call.
          const allTagNames = collectUniqueNames(specs, (s) => s.tagNames);
          const tagResolution = resolveTagNames(allTagNames, project.data.tags);
          createdTags = tagResolution.createdTags;
          const projectTags = tagResolution.nextTags;
          const tagNameToId = new Map(
            projectTags.map((t) => [t.name.trim().toLowerCase(), t.id] as const),
          );

          // Same dance for resources.
          const allResourceNames = collectUniqueNames(specs, (s) => s.resourceNames);
          const resourceResolution = resolveResourceNames(
            allResourceNames,
            project.data.resources,
          );
          createdResources = resourceResolution.createdResources;
          const projectResources = resourceResolution.nextResources;
          const resourceNameToId = new Map(
            projectResources.map((r) => [r.name.trim().toLowerCase(), r.id] as const),
          );

          const existingTaskIds = new Set(project.data.tasks.map((t) => t.id));
          const newTaskIds = new Set(realIds);

          const newTasks: RawTask[] = specs.map((spec, i) => {
            const id = realIds[i];

            // Resolve dependencies: real id OR tempId.
            const deps = (spec.dependencies ?? []).map((d) => {
              if (tempIdMap[d]) return tempIdMap[d];
              if (existingTaskIds.has(d) || newTaskIds.has(d)) return d;
              throw new Error(
                `tasks[${i}].dependencies references "${d}" which is neither a known task id nor a tempId in this call.`,
              );
            });
            if (deps.includes(id)) {
              throw new Error(`tasks[${i}] cannot depend on itself.`);
            }

            // Resolve parent (subtask nesting): real id OR tempId from this call.
            let parentId: string | undefined;
            if (spec.parentTempId) {
              if (tempIdMap[spec.parentTempId]) parentId = tempIdMap[spec.parentTempId];
              else if (existingTaskIds.has(spec.parentTempId)) parentId = spec.parentTempId;
              else
                throw new Error(
                  `tasks[${i}].parentTempId references "${spec.parentTempId}" which is neither a known task id nor a tempId in this call.`,
                );
              if (parentId === id) throw new Error(`tasks[${i}] cannot be its own parent.`);
            }

            const resolvedTagIds = mergeUnique(
              spec.tagIds ?? [],
              (spec.tagNames ?? [])
                .map((n) => tagNameToId.get(n.trim().toLowerCase()))
                .filter((x): x is string => Boolean(x)),
            );
            const resolvedResourceIds = mergeUnique(
              spec.resourceIds ?? [],
              (spec.resourceNames ?? [])
                .map((n) => resourceNameToId.get(n.trim().toLowerCase()))
                .filter((x): x is string => Boolean(x)),
            );

            const refError = validateReferences(
              {
                resourceIds: resolvedResourceIds,
                tagIds: resolvedTagIds,
              },
              [], // task-id validation already done above for deps
              { data: { resources: projectResources, tags: projectTags } },
            );
            if (refError) throw new Error(`tasks[${i}]: ${refError}`);

            const start = spec.start ? new Date(spec.start) : todayMidnight();
            return {
              id,
              title: spec.title,
              start,
              duration: spec.durationDays ?? DEFAULT_TASK_DURATION_DAYS,
              progress: spec.progress ?? 0,
              color: spec.color ?? DEFAULT_TASK_COLOR,
              dependencies: deps,
              resourceIds: resolvedResourceIds,
              tagIds: resolvedTagIds,
              ...(spec.notes ? { notes: spec.notes } : {}),
              ...(parentId ? { parentId } : {}),
              ...(spec.isGroup ? { isGroup: true } : {}),
            };
          });

          // Any task referenced as a parent must be a group. Promote both new
          // tasks and pre-existing tasks that gained a child in this batch.
          const parentIds = new Set(
            newTasks.map((t) => t.parentId).filter((p): p is string => Boolean(p)),
          );
          const promote = (t: RawTask): RawTask =>
            parentIds.has(t.id) && !t.isGroup ? { ...t, isGroup: true } : t;
          const nextTasks = [
            ...project.data.tasks.map(promote),
            ...newTasks.map(promote),
          ];
          assertNoCycle(nextTasks);
          assertNoParentCycle(nextTasks);

          return {
            tasks: nextTasks,
            ...(createdTags.length > 0 ? { tags: projectTags } : {}),
            ...(createdResources.length > 0 ? { resources: projectResources } : {}),
          };
        });

        const created = result.data.tasks.filter((t) => realIds.includes(t.id));
        return ok({
          createdCount: created.length,
          createdTags,
          createdResources,
          tempIdMap,
          tasks: created.map(serializeTask),
        });
      }),
  );
}

function hasAnyPatchField(patch: Record<string, unknown>): boolean {
  return Object.values(patch).some((v) => v !== undefined);
}

function collectUniqueNames<T>(items: T[], pick: (item: T) => string[] | undefined): string[] {
  const out: string[] = [];
  for (const item of items) {
    const names = pick(item);
    if (!names) continue;
    for (const n of names) {
      const trimmed = n.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

function todayMidnight(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function assertNoCycle(tasks: RawTask[]): void {
  const cycle = detectCycle(tasks.map((t) => ({ id: t.id, dependencies: t.dependencies ?? [] })));
  if (cycle.length > 0) {
    throw new Error(`Dependency cycle detected: ${cycle.join(' → ')}`);
  }
}

// Guard the parent/subtask hierarchy against cycles (a task being its own
// ancestor) — such tasks would never render under a root in the UI.
function assertNoParentCycle(tasks: RawTask[]): void {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) {
    const seen = new Set<string>([t.id]);
    let cur = t.parentId ? byId.get(t.parentId) : undefined;
    while (cur) {
      if (seen.has(cur.id)) {
        throw new Error(`Parent/subtask cycle detected involving task ${t.id}.`);
      }
      seen.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
}

interface ReferenceFields {
  dependencies?: string[];
  resourceIds?: string[];
  tagIds?: string[];
}

function validateReferences(
  fields: ReferenceFields,
  tasks: RawTask[],
  project: { data: { resources: Array<{ id: string }>; tags: Array<{ id: string }> } },
  selfId?: string,
): string | null {
  if (fields.dependencies) {
    const taskIds = new Set(tasks.map((t) => t.id));
    for (const dep of fields.dependencies) {
      if (selfId && dep === selfId) return `A task cannot depend on itself (${dep})`;
      if (!taskIds.has(dep)) return `Unknown dependency task id: ${dep}`;
    }
  }
  if (fields.resourceIds) {
    const ids = new Set(project.data.resources.map((r) => r.id));
    for (const r of fields.resourceIds) {
      if (!ids.has(r)) return `Unknown resource id: ${r}`;
    }
  }
  if (fields.tagIds) {
    const ids = new Set(project.data.tags.map((t) => t.id));
    for (const t of fields.tagIds) {
      if (!ids.has(t)) return `Unknown tag id: ${t}`;
    }
  }
  return null;
}
