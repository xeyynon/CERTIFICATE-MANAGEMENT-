import { asSentence, rowLabel, sortRowErrors, summariseRowErrors, type RowError } from '../../../lib/rowErrors';
import { MISSING } from '../../../lib/format';
import './RowErrorTable.css';

/** Every problem in the sheet, in sheet order. The batch was not created, so nothing is half-saved. */
export function RowErrorTable({ errors }: { errors: RowError[] }) {
  const rows = sortRowErrors(errors);
  return (
    <section className="row-errors" role="alert" aria-labelledby="row-errors-title">
      <h2 id="row-errors-title" className="row-errors__title">
        The list has {summariseRowErrors(errors)}. Nothing was saved.
      </h2>
      <p className="row-errors__note">Fix every row below, then upload or paste the list again. Row numbers count lines from the top; row 1 is the header.</p>
      <div className="table-wrap">
        <table className="table table--stack">
          <thead>
            <tr>
              <th scope="col">Row</th>
              <th scope="col">Column</th>
              <th scope="col">Problem</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => (
              <tr key={`${e.row}-${e.column ?? ''}-${i}`}>
                <td className="num" data-label="Row">
                  {rowLabel(e.row)}
                </td>
                <td className="table__wrap" data-label="Column">
                  {e.column ?? MISSING}
                </td>
                <td className="table__wrap" data-label="Problem">
                  {asSentence(e.message)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
