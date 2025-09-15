// Sheet upload errors (POST /api/batches → 422 INVALID_ROWS). Nothing is saved when any row fails,
// so the screen lists every error; these helpers read, order and summarise them.
// Row numbers are 1-based sheet rows and row 1 is the header (server batches/sheet.ts).

export type RowError = { row: number; column: string | null; code: string; message: string };

/** Reads the 422 detail defensively; anything that is not the documented shape gives null. */
export function readRowErrors(detail: unknown): RowError[] | null {
  const errors = (detail as { errors?: unknown } | null | undefined)?.errors;
  if (!Array.isArray(errors)) return null;
  const out: RowError[] = [];
  for (const e of errors) {
    if (!e || typeof e !== 'object') return null;
    const { row, column, code, message } = e as Record<string, unknown>;
    if (typeof row !== 'number' || typeof message !== 'string') return null;
    out.push({
      row,
      column: typeof column === 'string' && column !== '' ? column : null,
      code: typeof code === 'string' ? code : '',
      message,
    });
  }
  return out;
}

/** Sheet order: by row, then column name (whole-row errors first within a row). Never mutates. */
export function sortRowErrors(errors: readonly RowError[]): RowError[] {
  return errors.toSorted((a, b) => a.row - b.row || (a.column ?? '').localeCompare(b.column ?? ''));
}

/** "3 problems in 2 rows" / "1 problem in row 4". */
export function summariseRowErrors(errors: readonly RowError[]): string {
  const n = errors.length;
  const rows = new Set(errors.map((e) => e.row));
  const problems = `${n} ${n === 1 ? 'problem' : 'problems'}`;
  if (rows.size === 1) return `${problems} in row ${rowLabel([...rows][0]!)}`;
  return `${problems} in ${rows.size} rows`;
}

/** Row 1 is the header row. */
export function rowLabel(row: number): string {
  return row === 1 ? '1 (header)' : String(row);
}

/** The server writes messages in lower case ("the header row has no …"); show them as sentences. */
export function asSentence(message: string): string {
  const m = message.trim();
  return m ? m[0]!.toLocaleUpperCase() + m.slice(1) : m;
}
