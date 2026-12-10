// Routes (CONTRACT-v2.md "SPA routes"). Every screen is its own lazy chunk behind a ChunkErrorBoundary
// (stack.md ST-19/20). Public recipient pages (/v, /h) sit outside the session so they never call
// /api/me and never show the issuer's chrome.
import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router';
import { ChunkErrorBoundary, reloadForNewChunks } from './components/organisms/ChunkErrorBoundary/ChunkErrorBoundary';
import { StateBlock } from './components/molecules/StateBlock/StateBlock';
import { SessionLayout } from './components/views/SessionLayout/SessionLayout';
import { AppShell } from './components/views/AppShell/AppShell';
import { GuestShell } from './components/views/GuestShell/GuestShell';
import './base.css';

const VerifyView = lazy(() => import('./components/views/VerifyView/VerifyView').then((m) => ({ default: m.VerifyView })));
const HolderView = lazy(() => import('./components/views/HolderView/HolderView').then((m) => ({ default: m.HolderView })));
const SignInView = lazy(() => import('./components/views/SignInView/SignInView').then((m) => ({ default: m.SignInView })));
const SignUpView = lazy(() => import('./components/views/SignUpView/SignUpView').then((m) => ({ default: m.SignUpView })));
const OnboardingView = lazy(() => import('./components/views/OnboardingView/OnboardingView').then((m) => ({ default: m.OnboardingView })));
const HomeView = lazy(() => import('./components/views/HomeView/HomeView').then((m) => ({ default: m.HomeView })));
const EventsView = lazy(() => import('./components/views/EventsView/EventsView').then((m) => ({ default: m.EventsView })));
const EventView = lazy(() => import('./components/views/EventView/EventView').then((m) => ({ default: m.EventView })));
const TemplatesView = lazy(() => import('./components/views/TemplatesView/TemplatesView').then((m) => ({ default: m.TemplatesView })));
const TemplateEditorView = lazy(() =>
  import('./components/views/TemplateEditorView/TemplateEditorView').then((m) => ({ default: m.TemplateEditorView })),
);
const IssueView = lazy(() => import('./components/views/IssueView/IssueView').then((m) => ({ default: m.IssueView })));
const RunView = lazy(() => import('./components/views/RunView/RunView').then((m) => ({ default: m.RunView })));
const CertificatesView = lazy(() => import('./components/views/CertificatesView/CertificatesView').then((m) => ({ default: m.CertificatesView })));
const SettingsView = lazy(() => import('./components/views/SettingsView/SettingsView').then((m) => ({ default: m.SettingsView })));
const SettingsLayout = lazy(() => import('./components/views/SettingsLayout/SettingsLayout').then((m) => ({ default: m.SettingsLayout })));
const MembersView = lazy(() => import('./components/views/MembersView/MembersView').then((m) => ({ default: m.MembersView })));
const BrandingView = lazy(() => import('./components/views/BrandingView/BrandingView').then((m) => ({ default: m.BrandingView })));
const ApprovalsView = lazy(() => import('./components/views/ApprovalsView/ApprovalsView').then((m) => ({ default: m.ApprovalsView })));
const DevelopersView = lazy(() => import('./components/views/DevelopersView/DevelopersView').then((m) => ({ default: m.DevelopersView })));
const WebhookView = lazy(() => import('./components/views/WebhookView/WebhookView').then((m) => ({ default: m.WebhookView })));
const RulesView = lazy(() => import('./components/views/RulesView/RulesView').then((m) => ({ default: m.RulesView })));
const JoinView = lazy(() => import('./components/views/JoinView/JoinView').then((m) => ({ default: m.JoinView })));
const NotFoundView = lazy(() => import('./components/views/NotFoundView/NotFoundView').then((m) => ({ default: m.NotFoundView })));

function Screen({ children }: { children: ReactNode }) {
  return (
    <ChunkErrorBoundary>
      <Suspense fallback={<StateBlock kind="loading" title="Loading this screen…" />}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}

export function App() {
  // A chunk preloaded by Vite can also 404 after a deploy: same reload-once rule.
  useEffect(() => {
    const onPreloadError = (e: Event) => {
      if (reloadForNewChunks()) e.preventDefault();
    };
    window.addEventListener('vite:preloadError', onPreloadError);
    return () => window.removeEventListener('vite:preloadError', onPreloadError);
  }, []);

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/v/:publicId" element={<Screen><VerifyView /></Screen>} />
        <Route path="/h/:publicId" element={<Screen><HolderView /></Screen>} />
        <Route element={<SessionLayout />}>
          {/* Outside both shells: it works signed out (keeps the token, offers sign-in) and before any organisation exists. */}
          <Route path="/join" element={<Screen><JoinView /></Screen>} />
          <Route element={<GuestShell />}>
            <Route path="/sign-in" element={<Screen><SignInView /></Screen>} />
            <Route path="/sign-up" element={<Screen><SignUpView /></Screen>} />
          </Route>
          <Route element={<AppShell />}>
            <Route index element={<Screen><HomeView /></Screen>} />
            <Route path="/onboarding" element={<Screen><OnboardingView /></Screen>} />
            <Route path="/events" element={<Screen><EventsView /></Screen>} />
            <Route path="/events/:id" element={<Screen><EventView /></Screen>} />
            <Route path="/events/:id/rules" element={<Screen><RulesView /></Screen>} />
            <Route path="/templates" element={<Screen><TemplatesView /></Screen>} />
            <Route path="/templates/:id" element={<Screen><TemplateEditorView /></Screen>} />
            <Route path="/issue" element={<Screen><IssueView /></Screen>} />
            <Route path="/runs/:id" element={<Screen><RunView /></Screen>} />
            <Route path="/certificates" element={<Screen><CertificatesView /></Screen>} />
            <Route path="/settings" element={<Screen><SettingsLayout /></Screen>}>
              <Route index element={<Screen><SettingsView /></Screen>} />
              <Route path="branding" element={<Screen><BrandingView /></Screen>} />
              <Route path="members" element={<Screen><MembersView /></Screen>} />
              <Route path="approvals" element={<Screen><ApprovalsView /></Screen>} />
              <Route path="developers" element={<Screen><DevelopersView /></Screen>} />
              <Route path="developers/webhooks/:id" element={<Screen><WebhookView /></Screen>} />
            </Route>
            <Route path="*" element={<Screen><NotFoundView /></Screen>} />
          </Route>
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
