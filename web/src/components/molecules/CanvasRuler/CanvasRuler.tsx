import type { PageSize } from '../../../lib/layout';
import './CanvasRuler.css';

/** Width of the ruler band round the page, in points. */
export const RULER_PT = 30;

/** A printer's rule in points round the page: a tick every 36 pt (half inch), a number every 72 pt. */
export function CanvasRuler({ page }: { page: PageSize }) {
  const ticks = (len: number) => Array.from({ length: Math.floor(len / 36) + 1 }, (_, k) => k * 36);
  return (
    <g className="ruler" aria-hidden="true">
      <rect className="ruler__band" x={-RULER_PT} y={-RULER_PT} width={page.widthPt + 2 * RULER_PT} height={page.heightPt + 2 * RULER_PT} />
      {ticks(page.widthPt).map((x) => (
        <g key={`x${x}`}>
          <line className="ruler__tick" x1={x} x2={x} y1={x % 72 === 0 ? -9 : -5} y2={0} />
          {x % 72 === 0 && x > 0 && (
            <text className="ruler__num" x={x} y={-11} textAnchor="middle">
              {x}
            </text>
          )}
        </g>
      ))}
      {ticks(page.heightPt).map((y) => (
        <g key={`y${y}`}>
          <line className="ruler__tick" y1={y} y2={y} x1={y % 72 === 0 ? -9 : -5} x2={0} />
          {y % 72 === 0 && y > 0 && (
            <text className="ruler__num" x={-12} y={y} textAnchor="end" dominantBaseline="central">
              {y}
            </text>
          )}
        </g>
      ))}
    </g>
  );
}
