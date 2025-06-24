import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { fieldLabel } from '../../../lib/fieldKeys';
import { fieldBox, textAnchorX, type LayoutField, type PageSize } from '../../../lib/layout';
import { CanvasRuler, RULER_PT } from '../../molecules/CanvasRuler/CanvasRuler';
import './FieldCanvas.css';

type Props = {
  page: PageSize;
  backgroundSrc: string;
  fields: LayoutField[];
  selected: number | null;
  onSelect: (i: number) => void;
  /** Absolute position in points (drag). */
  onPlace: (i: number, x: number, y: number) => void;
  /** Arrow-key nudge; the moved field, or null when the key is not an arrow. */
  onNudge: (i: number, key: string, shift: boolean) => LayoutField | null;
};

type Drag = { i: number; pointerId: number; startX: number; startY: number; fx: number; fy: number; ptPerPx: number };

/**
 * The page in PDF points (SVG viewBox = points, so no conversion when drawing), with a points ruler
 * round it. Boxes only show where each value goes; the server's PDF preview shows the real result.
 */
export function FieldCanvas({ page, backgroundSrc, fields, selected, onSelect, onPlace, onNudge }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const [bgFailed, setBgFailed] = useState(false);
  const [announce, setAnnounce] = useState('');
  const W = page.widthPt;
  const H = page.heightPt;

  const down = (i: number, e: PointerEvent<SVGGElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    const f = fields[i];
    const rect = svg.current?.getBoundingClientRect();
    if (!f || !rect || rect.width === 0) return;
    e.preventDefault(); // no text selection or scroll while dragging
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    onSelect(i);
    const ptPerPx = (W + 2 * RULER_PT) / rect.width;
    drag.current = { i, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, fx: f.x, fy: f.y, ptPerPx };
  };
  const move = (e: PointerEvent<SVGGElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    onPlace(d.i, d.fx + (e.clientX - d.startX) * d.ptPerPx, d.fy + (e.clientY - d.startY) * d.ptPerPx);
  };
  const up = (e: PointerEvent<SVGGElement>) => {
    if (drag.current?.pointerId === e.pointerId) drag.current = null;
  };
  const key = (i: number, e: KeyboardEvent<SVGGElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const moved = onNudge(i, e.key, e.shiftKey);
    if (moved) {
      e.preventDefault();
      setAnnounce(`${fieldLabel(moved.key)}: x ${moved.x} pt, y ${moved.y} pt`);
    }
  };

  return (
    <div className="canvas">
      <svg
        ref={svg}
        className="canvas__svg"
        viewBox={`${-RULER_PT} ${-RULER_PT} ${W + 2 * RULER_PT} ${H + 2 * RULER_PT}`}
        role="group"
        aria-label="Certificate page. Select a field, then drag it or move it with the arrow keys (Shift moves 10 points)."
      >
        <CanvasRuler page={page} />
        <rect className="canvas__page" x={0} y={0} width={W} height={H} />
        {!bgFailed && <image href={backgroundSrc} x={0} y={0} width={W} height={H} preserveAspectRatio="none" onError={() => setBgFailed(true)} />}
        {bgFailed && (
          <text className="canvas__note" x={W / 2} y={H / 2} textAnchor="middle">
            The background image did not load. Fields can still be placed.
          </text>
        )}
        {fields.map((f, i) => {
          const b = fieldBox(f);
          const label = fieldLabel(f.key);
          const isSel = i === selected;
          const t = f.kind === 'text' ? textAnchorX(f) : null;
          return (
            <g
              key={`${f.key}-${i}`}
              className={`canvas__field${isSel ? ' canvas__field--selected' : ''}`}
              tabIndex={0}
              role="button"
              aria-pressed={isSel}
              aria-label={`${label}, x ${f.x} pt, y ${f.y} pt`}
              onPointerDown={(e) => down(i, e)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={up}
              onFocus={() => onSelect(i)}
              onKeyDown={(e) => key(i, e)}
            >
              <rect className="canvas__halo" x={b.x} y={b.y} width={b.w} height={b.h} />
              <rect className="canvas__box" x={b.x} y={b.y} width={b.w} height={b.h} />
              {t && f.kind === 'text' ? (
                <text className={`canvas__text canvas__text--${f.font}`} x={t.x} y={b.y + f.fontSize} textAnchor={t.anchor} fontSize={f.fontSize} fill={f.color}>
                  {label}
                </text>
              ) : (
                <text className="canvas__qr" x={b.x + b.w / 2} y={b.y + b.h / 2} textAnchor="middle" dominantBaseline="central" fontSize={Math.max(8, b.w / 5)}>
                  QR
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <p className="sr-only" role="status">
        {announce}
      </p>
      {bgFailed && (
        <p className="canvas__warn" role="alert">
          The background image did not load, so field positions can't be checked against the design. Reload the page to try again.
        </p>
      )}
    </div>
  );
}
