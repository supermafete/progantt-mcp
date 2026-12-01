import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getDb } from './firestore.js';
import type { Principal } from './auth.js';

/**
 * Per-tool usage telemetry for the MCP server.
 *
 * Why this exists: every tool call is an authenticated server-side event, so
 * it is the one analytics source no ad blocker can touch — and until now the
 * server recorded nothing at all beyond a startup log line. The only usage
 * signal was users/{uid}.mcpTokens[].lastUsedAt, which is overwritten on every
 * call (no history) and is written only on the API-key branch, leaving
 * connector traffic invisible. The authMode field below closes that gap.
 *
 * Shape: one document per user per UTC day, with counters, rather than one
 * document per call. To be precise about the saving — Firestore bills per
 * document write either way, so this does not reduce write count. What it
 * reduces, by orders of magnitude, is stored documents and the cost of
 * querying them later: a month of activity for a user is 30 documents, not
 * 30k.
 *
 * PRIVACY: metadata only. Tool names, outcomes and timings — never arguments,
 * task titles, project names or any user content. These records are tied to an
 * identified user, so they count as personal data and expire on a fixed
 * retention window instead of accumulating.
 */

// 13 months, the same horizon GA4 caps analytics retention at. These are
// usage records tied to an identified user, so they expire by policy rather
// than accumulating forever; Firestore's TTL service does the deleting, driven
// by the expiresAt field.
const RETENTION_DAYS = 400;

// Subcollection id, not just "daily": a Firestore TTL override applies to the
// whole collection GROUP, so a generic name would silently impose this policy
// on any other "daily" subcollection added later anywhere in the database.
const DAILY_COLLECTION = 'mcpUsageDaily';

export type ToolOutcome = 'ok' | 'error';

export interface ToolUseRecord {
  principal: Principal;
  tool: string;
  outcome: ToolOutcome;
  durationMs: number;
}

// Firestore map keys cannot contain '.', '/', '[', ']', '*' or '`'. Tool names
// are snake_case today, but this is counter data keyed by a value that comes
// from the tool registry, so it is worth not trusting it blindly.
const safeKey = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || 'unknown';

/** UTC so the bucket does not shift with the server's locale. */
const utcDay = (when: Date) => when.toISOString().slice(0, 10);

/**
 * Record one tool invocation. Never throws and never rejects: telemetry must
 * not be able to fail a tool call. Callers should not await it.
 */
export async function recordToolUse({
  principal,
  tool,
  outcome,
  durationMs,
}: ToolUseRecord): Promise<void> {
  try {
    const day = utcDay(new Date());
    const ref = getDb()
      .collection('mcpUsage')
      .doc(principal.uid)
      .collection(DAILY_COLLECTION)
      .doc(day);

    // set + merge, not update with dotted paths: dotted keys in set() are
    // literal field names, not paths, and the document does not exist on the
    // first call of the day. increment() treats a missing field as 0.
    await ref.set(
      {
        uid: principal.uid,
        date: day,
        total: FieldValue.increment(1),
        totalDurationMs: FieldValue.increment(durationMs),
        byTool: { [safeKey(tool)]: FieldValue.increment(1) },
        byOutcome: { [outcome]: FieldValue.increment(1) },
        byAuth: { [principal.authMode]: FieldValue.increment(1) },
        updatedAt: FieldValue.serverTimestamp(),
        // Same value on every write of the day, so re-merging is a no-op.
        expiresAt: Timestamp.fromMillis(
          Date.parse(`${day}T00:00:00Z`) + RETENTION_DAYS * 24 * 60 * 60 * 1000,
        ),
      },
      { merge: true },
    );
  } catch (err) {
    console.warn('mcp usage telemetry failed', err);
  }
}

// Users whose first write is already known to be on their profile, so the
// check below costs one transaction per user per process, not one per call.
// Losing it on restart only means one more no-op transaction.
const firstWriteKnown = new Set<string>();

/**
 * Stamp users/{uid}.mcpFirstWriteAt (and the auth scheme it came through) the
 * first time a non-read-only tool succeeds — a one-way activation marker on
 * the profile. Written once and never overwritten; security rules keep
 * clients from touching it. Same contract as recordToolUse: never throws,
 * never awaited by the caller.
 */
export async function recordFirstWrite(principal: Principal): Promise<void> {
  if (firstWriteKnown.has(principal.uid)) return;
  try {
    const db = getDb();
    const ref = db.collection('users').doc(principal.uid);
    const settled = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      // No profile means nothing to attribute to; leave it for a later call.
      if (!snap.exists) return false;
      if (!snap.get('mcpFirstWriteAt')) {
        tx.update(ref, {
          mcpFirstWriteAt: FieldValue.serverTimestamp(),
          mcpFirstWriteAuth: principal.authMode,
        });
      }
      return true;
    });
    // Only once the commit has succeeded: caching from inside the callback
    // would skip this user for good if the commit then failed.
    if (settled) firstWriteKnown.add(principal.uid);
  } catch (err) {
    console.warn('mcp first-write telemetry failed', err);
  }
}
