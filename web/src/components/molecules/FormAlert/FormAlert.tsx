import { Icon } from '../../atoms/Icon/Icon';
import './FormAlert.css';

/** A form-level failure next to the submit button: ink + drawn mark + words, announced (UI-25). */
export function FormAlert({ message }: { message: string | null }) {
  return (
    <p className="form-alert" role="alert">
      {message && (
        <>
          <Icon name="warning" />
          <span>{message}</span>
        </>
      )}
    </p>
  );
}
