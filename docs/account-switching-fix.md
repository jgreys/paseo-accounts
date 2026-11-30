# Claude account switching after a failed turn

Claude's `You've hit your 5-hour limit` notice was not recognised by the strict
limit detector. Manual account reconciliation also excluded agents in `error`,
although their provider processes could remain alive. The account pill displayed
the intended destination and hid the old session, making a pending switch look
complete and preventing the destination from being selected again.

The fix recognises the five-hour notice, includes errored sessions in
reconciliation, and shows current and intended accounts until a reload succeeds.
The destination remains selectable and reload failures surface through the action.
No settings or persisted-data migration is required. Existing continuation
preferences, closed/archived exclusions and deferred switching remain in effect.

## Validation

- Reproduced the missing five-hour detection and skipped errored-agent manual
  reconciliation with failing tests before changing the implementation.
- `npm test`: 204 tests passed across 28 files on Node 22/Linux.
- `npm run typecheck` and `npm run audit:mobile`: passed.
- Tests cover the real notice and Sydney reset time, environment routing,
  failed manual reload and retry, deferred switching, closed/archived exclusions,
  account pill state and action errors, and disabled automatic continuation.
- Existing reload timeout tests remain in the full suite. A command timeout can
  leave the daemon completing a reload; an action failure is not proof that the
  daemon will never complete it.

## Fork deployment

Develop and commit outside Paseo's managed plugin directory. Retain the upstream
PR branch and promote only tested revisions to the fork's default branch.
Ordinary Paseo Git updates follow the remote's default HEAD, even if installation
used a branch or commit selector.

1. Record `paseo daemon status --json`, `paseo plugin ls paseo-accounts --json`,
   the previous remote/revision and enabled state.
2. Back up plugin settings and the entire `paseo-accounts` data directory under
   the daemon home to a private directory outside Git. Preserve permissions and
   symlinks. Stop the plugin before taking the final snapshot.
3. Remove the managed installation. Removal deletes its saved settings, so restore
   `plugin-settings/paseo-accounts` from the backup before installing the fork.
4. Install `git:sketch34/paseo-accounts --id paseo-accounts --ref <tested-sha>`
   with `paseo plugin install` on the affected daemon. Never run two copies of
   this account-routing plugin simultaneously.
5. Verify the source, exact revision, running status and saved preferences.
   Account homes and provider sessions must remain present. Use the account
   selection action on affected stopped sessions; confirm reload success and
   that the recorded session and displayed account agree. Do not send a new
   work prompt when automatic continuation is disabled.
6. Record the deployed revision and results in a separate documentation commit.

Rollback: stop/remove the fork, restore saved preferences, and reinstall the
previous remote at its recorded commit with the same runtime ID. Preserve current
account data unless verification proves it was damaged; only then restore that
backup while the plugin is stopped. Reload affected stopped sessions if needed.
Use the same procedure to return to upstream once it releases the fix.

Backups can contain credentials. Never commit or attach them to a PR.

## Deployment verification: 2026-12-01

The fork was installed on the affected Linux daemon running Paseo 0.18.2 at
`318cd36062e39f1160cbd853b9c28af027ba4d8d`. The managed source is
`https://github.com/sketch34/paseo-accounts.git`, with runtime ID `paseo-accounts`.
Upstream review: https://github.com/jgreys/paseo-accounts/pull/7.

Saved preferences matched the backup byte for byte after replacement. Account
IDs, credential-home paths and backed-up files were preserved. Automatic switching
remained enabled and automatic continuation remained disabled.

Before switching, the installed fix's state RPC reported both affected agents in
`error`, with the secondary account as destination and the original account in
`pendingAccountId`. Calling the same account-selection RPC used by the dropdown
returned each agent in `reopened`, with no deferred or failed entries. Both
recorded sessions then used the secondary account and `pendingAccountId` cleared.
No work prompts were sent. UI behavior was tested at the account-button/action
level; desktop/mobile visual inspection was not performed.

The previous upstream revision for rollback is
`b7e043fdb7c92087c70727a1d7b0155e0b6d6ac3`. The private backup is retained on the
daemon host under its user's local state directory; it is not part of this repo.
