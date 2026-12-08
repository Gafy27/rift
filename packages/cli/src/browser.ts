import { spawn } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { platform } from 'node:os';
import { LOOPBACK_CALLBACK_PATH, signInDocument, signInNotice } from '@rift/shared';

// The CLI's half of browser sign-in. The browser comes back to a listener on 127.0.0.1 with a one-time code and the
// state this terminal chose. Only that state is accepted, so a link opened elsewhere cannot finish this sign-in.

export interface Callback {
  /** Where the browser is sent back to. */
  readonly url: string;
  /** Resolves with the code once the browser returns with the right state. Rejects after `timeoutMs`. */
  wait(timeoutMs: number): Promise<string>;
  close(): void;
}

export async function listenForCode(state: string): Promise<Callback> {
  let resolveCode!: (code: string) => void;
  const code = new Promise<string>((resolve) => {
    resolveCode = resolve;
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== LOOPBACK_CALLBACK_PATH) {
      page(res, 404, 'Not found', 'There is nothing at this address.', false);
      return;
    }
    const received = url.searchParams.get('code');
    if (!received || url.searchParams.get('state') !== state) {
      page(
        res,
        400,
        'Sign-in did not finish',
        'This sign-in does not belong to this terminal. Start it again with rift login.',
        false,
      );
      return;
    }
    page(res, 200, 'Signed in', 'You can close this tab and return to your terminal.', true);
    resolveCode(received);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}${LOOPBACK_CALLBACK_PATH}`,
    wait(timeoutMs) {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('no sign-in came back from the browser in time; run rift login again')),
          timeoutMs,
        );
        code.then((c) => {
          clearTimeout(timer);
          resolve(c);
        });
      });
    },
    close() {
      server.close();
    },
  };
}

/** The page the browser sees after it returns here. Same design as the API's sign-in pages. */
function page(res: ServerResponse, status: number, title: string, message: string, ok: boolean): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(signInDocument(title, signInNotice(ok, title, message)));
}

/** The command that opens a page in the default browser. Only the URL is printed when there is none. */
const OPENERS: Partial<Record<NodeJS.Platform, { cmd: string; args: (url: string) => string[] }>> = {
  darwin: { cmd: 'open', args: (url) => [url] },
  linux: { cmd: 'xdg-open', args: (url) => [url] },
  win32: { cmd: 'explorer', args: (url) => [url] },
};

/** Best effort. The caller always prints the address too, so a missing opener is not an error. */
export function openBrowser(url: string): void {
  const opener = OPENERS[platform()];
  if (!opener) return;
  const child = spawn(opener.cmd, opener.args(url), { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
}
