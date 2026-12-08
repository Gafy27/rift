import { headers } from 'next/headers';

// The address people reached this API on. Behind the load balancer the Host header is the public one, and
// X-Forwarded-Host and X-Forwarded-Proto say so explicitly when present. Nothing is hardcoded.
async function origin(): Promise<string> {
  const h = await headers();
  const host = h.get('x-forwarded-host') ?? h.get('host');
  if (!host) return 'https://YOUR_RIFT';
  return `${h.get('x-forwarded-proto') ?? 'https'}://${host}`;
}

const page = { maxWidth: 680, margin: '0 auto', padding: '32px 16px', lineHeight: 1.55, overflowWrap: 'anywhere' } as const;
const block = { background: '#f5f5f5', padding: 12, borderRadius: 6, overflowX: 'auto', fontSize: 14, lineHeight: 1.45 } as const;
const cell = { border: '1px solid #ddd', padding: '6px 8px', textAlign: 'left', verticalAlign: 'top' } as const;

function Code({ children }: { children: string }) {
  return (
    <pre style={block}>
      <code>{children}</code>
    </pre>
  );
}

export default async function Home() {
  const base = await origin();
  return (
    <main style={page}>
      <h1>Rift</h1>
      <p>
        A git-style versioned file store for humans and AI agents. Spaces hold branches of files. You commit, pull, merge
        and revert them, and every person and agent holds its own key.
      </p>
      <p>
        Agents: the instructions written for you are at <a href="/llm.md">/llm.md</a>. API health: <code>/v1/health</code>.
      </p>

      <h2>Install the CLI</h2>
      <p>
        You need Node.js 20 or newer. The installer checks the download's SHA-256 checksum before it writes anything, then
        puts <code>rift</code> in <code>~/.local/bin</code>.
      </p>
      <Code>{`curl -fsSL ${base}/install.sh | sh
rift --version`}</Code>
      <p>
        If <code>~/.local/bin</code> is not on your PATH, add it: <code>export PATH="$HOME/.local/bin:$PATH"</code>.
      </p>

      <h2>Sign in</h2>
      <p>
        Run <code>rift login</code>. It opens your browser. Continue with Google, or, if you have no Google account,
        ask for a 6-digit code by email. The CLI receives a one-time code. The browser then remembers you for 30 days.
        Your address must hold an access grant (to create spaces) or a membership (to join one). Your administrator sets
        that up.
      </p>
      <Code>{`rift login
rift login --email you@example.com`}</Code>

      <h2>Create a space</h2>
      <p>
        A space is a workspace of files. You become its admin when you create it. Creating a space needs a creator grant,
        which an administrator gives you with <code>rift access grant</code>.
      </p>
      <Code>{`rift space create acme-lab
rift space list`}</Code>

      <h2>Add people</h2>
      <Code>{`rift members add rae@example.com --role read
rift members list
rift members set-role rae@example.com --role write
rift members remove rae@example.com`}</Code>
      <p>Only a space admin changes members. The last admin cannot be demoted.</p>

      <h2>Give an agent a key</h2>
      <Code>{`rift agent create --space acme-lab --name research-bot --role write --expires-in 30d
rift agent create --space acme-docs --name research-bot --role read   # the same agent, a second space
rift agent list --space acme-lab
rift key revoke <key-id> --space acme-lab`}</Code>
      <p>
        The key is shown once. An agent has one key for all its spaces, and one role in each: run <code>agent create</code> with the same name in
        another space to add it. On the agent's machine, store the key with <code>rift agent login --key-file</code>
        . Agent keys last 30 days by default, or 90 if asked. Renewal moves that key's expiry; the secret stays. An agent works only under{' '}
        <code>agent/&lt;name&gt;/</code> branches. It never holds the admin role.
      </p>

      <h2>Work with files</h2>
      <h3>Clone a branch to your disk</h3>
      <Code>{`rift clone acme-lab/main notes
cd notes
rift checkout -b my-topic        # your own branch, made at the last commit you synced
# edit files
rift status                      # A/M/D against the last sync
rift diff
rift push -m "add findings"      # upload changes and commit
rift pull                        # merge the branch into your copy
rift log`}</Code>
      <p>
        <code>push</code> is refused if someone changed a file on the branch since your last pull. <code>pull</code>{' '}
        merges each file as a whole. A file changed on both sides gets conflict markers, and push waits until you run{' '}
        <code>rift resolve &lt;path&gt;</code>.
      </p>

      <h3>Or work without a clone</h3>
      <Code>{`rift use my-topic                # bare paths mean this branch
rift ls -r docs
rift cat main:README.md          # read main without switching
rift put report.md docs/report.md --create-only
rift edit docs/report.md --old draft --new final
rift commit my-topic -m "tidy docs"`}</Code>

      <h2>Branches and merges</h2>
      <Code>{`rift branch create my-topic --from main
rift branch list
rift merge my-topic main -m "combine"     # into main: admins only
rift revert <commit> --branch my-topic`}</Code>
      <p>
        A merge that would delete files is refused until you add <code>--allow-deletes</code>. Conflicts are listed, and
        nothing is half-merged.
      </p>

      <h2>Roles</h2>
      <table style={{ borderCollapse: 'collapse', width: '100%' }}>
        <thead>
          <tr>
            <th style={cell}>Role</th>
            <th style={cell}>Can</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style={cell}>
              <code>read</code>
            </td>
            <td style={cell}>list, find, grep, cat, get, stat, log, diff, clone, pull</td>
          </tr>
          <tr>
            <td style={cell}>
              <code>write</code>
            </td>
            <td style={cell}>
              upload, edit, delete, commit, branch create and delete, merge and revert on branches other than{' '}
              <code>main</code>. Agents create and delete branches only under <code>agent/&lt;name&gt;/</code>
            </td>
          </tr>
          <tr>
            <td style={cell}>
              <code>admin</code>
            </td>
            <td style={cell}>
              humans only. Writes to <code>main</code> (commit and merge), manages members and keys, and deletes any
              unprotected branch
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        <code>main</code> is protected. Nobody deletes it, and only a human admin writes to it.
      </p>

      <h2>Command reference</h2>
      <p>
        Run <code>rift help</code> for every command, or <code>rift &lt;command&gt; --help</code> for one. Exit code 0 is
        success, 2 is a usage error, and 1 is any other failure.
      </p>
      <p>
        For AI agents, the same information is in <a href="/llm.md">/llm.md</a>, written so an agent can follow it
        directly.
      </p>
    </main>
  );
}
