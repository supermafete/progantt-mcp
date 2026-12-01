import { Firestore, FieldValue } from 'firebase-admin/firestore';
import { getDb, toIsoDate, toJsDate } from './firestore.js';

export const DEFAULT_TASK_COLOR = '#64748b';
export const DEFAULT_TASK_DURATION_DAYS = 3;

// Same brand palette used by the web UI (constants.ts COLORS). Re-declared
// here to keep the MCP server self-contained — keep in sync if the UI
// palette changes.
export const TAG_COLOR_PALETTE = [
  '#64748b', '#ef4444', '#f97316', '#f59e0b', '#eab308', '#84cc16',
  '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9', '#3b82f6',
  '#6366f1', '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e',
];

export function pickRandomColor(): string {
  return TAG_COLOR_PALETTE[Math.floor(Math.random() * TAG_COLOR_PALETTE.length)];
}

// Milestones use a narrower palette in the web UI (GanttEditor.tsx
// MILESTONE_COLORS). Mirror it here so generated milestones look native.
export const MILESTONE_COLOR_PALETTE = [
  '#ec4899', '#8b5cf6', '#3b82f6', '#10b981', '#f59e0b', '#6366f1', '#06b6d4',
];

export function pickRandomMilestoneColor(): string {
  return MILESTONE_COLOR_PALETTE[Math.floor(Math.random() * MILESTONE_COLOR_PALETTE.length)];
}

export type UserRole = 'editor' | 'viewer';

export interface RawTask {
  id: string;
  title: string;
  start: unknown;
  duration: number;
  progress: number;
  color: string;
  dependencies?: string[];
  resourceIds?: string[];
  tagIds?: string[];
  notes?: string;
  // --- Hierarchy (parent / subtask grouping). Independent from `dependencies`. ---
  parentId?: string; // id of the parent group task; absent => top-level item
  isGroup?: boolean; // true when this task aggregates children (derived summary bar)
  collapsed?: boolean; // group children hidden in the UI when true
}

export interface RawMilestone {
  id: string;
  date: unknown;
  label: string;
  color: string;
}

export interface RawResource {
  id: string;
  name: string;
  initials: string;
  color: string;
}

export interface RawTag {
  id: string;
  name: string;
  color: string;
}

export interface ProjectDoc {
  id: string;
  title: string;
  ownerId: string;
  ownerEmail?: string;
  collaborators: string[];
  permissions?: Record<string, UserRole>;
  updatedAt: Date | null;
  lastUpdatedBy?: string;
  data: {
    tasks: RawTask[];
    milestones: RawMilestone[];
    resources: RawResource[];
    tags: RawTag[];
  };
}

export interface ProjectSummaryView {
  id: string;
  title: string;
  ownerEmail: string | null;
  role: UserRole;
  isOwner: boolean;
  updatedAt: string | null;
  lastUpdatedBy: string | null;
  collaboratorsCount: number;
  taskCount: number;
  milestoneCount: number;
}

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessDeniedError';
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export async function listProjectsForEmail(email: string): Promise<ProjectSummaryView[]> {
  const db = getDb();
  const snap = await db
    .collection('projects')
    .where('collaborators', 'array-contains', email)
    .get();

  return snap.docs
    .map((doc) => projectFromDoc(doc.id, doc.data()))
    .map((project) => summarize(project, email))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/**
 * Create an empty project owned by the calling user.
 *
 * Mirrors the web app's own project creation field for field — same
 * ownerId/ownerEmail/collaborators/permissions shape, same denormalised
 * taskCount/milestoneCount, same createdAt/updatedAt server timestamps — so a
 * project created over MCP is indistinguishable from one created in the web UI.
 * Content is added afterwards through the task/tag/resource/milestone tools.
 *
 * No plan limit: projects are unlimited on every plan. If one comes back, read
 * the plan from users/{uid} here, NOT from Principal.plan — the latter is a
 * snapshot taken when the token was issued, so it can be stale.
 */
export async function createProject(
  title: string,
  uid: string,
  email: string,
): Promise<ProjectSummaryView> {
  const db: Firestore = getDb();

  const data = { tasks: [], milestones: [], resources: [], tags: [] };

  const ref = await db.collection('projects').add({
    title,
    ownerId: uid,
    ownerEmail: email,
    collaborators: [email],
    permissions: { [email]: 'editor' as UserRole },
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
    lastUpdatedBy: email,
    data,
    taskCount: 0,
    milestoneCount: 0,
  });

  // serverTimestamp() resolves after the write, so report the local clock
  // rather than a second read just to echo updatedAt back.
  return summarize(
    {
      id: ref.id,
      title,
      ownerId: uid,
      ownerEmail: email,
      collaborators: [email],
      permissions: { [email]: 'editor' },
      updatedAt: new Date(),
      lastUpdatedBy: email,
      data,
    },
    email,
  );
}

export async function loadProject(projectId: string, email: string): Promise<ProjectDoc> {
  const db: Firestore = getDb();
  const snap = await db.collection('projects').doc(projectId).get();
  if (!snap.exists) {
    throw new NotFoundError(`Project ${projectId} not found`);
  }
  const project = projectFromDoc(snap.id, snap.data() as Record<string, unknown>);
  if (!project.collaborators.includes(email)) {
    throw new AccessDeniedError(`You do not have access to project ${projectId}`);
  }
  return project;
}

export function roleFor(project: ProjectDoc, email: string): UserRole {
  if (project.permissions && project.permissions[email]) {
    return project.permissions[email];
  }
  return project.ownerEmail === email ? 'editor' : 'viewer';
}

function summarize(project: ProjectDoc, email: string): ProjectSummaryView {
  return {
    id: project.id,
    title: project.title,
    ownerEmail: project.ownerEmail ?? null,
    role: roleFor(project, email),
    isOwner: project.ownerEmail === email,
    updatedAt: project.updatedAt ? project.updatedAt.toISOString() : null,
    lastUpdatedBy: project.lastUpdatedBy ?? null,
    collaboratorsCount: project.collaborators.length,
    taskCount: project.data.tasks.length,
    milestoneCount: project.data.milestones.length,
  };
}

function projectFromDoc(id: string, raw: Record<string, unknown>): ProjectDoc {
  const dataRaw = (raw.data ?? {}) as Record<string, unknown>;
  return {
    id,
    title: String(raw.title ?? '(untitled)'),
    ownerId: String(raw.ownerId ?? ''),
    ownerEmail: typeof raw.ownerEmail === 'string' ? raw.ownerEmail : undefined,
    collaborators: Array.isArray(raw.collaborators) ? (raw.collaborators as string[]) : [],
    permissions: (raw.permissions as Record<string, UserRole>) ?? undefined,
    updatedAt: toJsDate(raw.updatedAt),
    lastUpdatedBy: typeof raw.lastUpdatedBy === 'string' ? raw.lastUpdatedBy : undefined,
    data: {
      tasks: Array.isArray(dataRaw.tasks) ? (dataRaw.tasks as RawTask[]) : [],
      milestones: Array.isArray(dataRaw.milestones)
        ? (dataRaw.milestones as RawMilestone[])
        : [],
      resources: Array.isArray(dataRaw.resources) ? (dataRaw.resources as RawResource[]) : [],
      tags: Array.isArray(dataRaw.tags) ? (dataRaw.tags as RawTag[]) : [],
    },
  };
}

export interface SerializedTask {
  id: string;
  title: string;
  start: string | null;
  end: string | null;
  durationDays: number;
  progress: number;
  color: string;
  dependencies: string[];
  resourceIds: string[];
  tagIds: string[];
  notes?: string;
  // Hierarchy — present only when set. A subtask is NOT a dependency.
  parentId?: string;
  isGroup?: boolean;
  collapsed?: boolean;
}

export interface SerializedMilestone {
  id: string;
  date: string | null;
  label: string;
  color: string;
}

export interface SerializedProject {
  id: string;
  title: string;
  ownerEmail: string | null;
  role: UserRole;
  isOwner: boolean;
  updatedAt: string | null;
  lastUpdatedBy: string | null;
  collaborators: string[];
  permissions: Record<string, UserRole>;
  tasks: SerializedTask[];
  milestones: SerializedMilestone[];
  resources: RawResource[];
  tags: RawTag[];
}

export function serializeProject(project: ProjectDoc, email: string): SerializedProject {
  return {
    id: project.id,
    title: project.title,
    ownerEmail: project.ownerEmail ?? null,
    role: roleFor(project, email),
    isOwner: project.ownerEmail === email,
    updatedAt: project.updatedAt ? project.updatedAt.toISOString() : null,
    lastUpdatedBy: project.lastUpdatedBy ?? null,
    collaborators: project.collaborators,
    permissions: project.permissions ?? {},
    tasks: project.data.tasks.map(serializeTask),
    milestones: project.data.milestones.map(serializeMilestone),
    resources: project.data.resources,
    tags: project.data.tags,
  };
}

export function serializeTask(task: RawTask): SerializedTask {
  const start = toJsDate(task.start);
  const end = start ? new Date(start.getTime() + task.duration * 24 * 60 * 60 * 1000) : null;
  return {
    id: task.id,
    title: task.title,
    start: start ? start.toISOString() : null,
    end: end ? end.toISOString() : null,
    durationDays: task.duration,
    progress: task.progress,
    color: task.color,
    dependencies: task.dependencies ?? [],
    resourceIds: task.resourceIds ?? [],
    tagIds: task.tagIds ?? [],
    notes: task.notes,
    ...(task.parentId ? { parentId: task.parentId } : {}),
    ...(task.isGroup ? { isGroup: true } : {}),
    ...(task.collapsed ? { collapsed: true } : {}),
  };
}

export function serializeMilestone(m: RawMilestone): SerializedMilestone {
  return {
    id: m.id,
    date: toIsoDate(m.date),
    label: m.label,
    color: m.color,
  };
}

export function assertCanWrite(project: ProjectDoc, email: string): void {
  if (roleFor(project, email) !== 'editor') {
    throw new AccessDeniedError(
      `You have read-only access to project ${project.id}. Editor role required.`,
    );
  }
}

/**
 * Coerce a milestone's `date` to a real Date so the admin SDK serializes
 * it to Firestore Timestamp. Existing milestones reloaded from Firestore
 * may carry Timestamp objects; new ones from tools may carry ISO strings.
 */
export function normalizeMilestoneForWrite(m: RawMilestone): RawMilestone {
  return {
    id: m.id,
    date: toJsDate(m.date) ?? new Date(),
    label: m.label,
    color: m.color,
  };
}

/**
 * Normalize a task object so it can be written back to Firestore. The admin
 * SDK serializes Date → Timestamp on write, so we coerce `start` to a real
 * Date and ensure array fields exist.
 */
export function normalizeTaskForWrite(task: RawTask): RawTask {
  const start = toJsDate(task.start) ?? new Date();
  return {
    id: task.id,
    title: task.title,
    start,
    duration: task.duration,
    progress: task.progress,
    color: task.color,
    dependencies: Array.isArray(task.dependencies) ? [...task.dependencies] : [],
    resourceIds: Array.isArray(task.resourceIds) ? [...task.resourceIds] : [],
    tagIds: Array.isArray(task.tagIds) ? [...task.tagIds] : [],
    ...(task.notes !== undefined ? { notes: task.notes } : {}),
    // Preserve hierarchy. Omit `parentId` entirely when top-level — Firestore
    // rejects `undefined`/`null`. Only write isGroup/collapsed when true so an
    // emptied group (reverted to a leaf) doesn't keep stale flags.
    ...(task.parentId ? { parentId: task.parentId } : {}),
    ...(task.isGroup ? { isGroup: true } : {}),
    ...(task.collapsed ? { collapsed: true } : {}),
  };
}

// --- Task hierarchy (parent / subtask grouping) ---
// Ported from the web UI (utils.ts) so the MCP server maintains the exact same
// invariants. A group is a SUMMARY bar: its start/duration/progress are derived
// from its children — never stored independently. Hierarchy is completely
// independent from `dependencies` (a subtask is not a dependency).

// DST-safe calendar-day add (mirrors date-fns addDays used by the web UI).
function addDays(date: Date, days: number): Date {
  const d = new Date(date.getTime());
  d.setDate(d.getDate() + days);
  return d;
}

function daysBetween(later: Date, earlier: Date): number {
  return Math.round((later.getTime() - earlier.getTime()) / (24 * 60 * 60 * 1000));
}

// Direct children of a group, in flat-array order.
export function getChildren(tasks: RawTask[], parentId: string): RawTask[] {
  return tasks.filter((t) => t.parentId === parentId);
}

// All descendant ids of a task (children, grandchildren, …). Loop-safe.
export function getDescendantIds(tasks: RawTask[], id: string): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.parentId) {
      const arr = childrenByParent.get(t.parentId) || [];
      arr.push(t.id);
      childrenByParent.set(t.parentId, arr);
    }
  }
  const result: string[] = [];
  const stack = [...(childrenByParent.get(id) || [])];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    result.push(cur);
    for (const c of childrenByParent.get(cur) || []) stack.push(c);
  }
  return result;
}

// True when `nodeId` sits somewhere under `maybeAncestorId` — the reparent cycle
// guard (you can't nest a group into one of its own descendants).
export function isDescendant(tasks: RawTask[], nodeId: string, maybeAncestorId: string): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  let cur = byId.get(nodeId);
  const seen = new Set<string>();
  while (cur?.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.parentId === maybeAncestorId) return true;
    cur = byId.get(cur.parentId);
  }
  return false;
}

// Any group left with no children reverts to a normal leaf (strip isGroup/collapsed).
export function dropEmptyGroups(tasks: RawTask[]): RawTask[] {
  return tasks.map((t) => {
    if (t.isGroup && getChildren(tasks, t.id).length === 0) {
      const { isGroup, collapsed, ...rest } = t;
      return rest;
    }
    return t;
  });
}

// Recompute every group's derived start/duration/progress from its children,
// deepest-first so nested rollups are already up to date for their parents.
// Progress is the duration-weighted average, rounded. Group leaves with no
// children get progress 0. Returns a new array. Mirrors utils.ts recomputeGroups.
export function recomputeGroups(tasks: RawTask[]): RawTask[] {
  const byId = new Map(tasks.map((t) => [t.id, { ...t }]));
  const childrenByParent = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.parentId) {
      const arr = childrenByParent.get(t.parentId) || [];
      arr.push(t.id);
      childrenByParent.set(t.parentId, arr);
    }
  }

  const depthOf = (id: string): number => {
    let d = 0;
    let cur = byId.get(id);
    const seen = new Set<string>();
    while (cur?.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      d++;
      cur = byId.get(cur.parentId);
    }
    return d;
  };

  const groupIds = tasks.filter((t) => t.isGroup).map((t) => t.id);
  groupIds.sort((a, b) => depthOf(b) - depthOf(a));

  for (const gid of groupIds) {
    const group = byId.get(gid)!;
    const children = (childrenByParent.get(gid) || [])
      .map((cid) => byId.get(cid)!)
      .filter(Boolean);
    if (children.length === 0) {
      group.progress = 0;
      continue;
    }
    let minStart = toJsDate(children[0].start) ?? new Date();
    let maxEnd = addDays(minStart, children[0].duration);
    let weightedProgress = 0;
    let totalDuration = 0;
    for (const c of children) {
      const cs = toJsDate(c.start) ?? new Date();
      if (cs < minStart) minStart = cs;
      const end = addDays(cs, c.duration);
      if (end > maxEnd) maxEnd = end;
      const d = Math.max(0, c.duration);
      weightedProgress += (c.progress || 0) * d;
      totalDuration += d;
    }
    group.start = new Date(minStart);
    group.duration = Math.max(1, daysBetween(maxEnd, minStart));
    group.progress = totalDuration > 0 ? Math.round(weightedProgress / totalDuration) : 0;
  }

  return tasks.map((t) => byId.get(t.id)!);
}

export interface ProjectDataPatch {
  tasks?: RawTask[];
  tags?: RawTag[];
  resources?: RawResource[];
  milestones?: RawMilestone[];
}

/**
 * Atomically mutate any subset of a project's data (tasks / tags /
 * resources / milestones). The transaction re-reads the project to
 * re-check editor role at write time (defense against role changes
 * between the tool's initial read and its commit).
 *
 * `mutate` receives the loaded project and returns the fields it wants to
 * replace. Fields not returned are left untouched.
 */
export async function saveProjectData(
  projectId: string,
  email: string,
  mutate: (project: ProjectDoc) => ProjectDataPatch,
): Promise<ProjectDoc> {
  const db: Firestore = getDb();
  const ref = db.collection('projects').doc(projectId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new NotFoundError(`Project ${projectId} not found`);
    const project = projectFromDoc(snap.id, snap.data() as Record<string, unknown>);
    if (!project.collaborators.includes(email)) {
      throw new AccessDeniedError(`You do not have access to project ${projectId}`);
    }
    assertCanWrite(project, email);

    const patch = mutate(project);
    const update: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
      lastUpdatedBy: email,
    };

    if (patch.tasks) {
      // Keep group summary bars derived and revert emptied groups to leaves —
      // exactly what the web UI does after every task mutation. Order matters:
      // drop empty groups first so recompute skips them.
      const grouped = recomputeGroups(dropEmptyGroups(patch.tasks));
      const next = grouped.map(normalizeTaskForWrite);
      update['data.tasks'] = next;
      // Top-level mirror of the array length, kept in sync by every writer of
      // project content. Reported under a field projection wherever an
      // aggregate listing is needed, so it never has to download data.tasks
      // just to count it.
      update['taskCount'] = next.length;
      project.data.tasks = next;
    }
    if (patch.tags) {
      update['data.tags'] = patch.tags;
      project.data.tags = patch.tags;
    }
    if (patch.resources) {
      update['data.resources'] = patch.resources;
      project.data.resources = patch.resources;
    }
    if (patch.milestones) {
      const next = patch.milestones.map(normalizeMilestoneForWrite);
      update['data.milestones'] = next;
      update['milestoneCount'] = next.length;
      project.data.milestones = next;
    }

    // Cast through the admin SDK's loose update signature.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await tx.update(ref, update as any);
    return project;
  });
}

/**
 * Compute initials the same way the web UI does (utils.ts getInitials):
 * 1 word → first 2 chars uppercased; 2+ words → first letter of first
 * two words uppercased.
 */
export function getInitials(name: string): string {
  if (!name) return '';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].substring(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/**
 * Resolve a list of resource names to ids inside a project, creating any
 * resource that doesn't yet exist (case-insensitive match on name).
 * Initials are auto-derived from the name; color is random from the
 * brand palette.
 */
export function resolveResourceNames(
  names: string[],
  existing: RawResource[],
): { resourceIds: string[]; createdResources: RawResource[]; nextResources: RawResource[] } {
  const byLower = new Map(existing.map((r) => [r.name.trim().toLowerCase(), r]));
  const created: RawResource[] = [];
  const resourceIds: string[] = [];

  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    let resource = byLower.get(key);
    if (!resource) {
      resource = {
        id: globalThis.crypto.randomUUID(),
        name,
        initials: getInitials(name),
        color: pickRandomColor(),
      };
      byLower.set(key, resource);
      created.push(resource);
    }
    if (!resourceIds.includes(resource.id)) resourceIds.push(resource.id);
  }

  return { resourceIds, createdResources: created, nextResources: [...existing, ...created] };
}

/**
 * Resolve a list of tag names to ids inside a project, creating any tag
 * that doesn't yet exist (case-insensitive match on name). Returns the
 * resolved id list, the new tags created (if any), and the full updated
 * tag list to write back.
 */
export function resolveTagNames(
  names: string[],
  existing: RawTag[],
): { tagIds: string[]; createdTags: RawTag[]; nextTags: RawTag[] } {
  const byLower = new Map(existing.map((t) => [t.name.trim().toLowerCase(), t]));
  const created: RawTag[] = [];
  const tagIds: string[] = [];

  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    let tag = byLower.get(key);
    if (!tag) {
      tag = {
        id: globalThis.crypto.randomUUID(),
        name,
        color: pickRandomColor(),
      };
      byLower.set(key, tag);
      created.push(tag);
    }
    if (!tagIds.includes(tag.id)) tagIds.push(tag.id);
  }

  return { tagIds, createdTags: created, nextTags: [...existing, ...created] };
}

interface GraphNode {
  id: string;
  dependencies: string[];
}

/**
 * Returns the cycle path if any cycle is detected, otherwise an empty array.
 * Dependencies pointing to non-existent ids are ignored (treated as dangling
 * edges, not cycles).
 */
export function detectCycle(nodes: GraphNode[]): string[] {
  const map = new Map(nodes.map((n) => [n.id, n.dependencies] as const));
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  for (const n of nodes) color.set(n.id, WHITE);
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    color.set(id, GRAY);
    stack.push(id);
    const deps = map.get(id) ?? [];
    for (const dep of deps) {
      if (!map.has(dep)) continue;
      const c = color.get(dep);
      if (c === GRAY) {
        const cycleStart = stack.indexOf(dep);
        return stack.slice(cycleStart >= 0 ? cycleStart : 0).concat(dep);
      }
      if (c === WHITE) {
        const sub = visit(dep);
        if (sub) return sub;
      }
    }
    color.set(id, BLACK);
    stack.pop();
    return null;
  };

  for (const n of nodes) {
    if (color.get(n.id) === WHITE) {
      const cycle = visit(n.id);
      if (cycle) return cycle;
    }
  }
  return [];
}
