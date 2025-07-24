// The static verify page: renders checkCertificate's outcome. Text goes in with textContent only, never as HTML.
import { checkCertificate, type Outcome } from './check';
import { formatDate, formatInstant, idFromLocation, parsePublicIdInput, safeWebsite, viewOf } from './state';
import './style.css';

const SVG = 'http://www.w3.org/2000/svg';
// A different shape for each outcome, so they read apart without colour (same marks as the main verify page).
const WARN = ['M12 2.5 22.5 21h-21Z', 'M12 9.5v5M12 17.5v.5'];
const SHAPES: Record<Outcome['kind'], Array<{ circle?: [number, number, number]; d?: string; fill?: boolean; dash?: boolean; cut?: boolean }>> = {
  VALID: [{ circle: [12, 12, 11], fill: true }, { d: 'm7 12.5 3.5 3.5L17 9', cut: true }],
  REVOKED: [{ circle: [12, 12, 10] }, { d: 'M5 19 19 5' }],
  REPLACED: [{ d: 'M4 8h13l-3-3M20 16H7l3 3' }],
  INVALID: [{ d: 'M7.5 2h9L22 7.5v9L16.5 22h-9L2 16.5v-9Z' }, { d: 'm8.5 8.5 7 7M15.5 8.5l-7 7' }],
  NOT_FOUND: [{ circle: [12, 12, 10], dash: true }, { d: 'M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17v.5' }],
  NETWORK: WARN.map((d) => ({ d })),
  UNAVAILABLE: WARN.map((d) => ({ d })),
  UNSUPPORTED: WARN.map((d) => ({ d })),
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: { className?: string; text?: string } = {}, ...children: Node[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (props.className) e.className = props.className;
  if (props.text !== undefined) e.textContent = props.text;
  e.append(...children);
  return e;
}

function mark(kind: Outcome['kind']): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '40', height: '40', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }))
    svg.setAttribute(k, v);
  for (const s of SHAPES[kind]) {
    const node = document.createElementNS(SVG, s.circle ? 'circle' : 'path');
    if (s.circle) {
      node.setAttribute('cx', String(s.circle[0]));
      node.setAttribute('cy', String(s.circle[1]));
      node.setAttribute('r', String(s.circle[2]));
    } else node.setAttribute('d', s.d!);
    if (s.fill) {
      node.setAttribute('fill', 'currentColor');
      node.setAttribute('stroke', 'none');
    }
    if (s.dash) node.setAttribute('stroke-dasharray', '4 3');
    if (s.cut) node.setAttribute('class', 'verify__cut');
    svg.append(node);
  }
  return svg;
}

function fact(dl: HTMLDListElement, term: string, value: Node | string, className?: string): void {
  const dd = el('dd', { className });
  dd.append(value);
  dl.append(el('dt', { text: term }), dd);
}

function result(publicId: string, o: Outcome): HTMLElement {
  const v = viewOf(o);
  const section = el('section', { className: `verify__result verify__result--${o.kind.toLowerCase()}` });
  section.setAttribute('aria-labelledby', 'verify-status');
  const status = el('p', { className: 'verify__status' }, mark(o.kind), el('span', { text: v.word }));
  status.id = 'verify-status';
  section.append(status, el('p', { className: 'verify__meaning', text: v.meaning }));
  if (o.kind === 'REPLACED') {
    if (o.replacedByPublicId) {
      const a = el('a', { text: 'Check the newer certificate' });
      a.href = `/?id=${encodeURIComponent(o.replacedByPublicId)}`;
      section.append(el('p', {}, a));
    } else section.append(el('p', { className: 'verify__muted', text: 'The issuer did not give the newer certificate’s ID.' }));
  }
  const f = o.facts;
  if (f) {
    const dl = el('dl', { className: 'verify__facts' });
    fact(dl, 'Holder', f.holderName, 'verify__holder');
    fact(dl, 'Role', f.role);
    fact(dl, 'Event', f.eventName);
    fact(dl, 'Issued by', f.issuerName);
    if (f.issuerWebsite) {
      const href = safeWebsite(f.issuerWebsite);
      if (href) {
        const a = el('a', { text: f.issuerWebsite });
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        fact(dl, 'Website', a);
      } else fact(dl, 'Website', f.issuerWebsite);
    }
    fact(dl, 'Issued on', formatDate(f.issuedOn) ?? f.issuedOn);
    section.append(dl);
  }
  const asOf = formatInstant(o.listAsOf);
  if (asOf && (o.kind === 'VALID' || o.kind === 'REVOKED')) section.append(el('p', { className: 'verify__muted verify__small', text: `Revocation list published ${asOf}.` }));
  section.append(el('p', { className: 'verify__id', text: 'Certificate ID ' }, el('code', { text: publicId })));
  return section;
}

const live = document.getElementById('verify-live')!;
const retry = document.getElementById('verify-retry') as HTMLButtonElement;
const host = document.getElementById('verify-host')!;
const form = document.getElementById('verify-form') as HTMLFormElement;
const input = document.getElementById('verify-input') as HTMLInputElement;
const fieldError = document.getElementById('verify-input-error')!;

// The page's own address is what a reader compares with the domain printed on the certificate.
host.textContent = window.location.host;

async function run(publicId: string): Promise<void> {
  retry.hidden = true;
  live.replaceChildren(el('p', { className: 'verify__muted', text: 'Checking certificate ' }, el('code', { text: publicId }), document.createTextNode('…')));
  const outcome = await checkCertificate(publicId, { base: `${window.location.origin}/` });
  live.replaceChildren(result(publicId, outcome));
  retry.hidden = !viewOf(outcome).canRetry;
}

const id = idFromLocation(window.location.pathname, window.location.search);
if (id === null) {
  live.replaceChildren(
    el('p', { className: 'verify__muted', text: 'This link does not contain a certificate ID. Paste the link or the 22-character ID from the certificate below.' }),
  );
} else if (id !== undefined) {
  void run(id);
  retry.addEventListener('click', () => void run(id));
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const typed = parsePublicIdInput(input.value);
  if (!typed) {
    fieldError.textContent = 'Enter the 22-character certificate ID, or paste the link from the QR code.';
    fieldError.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', 'verify-input-error');
    input.focus();
    return;
  }
  // ?id= works on every static host; /v/<id> needs the host to fall back to index.html.
  window.location.assign(`/?id=${encodeURIComponent(typed)}`);
});
