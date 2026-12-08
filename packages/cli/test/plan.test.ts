import { describe, expect, it } from 'vitest';
import { localChanges, planPull, remoteConflicts, type Snapshot } from '../src/plan';

const e = (checksum: string) => ({ checksum, size: 1 });
const snap = (obj: Record<string, string>): Snapshot => new Map(Object.entries(obj).map(([k, v]) => [k, e(v)]));

describe('localChanges', () => {
  it('finds added, modified and deleted paths', () => {
    const base = snap({ 'a.txt': 'A1', 'b.txt': 'B1', 'gone.txt': 'G1' });
    const local = snap({ 'a.txt': 'A1', 'b.txt': 'B2', 'new.txt': 'N1' });
    expect(localChanges(base, local)).toEqual({
      added: ['new.txt'],
      modified: ['b.txt'],
      deleted: ['gone.txt'],
    });
  });

  it('reports nothing when local matches base', () => {
    const base = snap({ 'a.txt': 'A1' });
    expect(localChanges(base, snap({ 'a.txt': 'A1' }))).toEqual({ added: [], modified: [], deleted: [] });
  });
});

describe('planPull (3-way)', () => {
  it('downloads a remote change when local is untouched', () => {
    const base = snap({ 'a.txt': 'A1' });
    const local = snap({ 'a.txt': 'A1' });
    const remote = snap({ 'a.txt': 'A2' });
    expect(planPull(base, local, remote)).toEqual([{ kind: 'download', path: 'a.txt', entry: e('A2') }]);
  });

  it('keeps a local change when the remote did not move', () => {
    const base = snap({ 'a.txt': 'A1' });
    const local = snap({ 'a.txt': 'L1' });
    const remote = snap({ 'a.txt': 'A1' });
    expect(planPull(base, local, remote)).toEqual([]);
  });

  it('removes a file deleted on the branch when local is untouched', () => {
    const base = snap({ 'a.txt': 'A1' });
    expect(planPull(base, snap({ 'a.txt': 'A1' }), new Map())).toEqual([{ kind: 'delete-local', path: 'a.txt' }]);
  });

  it('adopts when both sides made the same change', () => {
    const base = snap({ 'a.txt': 'A1' });
    const local = snap({ 'a.txt': 'SAME' });
    const remote = snap({ 'a.txt': 'SAME' });
    expect(planPull(base, local, remote)).toEqual([{ kind: 'adopt', path: 'a.txt' }]);
  });

  it('flags both-changed as a conflict and keeps the remote checksum', () => {
    const base = snap({ 'a.txt': 'A1' });
    const local = snap({ 'a.txt': 'L1' });
    const remote = snap({ 'a.txt': 'R1' });
    expect(planPull(base, local, remote)).toEqual([
      { kind: 'conflict', path: 'a.txt', reason: 'both-changed', remote: e('R1') },
    ]);
  });

  it('flags a local delete against a remote change as a conflict', () => {
    const base = snap({ 'a.txt': 'A1' });
    const remote = snap({ 'a.txt': 'R1' });
    expect(planPull(base, new Map(), remote)).toEqual([
      { kind: 'conflict', path: 'a.txt', reason: 'deleted-locally', remote: e('R1') },
    ]);
  });

  it('flags a local edit against a remote delete as a conflict', () => {
    const base = snap({ 'a.txt': 'A1' });
    const local = snap({ 'a.txt': 'L1' });
    expect(planPull(base, local, new Map())).toEqual([
      { kind: 'conflict', path: 'a.txt', reason: 'deleted-remotely', remote: null },
    ]);
  });

  it('brings in a new file from the branch', () => {
    expect(planPull(new Map(), new Map(), snap({ 'new.txt': 'N1' }))).toEqual([
      { kind: 'download', path: 'new.txt', entry: e('N1') },
    ]);
  });

  it('treats two different new files at one path as a conflict', () => {
    const local = snap({ 'x.txt': 'LOCAL' });
    const remote = snap({ 'x.txt': 'REMOTE' });
    expect(planPull(new Map(), local, remote)).toEqual([
      { kind: 'conflict', path: 'x.txt', reason: 'both-changed', remote: e('REMOTE') },
    ]);
  });

  it('leaves purely local new files alone', () => {
    expect(planPull(new Map(), snap({ 'mine.txt': 'M1' }), new Map())).toEqual([]);
  });
});

describe('remoteConflicts (push-time check, spec test 6)', () => {
  it('a path we touch that the branch moved is a clash', () => {
    expect(remoteConflicts(['a.txt', 'b.txt'], new Set(['b.txt']))).toEqual(['b.txt']);
  });

  it('nothing the branch did not move is a clash, including a clean add', () => {
    expect(remoteConflicts(['a.txt', 'n.txt'], new Set(['other.txt']))).toEqual([]);
  });

  it('reports clashes in path order', () => {
    expect(remoteConflicts(['z.txt', 'a.txt'], new Set(['z.txt', 'a.txt']))).toEqual(['a.txt', 'z.txt']);
  });
});
