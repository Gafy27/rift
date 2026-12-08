# Phase 2 research index

**Objective:** an agent working on a Rift branch with remote commands only (no clone, no mount) gets the experience of a mounted filesystem.

**Exit criteria:** the notes below are measurements. What works is the code. What to build is the subphase.

**Locked defaults** (2026-11-21, Gabriel): remote file commands are the primary agent interface. No mount in phase 2. Last write wins is the default. Conditional writes are opt-in.

**Open research:** whether the reported `cp`/`mv` deploy reached the live load balancer. Latency from a 115 ms client vs. this note's 25 ms client.

| Note | Question | Status |
|------|----------|--------|
| [`FILESYSTEM_PARITY_REVIEW.md`](FILESYSTEM_PARITY_REVIEW.md) | What did the live API actually do? | **draft** (2026-11-21). Latencies, races, and the `cp`/`mv` 404. Designs are in P2.9–P2.11 |

See also: [`docs/cli-mount-parity.md`](../../../docs/cli-mount-parity.md), [`docs/fuse-mount.md`](../../../docs/fuse-mount.md), [`specs/problems/`](../../../specs/problems/README.md).
