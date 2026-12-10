import type { ApiError } from '../../../api/client';
import { errorSentence } from '../../../lib/errors';
import { Button } from '../../atoms/Button/Button';
import { StateBlock } from '../StateBlock/StateBlock';

/** "Couldn't load <what>" + plain cause + next step + Try again. */
export function ErrorBlock({ what, error, onRetry }: { what: string; error: ApiError; onRetry: () => void }) {
  return (
    <StateBlock kind="error" title={`Couldn't load ${what}`} action={<Button onClick={onRetry}>Try again</Button>}>
      <p>{errorSentence(error)}</p>
    </StateBlock>
  );
}
