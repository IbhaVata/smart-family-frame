import { useEffect, useState } from 'react';
import { collection, deleteDoc, doc, limit, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { deleteObject, getDownloadURL, ref } from 'firebase/storage';
import { db, storage } from '@/firebase';
import { useFamily } from '@/FamilyContext';
import type { ScreenName } from '@/App';
import type { CloudPhoto } from '@shared/types';
import { EmptyState } from '@/components/EmptyState';

function PhotoTile({ photo, onDelete }: { photo: CloudPhoto; onDelete: (p: CloudPhoto) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!storage) return;
    let cancelled = false;
    void getDownloadURL(ref(storage, photo.storagePath)).then((u) => !cancelled && setUrl(u)).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [photo.storagePath]);
  return (
    <div style={{ position: 'relative' }} onClick={() => window.confirm(`Remove this photo from ${photo.filename}?`) && onDelete(photo)}>
      {url ? <img src={url} alt={photo.filename} loading="lazy" /> : <div style={{ background: 'var(--border)', borderRadius: 10, aspectRatio: '1' }} />}
    </div>
  );
}

export function PhotosScreen({ push }: { push: (s: ScreenName) => void }) {
  const { familyId, activeFrameId } = useFamily();
  const [photos, setPhotos] = useState<CloudPhoto[]>([]);

  useEffect(() => {
    if (!db || !familyId || !activeFrameId) {
      setPhotos([]);
      return;
    }
    const q = query(collection(db, 'families', familyId, 'photos'), where('frameId', '==', activeFrameId), orderBy('uploadedAt', 'desc'), limit(60));
    return onSnapshot(q, (snap) => setPhotos(snap.docs.map((d) => d.data() as CloudPhoto)));
  }, [familyId, activeFrameId]);

  const remove = async (photo: CloudPhoto) => {
    if (!db || !storage || !familyId) return;
    try {
      await deleteObject(ref(storage, photo.storagePath));
    } catch {
      /* already gone from storage — still remove the metadata doc below */
    }
    await deleteDoc(doc(db, 'families', familyId, 'photos', photo.photoId));
  };

  return (
    <div>
      <button className="btn btn-primary btn-block" style={{ marginBottom: 14 }} onClick={() => push('sendPhotos')}>📷 Send Photos</button>
      {photos.length === 0 ? (
        <EmptyState title="No photos yet" text="Photos you and your family send appear here." />
      ) : (
        <div className="photo-grid">
          {photos.map((p) => <PhotoTile key={p.photoId} photo={p} onDelete={remove} />)}
        </div>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>Tap a photo to remove it from the cloud. Photos already downloaded to the Frame stay there.</p>
    </div>
  );
}
