import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import {
  listProjectsForEmail,
  loadProject,
  serializeProject,
  serializeTask,
  detectCycle,
  RawTask,
} from '../projects.js';
import { toJsDate } from '../firestore.js';
import { ok, withErrorMapping } from './result.js';

function hasAnyUnresolved(u: {
  tagNames?: string[];
  tagIds?: string[];
  resourceNames?: string[];
  resourceIds?: string[];
}) {
  return Boolean(
    u.tagNames?.length || u.tagIds?.length || u.resourceNames?.length || u.resourceIds?.length,
  );
}

export function registerReadTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      annotations: { readOnlyHint: true },
      description:
        'Returns every Progantt project (Gantt chart) the authenticated user has access to, as owner or collaborator, with high-level metadata. Use it when the user refers to one of their Progantt projects by title, to map that title to its `id` — the user never sees the id, only the title.',
      inputSchema: {},
    },
    async () =>
      withErrorMapping(async () => {
        const projects = await listProjectsForEmail(principal.email);
        return ok({ projects });
      }),
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      annotations: { readOnlyHint: true },
      description:
        'Returns the full content of a single Progantt project: tasks (with id + title), milestones, resources (with id + name), tags (with id + name), collaborators, and the calling user role. Use this to enumerate task/resource/tag IDs you will need for mutating tools — never guess an id from a title.',
      inputSchema: {
        projectId: z.string().min(1).describe('The project id, as returned by list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async () => {
        const project = await loadProject(projectId, principal.email);
        return ok(serializeProject(project, principal.email));
      }),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      annotations: { readOnlyHint: true },
      description:
        'Returns every task of a Progantt project in a compact form (id, title, start, end, duration, progress, dependencies, resourceIds, tagIds, and hierarchy fields parentId/isGroup/collapsed when set). Use this to give the agent broad context about what is in a project — what is in flight, what is blocked on what, who is doing what — before deciding on any specific action. For the nested parent/subtask structure use get_task_tree; for matching a single task by name use list_tasks_by_filter with textSearch.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async () => {
        const project = await loadProject(projectId, principal.email);
        return ok({
          projectId: project.id,
          title: project.title,
          taskCount: project.data.tasks.length,
          tasks: project.data.tasks.map(serializeTask),
        });
      }),
  );

  server.registerTool(
    'list_tasks_by_filter',
    {
      title: 'List tasks by filter',
      annotations: { readOnlyHint: true },
      description:
        'Returns tasks of a Progantt project that match the given filters. All filters are optional and combined with AND. Primary use: resolve a task TITLE the user mentioned to its `id` by passing `textSearch` with a distinctive substring. Use `tagNames` / `resourceNames` to filter by tag or resource without resolving ids first. If multiple tasks match, ASK the user to disambiguate before mutating.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        tagIds: z.array(z.string()).optional().describe('Match tasks that include any of these tag ids'),
        tagNames: z
          .array(z.string())
          .optional()
          .describe(
            'Match tasks that include any tag whose name matches (case-insensitive). Use this when the user said "tasks tagged X" without you knowing the tag id.',
          ),
        resourceIds: z
          .array(z.string())
          .optional()
          .describe('Match tasks assigned to any of these resource ids'),
        resourceNames: z
          .array(z.string())
          .optional()
          .describe(
            'Match tasks assigned to any resource whose name matches (case-insensitive). Use this when the user said "tasks assigned to X" without you knowing the resource id.',
          ),
        fromDate: z
          .string()
          .optional()
          .describe('ISO date — keep tasks whose end date is on or after this'),
        toDate: z
          .string()
          .optional()
          .describe('ISO date — keep tasks whose start date is on or before this'),
        minProgress: z.number().min(0).max(100).optional(),
        maxProgress: z.number().min(0).max(100).optional(),
        textSearch: z
          .string()
          .optional()
          .describe('Case-insensitive substring match against task title'),
      },
    },
    async (args) =>
      withErrorMapping(async () => {
        const project = await loadProject(args.projectId, principal.email);
        const from = args.fromDate ? new Date(args.fromDate) : null;
        const to = args.toDate ? new Date(args.toDate) : null;
        const text = args.textSearch?.toLowerCase().trim() ?? '';

        // Diagnostics: track filter terms the project does not know about.
        // These are the most common reason for matchCount=0 — surface them
        // so the calling agent can self-correct or explain to the user.
        const unresolved: {
          tagNames?: string[];
          tagIds?: string[];
          resourceNames?: string[];
          resourceIds?: string[];
        } = {};

        let tagNameIds: Set<string> | null = null;
        if (args.tagNames?.length) {
          const tagByLower = new Map(
            project.data.tags.map((t) => [t.name.trim().toLowerCase(), t.id] as const),
          );
          tagNameIds = new Set();
          const missing: string[] = [];
          for (const name of args.tagNames) {
            const id = tagByLower.get(name.trim().toLowerCase());
            if (id) tagNameIds.add(id);
            else missing.push(name);
          }
          if (missing.length) unresolved.tagNames = missing;
        }

        let resourceNameIds: Set<string> | null = null;
        if (args.resourceNames?.length) {
          const resByLower = new Map(
            project.data.resources.map((r) => [r.name.trim().toLowerCase(), r.id] as const),
          );
          resourceNameIds = new Set();
          const missing: string[] = [];
          for (const name of args.resourceNames) {
            const id = resByLower.get(name.trim().toLowerCase());
            if (id) resourceNameIds.add(id);
            else missing.push(name);
          }
          if (missing.length) unresolved.resourceNames = missing;
        }

        if (args.tagIds?.length) {
          const known = new Set(project.data.tags.map((t) => t.id));
          const missing = args.tagIds.filter((id) => !known.has(id));
          if (missing.length) unresolved.tagIds = missing;
        }

        if (args.resourceIds?.length) {
          const known = new Set(project.data.resources.map((r) => r.id));
          const missing = args.resourceIds.filter((id) => !known.has(id));
          if (missing.length) unresolved.resourceIds = missing;
        }

        const matched = project.data.tasks.filter((t: RawTask) => {
          if (args.tagIds?.length) {
            const tagIds = t.tagIds ?? [];
            if (!args.tagIds.some((id) => tagIds.includes(id))) return false;
          }
          if (tagNameIds) {
            const tagIds = t.tagIds ?? [];
            if (!tagIds.some((id) => tagNameIds!.has(id))) return false;
          }
          if (args.resourceIds?.length) {
            const resIds = t.resourceIds ?? [];
            if (!args.resourceIds.some((id) => resIds.includes(id))) return false;
          }
          if (resourceNameIds) {
            const resIds = t.resourceIds ?? [];
            if (!resIds.some((id) => resourceNameIds!.has(id))) return false;
          }
          if (args.minProgress !== undefined && t.progress < args.minProgress) return false;
          if (args.maxProgress !== undefined && t.progress > args.maxProgress) return false;
          if (text && !t.title.toLowerCase().includes(text)) return false;
          if (from || to) {
            const start = toJsDate(t.start);
            if (!start) return false;
            const end = new Date(start.getTime() + t.duration * 24 * 60 * 60 * 1000);
            if (from && end < from) return false;
            if (to && start > to) return false;
          }
          return true;
        });

        // If everything was filtered out and we have unresolved terms, that's
        // almost certainly the cause — flag it explicitly.
        const hint =
          matched.length === 0 && hasAnyUnresolved(unresolved)
            ? 'No tasks matched. Some filter values are not present in the project (see `unresolved`). Use list_tags / get_project to see what actually exists, or drop the unknown filter.'
            : undefined;

        return ok({
          projectId: project.id,
          totalTasks: project.data.tasks.length,
          matchCount: matched.length,
          appliedFilters: {
            ...(args.textSearch ? { textSearch: args.textSearch } : {}),
            ...(args.tagNames?.length ? { tagNames: args.tagNames } : {}),
            ...(args.tagIds?.length ? { tagIds: args.tagIds } : {}),
            ...(args.resourceNames?.length ? { resourceNames: args.resourceNames } : {}),
            ...(args.resourceIds?.length ? { resourceIds: args.resourceIds } : {}),
            ...(args.fromDate ? { fromDate: args.fromDate } : {}),
            ...(args.toDate ? { toDate: args.toDate } : {}),
            ...(args.minProgress !== undefined ? { minProgress: args.minProgress } : {}),
            ...(args.maxProgress !== undefined ? { maxProgress: args.maxProgress } : {}),
          },
          ...(hasAnyUnresolved(unresolved) ? { unresolved } : {}),
          ...(hint ? { hint } : {}),
          tasks: matched.map(serializeTask),
        });
      }),
  );

  server.registerTool(
    'get_dependency_graph',
    {
      title: 'Get dependency graph',
      annotations: { readOnlyHint: true },
      description:
        'Returns the dependency graph of a Progantt project: for each task, the tasks it depends on and the tasks that depend on it, plus `danglingDependencyIds` (dependencies pointing at tasks that no longer exist) and whether the graph contains a cycle. Use it when the user asks what blocks what, about the critical path or ordering, or to check dependencies before rescheduling.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async () => {
        const project = await loadProject(projectId, principal.email);
        const tasks = project.data.tasks;
        const ids = new Set(tasks.map((t) => t.id));

        const nodes = tasks.map((t) => {
          const deps = (t.dependencies ?? []).filter((d) => ids.has(d));
          const dangling = (t.dependencies ?? []).filter((d) => !ids.has(d));
          return {
            id: t.id,
            title: t.title,
            dependencies: deps,
            danglingDependencyIds: dangling,
          };
        });

        const dependents = new Map<string, string[]>();
        for (const node of nodes) {
          for (const dep of node.dependencies) {
            const list = dependents.get(dep) ?? [];
            list.push(node.id);
            dependents.set(dep, list);
          }
        }

        const cycle = detectCycle(nodes);

        return ok({
          projectId: project.id,
          taskCount: tasks.length,
          nodes: nodes.map((n) => ({
            ...n,
            dependents: dependents.get(n.id) ?? [],
          })),
          cycleDetected: cycle.length > 0,
          cyclePath: cycle,
        });
      }),
  );

  server.registerTool(
    'get_resource_load',
    {
      title: 'Get resource load',
      annotations: { readOnlyHint: true },
      description:
        'Returns, for each resource of a Progantt project, how many tasks it is assigned to and the total person-days they add up to. An optional date window counts only the part of each task that overlaps it. Use it when the user asks who is overloaded or available, or how work is spread across people or teams.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        fromDate: z.string().optional().describe('ISO date — only count overlap with this start'),
        toDate: z.string().optional().describe('ISO date — only count overlap with this end'),
      },
    },
    async ({ projectId, fromDate, toDate }) =>
      withErrorMapping(async () => {
        const project = await loadProject(projectId, principal.email);
        const from = fromDate ? new Date(fromDate) : null;
        const to = toDate ? new Date(toDate) : null;
        const dayMs = 24 * 60 * 60 * 1000;

        const load = new Map<string, { taskCount: number; totalDays: number }>();
        for (const r of project.data.resources) {
          load.set(r.id, { taskCount: 0, totalDays: 0 });
        }

        for (const t of project.data.tasks) {
          const start = toJsDate(t.start);
          if (!start) continue;
          const end = new Date(start.getTime() + t.duration * dayMs);
          const overlapStart = from ? (start < from ? from : start) : start;
          const overlapEnd = to ? (end > to ? to : end) : end;
          const overlapDays = Math.max(
            0,
            (overlapEnd.getTime() - overlapStart.getTime()) / dayMs,
          );
          if (overlapDays === 0) continue;

          for (const rid of t.resourceIds ?? []) {
            const entry = load.get(rid) ?? { taskCount: 0, totalDays: 0 };
            entry.taskCount += 1;
            entry.totalDays += overlapDays;
            load.set(rid, entry);
          }
        }

        const resources = project.data.resources.map((r) => {
          const entry = load.get(r.id) ?? { taskCount: 0, totalDays: 0 };
          return {
            resourceId: r.id,
            name: r.name,
            initials: r.initials,
            taskCount: entry.taskCount,
            totalDays: Number(entry.totalDays.toFixed(2)),
          };
        });

        return ok({ projectId: project.id, window: { from: fromDate ?? null, to: toDate ?? null }, resources });
      }),
  );

  server.registerTool(
    'get_task_tree',
    {
      title: 'Get task tree (hierarchy)',
      annotations: { readOnlyHint: true },
      description:
        'Returns the tasks of a Progantt project as a NESTED tree following the parent/subtask hierarchy (each node has its subtasks under `children`, plus `depth`). Use this to see which tasks are groups, what their subtasks are, and how deep the nesting goes — BEFORE nesting, un-nesting, or deleting groups. Groups (`isGroup: true`) are summary bars whose start/duration/progress are derived from their subtasks. This hierarchy is INDEPENDENT from dependencies.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async () => {
        const project = await loadProject(projectId, principal.email);
        const tasks = project.data.tasks;
        const ids = new Set(tasks.map((t) => t.id));

        // Group children by parent; a task whose parent is missing is treated as a root.
        const childrenByParent = new Map<string | undefined, RawTask[]>();
        for (const t of tasks) {
          const key = t.parentId && ids.has(t.parentId) ? t.parentId : undefined;
          const arr = childrenByParent.get(key) || [];
          arr.push(t);
          childrenByParent.set(key, arr);
        }

        const seen = new Set<string>();
        const build = (parentKey: string | undefined, depth: number): unknown[] =>
          (childrenByParent.get(parentKey) || []).map((t) => {
            if (seen.has(t.id)) return { ...serializeTask(t), depth, children: [] };
            seen.add(t.id);
            const children = t.isGroup ? build(t.id, depth + 1) : [];
            return {
              ...serializeTask(t),
              depth,
              childCount: children.length,
              children,
            };
          });

        return ok({
          projectId: project.id,
          title: project.title,
          taskCount: tasks.length,
          tree: build(undefined, 0),
        });
      }),
  );
}

