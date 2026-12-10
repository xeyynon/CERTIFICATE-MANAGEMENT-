import { Component, type ReactNode } from 'react';
import { CHUNK_RELOAD_KEY, isChunkError, shouldReload } from '../../../lib/chunkReload';
import { Button } from '../../atoms/Button/Button';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';

type State = { failed: boolean; chunk: boolean };

/** Reads the stamp; storage can be blocked, so a failure counts as "no stamp". */
function readStamp(): string | null {
  try {
    return sessionStorage.getItem(CHUNK_RELOAD_KEY);
  } catch {
    return null;
  }
}

/** Reloads once (at most once a minute) to pick up new chunks after a deploy; else shows a Reload button. */
export function reloadForNewChunks(): boolean {
  const now = Date.now();
  if (!shouldReload(readStamp(), now)) return false;
  try {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    return false; // without a stamp a reload could loop
  }
  window.location.reload();
  return true;
}

/** Wraps each lazy screen (stack.md ST-20). */
export class ChunkErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false, chunk: false };

  static getDerivedStateFromError(err: unknown): State {
    return { failed: true, chunk: isChunkError(err) };
  }

  componentDidCatch(err: unknown) {
    if (isChunkError(err)) reloadForNewChunks();
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="page">
        <StateBlock
          kind="error"
          title="This screen did not load"
          action={
            <Button variant="primary" onClick={() => window.location.reload()}>
              Reload the page
            </Button>
          }
        >
          <p>
            {this.state.chunk
              ? 'The app was probably updated while this page was open. Reloading gets the new version.'
              : 'Something on this screen failed. Reloading usually fixes it.'}
          </p>
        </StateBlock>
      </section>
    );
  }
}
