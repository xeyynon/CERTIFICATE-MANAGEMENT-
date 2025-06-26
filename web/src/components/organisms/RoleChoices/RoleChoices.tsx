import { MEMBER_ROLES, ROLE_WORDS, type MemberRole } from '../../../lib/roles';

type Props = { name: string; legend: string; value: MemberRole; onChange: (r: MemberRole) => void };

/** The three roles as radio cards, each saying what the role can do. */
export function RoleChoices({ name, legend, value, onChange }: Props) {
  return (
    <fieldset className="sett__choices">
      <legend className="sett__legend">{legend}</legend>
      {MEMBER_ROLES.map((r) => (
        <label key={r} className="sett__choice">
          <input type="radio" name={name} value={r} checked={value === r} onChange={() => onChange(r)} />
          <span className="sett__choice-text">
            <span className="sett__choice-name">{ROLE_WORDS[r].word}</span>
            <span className="sett__choice-meta">{ROLE_WORDS[r].does}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
