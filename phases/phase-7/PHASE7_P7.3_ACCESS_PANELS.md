# P7.3: Access tab

Status: draft (2026-11-23).
Depends on P7.1, memberships ([P1.2](../phase-1/PHASE1_P1.2_MEMBERSHIPS.md)), agent keys ([P1.3](../phase-1/PHASE1_P1.3_AGENT_ALLOW_LIST.md), [P6.2](../phase-6/PHASE6_P6.2_AGENT_KEY_RENEWAL.md)) and sign-in ([P6.1](../phase-6/PHASE6_P6.1_GOOGLE_SIGN_IN.md)). Access only. No chat.

## Do

### D1: One Access tab

One tab per space, with two sections: **Agents** and **Members**. It is a tab like any other ([P7.1](PHASE7_P7.1_DESKTOP_SHELL.md) D2). It names the space it applies to.

### D2: Agents

Rows show name, role and key expiry. A write member sees only their own agents. An admin sees all. The tab does not edit write-scope rules. Agent write scope is open gate 1 in [P7.2](PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md). This tab grants no wider access.

- **Create:** a name and role, `read` or `write`. Default 30 days, with 30d or 90d selectable, under P6.2 which explicitly supersedes P1.3 rule 9. The secret shows once and is not stored by the UI. CLI: `rift agent create`.
- **Renew:** `rift agent renew` extends the same key's expiry and prints the expiry, never a new secret, under P6.2. It is distinct from rotation. No older lifetime rule overrides P6.2.
- **Remove:** CLI `rift agent remove`.

A row has at most two actions: Renew and Remove.

### D3: Members

Lists members and roles for the space. An admin can add a member, change a role, and remove one. Last-admin errors show as the CLI prints them.

### D4: Read-only otherwise

A read member sees the tab with no actions. A write member gets their own agent actions only. Member edits are admin-only. Role comes from `rift whoami`. The API still enforces it.

### D5: Grants are not in the app

Who may sign in at all (`rift access`) stays a CLI task. The app shows no Grants section and makes no access-grant calls.

## Done when

- A write member creates an agent from the tab. The secret shows once, `rift agent list` agrees, and a read member cannot create one.
- Remove stops the key from working. Renew extends expiry without changing the secret.
- A read member sees the tab with no actions.
- There is no chat UI and no Grants UI.
