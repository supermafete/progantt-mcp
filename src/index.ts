import express, { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { authMiddleware, Principal } from './auth.js';
import { recordFirstWrite, recordToolUse, ToolOutcome } from './usage.js';
import { mcpResourceUrl, oauthIssuer } from './oauth/config.js';
import {
  approveHandler,
  authorizationRequestHandler,
  oauthProvider,
  SUPPORTED_SCOPES,
} from './oauth/index.js';
import { registerReadTools } from './tools/index.js';
import { registerProjectTools } from './tools/project.js';
import { registerMutationTools, registerBulkTaskTool } from './tools/mutations.js';
import { registerHierarchyTools } from './tools/hierarchy.js';
import { registerTagTools } from './tools/tags.js';
import { registerResourceTools } from './tools/resources.js';
import { registerMilestoneTools } from './tools/milestones.js';

const PORT = Number(process.env.PORT ?? 8080);
const SERVER_NAME = 'progantt';
const SERVER_VERSION = process.env.SERVER_VERSION ?? '0.1.0';

const app = express();

// Cloud Run terminates TLS in front of us. Without this, Express reports the
// request as http:// and any absolute URL we derive from it is wrong.
app.set('trust proxy', true);

const mcpJson = express.json({ limit: '1mb' });

app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true, service: SERVER_NAME, version: SERVER_VERSION });
});

// ----- OAuth 2.1 authorization server ---------------------------------------
// mcpAuthRouter must be mounted at the application root. It owns /authorize,
// /token, /register (DCR), /revoke and both discovery documents:
//   /.well-known/oauth-authorization-server        (RFC 8414)
//   /.well-known/oauth-protected-resource/mcp      (RFC 9728, path-specific
//                                                   because the resource is
//                                                   https://…/mcp)
// It parses its own request bodies, so express.json stays scoped to the MCP
// routes below. All of these endpoints are public by design — the client has
// no token yet.

app.use(
  mcpAuthRouter({
    provider: oauthProvider,
    issuerUrl: oauthIssuer(),
    resourceServerUrl: mcpResourceUrl(),
    scopesSupported: [...SUPPORTED_SCOPES],
    resourceName: SERVER_NAME,
  }),
);

// The browser half of the flow, served for the consent screen on the SPA.
app.options('/oauth/request', authorizationRequestHandler);
app.get('/oauth/request', authorizationRequestHandler);
app.options('/oauth/approve', approveHandler);
app.post('/oauth/approve', mcpJson, approveHandler);

// ----- Streamable HTTP transport (modern MCP spec) ---------------------------
// One endpoint at /mcp handles POST (JSON-RPC) and GET (SSE upgrade).

app.post('/mcp', mcpJson, authMiddleware, async (req, res) => {
  await handleStreamable(req, res);
});

app.get('/mcp', mcpJson, authMiddleware, async (req, res) => {
  await handleStreamable(req, res);
});

app.delete('/mcp', mcpJson, authMiddleware, async (_req, res) => {
  // Stateless mode → no persistent session to delete. Acknowledge so well-
  // behaved clients that emit DELETE on close don't see an error.
  res.status(204).end();
});

async function handleStreamable(req: Request, res: Response) {
  const principal = req.principal;
  if (!principal) {
    res.status(500).json({ error: 'Principal not attached after auth' });
    return;
  }

  const server = buildServerForPrincipal(principal);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('Streamable HTTP request failed', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal MCP error' },
        id: null,
      });
    }
  }
}

// ----- Legacy SSE transport (LM Studio, older MCP clients) -------------------
// Two endpoints: GET /sse opens the SSE stream, POST /messages?sessionId=...
// delivers JSON-RPC messages. Sessions live in memory keyed by sessionId.
// NOTE: this map is per-instance. The deployment is pinned to a single
// instance for that reason. When raising the cap, swap this for a shared
// store (Memorystore / Pub-Sub) and add session affinity.

interface SseSession {
  transport: SSEServerTransport;
  server: McpServer;
  uid: string;
  tokenId: string;
}
const sseSessions = new Map<string, SseSession>();

app.get('/sse', authMiddleware, async (req, res) => {
  const principal = req.principal;
  if (!principal) {
    res.status(500).json({ error: 'Principal not attached after auth' });
    return;
  }

  const transport = new SSEServerTransport('/messages', res);
  const server = buildServerForPrincipal(principal);

  sseSessions.set(transport.sessionId, {
    transport,
    server,
    uid: principal.uid,
    tokenId: principal.tokenId,
  });

  const cleanup = () => {
    sseSessions.delete(transport.sessionId);
    transport.close().catch(() => {});
    server.close().catch(() => {});
  };
  res.on('close', cleanup);

  try {
    await server.connect(transport);
  } catch (err) {
    console.error('SSE connect failed', err);
    cleanup();
    if (!res.headersSent) res.status(500).end();
  }
});

app.post('/messages', mcpJson, authMiddleware, async (req, res) => {
  const principal = req.principal;
  if (!principal) {
    res.status(500).json({ error: 'Principal not attached after auth' });
    return;
  }

  const sessionId = String(req.query.sessionId ?? '');
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId query parameter is required' });
    return;
  }

  const session = sseSessions.get(sessionId);
  if (!session) {
    res.status(404).json({ error: 'Session not found or expired' });
    return;
  }
  if (session.uid !== principal.uid) {
    res.status(403).json({ error: 'Session does not belong to this token' });
    return;
  }

  try {
    await session.transport.handlePostMessage(req, res, req.body);
  } catch (err) {
    console.error('SSE handlePostMessage failed', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal MCP error' },
        id: null,
      });
    }
  }
});

const SERVER_INSTRUCTIONS = `Progantt is a Gantt chart manager. These tools read and change the
user's Progantt projects only; use them when the request is about
Progantt. The end user only ever sees titles
(project titles, task titles, tag names, resource names). Internal IDs are
opaque uuids that are NEVER shown in the UI — the user does not know them
and cannot tell you one.

DATA MODEL (the JSON shape behind every project)

  Project = {
    id, title, ownerEmail, role, isOwner, updatedAt, lastUpdatedBy,
    collaborators: string[],
    permissions: { [email]: "editor" | "viewer" },
    tasks:        Task[],
    milestones:   Milestone[],
    resources:    Resource[],
    tags:         Tag[],
  }

  Task = {
    id:            string (uuid),
    title:         string,
    start:         ISO date,
    end:           ISO date (computed = start + durationDays),
    durationDays:  integer ≥ 1,
    progress:      number 0-100,
    color:         hex string (#rrggbb),
    dependencies: string[]   // task ids that must finish first
    resourceIds:  string[]   // ids from project.resources
    tagIds:       string[]   // ids from project.tags
    notes?:       string,
    parentId?:    string,    // id of the parent group => this task is a SUBTASK
    isGroup?:     boolean,    // true => summary/parent bar; dates & progress DERIVED from subtasks
    collapsed?:   boolean,    // group's subtasks hidden in the UI (purely visual)
  }

  Milestone = { id, date: ISO, label, color }
  Resource  = { id, name, initials, color }
  Tag       = { id, name, color }

⚠ All tool arguments must be STRICT JSON. No // or /* */ comments, no
trailing commas, no JS-style expressions. If you want to annotate a
choice, do it in your reply to the user — never inside the JSON args
sent to a tool.

⚠ BATCH CHANGES INTO ONE CALL. update_task accepts ALL editable fields
at once — title, start, durationDays, progress, color, dependencies,
notes, collapsed, tagIds, tagNames, addTagNames, removeTagNames,
resourceIds, resourceNames, addResourceNames, removeResourceNames.
When the user asks for multiple changes to the same task in one
request ("rename it, set progress to 50, tag as urgent"), send a
single update_task with every field populated. Never call update_task
once per field — that wastes tool calls and creates intermediate
states the user can briefly see in the UI. Same principle for
bulk_add_tasks: prefer one bulk call over many single add_task calls
when creating more than one task.

Always work in two phases:

1. RESOLVE TITLES → IDS before any read or write that targets a specific
   thing. Use:
   - list_projects to map a project title to its projectId.
   - list_tasks_by_filter with textSearch (or get_project) to map a task
     title to its taskId. Use a short distinctive substring of the title.
   - get_project to enumerate tag and resource ids when needed.

2. ACT using the resolved IDs. update_task, delete_task and similar
   mutating tools require the real ids — never invent or guess them.

If the user's title is ambiguous (multiple matches), ask them to
disambiguate by listing the candidates with their titles + a short hint
(owner, dates, etc.) — never pick one silently. If no project or task
matches, say so plainly instead of fabricating an id.

When the user refers to "this task" or "the project I'm in" without
naming it, you do not have view context — ask which project/task they
mean before acting.

TAGS — special handling. Tasks carry tag IDS, but the user only knows
tag NAMES. To assign tags:
- Prefer update_task with addTagNames / removeTagNames / tagNames, or
  tag_tasks for bulk. Both auto-create any tag whose name is not yet
  in the project — you do not need to call add_tag separately.
- Use list_tags to enumerate existing tags before assigning when you
  want to avoid creating near-duplicates ("urgent" vs "Urgent" is
  matched case-insensitively, but "urgent" vs "high-prio" is not).
- Filter tasks by tag with list_tasks_by_filter using tagNames (no need
  to resolve to ids first).

RESOURCES — same pattern as tags. A resource represents a person or
team assigned to a task; it has { id, name, initials, color }. The
user only knows the name. To assign resources:
- Prefer update_task with addResourceNames / removeResourceNames /
  resourceNames, or assign_resources for bulk. Both auto-create any
  resource whose name is not yet in the project (with auto-derived
  initials and a random color) — you do not need to call add_resource
  separately.
- Use list_resources to enumerate existing resources before assigning
  when you want to avoid creating near-duplicates.
- Filter tasks by resource with list_tasks_by_filter using
  resourceNames (no need to resolve to ids first).

MILESTONES — point-in-time markers on the timeline (not tasks). A
milestone is { id, label, date, color } and is independent of tasks
(milestones do not have dependencies, duration, or progress). Use
list_milestones to enumerate. Use add_milestone to create one (label
+ date required). Update with update_milestone (single call carries
all changes). Delete with delete_milestone — prefer milestoneId; if
you only have a label, the call fails when more than one milestone
shares that label, in which case resolve via list_milestones first.

SUBTASKS / GROUPS — the parent/subtask hierarchy. This is COMPLETELY
INDEPENDENT from dependencies:
- A SUBTASK is a smaller task nested inside another (via parentId). A
  DEPENDENCY (task must finish before another) is a different concept.
  NEVER add a dependency to express "put A inside B", and never nest to
  express ordering. If the user says "move A into B", "make A a subtask
  of B", or "group these tasks", that is HIERARCHY — use the tools
  below, not the dependencies field.
- A GROUP (isGroup: true) is a parent/summary bar. Its start, duration
  and progress are DERIVED from its subtasks — you cannot set those on a
  group (update_task rejects it); change the subtasks instead.
- Tools: get_task_tree (see the nested structure), set_task_parent
  (nest one task under another, or un-nest with toTopLevel),
  create_task_group (make a new group from existing tasks), add_task /
  bulk_add_tasks (create tasks already nested via parentTaskId /
  parentTempId), update_task with collapsed (collapse/expand a group).
- ASK THE USER on ambiguous operations — do NOT guess:
  * Nesting a task under a NORMAL task (not already a group): the tool
    returns decisionRequired. Ask whether to make that task the parent
    (it loses its own bar) or wrap both in a NEW group, then re-call
    set_task_parent with onLeafTarget.
  * Deleting a group that HAS subtasks: delete_task returns
    decisionRequired. Ask whether to delete the subtasks too (cascade)
    or keep them by moving them up (promote), then re-call with
    childrenPolicy.

BULK CREATION — when the user wants several tasks added to a Progantt
project (drafting a project, a phase or a workstream in it), use
bulk_add_tasks rather than add_task in a loop: only bulk_add_tasks can
express dependencies between tasks created in the same call.

In a single bulk_add_tasks call you can set, per task: title (required),
tempId, start, durationDays, progress, color, dependencies (referencing
either real task ids OR tempIds from this same call), tagNames and
resourceNames (both auto-created), tagIds, resourceIds, notes,
parentTempId and isGroup. See the bulk_add_tasks tool description for
the full schema and a worked example.

When generating a plan from scratch in a Progantt project (the user
says something like "add the tasks for a SaaS launch to my project"):
- Pick a tempId for every task.
- Use dependencies to express order; you don't need to compute start
  dates manually unless the user asked for specific ones.
- Group related work with tagNames (e.g. "backend", "frontend", "qa").
- Use color to distinguish workstreams (e.g. all backend tasks green).
- Estimate durationDays for each task — don't leave it default.`;

/**
 * Wrap registerTool so every handler reports its usage, and so every tool
 * carries its title inside `annotations` as well. Done here, once, on the way
 * in: the alternative is touching all 27 registrations across seven files and
 * remembering to do it again for the 28th.
 *
 * The title mirror is for the Claude connectors directory: its portal reads
 * `annotations.title` and flags every tool that only has the top-level
 * `title`, although the MCP spec accepts either. Top-level stays the source.
 *
 * Outcome is deliberately coarse — ok or error. withErrorMapping() has already
 * flattened NotFoundError and AccessDeniedError into an isError result by the
 * time the wrapper sees it, and threading the class back out would mean
 * putting a non-protocol field on TextResult. Coarse still answers the
 * questions this was built for: which tools get used, by which auth scheme,
 * how often, how slow.
 */
function instrumentTools(server: McpServer, principal: Principal): void {
  const register = server.registerTool.bind(server);

  /* eslint-disable @typescript-eslint/no-explicit-any */
  (server as any).registerTool = (name: string, config: any, handler: (...a: any[]) => any) =>
    register(name as any, withAnnotatedTitle(config), (async (...args: any[]) => {
      // Every tool is annotated (directory requirement), and the read ones say
      // readOnlyHint: true — anything else changes data.
      const isWrite = config?.annotations?.readOnlyHint !== true;
      const startedAt = Date.now();
      let outcome: ToolOutcome = 'ok';
      try {
        const result = await handler(...args);
        if (result && typeof result === 'object' && (result as { isError?: boolean }).isError) {
          outcome = 'error';
        }
        return result;
      } catch (e) {
        outcome = 'error';
        throw e;
      } finally {
        // Fire and forget: telemetry must never delay or fail a tool call.
        void recordToolUse({
          principal,
          tool: name,
          outcome,
          durationMs: Date.now() - startedAt,
        });
        if (isWrite && outcome === 'ok') void recordFirstWrite(principal);
      }
    }) as any);
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

function withAnnotatedTitle<C extends { title?: string; annotations?: Record<string, unknown> }>(
  config: C,
): C {
  if (!config.title) return config;
  return { ...config, annotations: { title: config.title, ...config.annotations } };
}

function buildServerForPrincipal(principal: Principal): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  // Must run before the registrations below, or their handlers go unwrapped.
  instrumentTools(server, principal);
  registerReadTools(server, principal);
  registerProjectTools(server, principal);
  registerMutationTools(server, principal);
  registerBulkTaskTool(server, principal);
  registerHierarchyTools(server, principal);
  registerTagTools(server, principal);
  registerResourceTools(server, principal);
  registerMilestoneTools(server, principal);
  return server;
}

app.listen(PORT, () => {
  console.log(`progantt-mcp listening on :${PORT}`);
});
