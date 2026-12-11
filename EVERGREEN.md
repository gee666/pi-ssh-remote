## Summary
- Make Pi work on an SSH project as if running there, with nothing installed remotely.
- Core tools and user `!` commands route remotely; local access is explicit opt-in.
- Advertised skills and supporting files remain locally readable in SSH mode.
- Uses public extension hooks, tool factories/operations, and TUI components.
- No internal Pi APIs or private/deep Pi imports are used.
- Main risks: cwd binding, fail-closed setup, switching, transport loss, and prompt drift.

## Intent
Start locally unless an SSH flag, dedicated settings file, or inherited project requests remote execution.
Keep conversation context when switching servers/directories; failed or cancelled
switches keep the previous location. Reuse connections, pin host keys, write
atomically, reconnect file operations, and never silently rerun bash commands.
Mixed modes must keep local and remote namespaces distinct. Plain SSH leaves
search inactive by default, but explicitly enabled search must be remote, not local.
Subprocesses inherit
`PI_CODING_AGENT_SSH_REMOTE_PROJECT`, not mixed-mode local-access permissions.

## Pi integration (public APIs)
`ExtensionAPI`: flags, commands, tool registration/activation, custom messages.
Retired aliases use `hidden` exposure so Pi cannot reactivate them on a registry
refresh. Codemode uses the same active `direct` tool definitions and scope
metadata; the extension does not change deferred tools or MCP namespaces.
Hooks: `session_start`, `session_shutdown`, `before_agent_start`, `user_bash`.
Exported read/write/edit/bash factories accept SSH operation adapters; exported
search factories supply local mixed-mode tools. Tool execution context cwd is
explicitly rebound for remote tools, since Pi otherwise supplies its local cwd.
`systemPromptOptions.skills` identifies local skill paths; `.cwd` keeps the
persisted prompt's project directory remote except in local-first mode.
Remote search overrides `execute()` (GrepOperations cannot run remote rg).
Remote reads use the supported `readFile` fallback, not optional streaming. UI uses dialogs,
notifications, title, and a connected-only widget below the editor; path/import
pickers use public pi-tui components, input helpers, and keybindings.

## Internal Pi APIs
None. No private imports, Pi source patching, or undocumented runtime access.
Prompt cwd replacement depends on Pi's generated `<cwd>` section format, not an API.

## Weak points
Pi prompt formatting and tool execution/schema changes can break remote intent.
SSH/SFTP differences, shell quoting, Windows paths, atomic rename semantics,
timeouts, host-key persistence, and reconnect races need regression coverage.
Remote grep/find require rg/fd; plain SSH needs only SSH and bash.
Interactive picker rendering and real restricted hosting are not CLI-e2e covered.

## Tests
`npm run test:evergreen` updates Pi dev libraries to latest, typechecks, then runs
unit, integration, and live installed-Pi e2e tests. Requires ssh-keygen, bash,
registry access, provider credentials, and `EVERGREEN_E2E_MODEL` (provider/model).
E2E uses `EVERGREEN_PI_BIN` or `pi` on PATH, stdin ignored, saved sessions,
isolated config/home, and a loopback SSH server; credentials/catalog are copied
from `PI_CODING_AGENT_DIR` or ~/.pi/agent and removed after the test.
Unit tests protect config selection/import, skills, search, and picker behavior.
The real Pi RPC startup test passes a single-target settings file with stdin
ignored and verifies remote selection from startup events and read-only loading.
Mode/lifecycle integration tests protect activation, switching without context
loss, connection reuse, local opt-in, inherited selection, and fail-closed setup.
Transport integration covers atomic/binary I/O, SFTP fallback, reconnect, auth,
host keys, cancellation, and exit codes. Tool-workflow integration joins actual
Pi factories to SSH and checks the local-skill exception and project isolation.
E2E requires model-issued read/write/edit/bash calls in inherited SSH and
local-first modes, verifies a remote-only nonce and resulting files, and ensures
the local launch directory stays untouched. It also exercises `api()` and
alternate tool spellings against explicit plain-SSH `ls` and the separate
local-first `ls` and `ls-ssh` routes. Tested with installed Pi 1.9.1.
E2E also checks saved system-message cwd sections in both modes; the session
header cwd intentionally remains local. Mode tests check both the forced `<cwd>`
prompt text and structured prompt cwd, and verify that the adjacent `<model>`
section passes through unchanged. Pi supplies that section for the current model.

## Pi 1.5.2 compatibility
Missing-session-cwd Continue/Fork/Cancel handling and import-copy cleanup are
owned by Pi; this extension neither switches sessions nor copies session files.
The session header cwd remains local, not the SSH project path. Continue's
runtime-only local cwd and Fork's new local session do not change explicit remote
tool cwd binding or structured remote prompt cwd. No runtime change is needed.
Interactive missing-cwd choices are not covered by the CLI e2e suite.

## Pi 1.6.0 compatibility
Remote find strips leading ./ and anchors path globs at the search directory;
**/ explicitly searches any depth. Regression tests cover nested search roots.
The keepalive test retains a 250ms rejection bound but allows the replacement
SSH handshake the enclosing test's timeout. No transport change was needed.
No pi.exec calls or mutations of cached TUI render arrays require adaptation.

## Pi 1.6.1 compatibility
Remote bash supplies only operations; Pi owns truncation, local spill files,
`fullOutputError` details and structured `full_output_error`. User `!` likewise
returns operations, not a replacement BashResult, so Pi retains output and
reports spill failures without an extension change. Tool-workflow tests cover
a >50KB line followed by an empty line retaining its tail and saving full output
locally. Spill-write failures are not injected by this suite.
Existing select/input dialogs ask questions and folder-creation confirm requests
permission; Pi's default blocked kinds fit, so no override is needed.

## Pi 1.7.0 compatibility
The `user_bash` hook supplies operations only: Pi owns the `!` cancel hint and
`!!` context accounting. Pi also owns terminal resume and preservation of typed
resource/restriction flags; the extension does not rebuild resume arguments.

## Pi 1.8.0 compatibility
Local bash delegates to Pi's factory, so Pi owns Windows Git Bash command
transport and shell selection under WSL. Remote bash and `!` receive the raw
command through `BashOperations` and send it to the SSH host's `bash -c`.
Pi owns `SessionManager.open()` storage for new, forked, and cloned sessions;
SSH cwd routing does not use the session file's directory. Pi's `@` file
completion is separate from the extension's remote directory picker.

## Relevant changelog topics
Tool factory context/cwd and execution contracts; dynamic tool activation;
user_bash operations; session startup/shutdown; prompt sections and skill metadata;
custom message ordering; RPC dialogs, TUI input/keybindings, and widget placement.
