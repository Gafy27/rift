import type { ReactNode } from 'react';

export const metadata = { title: 'Rift API', description: 'Git-style versioned file store for humans and agents' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: 'system-ui, sans-serif', background: '#fff', color: '#111' }}>{children}</body>
    </html>
  );
}
