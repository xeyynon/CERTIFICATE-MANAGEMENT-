import { Outlet } from 'react-router';
import { SessionProvider } from '../../../hooks/useSession';

/** Issuer routes share one session check (GET /api/me). */
export function SessionLayout() {
  return (
    <SessionProvider>
      <Outlet />
    </SessionProvider>
  );
}
