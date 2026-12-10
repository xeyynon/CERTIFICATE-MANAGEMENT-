import { useMemo, useState } from 'react';
import { describeRule, nearColumn, parseSample, previewRules, type Rule } from '../../../lib/rules';
import { plural } from '../../../lib/format';
import { Field } from '../../molecules/Field/Field';
import './RulesPreview.css';

const EXAMPLE = 'name,email,attendance\nप्रिया शर्मा,priya@example.org,62\nKarthikeyan S,karthik@example.org,91';

/**
 * Try the rules on a few pasted rows before saving. Runs in this browser with the same rules as the
 * server; the server checks again on upload and its answer is the one that counts. Nothing is sent.
 */
export function RulesPreview({ rules }: { rules: Rule[] | null }) {
  const [text, setText] = useState('');
  const sample = useMemo(() => parseSample(text), [text]);
  const result = rules && sample.header.length ? previewRules(rules, sample) : null;
  return (
    <div className="preview-rules">
      <Field
        id="rules-sample"
        label="Sample rows"
        hint="Paste a few rows with the header row, from a spreadsheet (tab-separated) or as CSV. Nothing is uploaded or saved."
      >
        {(a) => <textarea {...a} className="input preview-rules__paste" rows={6} spellCheck={false} placeholder={EXAMPLE} value={text} onChange={(e) => setText(e.target.value)} />}
      </Field>
      <div aria-live="polite" className="preview-rules__result">
        {!rules && <p className="preview-rules__note">Fix the rules above to see the preview.</p>}
        {rules && !text.trim() && <p className="preview-rules__note">Paste rows to see who would get a certificate.</p>}
        {result && result.missing.length > 0 && (
          <p className="preview-rules__note">
            <strong>The upload would be refused:</strong>{' '}
            {result.missing
              .map((c) => {
                const near = nearColumn(c, sample.header);
                return `the rules check the column "${c}", which the sheet does not have${near ? ` (it has "${near}", but names must match exactly)` : ''}`;
              })
              .join('; ')}
            .
          </p>
        )}
        {result && result.missing.length === 0 && (
          <>
            <p className="preview-rules__note num">
              {result.eligible} of {plural(result.rows.length, 'row', 'rows')} would get a certificate
              {rules?.length ? ` (${rules.map(describeRule).join('; ')})` : ' (no rules: everyone)'}.
            </p>
            {result.refused > 0 && (
              <p className="preview-rules__note">
                <strong>The upload would be refused:</strong> {plural(result.refused, 'row has', 'rows have')} a value that is not a plain number. Fix the
                sheet, then upload.
              </p>
            )}
            {result.rows.length > 0 && (
              <div className="table-wrap">
                <table className="table table--stack">
                  <thead>
                    <tr>
                      <th scope="col">Row</th>
                      <th scope="col">Name</th>
                      <th scope="col">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((r) => (
                      <tr key={r.row}>
                        <td className="num" data-label="Row">
                          {r.row}
                        </td>
                        <td className="table__wrap" data-label="Name">
                          {r.label}
                        </td>
                        <td className="table__wrap" data-label="Result">
                          {r.errors.length > 0 ? (
                            <strong>Row error: {r.errors.join('; ')}</strong>
                          ) : r.reasons.length === 0 ? (
                            <span className="preview-rules__ok">Eligible</span>
                          ) : (
                            `Not eligible: ${r.reasons.join('; ')}`
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
