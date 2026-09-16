/**
 * Cloud -> Frame photo sync (V2_ARCHITECTURE.md §33-34). Listens for CloudPhoto docs targeting this
 * Frame, downloads each once via Firebase Storage, decodes it with the SAME imageProcessing.decodeImage
 * used by local photo import (no second photo pipeline), and saves it through the existing
 * `photoRepo.add()` so the existing Photo Library / slideshow show it with zero changes on their side.
 * Already-synced photos are never re-downloaded (cloudPhotoMap dedup). Failed downloads are queued in
 * `syncQueue` and retried with capped exponential backoff — never a tight loop.
 */
import type { Firestore } from 'firebase/firestore';
import type { FirebaseStorage } from 'firebase/storage';
import type { PhotoMeta } from '@/types';
import { photoRepo } from '@/storage/repositories';
import { cloudPhotoMapRepo, syncQueueRepo } from '@/storage/repositories';
import { photosStore, toast } from '@/app/stores';
import { newId } from '@/utils/id';
import { decodeImage } from '@/services/imageProcessing';
import { validatePhotoFile } from '@/utils/files';
import type { CloudPhoto } from '../../shared/types';
import { ALLOWED_PHOTO_MIME_TYPES, MAX_PHOTO_BYTES } from '../../shared/types';

const MAX_ATTEMPTS = 6;
const BASE_BACKOFF_MS = 5_000; // 5s, 10s, 20s, 40s, 80s, capped at 5min
const MAX_BACKOFF_MS = 5 * 60_000;
const RETRY_REVISION = 2;
const inFlightPhotoIds = new Set<string>();

function backoffFor(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
}

async function downloadViaCallable(cloud: CloudPhoto, photoId: string): Promise<ArrayBuffer> {
  const [{ httpsCallable, getFunctions }, { getApp }] = await Promise.all([import('firebase/functions'), import('firebase/app')]);
  const result = await httpsCallable<{ familyId: string; photoId: string }, { bytesBase64: string }>(getFunctions(getApp()), 'getPhotoDownloadUrl')({
    familyId: cloud.familyId,
    photoId,
  });
  const binary = atob(result.data.bytesBase64);
  if (binary.length > MAX_PHOTO_BYTES) throw new Error('Downloaded photo exceeds the allowed size.');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

async function downloadAndStore(db: Firestore, storage: FirebaseStorage, photoId: string, cloud: CloudPhoto): Promise<void> {
  if (!(ALLOWED_PHOTO_MIME_TYPES as readonly string[]).includes(cloud.mimeType) || cloud.size > MAX_PHOTO_BYTES) {
    console.warn('[photoSync] rejecting cloud photo with disallowed mime/size', photoId, cloud.mimeType, cloud.size);
    return;
  }
  const { ref, getBytes } = await import('firebase/storage');
  let bytes: ArrayBuffer;
  try {
    bytes = await getBytes(ref(storage, cloud.storagePath), MAX_PHOTO_BYTES);
  } catch (error) {
    // This preserves direct Storage reads as the normal path. The fallback has an identical paired-
    // device authorization check and is used only when Storage XHR fails before receiving a response.
    if ((error as { code?: string } | undefined)?.code !== 'storage/retry-limit-exceeded') throw error;
    bytes = await downloadViaCallable(cloud, photoId);
  }
  const blob = new Blob([bytes], { type: cloud.mimeType });
  const file = new File([blob], cloud.filename || `photo-${photoId}`, { type: cloud.mimeType });
  const validation = validatePhotoFile(file);
  if (!validation.ok) throw new Error(`Downloaded photo failed validation: ${validation.reason ?? 'unsupported file'}`);
  const decoded = await decodeImage(blob);
  const meta: PhotoMeta = {
    id: newId(),
    filename: cloud.filename || `photo-${photoId}.jpg`,
    mimeType: validation.mimeType,
    createdAt: cloud.uploadedAt,
    favorite: false,
    size: cloud.size,
    width: decoded.width,
    height: decoded.height,
  };
  await photoRepo.add(meta, blob, decoded.thumbnail);
  photosStore.set((prev) => (prev.some((p) => p.id === meta.id) ? prev : [...prev, meta]));
  await cloudPhotoMapRepo.put({ cloudPhotoId: photoId, localPhotoId: meta.id, syncedAt: Date.now() });
  toast(`New photo from ${cloud.uploadedByName || 'a family member'}.`, 'success');
  // Best-effort completion signal; the frame does not need this to succeed to keep the photo locally.
  try {
    const { httpsCallable, getFunctions } = await import('firebase/functions');
    const { getApp } = await import('firebase/app');
    await httpsCallable(getFunctions(getApp()), 'confirmPhotoSynced')({ familyId: cloud.familyId, photoId });
  } catch (e) {
    console.warn('[photoSync] confirmPhotoSynced failed (non-fatal)', e);
  }
  void db; // db kept in signature for symmetry/future use (e.g. reading updated doc state)
}

async function processOne(db: Firestore, storage: FirebaseStorage, photoId: string, cloud: CloudPhoto): Promise<void> {
  if (inFlightPhotoIds.has(photoId)) return;
  inFlightPhotoIds.add(photoId);
  const queueId = `photo:${photoId}`;
  try {
    const [already, existing] = await Promise.all([cloudPhotoMapRepo.get(photoId), syncQueueRepo.get(queueId)]);
    const existingPayload = existing?.payload as { retryRevision?: number } | undefined;
    // A failed item gets one new retry cycle only when a newer sync implementation explicitly bumps
    // RETRY_REVISION. Ordinary snapshots/reloads still cannot revive the same terminal failure forever.
    if (already || (existing?.status === 'failed' && existingPayload?.retryRevision === RETRY_REVISION)) return;
    await downloadAndStore(db, storage, photoId, cloud);
    await syncQueueRepo.remove(queueId).catch(() => undefined);
  } catch (e) {
    const existing = await syncQueueRepo.get(queueId);
    const attempts = (existing?.attempts ?? 0) + 1;
    const message = e instanceof Error ? e.message : String(e);
    await syncQueueRepo.put({
      id: queueId,
      domain: 'photo',
      op: 'create',
      direction: 'inbox',
      payload: { photoId, cloud, retryRevision: RETRY_REVISION },
      attempts,
      lastError: message,
      status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    });
    console.error(`[photoSync] download failed (attempt ${attempts}/${MAX_ATTEMPTS})`, photoId, message);
    if (attempts < MAX_ATTEMPTS) {
      setTimeout(() => void processOne(db, storage, photoId, cloud), backoffFor(attempts));
    } else {
      toast('A shared photo could not be downloaded after several attempts.', 'error');
    }
  } finally {
    inFlightPhotoIds.delete(photoId);
  }
}

/** Starts watching for photos targeting this Frame. Returns an unsubscribe function. */
export async function startPhotoSync(db: Firestore, storage: FirebaseStorage, familyId: string, frameId: string): Promise<() => void> {
  const { collection, query, where, onSnapshot } = await import('firebase/firestore');
  const q = query(collection(db, 'families', familyId, 'photos'), where('frameId', '==', frameId));
  return onSnapshot(
    q,
    (snapshot) => {
      for (const change of snapshot.docChanges()) {
        if (change.type === 'removed') continue; // cloud photo deletion never deletes an already-synced local photo (V2 build §74)
        const cloud = change.doc.data() as CloudPhoto;
        void processOne(db, storage, change.doc.id, cloud);
      }
    },
    (error) => {
      console.error('[photoSync] listener failed', error);
      toast('Photo sync problem. It will retry automatically.', 'error');
    },
  );
}

/** Retries any photo downloads left in 'pending' state (e.g. after an app restart mid-backoff). */
export async function resumePendingPhotoDownloads(db: Firestore, storage: FirebaseStorage): Promise<void> {
  const pending = (await syncQueueRepo.list()).filter((item) => item.domain === 'photo' && item.status === 'pending');
  for (const item of pending) {
    const payload = item.payload as { photoId: string; cloud: CloudPhoto } | undefined;
    if (payload?.photoId && payload.cloud) void processOne(db, storage, payload.photoId, payload.cloud);
  }
}
