import type { CalendarEvent, Note, Reminder, Schedule, Settings } from '@/types';
import { eventsStore, notesStore, remindersStore, schedulesStore, settingsStore, toast, activeRemindersStore } from '@/app/stores';
import { eventRepo, noteRepo, reminderRepo, scheduleRepo, settingsRepo, restoreContent, photoRepo } from '@/storage/repositories';
import { newId } from '@/utils/id';
import { toStorageError } from '@/storage/errors';
import { tickNow } from './ticker';
import type { Store } from '@/app/store';
import type { BackupFile } from '@/settings/backup';
import { createBackup } from '@/settings/backup';
import { photosStore } from '@/app/stores';
import { deleteFrameDB } from '@/storage/db';
import { revokeAllPhotoUrls } from './photoService';

type Repo<T extends { id: string }> = { put: (item: T) => Promise<void>; remove: (id: string) => Promise<void> };

function fail(e: unknown, context: string): never {
  const err = toStorageError(e, context);
  toast(err.message, 'error');
  throw err;
}

function makeCrud<T extends { id: string }>(store: Store<T[]>, repo: Repo<T>, label: string) {
  return {
    async save(item: T): Promise<T> {
      const prev = store.get();
      const exists = prev.some((x) => x.id === item.id);
      store.set(exists ? prev.map((x) => (x.id === item.id ? item : x)) : [...prev, item]);
      try {
        await repo.put(item);
      } catch (e) {
        store.set(prev);
        fail(e, `Saving the ${label}`);
      }
      tickNow();
      return item;
    },
    async remove(id: string): Promise<void> {
      const prev = store.get();
      store.set(prev.filter((x) => x.id !== id));
      try {
        await repo.remove(id);
      } catch (e) {
        store.set(prev);
        fail(e, `Deleting the ${label}`);
      }
      tickNow();
    },
  };
}

/* ---- Events ---- */
const eventCrud = makeCrud<CalendarEvent>(eventsStore, eventRepo, 'event');
export type EventDraft = Omit<CalendarEvent, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };
export async function saveEvent(draft: EventDraft): Promise<CalendarEvent> {
  const now = Date.now();
  const existing = draft.id ? eventsStore.get().find((e) => e.id === draft.id) : undefined;
  const event: CalendarEvent = {
    id: existing?.id ?? newId(),
    title: draft.title.trim(),
    date: draft.date,
    allDay: draft.allDay,
    description: draft.description.trim(),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (!draft.allDay) {
    if (draft.startTime) event.startTime = draft.startTime;
    if (draft.endTime) event.endTime = draft.endTime;
  }
  return eventCrud.save(event);
}
export const deleteEvent = eventCrud.remove;

/* ---- Notes ---- */
const noteCrud = makeCrud<Note>(notesStore, noteRepo, 'note');
export type NoteDraft = Omit<Note, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };
export async function saveNote(draft: NoteDraft): Promise<Note> {
  const now = Date.now();
  const existing = draft.id ? notesStore.get().find((n) => n.id === draft.id) : undefined;
  const note: Note = {
    id: existing?.id ?? newId(),
    title: draft.title.trim(),
    message: draft.message.trim(),
    pinned: draft.pinned,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (draft.displayStart) note.displayStart = draft.displayStart;
  if (draft.displayEnd) note.displayEnd = draft.displayEnd;
  return noteCrud.save(note);
}
export const deleteNote = noteCrud.remove;
export async function setNotePinned(id: string, pinned: boolean): Promise<void> {
  const n = notesStore.get().find((x) => x.id === id);
  if (!n) return;
  await noteCrud.save({ ...n, pinned, updatedAt: Date.now() });
}

/* ---- Reminders ---- */
const reminderCrud = makeCrud<Reminder>(remindersStore, reminderRepo, 'reminder');
export type ReminderDraft = Omit<Reminder, 'id' | 'createdAt' | 'updatedAt' | 'lastTriggeredAt'> & { id?: string };
export async function saveReminder(draft: ReminderDraft): Promise<Reminder> {
  const now = Date.now();
  const existing = draft.id ? remindersStore.get().find((r) => r.id === draft.id) : undefined;
  const timeChanged = existing && (existing.date !== draft.date || existing.time !== draft.time || existing.repeat !== draft.repeat);
  const reminder: Reminder = {
    id: existing?.id ?? newId(),
    title: draft.title.trim(),
    message: draft.message.trim(),
    date: draft.date,
    time: draft.time,
    repeat: draft.repeat,
    enabled: draft.enabled,
    // Editing the time resets the trigger memory so the new time fires.
    lastTriggeredAt: existing && !timeChanged ? existing.lastTriggeredAt : null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  return reminderCrud.save(reminder);
}
export const deleteReminder = async (id: string) => {
  await reminderCrud.remove(id);
  activeRemindersStore.set((list) => list.filter((a) => a.reminder.id !== id));
};
export async function setReminderEnabled(id: string, enabled: boolean): Promise<void> {
  const r = remindersStore.get().find((x) => x.id === id);
  if (!r) return;
  await reminderCrud.save({ ...r, enabled, updatedAt: Date.now() });
}
/** Records that an occurrence was shown. Store-first so the engine never double-fires even if the write is slow. */
export async function markReminderTriggered(id: string, occurrenceAt: number): Promise<void> {
  const r = remindersStore.get().find((x) => x.id === id);
  if (!r) return;
  const next = { ...r, lastTriggeredAt: occurrenceAt };
  remindersStore.set((prev) => prev.map((x) => (x.id === id ? next : x)));
  try {
    await reminderRepo.put(next);
  } catch (e) {
    console.error('[reminders] failed to persist trigger', e);
  }
}

/* ---- Schedules ---- */
const scheduleCrud = makeCrud<Schedule>(schedulesStore, scheduleRepo, 'schedule');
export type ScheduleDraft = Omit<Schedule, 'id'> & { id?: string };
export async function saveSchedule(draft: ScheduleDraft): Promise<Schedule> {
  const schedule: Schedule = {
    id: draft.id ?? newId(),
    name: draft.name.trim(),
    startTime: draft.startTime,
    endTime: draft.endTime,
    daysOfWeek: Array.from(new Set(draft.daysOfWeek)).sort((a, b) => a - b),
    mode: draft.mode,
    enabled: draft.enabled,
    priority: Math.round(draft.priority),
  };
  return scheduleCrud.save(schedule);
}
export const deleteSchedule = scheduleCrud.remove;
export async function setScheduleEnabled(id: string, enabled: boolean): Promise<void> {
  const s = schedulesStore.get().find((x) => x.id === id);
  if (!s) return;
  await scheduleCrud.save({ ...s, enabled });
}
export async function saveSchedules(list: Schedule[]): Promise<void> {
  const prev = schedulesStore.get();
  const ids = new Set(list.map((s) => s.id));
  schedulesStore.set([...prev.filter((s) => !ids.has(s.id)), ...list]);
  try {
    await scheduleRepo.putMany(list);
  } catch (e) {
    schedulesStore.set(prev);
    fail(e, 'Saving schedules');
  }
  tickNow();
}

/* ---- Settings ---- */
export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const prev = settingsStore.get();
  const next = { ...prev, ...patch };
  settingsStore.set(next);
  try {
    await settingsRepo.save(next);
  } catch (e) {
    settingsStore.set(prev);
    fail(e, 'Saving settings');
  }
  tickNow();
}

/* ---- Backup / restore / reset ---- */
export function buildBackup(): BackupFile {
  return createBackup({
    settings: settingsStore.get(),
    events: eventsStore.get(),
    notes: notesStore.get(),
    reminders: remindersStore.get(),
    schedules: schedulesStore.get(),
    photos: photosStore.get(),
  });
}

export async function applyRestore(backup: BackupFile): Promise<void> {
  const settings: Settings = { ...backup.settings, setupComplete: true };
  try {
    await restoreContent({ settings, events: backup.events, notes: backup.notes, reminders: backup.reminders, schedules: backup.schedules });
  } catch (e) {
    fail(e, 'Restoring the backup');
  }
  settingsStore.set(settings);
  eventsStore.set(backup.events);
  notesStore.set(backup.notes);
  remindersStore.set(backup.reminders);
  schedulesStore.set(backup.schedules);
  activeRemindersStore.set([]);
  tickNow();
}

/** Wipes everything (photos included) and returns the app to first-time setup. */
export async function resetFrame(): Promise<void> {
  revokeAllPhotoUrls();
  try {
    await photoRepo.clear();
    await deleteFrameDB();
  } catch (e) {
    console.error('[reset] delete failed', e);
    fail(e, 'Resetting the frame');
  }
}
