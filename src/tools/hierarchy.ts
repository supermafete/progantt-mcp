import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import {
  RawTask,
  saveProjectData,
  loadProject,
  serializeTask,
  isDescendant,
  getDescendantIds,
  DEFAULT_TASK_COLOR,
  DEFAULT_TASK_DURATION_DAYS,
} from '../projects.js';
import { ok, err, withErrorMapping, TextResult } from './result.js';

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const colorSchema = z
  .string()
  .regex(HEX_COLOR, 'color must be a hex string like #64748b')
  .describe('Hex color (3 or 6 digits), e.g. "#3b82f6". Defaults to #64748b slate.');

function todayMidnight(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// Reorder `working` so `taskId` sits immediately after `parentId`'s last existing
// descendant — i.e. visually inside the group. Mirrors the web UI drag-to-nest.
function placeInsideParent(working: RawTask[], taskId: string, parentId: string): RawTask[] {
  const dragTask = working.find((t) => t.id === taskId);
  if (!dragTask) return working;
  const without = working.filter((t) => t.id !== taskId);
  const descendants = new Set(getDescendantIds(without, parentId));
  let insertIdx = without.findIndex((t) => t.id === parentId) + 1;
  while (insertIdx < without.length && descendants.has(without[insertIdx].id)) insertIdx++;
  without.splice(insertIdx, 0, dragTask);
  return without;
}

export function registerHierarchyTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'set_task_parent',
    {
      title: 'Nest / un-nest a task (subtask hierarchy)',
      annotations: { destructiveHint: true },
      description:
        'Make a task a SUBTASK of another task, or move it back to the top level. This manages the parent/subtask hierarchy and is COMPLETELY INDEPENDENT from dependencies — a subtask is NOT a dependency. Never use `dependencies` to express nesting. ' +
        'Provide exactly one of `parentTaskId` (nest under it) or `toTopLevel: true` (un-nest to top level). ' +
        'A group/parent is a summary bar whose start, duration and progress are DERIVED from its subtasks. ' +
        'AMBIGUOUS CASE: if `parentTaskId` refers to a NORMAL task (not already a group), nesting is ambiguous and you MUST ASK THE USER which they want, then call again with `onLeafTarget`: ' +
        '"make-parent" (turn that task into a parent group containing the subtask — it loses its own bar, which becomes derived) or ' +
        '"wrap-in-new-group" (create a NEW group containing both tasks as siblings — requires `newGroupTitle`). ' +
        'Called without `onLeafTarget` on a normal-task target, this tool returns a decisionRequired response instead of guessing. ' +
        'Resolve ids via list_tasks_by_filter / get_project first.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        taskId: z.string().min(1).describe('Id of the task to nest or un-nest.'),
        parentTaskId: z
          .string()
          .optional()
          .describe('Id of the task that should become the parent. Omit when using toTopLevel.'),
        toTopLevel: z
          .boolean()
          .optional()
          .describe('Set true to remove the task from its group and make it a top-level item.'),
        onLeafTarget: z
          .enum(['make-parent', 'wrap-in-new-group'])
          .optional()
          .describe(
            'Required only when parentTaskId is a NORMAL task (not a group). "make-parent": the target becomes a parent group. "wrap-in-new-group": a new group (newGroupTitle) wraps both. Ask the user first.',
          ),
        newGroupTitle: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Title for the new group. Required when onLeafTarget is "wrap-in-new-group".'),
      },
    },
    async ({ projectId, taskId, parentTaskId, toTopLevel, onLeafTarget, newGroupTitle }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        if ((parentTaskId ? 1 : 0) + (toTopLevel ? 1 : 0) !== 1) {
          return err(
            'Provide exactly one of `parentTaskId` (to nest) or `toTopLevel: true` (to un-nest).',
          );
        }

        // Pre-read to detect the ambiguous "nest onto a normal task" case and ask
        // the user rather than silently picking a behavior.
        if (parentTaskId) {
          const project = await loadProject(projectId, principal.email);
          const task = project.data.tasks.find((t) => t.id === taskId);
          const parent = project.data.tasks.find((t) => t.id === parentTaskId);
          if (!task) return err(`Task ${taskId} not found in project ${projectId}`);
          if (!parent) return err(`Parent task ${parentTaskId} not found in project ${projectId}`);
          if (parentTaskId === taskId) return err('A task cannot be its own parent.');
          if (isDescendant(project.data.tasks, parentTaskId, taskId)) {
            return err(
              'Cannot nest a task under one of its own descendants (that would create a cycle).',
            );
          }
          if (!parent.isGroup && !onLeafTarget) {
            return ok({
              decisionRequired: true,
              reason: `"${parent.title}" is a normal task, not a group. Nesting "${task.title}" under it is ambiguous. ASK THE USER which they want, then call set_task_parent again with onLeafTarget set.`,
              options: [
                {
                  onLeafTarget: 'make-parent',
                  effect: `Turn "${parent.title}" into a parent group that contains "${task.title}". "${parent.title}" loses its own bar — its start/duration/progress become derived from its subtasks.`,
                },
                {
                  onLeafTarget: 'wrap-in-new-group',
                  effect: `Create a NEW group (provide newGroupTitle) containing both "${parent.title}" and "${task.title}" as sibling subtasks. "${parent.title}" keeps its own bar.`,
                },
              ],
            });
          }
          if (!parent.isGroup && onLeafTarget === 'wrap-in-new-group' && !newGroupTitle?.trim()) {
            return err('newGroupTitle is required when onLeafTarget is "wrap-in-new-group".');
          }
        }

        const newGroupId = crypto.randomUUID();
        let createdGroupId: string | null = null;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const tasks = project.data.tasks;
          const task = tasks.find((t) => t.id === taskId);
          if (!task) throw new Error(`Task ${taskId} not found in project ${projectId}`);

          // --- Un-nest to top level (omit parentId; never store null/undefined). ---
          if (toTopLevel) {
            let working = tasks.map((t) => {
              if (t.id !== taskId) return t;
              const { parentId, ...rest } = t;
              return rest as RawTask;
            });
            const moved = working.find((t) => t.id === taskId)!;
            working = working.filter((t) => t.id !== taskId);
            working.push(moved);
            return { tasks: working };
          }

          const parent = tasks.find((t) => t.id === parentTaskId);
          if (!parent) throw new Error(`Parent task ${parentTaskId} not found in project ${projectId}`);
          if (parentTaskId === taskId) throw new Error('A task cannot be its own parent.');
          if (isDescendant(tasks, parentTaskId!, taskId)) {
            throw new Error(
              'Cannot nest a task under one of its own descendants (that would create a cycle).',
            );
          }

          // --- wrap-in-new-group: new group contains BOTH the target and the task. ---
          if (!parent.isGroup && onLeafTarget === 'wrap-in-new-group') {
            const newGroup: RawTask = {
              id: newGroupId,
              title: newGroupTitle!.trim(),
              start: parent.start,
              duration: parent.duration,
              progress: 0,
              color: DEFAULT_TASK_COLOR,
              dependencies: [],
              resourceIds: [],
              tagIds: [],
              isGroup: true,
              ...(parent.parentId ? { parentId: parent.parentId } : {}),
            };
            const working = tasks
              .filter((t) => t.id !== taskId)
              .map((t) => (t.id === parentTaskId ? { ...t, parentId: newGroupId } : t));
            const draggedTask: RawTask = { ...task, parentId: newGroupId };
            const targetIdx = working.findIndex((t) => t.id === parentTaskId);
            working.splice(targetIdx, 0, newGroup); // group sits where the target was
            working.splice(targetIdx + 2, 0, draggedTask); // task right after the target
            createdGroupId = newGroupId;
            return { tasks: working };
          }

          // --- make-parent (leaf → group) OR parent is already a group. ---
          let working = tasks.map((t) =>
            t.id === parentTaskId && !t.isGroup ? { ...t, isGroup: true } : t,
          );
          working = working.map((t) =>
            t.id === taskId ? { ...t, parentId: parentTaskId! } : t,
          );
          working = placeInsideParent(working, taskId, parentTaskId!);
          return { tasks: working };
        });

        const updated = result.data.tasks.find((t) => t.id === taskId);
        const parentTask = updated?.parentId
          ? result.data.tasks.find((t) => t.id === updated.parentId)
          : undefined;
        return ok({
          taskId,
          parentId: updated?.parentId ?? null,
          ...(createdGroupId ? { createdGroupId } : {}),
          movedTask: updated ? serializeTask(updated) : null,
          parentGroup: parentTask ? serializeTask(parentTask) : null,
          totalTasks: result.data.tasks.length,
        });
      }),
  );

  server.registerTool(
    'create_task_group',
    {
      title: 'Create a task group (parent) from existing tasks',
      annotations: { destructiveHint: true },
      description:
        'Create a NEW group (parent) task and move one or more existing tasks into it as subtasks. Use this for "group these tasks under a phase called X" or "create a group/phase". ' +
        'A group is a summary bar whose start/duration/progress are DERIVED from its subtasks — you do not set those. Grouping is INDEPENDENT from dependencies. ' +
        'Requires at least one childTaskId (a group is defined by its children; empty groups are not kept). ' +
        'Optionally nest the new group itself under `parentTaskId` (which is promoted to a group if it was a normal task). Resolve ids via get_project / list_tasks_by_filter first.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        title: z.string().min(1).max(200).describe('User-visible title for the new group.'),
        childTaskIds: z
          .array(z.string())
          .min(1)
          .describe('Ids of existing tasks to move into the new group as subtasks. At least one.'),
        parentTaskId: z
          .string()
          .optional()
          .describe('Optional: id of a task under which to nest the new group itself.'),
        color: colorSchema.optional(),
      },
    },
    async ({ projectId, title, childTaskIds, parentTaskId, color }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const newGroupId = crypto.randomUUID();

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const tasks = project.data.tasks;
          const byId = new Map(tasks.map((t) => [t.id, t]));

          const childIds = Array.from(new Set(childTaskIds));
          for (const cid of childIds) {
            if (!byId.has(cid)) throw new Error(`Child task ${cid} not found in project ${projectId}`);
          }

          let parentIdForGroup: string | undefined;
          if (parentTaskId) {
            if (!byId.has(parentTaskId)) {
              throw new Error(`Parent task ${parentTaskId} not found in project ${projectId}`);
            }
            if (childIds.includes(parentTaskId)) {
              throw new Error('parentTaskId cannot also be one of childTaskIds.');
            }
            for (const cid of childIds) {
              if (isDescendant(tasks, parentTaskId, cid)) {
                throw new Error(
                  `Cannot nest the new group under ${parentTaskId}: ${cid} is one of its ancestors (cycle).`,
                );
              }
            }
            parentIdForGroup = parentTaskId;
          }

          const group: RawTask = {
            id: newGroupId,
            title: title.trim(),
            start: todayMidnight(),
            duration: DEFAULT_TASK_DURATION_DAYS,
            progress: 0,
            color: color ?? DEFAULT_TASK_COLOR,
            dependencies: [],
            resourceIds: [],
            tagIds: [],
            isGroup: true,
            ...(parentIdForGroup ? { parentId: parentIdForGroup } : {}),
          };

          const childSet = new Set(childIds);
          const working = tasks
            .filter((t) => !childSet.has(t.id))
            .map((t) =>
              parentIdForGroup && t.id === parentIdForGroup && !t.isGroup
                ? { ...t, isGroup: true }
                : t,
            );
          working.push(group);
          for (const cid of childIds) {
            working.push({ ...byId.get(cid)!, parentId: newGroupId });
          }
          return { tasks: working };
        });

        const group = result.data.tasks.find((t) => t.id === newGroupId);
        const children = result.data.tasks.filter((t) => t.parentId === newGroupId);
        return ok({
          createdGroupId: newGroupId,
          group: group ? serializeTask(group) : null,
          children: children.map(serializeTask),
          totalTasks: result.data.tasks.length,
        });
      }),
  );
}
