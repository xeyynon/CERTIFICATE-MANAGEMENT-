// Public verify page (/v/:publicId, the QR target). No sign-in, no tracking, no third-party requests.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { ApiResult } from '../../../api/client';
import { getVerify, lookupVerify, type VerifyAnswer } from '../../../api/public';
import { useBrand, useBrandColors } from '../../../hooks/useBrand';
import { orgKindWord } from '../../../lib/catalog';
import { formatDate, parsePublicIdInput, safeWebsite, verifyStateOf, type VerifyKind, type VerifyState } from '../../../lib/verify';
import { BrandHeader } from '../../organisms/BrandHeader/BrandHeader';
import './VerifyView.css';

// A different shape for each outcome, so they read apart without colour (ui-status UI-153).
const SHAPES: Record<VerifyKind, ReactNode> = {
  VALID: (
    <>
      <circle cx="12" cy="12" r="11" fill="currentColor" stroke="none" />
      <path d="m7 12.5 3.5 3.5L17 9" className="verify__cut" />
    </>
  ),
  REVOKED: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M5 19 19 5" />
    </>
  ),
  REPLACED: (
    <>
      <path d="M4 8h13l-3-3M20 16H7l3 3" />
    </>
  ),
  INVALID: (
    <>
      <path d="M7.5 2h9L22 7.5v9L16.5 22h-9L2 16.5v-9Z" />
      <path d="m8.5 8.5 7 7M15.5 8.5l-7 7" />
    </>
  ),
  NOT_FOUND: (
    <>
      <circle cx="12" cy="12" r="10" strokeDasharray="4 3" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17v.5" />
    </>
  ),
  RATE_LIMITED: (
    <>
      <circle cx="12" cy="13" r="9" />
      <path d="M12 8v5l3 2M9 2h6" />
    </>
  ),
  NETWORK: (
    <>
      <path d="M12 2.5 22.5 21h-21Z" />
      <path d="M12 9.5v5M12 17.5v.5" />
    </>
  ),
  BOT_CHECK: (
    <>
      <path d="M12 2.5 22.5 21h-21Z" />
      <path d="M12 9.5v5M12 17.5v.5" />
    </>
  ),
  ERROR: (
    <>
      <path d="M12 2.5 22.5 21h-21Z" />
      <path d="M12 9.5v5M12 17.5v.5" />
    </>
  ),
};

type Shown = { publicId: string; state: VerifyState } | { publicId: string; state: null };

/** The issuer's brand only beside a record the issuer actually published: never on INVALID, not found or a failed check. */
const BRANDED: ReadonlySet<VerifyKind> = new Set(['VALID', 'REVOKED', 'REPLACED']);

function Result({ publicId, state }: { publicId: string; state: VerifyState }) {
  const f = state.facts;
  return (
    <section className={`verify__result verify__result--${state.kind.toLowerCase()}`} aria-labelledby="verify-status">
      <p className="verify__status" id="verify-status">
        <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {SHAPES[state.kind]}
        </svg>
        <span>{state.word}</span>
      </p>
      <p className="verify__meaning">{state.meaning}</p>
      {state.kind === 'REPLACED' &&
        (state.replacedByPublicId ? (
          <p>
            <Link to={`/v/${encodeURIComponent(state.replacedByPublicId)}`}>Check the newer certificate</Link>
          </p>
        ) : (
          <p className="verify__muted">The issuer did not give the newer certificate’s ID.</p>
        ))}
      {f && (
        <dl className="verify__facts">
          <dt>Holder</dt>
          <dd className="verify__holder">{f.holderName}</dd>
          <dt>Role</dt>
          <dd>{f.role ?? '—'}</dd>
          <dt>Event</dt>
          <dd>{f.eventName ?? '—'}</dd>
          <dt>Issued by</dt>
          <dd>
            {f.issuer.name ?? '—'}
            {f.issuer.kind && <span className="verify__muted"> · {orgKindWord(f.issuer.kind)}</span>}
          </dd>
          {f.issuer.website && (
            <>
              <dt>Website</dt>
              <dd>
                {safeWebsite(f.issuer.website) ? (
                  <a href={safeWebsite(f.issuer.website)!} target="_blank" rel="noopener noreferrer">
                    {f.issuer.website}
                  </a>
                ) : (
                  f.issuer.website
                )}
              </dd>
            </>
          )}
          <dt>Issued on</dt>
          <dd>{formatDate(f.issuedOn) ?? '—'}</dd>
        </dl>
      )}
      <p className="verify__id">
        Certificate ID <code>{publicId}</code>
      </p>
    </section>
  );
}

export function VerifyView() {
  const { publicId = '' } = useParams<{ publicId: string }>();
  const navigate = useNavigate();
  const [shown, setShown] = useState<Shown>({ publicId, state: null });
  const [attempt, setAttempt] = useState(0);
  const [typed, setTyped] = useState('');
  const [typedError, setTypedError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  const brand = useBrand(publicId);
  const branded = shown.publicId === publicId && !!shown.state && BRANDED.has(shown.state.kind) ? brand : null;
  useBrandColors(page, branded?.color, branded?.textColor);
  const inputId = useId();
  const errorId = useId();

  // The page's own address is what a reader compares with the domain printed under the QR code.
  const host = window.location.host;

  useEffect(() => {
    // A typed lookup already answered for this id; don't ask twice.
    if (shown.publicId === publicId && shown.state && attempt === 0) return;
    const ctrl = new AbortController();
    setShown({ publicId, state: null });
    getVerify(publicId, ctrl.signal)
      .then((r) => setShown({ publicId, state: verifyStateOf(r) }))
      .catch(() => {}); // aborted: the page moved on
    return () => ctrl.abort();
    // `shown` is read only to skip a repeat request, so it is not a dependency.
  }, [publicId, attempt]);

  async function checkAnother(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const id = parsePublicIdInput(typed);
    if (!id) {
      setTypedError('Enter the 22-character certificate ID, or paste the link from the QR code.');
      return;
    }
    setTypedError(null);
    setBusy(true);
    const r: ApiResult<VerifyAnswer> = await lookupVerify(id);
    setBusy(false);
    setShown({ publicId: id, state: verifyStateOf(r) });
    setAttempt(0);
    setTyped('');
    if (id !== publicId) navigate(`/v/${encodeURIComponent(id)}`);
    heading.current?.focus();
  }

  return (
    <main className="verify" ref={page}>
      <p className="verify__domain">
        You are on <strong>{host}</strong>. Check that this matches the address printed on the certificate. A look-alike address is a fake check.
      </p>
      <BrandHeader brand={branded} />
      <h1 className="verify__title" ref={heading} tabIndex={-1}>
        Certificate check
      </h1>
      <div role="status" aria-live="polite">
        {shown.state ? (
          <Result publicId={shown.publicId} state={shown.state} />
        ) : (
          <p className="verify__muted">Checking certificate {publicId ? <code>{publicId}</code> : null}…</p>
        )}
      </div>
      {/* Outside the live region (UI-79). Only for failures to check, never for an answer. */}
      {shown.state?.canRetry && (
        <button type="button" className="verify__button" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      )}

      <form className="verify__form" onSubmit={checkAnother} noValidate>
        <h2 className="verify__subtitle">Check another certificate</h2>
        <label htmlFor={inputId}>Certificate ID or verify link</label>
        <div className="verify__row">
          <input
            id={inputId}
            className="verify__input"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste the link from the QR code"
            aria-invalid={typedError ? true : undefined}
            aria-describedby={typedError ? errorId : undefined}
          />
          <button type="submit" className="verify__button" aria-busy={busy || undefined}>
            {busy ? 'Checking…' : 'Check certificate'}
          </button>
        </div>
        {typedError && (
          <p className="verify__field-error" id={errorId} role="alert">
            {typedError}
          </p>
        )}
      </form>
    </main>
  );
}
