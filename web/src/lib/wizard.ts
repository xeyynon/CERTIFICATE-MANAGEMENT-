// The /issue wizard's step rules: a step can open only when the ones before it are complete.

export type WizardStep = 1 | 2 | 3 | 4;
export type WizardState = { eventId: string; role: string; templateVersionId: string; runId: string | null };
export const ROLE_MAX = 80;

export function roleError(role: string): string | null {
  const r = role.trim();
  if (!r) return 'Enter the role, e.g. Participant or Winner';
  return r.length > ROLE_MAX ? `Keep the role to ${ROLE_MAX} characters` : null;
}

/** The furthest step the user may open now. */
export function furthestStep(s: WizardState): WizardStep {
  if (!s.eventId || roleError(s.role)) return 1;
  if (!s.templateVersionId) return 2;
  if (!s.runId) return 3;
  return 4;
}

export const canOpen = (step: WizardStep, s: WizardState) => step <= furthestStep(s);

export const STEP_TITLES: Record<WizardStep, string> = { 1: 'Event and role', 2: 'Template', 3: 'Recipients', 4: 'Review and issue' };

/** The wizard keeps its state in the URL, so Back, reload and "edit the template, then return" keep it. */
export type WizardParams = { step: WizardStep; preset: string; eventId: string; role: string; templateId: string; templateVersionId: string; runId: string | null };

export function readWizard(params: URLSearchParams): WizardParams {
  const n = Number(params.get('step'));
  const s = {
    preset: params.get('preset') ?? '',
    eventId: params.get('eventId') ?? '',
    role: params.get('role') ?? '',
    templateId: params.get('templateId') ?? '',
    templateVersionId: params.get('templateVersionId') ?? '',
    runId: params.get('run') || null,
  };
  const wanted = (n >= 1 && n <= 4 ? n : s.runId ? 4 : 1) as WizardStep;
  // A step that can't open yet falls back to the furthest one that can.
  return { ...s, step: canOpen(wanted, s) ? wanted : furthestStep(s) };
}

/** Back to URL params; empty values are left out. */
export function writeWizard(w: WizardParams): Record<string, string> {
  const out: Record<string, string> = { step: String(w.step) };
  if (w.preset) out.preset = w.preset;
  if (w.eventId) out.eventId = w.eventId;
  if (w.role) out.role = w.role;
  if (w.templateId) out.templateId = w.templateId;
  if (w.templateVersionId) out.templateVersionId = w.templateVersionId;
  if (w.runId) out.run = w.runId;
  return out;
}
