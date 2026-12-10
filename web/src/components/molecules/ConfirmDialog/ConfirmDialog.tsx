import type { ReactNode } from 'react';
import { Button } from '../../atoms/Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { FormAlert } from '../FormAlert/FormAlert';

type Props = {
  open: boolean;
  title: string;
  children: ReactNode;
  confirm: string;
  danger?: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
  focusOnClose?: string | null;
};

/** "Are you sure" for actions that can't be undone. "Not now" comes first, so it has the focus. */
export function ConfirmDialog({ open, title, children, confirm, danger = false, busy, error, onConfirm, onClose, focusOnClose }: Props) {
  return (
    <Dialog open={open} title={title} onClose={onClose} focusOnClose={focusOnClose}>
      {children}
      <FormAlert message={error} />
      <div className="dialog__actions">
        <Button onClick={onClose}>Not now</Button>
        <Button variant={danger ? 'danger' : 'primary'} busy={busy} onClick={onConfirm}>
          {confirm}
        </Button>
      </div>
    </Dialog>
  );
}
