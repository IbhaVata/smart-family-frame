import { useState } from 'react';
import { signOut } from 'firebase/auth';
import { auth } from '@/firebase';
import { useFamily } from '@/FamilyContext';
import { createWhatsAppLinkCode } from '@/lib/api';
import type { ScreenName } from '@/App';

export function SettingsScreen({ push }: { push: (s: ScreenName) => void }) {
  const { displayName, familyId, isOwner } = useFamily();
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const linkWhatsApp = async () => {
    if (!familyId) return;
    setBusy(true);
    setError(null);
    try {
      setCode(await createWhatsAppLinkCode({ familyId }));
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^\w+\/[\w-]+:\s*/, '') : 'Could not generate a code.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="card">
        <h2>You</h2>
        <p className="title">{displayName}</p>
      </div>

      <div className="card">
        <h2>Link WhatsApp</h2>
        <p className="muted">Send photos and quick household/reminder commands from WhatsApp.</p>
        {code ? (
          <>
            <p>
              Send <strong>LINK {code.code}</strong> to the Smart Family Frame WhatsApp number. Expires in 10 minutes.
            </p>
          </>
        ) : (
          <button className="btn btn-block" disabled={busy} onClick={() => void linkWhatsApp()}>{busy ? 'Generating…' : 'Get a link code'}</button>
        )}
        {error && <p className="error-text">{error}</p>}
      </div>

      <div className="card">
        <h2>Family</h2>
        <button className="btn btn-block" style={{ marginBottom: 8 }} onClick={() => push('members')}>Members</button>
        <button className="btn btn-block" style={{ marginBottom: 8 }} onClick={() => push('frames')}>Frames</button>
        <button className="btn btn-block" onClick={() => push('albums')}>Albums</button>
      </div>

      {!isOwner && <p className="muted small">Some settings are available to the family owner only.</p>}

      <button className="btn btn-block" onClick={() => auth && void signOut(auth)}>Sign out</button>
      <p className="muted small" style={{ textAlign: 'center', marginTop: 16 }}>Smart Family Frame V2 · Family App</p>
    </div>
  );
}
