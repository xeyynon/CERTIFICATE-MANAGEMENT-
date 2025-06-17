import { SUGGESTED_ROLES } from '../../../lib/catalog';

/** Suggestions for a role field (`<input list=…>`); any text is still allowed. */
export function RoleOptions({ id, roles = SUGGESTED_ROLES }: { id: string; roles?: readonly string[] }) {
  return (
    <datalist id={id}>
      {roles.map((r) => (
        <option key={r} value={r} />
      ))}
    </datalist>
  );
}
