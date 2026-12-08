import { describe, expect, it } from 'vitest';
import { htmlPage } from '../lib/pages';

function formAction(csp: string): string[] {
  const directive = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('form-action '));
  return directive ? directive.split(/\s+/).slice(1) : [];
}

describe('browser sign-in page content policy', () => {
  it('lets forms post to Google, so the "Continue with Google" redirect is not blocked', () => {
    const csp = htmlPage(200, 'Sign in to Rift', '<p>x</p>').headers.get('Content-Security-Policy') ?? '';
    expect(formAction(csp)).toContain('https://accounts.google.com');
  });

  it('keeps the other form targets: this site and the loopback listener only', () => {
    const csp = htmlPage(200, 'Sign in to Rift', '<p>x</p>').headers.get('Content-Security-Policy') ?? '';
    expect(formAction(csp)).toEqual(["'self'", 'https://accounts.google.com', 'http://127.0.0.1:*', 'http://localhost:*']);
  });
});
