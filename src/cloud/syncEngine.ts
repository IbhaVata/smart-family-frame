/**
 * V2 sync orchestrator. Starts once at boot (see src/services/bootstrap.ts) and:
 *  - does nothing (and shows "not_configured") if Firebase env vars are absent — V1 is fully unaffected;
 *  - does nothing (and shows "not_paired") if this Frame has never been paired to a family;
 *  - otherwise authenticates the device, opens the per-domain Firestore listeners (contentSync.ts /
 *    photoSync.ts / settingsSync.ts) and a low-frequency heartbeat, and reflects status into
 *    `remoteSharingStore` for the Settings -> Remote Sharing screen.
 *
 * Every failure path here degrades to "cloud unavailable" — it must never throw out of start(), and a
 * failed/slow network must never block or blank Frame Mode (V2 build §72).
 */
import { eventRepo, noteRepo, reminderRepo, householdEntryRepo, householdPaymentRepo, householdServiceRepo, householdServiceSettingsRepo, syncQueueRepo } from '@/storage/repositories';
import { eventsStore, notesStore, remindersStore, householdEntriesStore, householdPaymentsStore, householdServicesStore, householdServiceSettingsStore, remoteSharingStore } from '@/app/stores';
import type { CalendarEvent, Note, Reminder, HouseholdService, HouseholdDailyEntry, HouseholdPayment, HouseholdServiceSettings } from '@/types';
import { isCloudConfigured } from './env';
import { getCloudServices } from './firebaseApp';
import { ensureDeviceAuth, getFrameIdentity, recordPairing } from './frameIdentity';
import { watchRemoteCollection } from './contentSync';
import { startPhotoSync, resumePendingPhotoDownloads } from './photoSync';
import { watchRemoteSettings } from './settingsSync';
import { startHeartbeat, stopHeartbeat } from './heartbeat';
import { flushHouseholdOutbox, seedLocalHouseholdOutbox } from './householdOutbox';

type Unsub = () => void;
let activeUnsubs: Unsub[] = [];
let started = false;

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function parseEvent(id: string, data: Record<string, unknown>): CalendarEvent | null {
  if (typeof data.title !== 'string' || typeof data.date !== 'string') return null;
  const event: CalendarEvent = { id, title: data.title, date: data.date, description: str(data.description), allDay: Boolean(data.allDay), createdAt: num(data.createdAt, Date.now()), updatedAt: num(data.updatedAt, Date.now()) };
  if (typeof data.startTime === 'string') event.startTime = data.startTime;
  if (typeof data.endTime === 'string') event.endTime = data.endTime;
  return event;
}
function parseNote(id: string, data: Record<string, unknown>): Note | null {
  if (typeof data.title !== 'string' && typeof data.message !== 'string') return null;
  const note: Note = { id, title: str(data.title), message: str(data.message), pinned: Boolean(data.pinned), createdAt: num(data.createdAt, Date.now()), updatedAt: num(data.updatedAt, Date.now()) };
  if (typeof data.displayStart === 'string') note.displayStart = data.displayStart;
  if (typeof data.displayEnd === 'string') note.displayEnd = data.displayEnd;
  return note;
}
const REPEAT_RULES = new Set(['NONE', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
function parseReminder(id: string, data: Record<string, unknown>): Reminder | null {
  if (typeof data.title !== 'string' || typeof data.date !== 'string' || typeof data.time !== 'string') return null;
  const repeat = typeof data.repeat === 'string' && REPEAT_RULES.has(data.repeat) ? (data.repeat as Reminder['repeat']) : 'NONE';
  return { id, title: data.title, message: str(data.message), date: data.date, time: data.time, repeat, enabled: data.enabled !== false, lastTriggeredAt: null, createdAt: num(data.createdAt, Date.now()), updatedAt: num(data.updatedAt, Date.now()) };
}
function parseHouseholdService(id: string, data: Record<string, unknown>): HouseholdService | null {
  if (typeof data.name !== 'string' || typeof data.type !== 'string') return null;
  return {
    id, name: data.name, type: data.type as HouseholdService['type'], vendorName: str(data.vendorName), startDate: str(data.startDate),
    endDate: typeof data.endDate === 'string' ? data.endDate : undefined,
    paymentType: (data.paymentType as HouseholdService['paymentType']) ?? 'MONTHLY_FIXED', rate: num(data.rate), status: (data.status as HouseholdService['status']) ?? 'ACTIVE',
    notes: str(data.notes), createdAt: num(data.createdAt, Date.now()), updatedAt: num(data.updatedAt, Date.now()),
  };
}
function parseHouseholdEntry(id: string, data: Record<string, unknown>): HouseholdDailyEntry | null {
  if (typeof data.serviceId !== 'string' || typeof data.date !== 'string') return null;
  return {
    id, serviceId: data.serviceId, date: data.date,
    attendance: data.attendance as HouseholdDailyEntry['attendance'] | undefined,
    delivery: data.delivery as HouseholdDailyEntry['delivery'] | undefined,
    quantity: typeof data.quantity === 'number' ? data.quantity : undefined,
    amount: typeof data.amount === 'number' ? data.amount : undefined,
    note: str(data.note), updatedAt: num(data.updatedAt, Date.now()),
  };
}
function parseHouseholdPayment(id: string, data: Record<string, unknown>): HouseholdPayment | null {
  if (typeof data.serviceId !== 'string' || typeof data.month !== 'string') return null;
  return {
    id, serviceId: data.serviceId, month: data.month, expectedAmount: num(data.expectedAmount), status: (data.status as HouseholdPayment['status']) ?? 'UNPAID',
    paidAmount: num(data.paidAmount), paymentDate: typeof data.paymentDate === 'string' ? data.paymentDate : undefined, note: str(data.note), updatedAt: num(data.updatedAt, Date.now()),
  };
}
function parseHouseholdServiceSettings(id: string, data: Record<string, unknown>): HouseholdServiceSettings | null {
  if (typeof data.serviceId !== 'string') return null;
  return {
    id, serviceId: data.serviceId, deductionMethod: (data.deductionMethod as HouseholdServiceSettings['deductionMethod']) ?? 'NO_DEDUCTION',
    customDailyDeduction: num(data.customDailyDeduction), scheduleDays: Array.isArray(data.scheduleDays) ? (data.scheduleDays as number[]) : [],
    defaultQuantity: num(data.defaultQuantity, 1), unit: str(data.unit),
  };
}

async function watchFamilyMembers(db: import('firebase/firestore').Firestore, familyId: string): Promise<Unsub> {
  const { collection, onSnapshot } = await import('firebase/firestore');
  return onSnapshot(
    collection(db, 'families', familyId, 'members'),
    (snap) => {
      const members = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return { uid: d.id, displayName: str(data.displayName, 'Family member'), role: (data.role === 'OWNER' ? 'OWNER' : 'MEMBER') as 'OWNER' | 'MEMBER', status: (data.status === 'REVOKED' ? 'REVOKED' : 'ACTIVE') as 'ACTIVE' | 'REVOKED' };
      });
      remoteSharingStore.set((s) => ({ ...s, members }));
    },
    (error) => console.error('[syncEngine] members listener failed', error),
  );
}

async function refreshPendingCount(): Promise<void> {
  const items = await syncQueueRepo.list().catch(() => []);
  remoteSharingStore.set((s) => ({ ...s, pendingCount: items.filter((i) => i.status === 'pending' || i.status === 'syncing').length }));
}

/**
 * Reconciles local pairing state against the cloud's own record of this Frame. Needed because the
 * ONLY normal way local `frameIdentity.familyId` gets set is `recordPairing()`, called from the
 * short-lived `watchPairingCode()` listener in Settings — if the Frame's tab reloads or closes in the
 * window between a family member claiming the code and that listener firing (a crash, a dev-server HMR
 * reload, simply closing Settings too early), the claim still succeeds server-side but the Frame never
 * finds out, and would otherwise show "not connected" forever despite the cloud already knowing better.
 * This makes that self-healing: any authenticated startup checks the Frame's own cloud doc once.
 */
async function reconcilePairingFromCloud(deviceUid: string): Promise<import('../../shared/types').FrameIdentity> {
  let identity = await getFrameIdentity();
  if (identity.familyId) return identity;
  const services = await getCloudServices();
  if (!services) return identity;
  try {
    // Read familyId/familyName off the Frame's own doc only — see the comment in cloud/pairing.ts's
    // watchPairingCode for why families/{familyId} itself is never readable by a Frame device.
    const { doc, getDoc } = await import('firebase/firestore');
    const frameSnap = await getDoc(doc(services.db, 'frames', identity.frameId));
    const frame = frameSnap.data() as { familyId?: string; familyName?: string | null; deviceUid?: string } | undefined;
    if (frame?.familyId && frame.deviceUid === deviceUid) {
      await recordPairing(frame.familyId, frame.familyName ?? 'Family');
      identity = await getFrameIdentity();
    }
  } catch (e) {
    console.warn('[syncEngine] pairing reconciliation check failed (will retry on next start)', e);
  }
  return identity;
}

/** Idempotent: safe to call multiple times (e.g. HMR in dev); only the first call does anything. */
export async function startSyncEngine(): Promise<void> {
  if (started) return;
  started = true;
  if (!isCloudConfigured()) {
    remoteSharingStore.set((s) => ({ ...s, status: 'not_configured' }));
    return;
  }
  let identity = await getFrameIdentity();
  remoteSharingStore.set((s) => ({ ...s, frameId: identity.frameId }));
  if (!identity.familyId) {
    const deviceUid = await ensureDeviceAuth();
    if (deviceUid) identity = await reconcilePairingFromCloud(deviceUid);
  }
  if (!identity.familyId) {
    remoteSharingStore.set((s) => ({ ...s, status: 'not_paired' }));
    return;
  }
  remoteSharingStore.set((s) => ({ ...s, status: 'connecting', familyId: identity.familyId, familyName: identity.familyName }));
  try {
    const services = await getCloudServices();
    if (!services) {
      remoteSharingStore.set((s) => ({ ...s, status: 'error', errorMessage: 'Remote sharing could not be initialized.' }));
      return;
    }
    const deviceUid = await ensureDeviceAuth();
    if (!deviceUid) {
      remoteSharingStore.set((s) => ({ ...s, status: 'offline', errorMessage: 'Could not sign in. Will keep working offline.' }));
      return;
    }
    const { db, storage, functions } = services;
    const familyId = identity.familyId;
    const frameId = identity.frameId;

    const contentWatches = await Promise.all([
      watchRemoteCollection({ db, path: `frames/${frameId}/calendarEvents`, repo: eventRepo, store: eventsStore, parse: parseEvent, label: 'calendar' }),
      watchRemoteCollection({ db, path: `frames/${frameId}/notes`, repo: noteRepo, store: notesStore, parse: parseNote, label: 'notes' }),
      watchRemoteCollection({ db, path: `frames/${frameId}/reminders`, repo: reminderRepo, store: remindersStore, parse: parseReminder, label: 'reminders' }),
      watchRemoteCollection({ db, path: `frames/${frameId}/householdServices`, repo: householdServiceRepo, store: householdServicesStore, parse: parseHouseholdService, label: 'household services' }),
      watchRemoteCollection({ db, path: `frames/${frameId}/householdEntries`, repo: householdEntryRepo, store: householdEntriesStore, parse: parseHouseholdEntry, label: 'household entries' }),
      watchRemoteCollection({ db, path: `frames/${frameId}/householdPayments`, repo: householdPaymentRepo, store: householdPaymentsStore, parse: parseHouseholdPayment, label: 'household payments' }),
      watchRemoteCollection({ db, path: `frames/${frameId}/householdServiceSettings`, repo: householdServiceSettingsRepo, store: householdServiceSettingsStore, parse: parseHouseholdServiceSettings, label: 'household settings' }),
    ]);
    const photoUnsub = await startPhotoSync(db, storage, familyId, frameId);
    const settingsUnsub = await watchRemoteSettings(db, frameId);
    const stopHeartbeatFn = startHeartbeat(functions, frameId);
    const membersUnsub = await watchFamilyMembers(db, familyId);

    activeUnsubs = [...contentWatches, photoUnsub, settingsUnsub, stopHeartbeatFn, membersUnsub];
    void resumePendingPhotoDownloads(db, storage);
    void seedLocalHouseholdOutbox().catch((e) => console.error('[syncEngine] household seed failed', e));
    void refreshPendingCount();
    const pendingTimer = setInterval(() => void refreshPendingCount(), 60_000);
    activeUnsubs.push(() => clearInterval(pendingTimer));

    remoteSharingStore.set((s) => ({ ...s, status: 'connected', lastSyncAt: Date.now(), errorMessage: null }));

    window.addEventListener('online', () => {
      remoteSharingStore.set((s) => (s.status === 'offline' ? { ...s, status: 'connected' } : s));
      void flushHouseholdOutbox();
    });
    window.addEventListener('offline', () => remoteSharingStore.set((s) => (s.status === 'connected' ? { ...s, status: 'offline' } : s)));
  } catch (e) {
    console.error('[syncEngine] failed to start; continuing in local-only mode.', e);
    remoteSharingStore.set((s) => ({ ...s, status: 'error', errorMessage: e instanceof Error ? e.message : 'Remote sharing failed to start.' }));
  }
}

/** Tears down all listeners/timers (used by Disconnect Cloud and before re-pairing). */
export function stopSyncEngine(): void {
  for (const unsub of activeUnsubs) {
    try {
      unsub();
    } catch {
      /* ignore */
    }
  }
  activeUnsubs = [];
  stopHeartbeat();
  started = false;
}

/** Restarts the engine after a pairing completes (Settings screen calls this once pairing succeeds). */
export async function restartSyncEngine(): Promise<void> {
  stopSyncEngine();
  await startSyncEngine();
}
