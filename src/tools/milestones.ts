import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Principal } from '../auth.js';
import {
  RawMilestone,
  loadProject,
  saveProjectData,
  pickRandomMilestoneColor,
  serializeMilestone,
} from '../projects.js';
import { ok, err, withErrorMapping, TextResult } from './result.js';

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const isoDate = z
  .string()
  .refine((v) => !Number.isNaN(new Date(v).getTime()), { message: 'must be a valid ISO date' })
  .describe('ISO 8601 date string, e.g. "2026-06-30" or "2026-06-30T12:00:00Z"');

const colorSchema = z
  .string()
  .regex(HEX_COLOR, 'color must be a hex string like #ec4899')
  .describe('Hex color. Defaults to a random color from the milestone palette.');

export function registerMilestoneTools(server: McpServer, principal: Principal) {
  server.registerTool(
    'list_milestones',
    {
      title: 'List milestones',
      annotations: { readOnlyHint: true },
      description:
        'Returns the milestones defined in a project (id, label, date, color). Use this to map a milestone LABEL the user mentioned to its `id`, or to enumerate available milestones.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
      },
    },
    async ({ projectId }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const project = await loadProject(projectId, principal.email);
        return ok({
          projectId: project.id,
          milestoneCount: project.data.milestones.length,
          milestones: project.data.milestones.map(serializeMilestone),
        });
      }),
  );

  server.registerTool(
    'add_milestone',
    {
      title: 'Add milestone',
      annotations: { destructiveHint: false },
      description:
        'Create a new milestone in the project. Both `label` and `date` are required; `color` defaults to a random color from the milestone palette. Milestones with duplicate labels are allowed (the UI does not enforce uniqueness).',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        label: z.string().min(1).max(120).describe('User-visible milestone label, e.g. "v1 launch"'),
        date: isoDate,
        color: colorSchema.optional(),
      },
    },
    async ({ projectId, label, date, color }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        const trimmedLabel = label.trim();
        if (!trimmedLabel) return err('label is required');

        let created: RawMilestone | null = null;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const milestone: RawMilestone = {
            id: globalThis.crypto.randomUUID(),
            label: trimmedLabel,
            date: new Date(date),
            color: color ?? pickRandomMilestoneColor(),
          };
          created = milestone;
          return { milestones: [...project.data.milestones, milestone] };
        });

        return ok({
          created: created ? serializeMilestone(created) : null,
          totalMilestones: result.data.milestones.length,
        });
      }),
  );

  server.registerTool(
    'update_milestone',
    {
      title: 'Update milestone',
      annotations: { destructiveHint: true },
      description:
        'Update one or more fields of an existing milestone IN A SINGLE CALL. Only the fields you pass are changed; the rest are preserved. Resolve `milestoneId` via list_milestones first — never guess it.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        milestoneId: z
          .string()
          .min(1)
          .describe('Milestone id, resolved from list_milestones. NOT the label.'),
        label: z.string().min(1).max(120).optional(),
        date: isoDate.optional(),
        color: colorSchema.optional(),
      },
    },
    async ({ projectId, milestoneId, label, date, color }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        if (label === undefined && date === undefined && color === undefined) {
          return err('At least one updatable field (label, date, color) must be provided');
        }

        let updated: RawMilestone | null = null;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          const idx = project.data.milestones.findIndex((m) => m.id === milestoneId);
          if (idx < 0) {
            throw new Error(`Milestone ${milestoneId} not found in project ${projectId}`);
          }
          const current = project.data.milestones[idx];
          const next: RawMilestone = {
            ...current,
            ...(label !== undefined ? { label: label.trim() || current.label } : {}),
            ...(date !== undefined ? { date: new Date(date) } : {}),
            ...(color !== undefined ? { color } : {}),
          };
          const nextMilestones = project.data.milestones.slice();
          nextMilestones[idx] = next;
          updated = next;
          return { milestones: nextMilestones };
        });

        if (!updated) return err('Milestone disappeared during update');
        return ok({
          updated: serializeMilestone(updated),
          totalMilestones: result.data.milestones.length,
        });
      }),
  );

  server.registerTool(
    'delete_milestone',
    {
      title: 'Delete milestone',
      annotations: { destructiveHint: true },
      description:
        'Remove a milestone from the project. Identify it by EITHER `milestoneId` (preferred when you have it) OR `milestoneLabel` (case-insensitive). If multiple milestones share the same label, the call fails — resolve via list_milestones and pass the id instead. Deletion is irreversible.',
      inputSchema: {
        projectId: z.string().min(1).describe('Project id, resolved from list_projects'),
        milestoneId: z
          .string()
          .optional()
          .describe('Milestone id (preferred). Resolve via list_milestones.'),
        milestoneLabel: z
          .string()
          .optional()
          .describe('Milestone label (case-insensitive fallback; must be unambiguous).'),
      },
    },
    async ({ projectId, milestoneId, milestoneLabel }) =>
      withErrorMapping(async (): Promise<TextResult> => {
        if (!milestoneId && !milestoneLabel) {
          return err('Either milestoneId or milestoneLabel is required');
        }

        let removed: RawMilestone | null = null;

        const result = await saveProjectData(projectId, principal.email, (project) => {
          let target: RawMilestone | undefined;
          if (milestoneId) {
            target = project.data.milestones.find((m) => m.id === milestoneId);
          } else {
            const lower = milestoneLabel!.trim().toLowerCase();
            const matches = project.data.milestones.filter(
              (m) => m.label.trim().toLowerCase() === lower,
            );
            if (matches.length > 1) {
              throw new Error(
                `Milestone label "${milestoneLabel}" matches ${matches.length} milestones — pass milestoneId instead to disambiguate.`,
              );
            }
            target = matches[0];
          }

          if (!target) {
            throw new Error(
              milestoneId
                ? `Milestone ${milestoneId} not found in project ${projectId}`
                : `Milestone labeled "${milestoneLabel}" not found in project ${projectId}`,
            );
          }
          removed = target;

          return { milestones: project.data.milestones.filter((m) => m.id !== target!.id) };
        });

        return ok({
          removed: removed ? serializeMilestone(removed) : null,
          remainingMilestones: result.data.milestones.length,
        });
      }),
  );
}
