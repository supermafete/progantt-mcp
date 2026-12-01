import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth, Auth } from 'firebase-admin/auth';
import { getFirestore, Firestore, Timestamp } from 'firebase-admin/firestore';

let firestoreInstance: Firestore | null = null;

function ensureApp(): void {
  if (getApps().length === 0) {
    initializeApp({
      projectId: requireEnv('FIRESTORE_PROJECT_ID'),
      credential: applicationDefault(),
    });
  }
}

export function getDb(): Firestore {
  if (firestoreInstance) return firestoreInstance;
  ensureApp();
  firestoreInstance = getFirestore();
  return firestoreInstance;
}

/**
 * Admin Auth, used only by the OAuth consent endpoint to verify the Firebase
 * ID token the SPA sends. Bound to FIRESTORE_PROJECT_ID, which is the same
 * Firebase project the SPA authenticates against.
 */
export function getAdminAuth(): Auth {
  ensureApp();
  return getAuth();
}

export function toIsoDate(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return new Date(value).toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return null;
}

export function toJsDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}
