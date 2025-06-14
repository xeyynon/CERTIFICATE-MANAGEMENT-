// Values a layout field can bind to (contracts.ts LAYOUT_TEXT_KEYS, CONTRACT-v2), plus the QR code and
// any sheet column as `fields.<column>`.

export const BUILT_IN_KEYS = [
  'recipient.full_name',
  'role',
  'event.name',
  'event.dates',
  'issuer.name',
  'issued_on',
  'certificate.public_id',
  'qr',
] as const;

const LABELS: Record<string, string> = {
  'recipient.full_name': 'Recipient name',
  role: 'Role (e.g. Winner)',
  'event.name': 'Event name',
  'event.dates': 'Event dates',
  'issuer.name': 'Organisation name',
  issued_on: 'Issue date',
  'certificate.public_id': 'Certificate ID',
  qr: 'QR code (verify link)',
};

/** Plain name for a field key; sheet columns read "Sheet column: <name>". */
export function fieldLabel(key: string): string {
  if (key.startsWith('fields.')) return `Sheet column: ${key.slice('fields.'.length)}`;
  return LABELS[key] ?? key;
}

/** A sheet column name as typed by the user → its field key, or null with nothing usable. */
export function columnKey(column: string): string | null {
  const name = column.trim();
  if (!name) return null;
  return `fields.${name}`;
}
