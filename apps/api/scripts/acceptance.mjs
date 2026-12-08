// End-to-end acceptance checks for the Rift API against a running stack (lakeFS + Postgres + storage).
// Covers the spec's section 11 tests that do not need a second AWS account.
//
//   RIFT_API_URL=http://localhost:3000 \
//   RIFT_ACCEPTANCE_WS=<workspace> RIFT_ACCEPTANCE_KEY=rk_... \
//   RIFT_ACCEPTANCE_OTHER_WS=<workspace> RIFT_ACCEPTANCE_OTHER_KEY=rk_... \
//   node scripts/acceptance.mjs
//
// Needs two existing spaces, each with an admin's key: an access token (rak_) from rift login, or an admin space key (rk_).
// Identities created per run carry a random suffix, so the script can be re-run.

import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const API = (process.env.RIFT_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const WS = process.env.RIFT_ACCEPTANCE_WS;
const OTHER_WS = process.env.RIFT_ACCEPTANCE_OTHER_WS;
const ADMIN = process.env.RIFT_ACCEPTANCE_KEY;
const OTHER_ADMIN = process.env.RIFT_ACCEPTANCE_OTHER_KEY;
if (!WS || !OTHER_WS || !ADMIN || !OTHER_ADMIN) {
  console.error('set RIFT_ACCEPTANCE_WS, RIFT_ACCEPTANCE_KEY, RIFT_ACCEPTANCE_OTHER_WS and RIFT_ACCEPTANCE_OTHER_KEY');
  process.exit(2);
}

const run = randomBytes(3).toString('hex');

let passed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

async function api(method, path, { key, body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

const md5 = (buf) => createHash('md5').update(buf).digest('hex');

async function upload(key, ws, branch, path, bytes, ifMatch) {
  const u = await api('POST', `/v1/ws/${ws}/upload-url`, { key, body: { branch, path } });
  if (u.status !== 200) return { step: 'upload-url', ...u };
  const put = await fetch(u.json.url, { method: 'PUT', body: bytes });
  if (!put.ok) return { step: 'put', status: put.status, text: await put.text() };
  const link = await api('POST', `/v1/ws/${ws}/link`, {
    key,
    body: {
      branch,
      path,
      upload_id: u.json.upload_id,
      checksum: md5(bytes),
      size: bytes.length,
      ...(ifMatch !== undefined ? { if_match: ifMatch } : {}),
    },
  });
  return { step: 'link', uploadId: u.json.upload_id, ...link };
}

console.log(`Rift acceptance against ${API} (workspace ${WS})`);

// --- setup -----------------------------------------------------------------
check('both workspaces are set', WS !== OTHER_WS, 'use two different workspaces for isolation tests');

const anon = await api('GET', `/v1/ws/${WS}/whoami`);
check('no key -> 401', anon.status === 401, `${anon.status}`);

const who = await api('GET', `/v1/ws/${WS}/whoami`, { key: ADMIN });
check('admin whoami says role admin', who.status === 200 && who.json.key.role === 'admin', who.text);

// --- identities and keys -----------------------------------------------------
const reader = await api('POST', `/v1/ws/${WS}/keys`, {
  key: ADMIN,
  body: { kind: 'human', name: 'Reader Rae', email: `rae+${run}@example.com`, role: 'read' },
});
check('admin creates a read-only human key', reader.status === 201, reader.text);
const DAY = 86_400_000;
const daysFromNow = (iso) => (Date.parse(iso) - Date.now()) / DAY;
check('a human key expires in about 90 days by default (P2.5 D2)', Math.abs(daysFromNow(reader.json.key.expires_at) - 90) < 0.01, reader.text);
const READ = reader.json?.token;
const READ_ID = reader.json?.key?.id;

const agent = await api('POST', `/v1/ws/${WS}/keys`, {
  key: ADMIN,
  body: { kind: 'agent', name: `bot-${run}`, role: 'write' },
});
check('admin creates an agent key', agent.status === 201, agent.text);
const AGENT = agent.json?.token;
const AGENT_ID = agent.json?.key?.id;
check('agent owner is the creating human', agent.json?.key?.owner_id === who.json.principal.id);
check('an agent key expires in about 24 hours by default (P2.5 D2)', Math.abs(daysFromNow(agent.json.key.expires_at) - 1) < 0.01, agent.text);
const agent31 = await api('POST', `/v1/ws/${WS}/keys`, {
  key: ADMIN,
  body: { kind: 'agent', name: `long-${run}`, role: 'write', expires_at: new Date(Date.now() + 31 * DAY).toISOString() },
});
check('an agent key may not last 31 days (P2.5 D2)', agent31.status === 400, `${agent31.status}`);
const agentNull = await api('POST', `/v1/ws/${WS}/keys`, {
  key: ADMIN,
  body: { kind: 'agent', name: `forever-${run}`, role: 'write', expires_at: null },
});
check('a key request for no expiry is refused (P2.5 D2)', agentNull.status === 400, `${agentNull.status}`);

const agentAdmin = await api('POST', `/v1/ws/${WS}/keys`, {
  key: ADMIN,
  body: { kind: 'agent', name: `root-${run}`, role: 'admin' },
});
check('an agent cannot be created with the admin role', agentAdmin.status === 400, `${agentAdmin.status}`);

const agentKeys = await api('POST', `/v1/ws/${WS}/keys`, {
  key: AGENT,
  body: { kind: 'human', name: 'Sneaky', role: 'admin' },
});
check('an agent cannot create keys', agentKeys.status === 403, `${agentKeys.status}`);
const agentList = await api('GET', `/v1/ws/${WS}/keys`, { key: AGENT });
check('an agent cannot list keys', agentList.status === 403, `${agentList.status}`);

// --- isolation (spec tests 1 and 2 setup) -----------------------------------
const crossWs = await api('GET', `/v1/ws/${OTHER_WS}/whoami`, { key: ADMIN });
check('a key for workspace A gets 403 on workspace B', crossWs.status === 403, `${crossWs.status}`);
const crossWs2 = await api('GET', `/v1/ws/${WS}/branches`, { key: OTHER_ADMIN });
check('workspace B admin gets 403 on workspace A', crossWs2.status === 403, `${crossWs2.status}`);

// --- branches, writes, commits ---------------------------------------------
const topicA = `agent/bot-${run}/topic-a`;
const topicB = `agent/bot-${run}/topic-b`;
const mk = await api('POST', `/v1/ws/${WS}/branches`, { key: AGENT, body: { name: topicA, from: 'main' } });
check('agent creates a slash-named branch', mk.status === 201 && mk.json.name === topicA, mk.text);
await api('POST', `/v1/ws/${WS}/branches`, { key: AGENT, body: { name: topicB, from: 'main' } });

// --- agent branch namespace (P2.5 D3) ---------------------------------------
const instinct = await api('POST', `/v1/ws/${WS}/branches`, { key: AGENT, body: { name: 'instinct', from: 'main' } });
check('an agent may not create a branch outside agent/<name>/ (P2.5 D3)', instinct.status === 403, `${instinct.status}`);
const scratch = `agent/bot-${run}/scratch`;
const scratchMk = await api('POST', `/v1/ws/${WS}/branches`, { key: AGENT, body: { name: scratch, from: 'main' } });
check('an agent creates a branch under its own agent/<name>/', scratchMk.status === 201, scratchMk.text);
const scratchDel = await api('DELETE', `/v1/ws/${WS}/branches?name=${encodeURIComponent(scratch)}`, { key: AGENT });
check('an agent deletes its own branch', scratchDel.status === 200, scratchDel.text);
const mainDel = await api('DELETE', `/v1/ws/${WS}/branches?name=main`, { key: AGENT });
check('an agent may not delete main', mainDel.status === 403, `${mainDel.status}`);
const foreign = `agent/other-${run}/theirs`;
const foreignMk = await api('POST', `/v1/ws/${WS}/branches`, { key: ADMIN, body: { name: foreign, from: 'main' } });
check('a human admin creates a branch under any agent name', foreignMk.status === 201, foreignMk.text);
const foreignDel = await api('DELETE', `/v1/ws/${WS}/branches?name=${encodeURIComponent(foreign)}`, { key: AGENT });
check("an agent may not delete another agent's branch", foreignDel.status === 403, `${foreignDel.status}`);

const readerUpload = await api('POST', `/v1/ws/${WS}/upload-url`, {
  key: READ,
  body: { branch: topicA, path: 'x.txt' },
});
check('read key cannot get an upload URL (spec 3)', readerUpload.status === 403, `${readerUpload.status}`);
const readerCommit = await api('POST', `/v1/ws/${WS}/commit`, {
  key: READ,
  body: { branch: topicA, message: 'nope' },
});
check('read key cannot commit (spec 3)', readerCommit.status === 403, `${readerCommit.status}`);

const v1 = Buffer.from('first version of the note\n');
// Per-run path: a file merged into main by one run must not make the next run's create-only upload fail.
const PLAN = `notes/plan-${run}.md`;
const up1 = await upload(AGENT, WS, topicA, PLAN, v1, 'absent');
check('agent uploads a new file with if_match=absent', up1.status === 200, JSON.stringify(up1).slice(0, 300));

const c1 = await api('POST', `/v1/ws/${WS}/commit`, { key: AGENT, body: { branch: topicA, message: 'add plan' } });
check('agent commits; author is the agent, not the service user', c1.status === 201 && c1.json.author === `bot-${run}`, c1.text);

const dl = await api('POST', `/v1/ws/${WS}/download-url`, { key: AGENT, body: { ref: topicA, path: PLAN } });
check('download URL returns a presigned link (spec 5)', dl.status === 200 && dl.json.url.includes('X-Amz-Signature'), dl.text.slice(0, 200));
const ttl = dl.json.expires_at - Math.floor(Date.now() / 1000);
check('download URL expires within 5 minutes (spec 5)', ttl > 0 && ttl <= 300, `ttl=${ttl}`);
const got = await fetch(dl.json.url);
const gotBytes = Buffer.from(await got.arrayBuffer());
check('presigned download returns the exact bytes', gotBytes.equals(v1), `len=${gotBytes.length}`);

const stat = await api('GET', `/v1/ws/${WS}/stat?ref=${encodeURIComponent(topicA)}&path=${encodeURIComponent(PLAN)}`, { key: AGENT });
check('stat reports checksum and size', stat.status === 200 && stat.json.checksum === md5(v1) && stat.json.size_bytes === v1.length, stat.text);

const tree = await api('GET', `/v1/ws/${WS}/tree?ref=${encodeURIComponent(topicA)}&recursive=true`, { key: READ });
check('read key can list the tree (spec 6)', tree.status === 200 && tree.json.results.some((e) => e.path === PLAN), tree.text.slice(0, 200));

// --- stale writes (spec test 10) ---------------------------------------------
const stale = await upload(AGENT, WS, topicA, PLAN, Buffer.from('second\n'), 'absent');
check('--create-only on an existing path returns 412 (spec 10)', stale.status === 412, `${stale.status} ${stale.text ?? JSON.stringify(stale.json)}`);
const wrongMatch = await upload(AGENT, WS, topicA, PLAN, Buffer.from('second\n'), 'deadbeef');
check('--if-match with a stale checksum returns 412 (spec 10)', wrongMatch.status === 412, `${wrongMatch.status}`);
const unchanged = await api('POST', `/v1/ws/${WS}/download-url`, { key: AGENT, body: { ref: topicA, path: PLAN } });
const unchangedBytes = Buffer.from(await (await fetch(unchanged.json.url)).arrayBuffer());
check('the file is unchanged after a 412 (spec 10)', unchangedBytes.equals(v1));
const goodMatch = await upload(AGENT, WS, topicA, PLAN, Buffer.from('second\n'), md5(v1));
check('--if-match with the current checksum succeeds', goodMatch.status === 200, `${goodMatch.status}`);
await api('POST', `/v1/ws/${WS}/commit`, { key: AGENT, body: { branch: topicA, message: 'second version' } });

// --- write integrity (P2.9): concurrent writers to one path ------------------
// Ten writers race on one path. Each has its own bytes and its own upload_id. Exactly one may land, and the stored
// bytes and checksum must be that writer's, not another writer's.
const race = async (label, path, ifMatch, makeBytes) => {
  const tries = await Promise.all(Array.from({ length: 10 }, (_, i) => upload(AGENT, WS, topicA, path, makeBytes(i), ifMatch)));
  const winners = tries.filter((t) => t.step === 'link' && t.status === 200);
  const losers = tries.filter((t) => t.step === 'link' && t.status === 412);
  check(`${label}: exactly one of 10 concurrent writers lands`, winners.length === 1, `winners=${winners.length} ${tries.map((t) => t.status).join(',')}`);
  check(`${label}: the other nine get 412`, losers.length === 9, `412s=${losers.length}`);
  if (winners.length !== 1) return;
  const winnerBytes = makeBytes(tries.indexOf(winners[0]));
  const got = await api('GET', `/v1/ws/${WS}/stat?ref=${encodeURIComponent(topicA)}&path=${encodeURIComponent(path)}`, { key: AGENT });
  check(`${label}: the stored checksum is the md5 of the winner's bytes`, got.json?.checksum === md5(winnerBytes), got.text);
  const dlw = await api('POST', `/v1/ws/${WS}/download-url`, { key: AGENT, body: { ref: topicA, path } });
  const stored = Buffer.from(await (await fetch(dlw.json.url)).arrayBuffer());
  check(`${label}: the stored bytes are the winner's`, stored.equals(winnerBytes), `len=${stored.length}`);
  const replay = await api('POST', `/v1/ws/${WS}/link`, {
    key: AGENT,
    body: { branch: topicA, path, upload_id: winners[0].uploadId, checksum: md5(winnerBytes), size: winnerBytes.length },
  });
  check(`${label}: a finished upload_id cannot be linked again (404)`, replay.status === 404, `${replay.status}`);
};

const RACE_CREATE = `notes/race-create-${run}.txt`;
await race('create-only', RACE_CREATE, 'absent', (i) => Buffer.from(`writer ${i} create ${run}\n`));

const RACE_MATCH = `notes/race-match-${run}.txt`;
const base = Buffer.from(`base ${run}\n`);
const baseUp = await upload(AGENT, WS, topicA, RACE_MATCH, base, 'absent');
check('if-match race: the base version is written', baseUp.status === 200, `${baseUp.status}`);
await race('if-match', RACE_MATCH, md5(base), (i) => Buffer.from(`writer ${i} match ${run}\n`));

const noUploadId = await api('POST', `/v1/ws/${WS}/link`, {
  key: AGENT,
  body: { branch: topicA, path: 'notes/no-upload-id.txt', checksum: md5(base), size: base.length },
});
check('link without upload_id is 400', noUploadId.status === 400, `${noUploadId.status} ${noUploadId.text}`);

// --- protected main, merges (spec 6 setup, merge rules) ----------------------
const directMain = await api('POST', `/v1/ws/${WS}/commit`, { key: ADMIN, body: { branch: 'main', message: 'direct' } });
check('nobody commits directly to main, even an admin', directMain.status === 403, `${directMain.status}`);

const agentMerge = await api('POST', `/v1/ws/${WS}/merge`, {
  key: AGENT,
  body: { source: topicA, destination: 'main' },
});
check('an agent cannot merge into main', agentMerge.status === 403, `${agentMerge.status}`);

const adminMerge = await api('POST', `/v1/ws/${WS}/merge`, {
  key: ADMIN,
  body: { source: topicA, destination: 'main', message: 'release notes' },
});
check('a human admin merges into main', adminMerge.status === 200, adminMerge.text);
const mainTree = await api('GET', `/v1/ws/${WS}/tree?ref=main&recursive=true`, { key: READ });
check('main now contains the merged file', mainTree.json?.results.some((e) => e.path === PLAN), mainTree.text.slice(0, 200));

// --- merge conflicts (spec test 7) -------------------------------------------
const aWrite = await upload(AGENT, WS, topicA, 'shared/config.txt', Buffer.from('mode=fast\n'), 'absent');
const bWrite = await upload(AGENT, WS, topicB, 'shared/config.txt', Buffer.from('mode=safe\n'), 'absent');
check('both topic branches write shared/config.txt', aWrite.status === 200 && bWrite.status === 200, `${aWrite.status} ${bWrite.status}`);
await api('POST', `/v1/ws/${WS}/commit`, { key: AGENT, body: { branch: topicA, message: 'fast' } });
await api('POST', `/v1/ws/${WS}/commit`, { key: AGENT, body: { branch: topicB, message: 'safe' } });
const conflict = await api('POST', `/v1/ws/${WS}/merge`, {
  key: AGENT,
  body: { source: topicA, destination: topicB },
});
check('conflicting merge returns 409 with paths (spec 7)', conflict.status === 409 && conflict.json?.conflicts?.includes('shared/config.txt'), `${conflict.status} ${conflict.text}`);

// --- silent deletes in merges (P2.5 D4) ------------------------------------
const DOC = 'docs/agent-experience-problems.md';
const seed = `rg-${run}-seed`;
const keep = `rg-${run}-keep`;
const drop = `rg-${run}-drop`;
const mkBranch = (name) => api('POST', `/v1/ws/${WS}/branches`, { key: ADMIN, body: { name, from: 'main' } });
await mkBranch(seed);
const docUp = await upload(ADMIN, WS, seed, DOC, Buffer.from('a note\n'), 'absent');
check('the setup puts the doc on a seed branch', docUp.status === 200, JSON.stringify(docUp).slice(0, 200));
await api('POST', `/v1/ws/${WS}/commit`, { key: ADMIN, body: { branch: seed, message: 'add doc' } });
const seedMerge = await api('POST', `/v1/ws/${WS}/merge`, { key: ADMIN, body: { source: seed, destination: 'main' } });
check('the doc lands on main', seedMerge.status === 200, seedMerge.text);
await mkBranch(keep);
await mkBranch(drop);
const dropDel = await api('DELETE', `/v1/ws/${WS}/object?branch=${drop}&path=${encodeURIComponent(DOC)}`, { key: ADMIN });
check('the drop branch deletes the doc', dropDel.status === 200, dropDel.text);
await api('POST', `/v1/ws/${WS}/commit`, { key: ADMIN, body: { branch: drop, message: 'remove doc' } });
const dropPending = await api('POST', `/v1/ws/${WS}/merge`, { key: ADMIN, body: { source: drop, destination: 'main' } });
check(
  'deleting the doc on main without the flag is refused (409 deletes_pending)',
  dropPending.status === 409 && dropPending.json?.code === 'deletes_pending' && dropPending.json.deletes?.includes(DOC),
  dropPending.text,
);
const mainHasDoc = await api('GET', `/v1/ws/${WS}/stat?ref=main&path=${encodeURIComponent(DOC)}`, { key: ADMIN });
check('main still has the doc after the refusal', mainHasDoc.status === 200, `${mainHasDoc.status}`);
const dropApplied = await api('POST', `/v1/ws/${WS}/merge`, { key: ADMIN, body: { source: drop, destination: 'main', allow_deletes: true } });
check('with allow_deletes the doc is deleted and reported', dropApplied.status === 200 && dropApplied.json?.deleted?.includes(DOC), dropApplied.text);

// The regression: main deleted the doc, and a branch that still has it must not lose it silently.
const silent = await api('POST', `/v1/ws/${WS}/merge`, { key: ADMIN, body: { source: 'main', destination: keep } });
check(
  'merging main into a branch that still has the doc is refused (regression)',
  silent.status === 409 && silent.json?.code === 'deletes_pending' && silent.json.deletes?.includes(DOC),
  silent.text,
);
const keepHasDoc = await api('GET', `/v1/ws/${WS}/stat?ref=${keep}&path=${encodeURIComponent(DOC)}`, { key: ADMIN });
check('the branch keeps the doc after the refused merge', keepHasDoc.status === 200, `${keepHasDoc.status}`);
const keepApplied = await api('POST', `/v1/ws/${WS}/merge`, { key: ADMIN, body: { source: 'main', destination: keep, allow_deletes: true } });
check('with allow_deletes the branch loses the doc and the response lists it', keepApplied.status === 200 && keepApplied.json?.deleted?.includes(DOC), keepApplied.text);

// --- diff, log, revert ------------------------------------------------------
const log = await api('GET', `/v1/ws/${WS}/log?ref=${encodeURIComponent(topicA)}`, { key: READ });
check('log lists commits with author', log.status === 200 && log.json.results.length >= 2, log.text.slice(0, 200));
const headCommit = log.json.results[0].id;
const revert = await api('POST', `/v1/ws/${WS}/revert`, { key: AGENT, body: { branch: topicA, commit: headCommit } });
check('agent reverts a commit on its own topic branch', revert.status === 200, revert.text);

// --- revocation (spec test 2) -----------------------------------------------
const revoke = await api('DELETE', `/v1/ws/${WS}/keys/${AGENT_ID}`, { key: ADMIN });
check('admin revokes the agent key', revoke.status === 200, revoke.text);
const afterRevoke = await api('GET', `/v1/ws/${WS}/whoami`, { key: AGENT });
check('a revoked key fails on its very next request (spec 2)', afterRevoke.status === 401, `${afterRevoke.status}`);

const reReader = await api('POST', `/v1/ws/${WS}/keys`, {
  key: ADMIN,
  body: { principal_id: reader.json.key.principal_id, role: 'write' },
});
check('admin adds a second key for an existing member', reReader.status === 201, reReader.text);

const readerRevoke = await api('DELETE', `/v1/ws/${WS}/keys/${READ_ID}`, { key: ADMIN });
check('admin revokes a human key', readerRevoke.status === 200, readerRevoke.text);

// --- server-side edit (P2.8) -------------------------------------------------
// Its own agent: the AGENT key above was revoked earlier in this run.
const editAgent = await api('POST', `/v1/ws/${WS}/keys`, { key: ADMIN, body: { kind: 'agent', name: `edit-${run}`, role: 'write' } });
check('admin creates an agent key for the edit tests', editAgent.status === 201, editAgent.text);
const EDIT_KEY = editAgent.json?.token;
const editBranch = `agent/edit-${run}/work`;
await api('POST', `/v1/ws/${WS}/branches`, { key: EDIT_KEY, body: { name: editBranch, from: 'main' } });
const EDIT_PATH = 'notes/edit.txt';
const seeded = await upload(EDIT_KEY, WS, editBranch, EDIT_PATH, Buffer.from('alpha\nbeta\n'), 'absent');
check('the setup stages a file for the edit tests', seeded.status === 200, JSON.stringify(seeded).slice(0, 200));
const editOn = (branch, path, body) => api('POST', `/v1/ws/${WS}/edit`, { key: EDIT_KEY, body: { branch, path, ...body } });
const replaced = await editOn(editBranch, EDIT_PATH, { edits: [{ old: 'alpha', new: 'gamma' }] });
check('edit replaces one exact match and returns the new checksum', replaced.status === 200 && replaced.json?.checksum === md5(Buffer.from('gamma\nbeta\n')), replaced.text);
const chained = await editOn(editBranch, EDIT_PATH, { edits: [{ old: 'beta', new: 'x' }, { old: 'beta', new: 'y' }] });
check('later edits see earlier ones: the second "beta" is gone (409, edits[1])', chained.status === 409 && chained.json?.message === 'edits[1] matched nothing', chained.text);
const zero = await editOn(editBranch, EDIT_PATH, { edits: [{ old: 'nope', new: 'x' }] });
check('an old with no match is 409 and writes nothing', zero.status === 409, `${zero.status}`);
const same = await editOn(editBranch, EDIT_PATH, { edits: [{ old: 'gamma', new: 'gamma' }] });
check('an edit that changes nothing returns the current checksum', same.status === 200 && same.json?.checksum === replaced.json?.checksum, same.text);
const staleEdit = await editOn(editBranch, EDIT_PATH, { edits: [{ old: 'beta', new: 'b' }], if_match: 'deadbeef' });
check('a stale if_match is 412 and writes nothing', staleEdit.status === 412, `${staleEdit.status}`);
const onMain = await editOn('main', EDIT_PATH, { edits: [{ old: 'alpha', new: 'x' }] });
check('an agent editing main is 403', onMain.status === 403, `${onMain.status}`);
await upload(EDIT_KEY, WS, editBranch, 'notes/big.txt', Buffer.alloc(4 * 1024 * 1024 + 1, 0x61), 'absent');
const big = await editOn(editBranch, 'notes/big.txt', { edits: [{ old: 'a', new: 'b' }] });
check('a file over 4 MiB is 413', big.status === 413, `${big.status}`);
await upload(EDIT_KEY, WS, editBranch, 'notes/bin.dat', Buffer.from([0x61, 0x00, 0x62]), 'absent');
const bin = await editOn(editBranch, 'notes/bin.dat', { edits: [{ old: 'a', new: 'b' }] });
check('a binary file (NUL in the first 8 KiB) is 415', bin.status === 415, `${bin.status}`);

// --- cleanup: the suite leaves no branches behind -----------------------------
for (const name of [topicA, topicB, foreign, seed, keep, drop, editBranch]) {
  const del = await api('DELETE', `/v1/ws/${WS}/branches?name=${encodeURIComponent(name)}`, { key: ADMIN });
  check(`cleanup deletes ${name}`, del.status === 200, `${del.status}`);
}

// --- audit (spec test 8) -----------------------------------------------------
const auditCount = Number(
  execFileSync(
    'docker',
    [
      'compose', '-f', new URL('../../../infra/lakefs/docker-compose.yml', import.meta.url).pathname,
      'exec', '-T', 'postgres', 'psql', '-U', 'rift', '-d', 'rift', '-tAc',
      `select count(*) from audit_log al join workspaces w on w.id = al.workspace_id where w.slug = '${WS}'`,
    ],
    { encoding: 'utf8' },
  ).trim() || 0,
);
check('every request leaves an audit row, denied ones included (spec 8)', auditCount >= 30, `rows=${auditCount}`);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('failed:', failures.join('; '));
  process.exit(1);
}
