import type { ApiError } from '../../../api/client';
import { errorSentence } from '../../../lib/errors';
import { plural } from '../../../lib/format';
import { Button } from '../../atoms/Button/Button';
import { FormAlert } from '../FormAlert/FormAlert';
import './ListFooter.css';

type Props = { shown: number; noun: [string, string]; hasMore: boolean; more: 'idle' | 'loading' | ApiError; onMore: () => void };

/** States the cap of a paged list: "Showing 50 batches · Show more" (ui-ux.md UI-06). */
export function ListFooter({ shown, noun, hasMore, more, onMore }: Props) {
  return (
    <div className="list-footer">
      <span className="list-footer__count num">
        {hasMore ? `Showing the first ${plural(shown, noun[0], noun[1])}; there are more` : `${plural(shown, noun[0], noun[1])}, all shown`}
      </span>
      {hasMore && (
        <Button busy={more === 'loading'} onClick={onMore}>
          Show more
        </Button>
      )}
      {typeof more === 'object' && <FormAlert message={`Couldn't load more. ${errorSentence(more)}`} />}
    </div>
  );
}
