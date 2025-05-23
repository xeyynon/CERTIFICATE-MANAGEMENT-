// Phase 3, lane S4. EXPERIMENTAL: one run's certificates as NAD's "Skill & Vocational Certificate" CSV,
// guideline V2.1 (research: MD/research/08-digilocker-nad.md). The institution, not us, uploads the file in
// its own NAD account; we only prepare it. Nothing is invented: a value we don't hold stays blank, and the
// report says why.

/** Where the column list comes from (public, no login). Read 2026-12-10; sha256 of the PDF in the research file. */
export const NAD_SKILL_TEMPLATE = {
  name: 'NAD Skill & Vocational Certificate CSV',
  version: 'V2.1',
  guideline:
    'https://cdn.digilocker.gov.in/nad/assets/sample_files/Skill/Guidelines_for_Filling_Skill_and_Vocational_Certificate_Data_in_CSV_Template_V2.1.pdf',
  readOn: '2026-12-10',
} as const;

/** The guideline's 90 CSV headers, in its order (Sl. No. 1-90). */
export const NAD_SKILL_COLUMNS = [
  'AB_NAME', 'AB_NAME_L', 'AB_NAME_SECOND', 'AB_NAME_SECOND_L', 'AB_CODE', 'ORG_NAME', 'ORG_NAME_L', 'ORG_CODE', 'ORG_ADDRESS',
  'ORG_CITY', 'ORG_DISTRICT', 'ORG_STATE', 'ORG_PIN', 'TP_NAME', 'TP_CODE', 'AA_NAME', 'AA_CODE', 'ACADEMIC_COURSE_ID',
  'COURSE_NAME', 'COURSE_NAME_L', 'COURSE_TYPE', 'SCHEME_NAME', 'SCHEME_TYPE', 'CERT_NAME', 'CERT_NAME_L', 'SECTOR',
  'NCRF_LEVEL', 'TRADE_NAME', 'TRADE_SECTOR', 'SESSION', 'DURATION', 'DURATION_UNIT', 'REGN_NO', 'RROLL', 'ABC_ACCOUNT_ID',
  'CERT_NO', 'CNAME', 'AADHAAR_NAME', 'GENDER', 'DOB', 'FNAME', 'MNAME', 'GNAME', 'G_RELATION', 'PHOTO', 'MOBILE', 'EMAIL',
  'MRKS_REC_STATUS', 'ADMISSION_YEAR', 'DOE', 'YEAR', 'MONTH', 'RESULT', 'DIVISION', 'GRADE', 'PERCENT', 'CREDIT_ELIGIBILITY',
  'TOT_CREDIT', 'NCRF_WEIGHTAGE', 'TOT_CREDIT_POINTS', 'DOI', 'POI', 'TRAINING_MODE', 'STUDENT_ADDRESS', 'CASTE', 'RELIGION',
  'NATIONALITY', 'PH', 'STREAM', 'STREAM_L', 'TOTAL_EFFORTS', 'DOR', 'DOV', 'COURSE_CREDIT_HOURS', 'NON_CREDIT_HOURS', 'FROM',
  'TO', 'CAMP_FROM', 'CAMP_TO', 'CAMP_LOCATION', 'COORDINATOR_NAME', 'CERTIFIED_COUNT', 'ADDITIONAL_RECOGNITION',
  'ONLINE_ASSIGNMENTS_MRKS', 'ONLINE_ASSIGNMENTS_TOT_MRKS', 'PROCTORED_EXAM_MRKS', 'PROCTORED_EXAM_TOT_MRKS', 'REMARKS',
  'CERT_TYPE', 'SEM',
] as const;
export type NadColumn = (typeof NAD_SKILL_COLUMNS)[number];

/** "M" in the guideline's "For NAD-DigiLocker" column. */
export const NAD_DIGILOCKER_MANDATORY: ReadonlySet<NadColumn> = new Set<NadColumn>([
  'ACADEMIC_COURSE_ID', 'COURSE_NAME', 'CERT_NAME', 'REGN_NO', 'CERT_NO', 'CNAME', 'GENDER', 'DOB', 'MRKS_REC_STATUS', 'YEAR', 'MONTH',
]);
/** "M" in the guideline's "For ABC Portal" column (credit upload; needs NCVET codes and APAAR). */
export const ABC_MANDATORY: ReadonlySet<NadColumn> = new Set<NadColumn>([
  'AB_NAME', 'AB_CODE', 'ORG_CITY', 'ORG_DISTRICT', 'ORG_STATE', 'AA_NAME', 'AA_CODE', 'ACADEMIC_COURSE_ID', 'COURSE_NAME',
  'CERT_NAME', 'NCRF_LEVEL', 'REGN_NO', 'ABC_ACCOUNT_ID', 'CERT_NO', 'CNAME', 'GENDER', 'DOB', 'MRKS_REC_STATUS', 'YEAR',
  'MONTH', 'CREDIT_ELIGIBILITY', 'TOT_CREDIT', 'TRAINING_MODE',
]);

/** One certificate of the run, as read from the database. Dates are `YYYY-MM-DD` text or null. */
export type NadSource = {
  orgName: string;
  eventName: string;
  eventStartsOn: string | null;
  eventEndsOn: string | null;
  publicId: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED';
  issuedAt: Date;
  fullName: string;
  email: string | null;
  externalId: string | null;
  /** The run's extra upload columns, keyed by the header as written. */
  fields: Record<string, string>;
};

type Source = 'system' | 'upload' | 'upload, else system';
/** Values we hold. Only these columns have one; every other column is filled from an upload column of the same name, or blank. */
type Derived = { source: Source; value: (s: NadSource) => string; blankReason: string };

const dmy = (iso: string | null) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
const eventDate = (s: NadSource) => s.eventEndsOn ?? s.eventStartsOn;
// shortcut: Asia/Kolkata for every tenant, as issuance's issuedOnFor; follow it when tenants get a time zone.
const issueDate = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);

/** NAD record flag: O-Original, M-Modification, C-Cancellation, R-Revocation. A replaced certificate no longer stands either. */
const RECORD_STATUS: Record<NadSource['status'], string> = { VALID: 'O', REVOKED: 'R', REPLACED: 'R' };

const DERIVED: Partial<Record<NadColumn, Derived>> = {
  CNAME: { source: 'system', value: (s) => s.fullName, blankReason: 'never blank: the name column is required' },
  CERT_NO: { source: 'system', value: (s) => s.publicId, blankReason: 'never blank' },
  MRKS_REC_STATUS: { source: 'system', value: (s) => RECORD_STATUS[s.status], blankReason: 'never blank' },
  EMAIL: { source: 'system', value: (s) => s.email ?? '', blankReason: 'the recipient has no e-mail address' },
  ORG_NAME: { source: 'upload, else system', value: (s) => s.orgName, blankReason: 'never blank' },
  COURSE_NAME: { source: 'upload, else system', value: (s) => s.eventName, blankReason: 'never blank' },
  REGN_NO: { source: 'upload, else system', value: (s) => s.externalId ?? '', blankReason: 'the upload had no id column (e.g. "id" or "Roll No") and no REGN_NO column' },
  YEAR: { source: 'upload, else system', value: (s) => eventDate(s)?.slice(0, 4) ?? '', blankReason: 'the event has no date' },
  MONTH: { source: 'upload, else system', value: (s) => eventDate(s)?.slice(5, 7) ?? '', blankReason: 'the event has no date' },
  FROM: { source: 'upload, else system', value: (s) => dmy(s.eventStartsOn), blankReason: 'the event has no start date' },
  TO: { source: 'upload, else system', value: (s) => dmy(eventDate(s)), blankReason: 'the event has no date' },
  DOI: { source: 'upload, else system', value: (s) => issueDate(s.issuedAt), blankReason: 'never blank' },
};

/** Why an upload-only column is blank, where the general reason isn't enough. */
const NOT_HELD: Partial<Record<NadColumn, string>> = {
  ABC_ACCOUNT_ID: 'APAAR/ABC ID: not collected; only the institution holds it',
  DOB: 'date of birth: not collected; NAD wants it as on Aadhaar, DD/MM/YYYY',
  GENDER: 'gender: not collected; NAD wants M, F or T as on Aadhaar',
  ACADEMIC_COURSE_ID: 'programme code assigned by the institution or a skill regulator: not held',
  CERT_NAME: 'certificate title: on the template artwork, not stored as data',
  AB_CODE: 'awarding body code given by NCVET: not held',
  AA_CODE: 'assessment agency code given by NCVET: not held',
  PHOTO: 'photos go to NAD as a separate zip, per year: not exported',
};
const UPLOAD_ONLY = (c: NadColumn) => NOT_HELD[c] ?? `not held: add a column headed exactly "${c}" to the run's upload to fill it`;

/**
 * Copies only an exact header match, verbatim: no aliases, no reformatting.
 * shortcut: no format check of DOB, GENDER or APAAR here (NAD's portal preview checks them); validate when a NAD user asks.
 */
const uploaded = (s: NadSource, c: NadColumn) => (Object.hasOwn(s.fields, c) ? s.fields[c]! : '');

export type ColumnReport = {
  name: NadColumn;
  mandatoryNadDigiLocker: boolean;
  mandatoryAbc: boolean;
  source: Source;
  filled: number;
  blank: number;
  /** Why the blank cells are blank; null when none are. */
  blankReason: string | null;
  /** Something the institution should check before uploading; null when nothing. */
  note: string | null;
};

const NON_LATIN = /[^\p{Script=Latin}\p{Script=Common}\p{Mn}]/u;

export function buildNadSkill(sources: NadSource[]): { rows: string[][]; columns: ColumnReport[] } {
  const rows = sources.map((s) =>
    NAD_SKILL_COLUMNS.map((c) => {
      const d = DERIVED[c];
      if (d?.source === 'system') return d.value(s);
      return uploaded(s, c) || (d ? d.value(s) : '');
    }),
  );
  const columns = NAD_SKILL_COLUMNS.map((name, i): ColumnReport => {
    const filled = rows.filter((r) => r[i] !== '').length;
    const blank = rows.length - filled;
    const d = DERIVED[name];
    const nonLatin = name === 'CNAME' ? rows.filter((r) => NON_LATIN.test(r[i]!)).length : 0;
    const revoked = name === 'MRKS_REC_STATUS' ? rows.filter((r) => r[i] === 'R').length : 0;
    return {
      name,
      mandatoryNadDigiLocker: NAD_DIGILOCKER_MANDATORY.has(name),
      mandatoryAbc: ABC_MANDATORY.has(name),
      source: d?.source ?? 'upload',
      filled,
      blank,
      blankReason: blank === 0 ? null : d ? d.blankReason : UPLOAD_ONLY(name),
      note:
        nonLatin > 0
          ? `${nonLatin} name(s) are not in Latin script; NAD asks for the name in English as on Aadhaar, and we do not transliterate`
          : revoked > 0
            ? `${revoked} row(s) are R (Revocation), which revokes a record uploaded to NAD earlier; drop them on a first upload`
            : null,
    };
  });
  return { rows, columns };
}

/**
 * RFC 4180: CRLF lines; a cell with a comma, quote or line break is quoted, quotes doubled. No BOM (as NAD's samples).
 * shortcut: no spreadsheet formula guard (a leading = + - @ stays), since a prefix would corrupt the NAD upload; add one if the
 * file is ever meant for people to open in a spreadsheet.
 */
export function toCsv(rows: readonly (readonly string[])[]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
