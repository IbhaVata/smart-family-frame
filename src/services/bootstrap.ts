import { initBackend } from '@/storage/backend';
import { settingsRepo, eventRepo, noteRepo, reminderRepo, scheduleRepo, householdServiceRepo, householdEntryRepo, householdPaymentRepo, householdServiceSettingsRepo } from '@/storage/repositories';
import { settingsStore, eventsStore, notesStore, remindersStore, schedulesStore, statusStore, viewStore, householdServicesStore, householdEntriesStore, householdPaymentsStore, householdServiceSettingsStore } from '@/app/stores';
import { loadPhotos } from './photoService';
import { startTicker } from './ticker';
import { describeError } from '@/storage/errors';
import { wasFrameActive } from '@/frame/frameSession';

/** Loads everything from local storage into the in-memory stores and decides which screen to show. */
export async function bootstrap(): Promise<void> {
  const { backend, error } = await initBackend();
  // Ask the browser not to evict our photos under storage pressure. Chrome grants this silently once the
  // site is installed as an app or used regularly; until then storage is "best-effort". We keep the real
  // answer so Settings can show it honestly instead of claiming "Persistent".
  let persisted: boolean | null = null;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      persisted = await Promise.race<boolean | null>([
        navigator.storage.persist().catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
    }
  } catch {
    persisted = null;
  }
  let loadError: string | undefined = error;
  try {
    const [settings, events, notes, reminders, schedules, householdServices, householdEntries, householdPayments, householdServiceSettings] = await Promise.all([
      settingsRepo.load(),
      eventRepo.list(),
      noteRepo.list(),
      reminderRepo.list(),
      scheduleRepo.list(),
      householdServiceRepo.list(), householdEntryRepo.list(), householdPaymentRepo.list(), householdServiceSettingsRepo.list(),
    ]);
    settingsStore.set(settings);
    eventsStore.set(events);
    notesStore.set(notes);
    remindersStore.set(reminders);
    schedulesStore.set(schedules);
    householdServicesStore.set(householdServices);
    householdEntriesStore.set(householdEntries);
    householdPaymentsStore.set(householdPayments);
    householdServiceSettingsStore.set(householdServiceSettings);
    await loadPhotos();
  } catch (e) {
    loadError = describeError(e);
    console.error('[bootstrap] failed to load data', e);
  }
  startTicker();
  statusStore.set({ ready: true, storage: backend.kind, storageError: loadError, persisted });
  const setupComplete = settingsStore.get().setupComplete;
  // Auto-resume the frame after an unattended reload (see frameSession.ts).
  const screen = !setupComplete ? 'setup' : wasFrameActive() ? 'frame' : 'manage';
  viewStore.set({ screen, tab: 'frame' });
}
