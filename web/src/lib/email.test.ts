import { describe, expect, it } from 'vitest';
import { emailTextError, fillSample, unknownPlaceholders } from './email';

describe('e-mail placeholders', () => {
  it('accepts the documented placeholders, with or without inner spaces', () => {
    expect(emailTextError('Your {{role}} certificate', 'Hello {{ recipient.name }}, see {{holder_link}}')).toBeNull();
  });
  it('lists unknown placeholders once each', () => {
    expect(unknownPlaceholders('{{name}} {{name}} {{event.name}} {{date}}')).toEqual(['name', 'date']);
    expect(emailTextError('', 'Hi {{name}}')).toMatch(/Unknown placeholder \{\{name\}\}/);
  });
  it('catches a half-written placeholder', () => {
    expect(emailTextError('', 'Hi {{recipient.name}')).toMatch(/missing/);
  });
  it('limits the subject and body length', () => {
    expect(emailTextError('x'.repeat(201), '')).toMatch(/200/);
    expect(emailTextError('', 'x'.repeat(5001))).toMatch(/5000/);
  });
  it('fills a sample and leaves unknown placeholders visible', () => {
    expect(fillSample('Hi {{recipient.name}}, {{role}} at {{event.name}} {{x}}', { 'recipient.name': 'प्रिया', role: 'Winner', 'event.name': 'Hack' })).toBe(
      'Hi प्रिया, Winner at Hack {{x}}',
    );
  });
});
