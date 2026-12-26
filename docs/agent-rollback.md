# Downgrading a fleet with managed agent sign-ins

Do this **before starting an older bridge**. An older credential writer can replace the environment
file while leaving Pi credentials and provider switches on disk. A sleeping VM keeps
its disk. Removing an account in the dashboard alone does not clean that disk.

1. Keep the current bridge in control. Pause new work and scheduled tasks, let turns finish,
   and close old terminal sessions. Inventory every VM, including sleeping ones. Record the
   **names only** of VM-owned Pi, Cursor and OpenCode instances that should stay enabled.
   Do not copy credentials or dump the environment.
2. In **Accounts**, remove every Pi, Grok Build and OpenCode profile, including
   “on the VM” profiles. Removing the selected profile can select another one. Remove any
   dashboard overrides for `CURSOR_API_KEY` and `PI_CODING_AGENT_DIR` before the handoff.
   A custom Pi path set in the dashboard stays in the generated environment even after
   removing all Pi profiles. Leave VM-owned credentials and local shell settings alone.
3. Use the current bridge to sleep and wake each idle VM, or wake it if already asleep.
   Wait for it to reconnect, for **Update pending** to clear and for T3 to restart with the
   new sign-ins.
4. Run this read-only check in a fresh terminal on **each VM** as the account that runs T3.
   Compare the driver names it prints with the VM's own choices.

```sh
node <<'NODE'
const fs = require('node:fs');
try {
  process.chdir('/workspace/.vmbridge');
  const exists = path => !!fs.lstatSync(path, { throwIfNoEntry: false });
  const read = path => fs.readFileSync(path, 'utf8');
  const settings = 't3/userdata/settings.json';
  for (const path of ['pi-auth/auth.json', 'enabled-agents', 'enabled-agents.pending', settings + '.vmbridge-next']) {
    if (exists(path)) throw Error();
  }
  const env = read('env');
  const started = read('t3/credentials');
  if (!/^[a-f0-9]{64}$/.test(started) || !env.includes('\nVMBRIDGE_CREDENTIALS=' + started + '\n') ||
      /^export (CURSOR_API_KEY|VMBRIDGE_CURSOR_MANAGED|PI_CODING_AGENT_DIR)=/m.test(env)) throw Error();
  const instances = exists(settings) ? JSON.parse(read(settings)).providerInstances ?? {} : {};
  for (const driver of ['pi', 'cursor', 'opencode']) {
    const entry = instances[driver];
    if (entry?.config?.enabled ?? entry?.enabled) console.log('Verify local choice:', driver);
  }
  console.log('Managed files and environment cleared');
} catch {
  console.error('Verification failed. Keep the current bridge and investigate this VM.');
  process.exitCode = 1;
}
NODE
```

5. Stop the handoff if a VM is unreachable, a check fails, or an enabled driver cannot be
   accounted for. Restore access and retry with the current bridge. Revoke affected keys if
   cleanup cannot be confirmed. Never delete the entire provider directory or a user's
   `~/.pi`. Keep any pre-cleanup disk snapshots out of the older fleet.
6. Only after every VM passes, stop the current bridge (`vmbridge stop` for a local install)
   and start the older release. Re-enable work once you have checked the remaining accounts.
