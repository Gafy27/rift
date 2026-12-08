// The sign-in pages. The API (email, Google, code, failure) and the CLI (the page the browser returns to) share this
// one design. Plain HTML with inline CSS: no scripts and no outside resources, so the API's content policy allows it.

/** Escapes text for an HTML body or a double-quoted attribute. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STYLE = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center;
         padding: 24px 16px; background: #f4f4f5; color: #18181b; -webkit-font-smoothing: antialiased;
         font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .card { width: 100%; max-width: 380px; background: #fff; border: 1px solid #e4e4e7; border-radius: 12px; overflow: hidden;
          box-shadow: 0 1px 2px rgba(0,0,0,.04), 0 6px 16px rgba(0,0,0,.05); }
  .pane { padding: 24px; }
  .pane + .pane { border-top: 1px solid #e4e4e7; background: #fafafa; }
  .center { text-align: center; }
  .actions { display: flex; flex-direction: column; gap: 12px; }
  p { margin: 0; }
  h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; text-align: center; }
  .lede { margin: 0 0 20px; color: #71717a; text-align: center; }
  .lede strong { color: #18181b; font-weight: 500; }
  label { display: block; margin: 0 0 6px; font-weight: 500; }
  input { width: 100%; height: 40px; padding: 0 12px; font: inherit; color: #18181b; background: #fff;
          border: 1px solid #d4d4d8; border-radius: 8px; outline: none; }
  input::placeholder { color: #a1a1aa; }
  input:focus { border-color: #18181b; box-shadow: 0 0 0 3px rgba(24,24,27,.12); }
  input.code { display: block; width: 14rem; height: 48px; margin: 0 auto; font-size: 22px; letter-spacing: .4em;
               text-align: center; font-variant-numeric: tabular-nums; }
  button { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; height: 40px; margin: 0;
           padding: 0 16px; font: inherit; font-weight: 500; border: 1px solid transparent; border-radius: 8px; cursor: pointer; }
  button.primary { background: #18181b; color: #fff; }
  button.primary:hover { background: #27272a; }
  button.secondary { background: #fff; color: #18181b; border-color: #d4d4d8; }
  button.secondary:hover { background: #f4f4f5; }
  button.link { display: inline; width: auto; height: auto; padding: 0; background: none; border: 0; color: #18181b;
                font-weight: 500; text-decoration: underline; text-underline-offset: 2px; }
  button:focus-visible, a:focus-visible, input:focus-visible { outline: 2px solid #18181b; outline-offset: 2px; }
  .divider { display: flex; align-items: center; gap: 12px; color: #a1a1aa; font-size: 12px; }
  .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: #e4e4e7; }
  .muted { color: #71717a; font-size: 13px; text-align: center; }
  a { color: #18181b; font-weight: 500; text-decoration: underline; text-underline-offset: 2px; }
  .brand { margin: 16px 0 0; color: #a1a1aa; font-size: 12px; text-align: center; }
  .mark { display: grid; place-items: center; width: 44px; height: 44px; margin: 0 auto 14px; border-radius: 50%;
          background: #f0fdf4; color: #15803d; }
  .mark.bad { background: #fef2f2; color: #b91c1c; }`;

/** Google's "G" for the sign-in button. Inline SVG, so the page loads nothing from outside. */
export const GOOGLE_MARK = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

const CHECK_ICON = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const CROSS_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;

/** A complete page. `card` is the markup of the panes inside the card: each one a div with class "pane". */
export function signInDocument(title: string, card: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Rift</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
${card}
</main>
<p class="brand">Rift</p>
</body>
</html>
`;
}

/** A pane with an icon, a heading and one line of text: the result of a step (signed in, or it did not finish). */
export function signInNotice(ok: boolean, title: string, message: string): string {
  return `<div class="pane center"><div class="mark${ok ? '' : ' bad'}">${ok ? CHECK_ICON : CROSS_ICON}</div>
<h1>${escapeHtml(title)}</h1>
<p class="lede">${escapeHtml(message)}</p></div>`;
}
