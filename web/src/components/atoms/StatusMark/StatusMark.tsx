import { statusView, webhookStatusView } from '../../../lib/status';
import { Icon } from '../Icon/Icon';
import './StatusMark.css';

/** Status as a word, with a shape only for abnormal or in-progress states (ui-status.md UI-154/155). */
export function StatusMark({ code, kind = 'run' }: { code: string | null | undefined; kind?: 'run' | 'webhook' }) {
  const v = kind === 'webhook' ? webhookStatusView(code) : statusView(code);
  return (
    <span className={`status status--${v.tone}`}>
      {v.mark !== 'none' && <Icon name={v.mark} />}
      {v.word}
    </span>
  );
}
