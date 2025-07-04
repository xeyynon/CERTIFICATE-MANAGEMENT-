// The holder's page (/h/:publicId#t=<token>, the e-mail link). No sign-in: the token in the fragment is the
// only key. It is read once, kept in memory, sent only in a header, and dropped from the address bar.
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { ApiError } from '../../../api/client';
import { getHolder, getHolderFile, type HolderDetails } from '../../../api/public';
import { useBrand, useBrandColors } from '../../../hooks/useBrand';
import { orgKindWord } from '../../../lib/catalog';
import { LINKEDIN_ADD_URL, downloadName, formatDate, formatInstantDate, holderErrorOf, pdfBlockedReason, readHolderToken, safeWebsite } from '../../../lib/verify';
import { BrandHeader } from '../../organisms/BrandHeader/BrandHeader';
import './HolderView.css';

type Load = { state: 'loading' } | { state: 'ok'; details: HolderDetails } | { state: 'error'; error: ApiError };
type FileName = 'certificate.pdf' | 'credential.jwt';

const STATUS_WORDS: Record<HolderDetails['status'], string> = {
  VALID: 'Valid',
  REVOKED: 'Revoked by the issuer: no longer valid',
  REPLACED: 'Replaced by a newer certificate: no longer valid',
};

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // Give the browser a moment to start the download before the URL is released.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function Actions({ details, token }: { details: HolderDetails; token: string }) {
  const [busy, setBusy] = useState<FileName | null>(null);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [showLink, setShowLink] = useState(false);
  const blocked = pdfBlockedReason(details.status);

  async function download(file: FileName) {
    if (busy) return;
    setBusy(file);
    setNote(null);
    const r = await getHolderFile(details.publicId, token, file);
    setBusy(null);
    if (!r.ok) return setNote({ text: holderErrorOf(r.error), error: true });
    saveBlob(r.data, downloadName(details.publicId, file));
    setNote({ text: file === 'certificate.pdf' ? 'PDF saved to your downloads' : 'Credential file saved to your downloads', error: false });
  }

  async function copyLink() {
    if (!details.verifyUrl) return;
    setNote(null);
    try {
      await navigator.clipboard.writeText(details.verifyUrl);
      setNote({ text: 'Verify link copied', error: false });
    } catch {
      // Clipboard blocked (permissions, insecure origin): show the link to copy by hand.
      setShowLink(true);
    }
  }

  return (
    <section className="holder__actions" aria-labelledby="holder-actions">
      <h2 className="holder__subtitle" id="holder-actions">
        Download and share
      </h2>
      <div className="holder__buttons">
        <button type="button" className="holder__button holder__button--primary" onClick={() => download('certificate.pdf')} disabled={!!blocked} aria-busy={busy === 'certificate.pdf' || undefined} aria-describedby={blocked ? 'holder-pdf-blocked' : undefined}>
          {busy === 'certificate.pdf' ? 'Preparing PDF…' : 'Download PDF'}
        </button>
        <button type="button" className="holder__button" onClick={() => download('credential.jwt')} aria-busy={busy === 'credential.jwt' || undefined}>
          {busy === 'credential.jwt' ? 'Preparing file…' : 'Download credential file'}
        </button>
        <button type="button" className="holder__button" onClick={copyLink} disabled={!details.verifyUrl} aria-describedby={details.verifyUrl ? undefined : 'holder-no-link'}>
          Copy verify link
        </button>
        <a className="holder__button" href={LINKEDIN_ADD_URL} target="_blank" rel="noopener noreferrer">
          Add to LinkedIn
        </a>
      </div>
      {blocked && (
        <p className="holder__muted" id="holder-pdf-blocked">
          PDF: {blocked}
        </p>
      )}
      {!details.verifyUrl && (
        <p className="holder__muted" id="holder-no-link">
          Verify link: not available because the site address is not set up. Tell the issuer.
        </p>
      )}
      <p role="status" className={note?.error ? 'holder__error' : 'holder__muted'}>
        {note?.text}
      </p>
      {showLink && details.verifyUrl && (
        <p>
          <label htmlFor="holder-link">Copying is blocked in this browser. Select and copy the link</label>
          <input id="holder-link" className="holder__input" readOnly value={details.verifyUrl} onFocus={(e) => e.currentTarget.select()} />
        </p>
      )}
      <p className="holder__muted">
        LinkedIn no longer fills in certificate details. After LinkedIn opens, paste the credential ID <code>{details.publicId}</code>
        {details.verifyUrl ? (
          <>
            {' '}
            and the credential URL <code>{details.verifyUrl}</code>
          </>
        ) : null}
        .
      </p>
      <p className="holder__muted">
        The credential file is the signed record of this certificate. Anyone can check it against the issuer’s public keys without this site.
      </p>
    </section>
  );
}

export function HolderView() {
  const { publicId = '' } = useParams<{ publicId: string }>();
  // Read once, before the effect below removes it from the address bar (also safe under StrictMode's double render).
  const [token] = useState(() => readHolderToken(window.location.hash));
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const page = useRef<HTMLElement>(null);
  const brand = useBrand(publicId);
  // Shown once the holder's own record has opened (it proves the link); never on an error.
  const branded = load.state === 'ok' ? brand : null;
  useBrandColors(page, branded?.color, branded?.textColor);

  useEffect(() => {
    // Drop the token from the address bar and history, so it isn't shared, bookmarked or shown on screen.
    if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }, []);

  useEffect(() => {
    if (!token) return;
    const ctrl = new AbortController();
    setLoad({ state: 'loading' });
    getHolder(publicId, token, ctrl.signal)
      .then((r) => setLoad(r.ok ? { state: 'ok', details: r.data } : { state: 'error', error: r.error }))
      .catch(() => {}); // aborted: the page moved on
    return () => ctrl.abort();
  }, [publicId, token, attempt]);

  if (!token) {
    return (
      <main className="holder">
        <h1 className="holder__title">Your certificate</h1>
        <p role="alert">
          This page needs the private link from your certificate e-mail. Open that link again. For your privacy, the key in the link is removed from the
          address bar once the page opens, so reloading the page does not work. If the link no longer works, ask the issuer to resend it.
        </p>
      </main>
    );
  }

  return (
    <main className="holder" ref={page}>
      <BrandHeader brand={branded} />
      <h1 className="holder__title">Your certificate</h1>
      {load.state === 'loading' && (
        <p role="status" className="holder__muted">
          Loading your certificate…
        </p>
      )}
      {load.state === 'error' && (
        <div role="alert">
          <p>Could not open your certificate. {holderErrorOf(load.error)}</p>
          {load.error.status !== 404 && (
            <button type="button" className="holder__button" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          )}
        </div>
      )}
      {load.state === 'ok' && (
        <>
          <p className={`holder__status holder__status--${load.details.status.toLowerCase()}`}>{STATUS_WORDS[load.details.status]}</p>
          {load.details.status === 'REPLACED' && load.details.replacedByPublicId && (
            <p>
              <Link to={`/v/${encodeURIComponent(load.details.replacedByPublicId)}`}>Check the newer certificate</Link>
            </p>
          )}
          <dl className="holder__facts">
            <dt>Name</dt>
            <dd className="holder__name">{load.details.holderName ?? '—'}</dd>
            <dt>Role</dt>
            <dd>{load.details.role ?? '—'}</dd>
            <dt>Event</dt>
            <dd>{load.details.eventName ?? '—'}</dd>
            <dt>Issued by</dt>
            <dd>
              {load.details.issuer.name ?? '—'}
              {load.details.issuer.kind && <span className="holder__muted"> · {orgKindWord(load.details.issuer.kind)}</span>}
            </dd>
            {load.details.issuer.website && (
              <>
                <dt>Website</dt>
                <dd>
                  {safeWebsite(load.details.issuer.website) ? (
                    <a href={safeWebsite(load.details.issuer.website)!} target="_blank" rel="noopener noreferrer">
                      {load.details.issuer.website}
                    </a>
                  ) : (
                    load.details.issuer.website
                  )}
                </dd>
              </>
            )}
            <dt>Issued on</dt>
            <dd>{formatDate(load.details.issuedOn) ?? '—'}</dd>
            <dt>Certificate ID</dt>
            <dd>
              <code>{load.details.publicId}</code>
            </dd>
          </dl>
          <Actions details={load.details} token={token} />
          <p className="holder__muted">
            Keep your e-mail link private: it lets anyone download your certificate
            {formatInstantDate(load.details.linkExpiresAt) ? ` until ${formatInstantDate(load.details.linkExpiresAt)}` : ''}. Share the verify link instead.
          </p>
        </>
      )}
    </main>
  );
}
