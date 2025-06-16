import { describe, expect, it } from 'vitest';
import { statusView, webhookStatusView } from './status';

describe('statusView', () => {
  it('shows the normal states as a plain muted word with no mark', () => {
    expect(statusView('VALID')).toEqual({ word: 'Valid', mark: 'none', tone: 'muted' });
    expect(statusView('ISSUED')).toEqual({ word: 'Issued', mark: 'none', tone: 'muted' });
  });
  it('gives abnormal states a shape and the danger tone', () => {
    expect(statusView('REVOKED')).toMatchObject({ mark: 'slash-ring', tone: 'danger' });
    expect(statusView('FAILED')).toMatchObject({ mark: 'warning', tone: 'danger' });
  });
  it('shows an unknown code as it came and a missing one as a dash', () => {
    expect(statusView('PAUSED').word).toBe('PAUSED');
    expect(statusView(null).word).toBe('—');
  });
  it('names the approval states in words; only a rejection is drawn as danger', () => {
    expect(statusView('PENDING_APPROVAL').word).toBe('Waiting for approval');
    expect(statusView('RETURNED')).toMatchObject({ word: 'Returned for changes', mark: 'warning', tone: 'normal' });
    expect(statusView('REJECTED')).toMatchObject({ mark: 'slash-ring', tone: 'danger' });
  });
});

describe('webhookStatusView', () => {
  it('reads a pending webhook delivery as a retry, not as a queued e-mail', () => {
    expect(webhookStatusView('PENDING').word).toBe('Retrying');
    expect(statusView('PENDING').word).toBe('E-mail queued');
    expect(webhookStatusView('DELIVERED')).toMatchObject({ word: 'Delivered', tone: 'muted', mark: 'none' });
    expect(webhookStatusView('FAILED')).toMatchObject({ mark: 'warning', tone: 'danger' });
  });
});
