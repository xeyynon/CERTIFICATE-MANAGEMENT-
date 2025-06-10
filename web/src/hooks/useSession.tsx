// The signed-in user and organisation (GET /api/me), shared by every issuer screen. Public pages
// (/v, /h) sit outside this provider so recipients never hit the session check.
import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ApiError } from '../api/client';
import { getMe, type Me } from '../api/session';

export type SessionState =
  | { state: 'loading' }
  | { state: 'signed-out'; expired: boolean }
  | { state: 'error'; error: ApiError }
  | { state: 'signed-in'; me: Me };

type SessionApi = { session: SessionState; refresh: () => Promise<SessionState>; expire: () => void };

const SessionContext = createContext<SessionApi | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionState>({ state: 'loading' });

  const refresh = useCallback(async (): Promise<SessionState> => {
    const r = await getMe();
    const next: SessionState = r.ok
      ? { state: 'signed-in', me: r.data }
      : r.error.status === 401
        ? { state: 'signed-out', expired: false }
        : { state: 'error', error: r.error };
    setSession(next);
    return next;
  }, []);

  // Any screen that gets a 401 calls this: the shell then sends the user to sign-in.
  const expire = useCallback(() => setSession({ state: 'signed-out', expired: true }), []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(() => ({ session, refresh, expire }), [session, refresh, expire]);
  return <SessionContext value={value}>{children}</SessionContext>;
}

export function useSession(): SessionApi {
  const ctx = use(SessionContext);
  if (!ctx) throw new Error('useSession outside SessionProvider');
  return ctx;
}
