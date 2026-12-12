# pi ssh remote

Tested against Pi 1.10.0

`oira666_pi-ssh-remote` is a pi extension that makes the built-in `read`, `write`, `edit`, and `bash` tools operate on a remote SSH project instead of the local filesystem. The agent works as if it were running natively on the remote server. Available skills are the exception: `read` checks their advertised paths locally first, then falls back to SSH if the local file is absent. This also covers supporting files inside directory skills. Ordinary project reads, writes, edits, and shell commands remain remote.

The extension starts locally unless pi starts with `--ssh`, `--ssh-local`, `--ssh-local-first`, or `PI_CODING_AGENT_SSH_REMOTE_PROJECT` set. Use `/ssh` at any time to connect or switch servers without clearing the conversation.

## How it works

- One **persistent SSH connection** per session (pure-JS [`ssh2`](https://www.npmjs.com/package/ssh2)), with keepalives and automatic reconnection with backoff. No per-command handshakes.
- **File operations use SFTP** — binary-safe, no shell quoting, real `ENOENT`/`EACCES` errors. Writes are atomic (temp file + rename, preserving file mode), so a dropped connection can never leave a truncated file.
- **Automatic shell fallback when SFTP is blocked**: some jailed/shared-hosting servers refuse the SFTP subsystem (for example “exit code 254 while establishing SFTP session”). The extension detects this and transparently switches file operations to plain exec channels (`cat`, `mv`, `mkdir`) — still binary-safe, still atomic writes, no behavior change for the agent.
- **Bash commands run over exec channels** with live output streaming, real remote exit codes, timeout and Ctrl-C/abort support.
- **Nothing is installed on the remote host.** A standard sshd with the SFTP subsystem (enabled by default everywhere) and `bash` is all that is required. No agents, no helpers, no node.
- **No local external binaries either** — no `ssh` or `sshpass` needed. Works identically from Linux, macOS, WSL, and native Windows.
- **Host key pinning (trust-on-first-use)**: fingerprints are stored in `~/.pi/agent/ssh-remote-known-hosts.json`; a changed host key fails closed with instructions.

## Installation

```bash
pi install npm:oira666_pi-ssh-remote
```

## Usage

```bash
pi --ssh
```

First choose a connection, then choose one of its saved remote directories, enter a new path, or use the remote home directory. A connection can have no `projects` at all. In that case pi connects and offers a path input. Leave it empty to use home.

The path input opens immediately, before connecting or resolving remote directories. Directory hints load in the background, so you can type or cancel while SSH is still connecting. The terminal path input supports Tab completion and shows directories only, including hidden directories. Paths with spaces are supported. Enter accepts a directory; Escape cancels. If the typed folder does not exist, pi asks whether to create it, including missing parent folders. Declining returns to the path input with your path preserved. Creation failures show a red TUI notification and return to the path input with the typed path preserved. Pi keeps running, and the current remote directory stays unchanged. RPC clients use a plain path input instead. Successfully selected paths are saved under the connection's `projects` in `~/.pi/agent/ssh-remote-config.json` and offered next time. Existing titles and connection settings are preserved.

### Session commands

| Command | Action |
| --- | --- |
| `/ssh` | Connect from a local session, or switch connection and directory |
| `/ssh:cwd` | Enter another remote directory with completion and directory hints |
| `/ssh:include-local` | Enable local tools ending in `-local`, with unsuffixed tools remote |
| `/ssh:exclude-local` | Disable local tool access and use remote tools by default |
| `/ssh:bash <command>` | Run a remote bash command and add its output to the conversation |
| `/ssh:bash-local <command>` | Run a local bash command and add its output to the conversation |
| `/ssh:import-putty [path]` | Import all or selected PuTTY SSH connections |

Directory changes and path hints reuse the active SSH connection when the server settings are unchanged. They do not open extra logins on each change. Hint failures show the underlying SSH error, and you can still type a path or retry with Tab.

Switches wait for the current agent run to finish and keep the conversation. The first connection sends `SSH connected to: name, CWD: path` to the model. Actual server or directory changes send `SSH connection switched to: name, CWD: path`. Selecting the same location again sends nothing. `/ssh:include-local` and `/ssh:exclude-local` show local-access status in the UI without sending connection-change messages. A failed or cancelled switch keeps the previous connection. Bash commands have a 60-second timeout and use the normal bash tool's output limits. `/ssh:bash-local` is an explicit local command and works even when local model tools are disabled.

### Importing PuTTY connections

Run `/ssh:import-putty` to find saved PuTTY sessions, then choose **Import all** or **Choose connections**. On Windows it reads the current user's PuTTY registry sessions. On Linux and macOS it reads `~/.putty/sessions`; on WSL it also tries the Windows registry when that directory is absent. In the individual picker, toggle connection names and select **Import selected** to save. Escape cancels without changing the config.

You can also specify a Windows registry export or a PuTTY sessions directory:

```text
/ssh:import-putty /path/to/putty-sessions.reg
/ssh:import-putty /path/to/.putty/sessions
```

Connections are matched by their exact saved session name. Reimporting updates changed connection settings, adds new names, and leaves unchanged entries alone. Saved remote paths and manually configured credentials are preserved. A missing PuTTY username clears the saved username; an omitted or unsupported key leaves any manually configured OpenSSH identity unchanged. Importing does not switch an active SSH session; use `/ssh` afterward.

PuTTY `.ppk` private keys must be converted to OpenSSH format with PuTTYgen before this extension can use them. The importer reports unsupported key settings rather than copying a key that SSH cannot read. Passwords are not imported.

### Mixed local and SSH access

Choose one startup mode:

| Startup flag | Default tools | Additional tools | User `!` commands |
| --- | --- | --- | --- |
| `--ssh` | Existing SSH-backed read, write, edit, bash | None | SSH |
| `--ssh-local` | SSH-backed read, write, edit, bash, grep, find, ls | Local versions ending in `-local` | SSH |
| `--ssh-local-first` | Local read, write, edit, bash, grep, find, ls | SSH versions ending in `-ssh` | Local |

```bash
pi --ssh-local        # bash runs remotely; bash-local runs locally
pi --ssh-local-first  # bash runs locally; bash-ssh runs remotely
```

Every mixed-mode tool has the same arguments as its unsuffixed counterpart. For example, `read-local` and `grep-local` access local files in `--ssh-local`; `read-ssh` and `grep-ssh` access remote files in `--ssh-local-first`. Local relative paths use the directory where pi started. Remote paths use the selected SSH project. The system prompt identifies both locations.

Remote `grep` requires `rg` on the server's PATH. Remote `find` requires `fd` supporting `--no-require-git` and `--max-results`. Remote `ls` uses bash builtins. Search tools have a 60-second timeout and truncate output at 50KB. Plain `--ssh` leaves search tools inactive by default. If enabled in Pi, they search the SSH project and have the same requirements as mixed-mode remote search.

The startup modes are enabled only by their startup flags, never by a saved session or the inherited project environment variable. Local access can also be enabled during a session with `/ssh:include-local`. Pass only one mode flag. SSH-backed reads retain the local-first exception for advertised skills and their supporting files. Other explicit local tools access the local filesystem normally.

Select a configured project explicitly in any mode:

```bash
pi --ssh --ssh-remote-project "My project"
```

`--ssh-remote-project` accepts a project title, server name, project path, or 1-based index. In non-UI modes, either configure exactly one project, pass `--ssh-remote-project`, or set `PI_CODING_AGENT_SSH_REMOTE_PROJECT`.

For subprocesses and subagents, the extension exports the selected project as:

```bash
PI_CODING_AGENT_SSH_REMOTE_PROJECT='server-name::/exact/remote/project/path'
```

This variable also selects and enables a project when starting pi yourself. The canonical format is `server-name::project-path`. JSON is also accepted for scripting, for example `{"serverName":"server-name","projectPath":"/exact/path"}`. Simple selectors (title, server name, path, label, 1-based index) are accepted too.

In non-interactive modes (including `-p` / `--print`), the project must be unambiguous: a single configured project, `--ssh-remote-project`, or `PI_CODING_AGENT_SSH_REMOTE_PROJECT`. A connection without saved paths uses its home directory. If it is ambiguous, the extension fails closed with a clear error instead of silently working on the local filesystem.

### Unattended startup and RPC

Save one connection and one folder in a dedicated JSON file, using the same format as the global config:

```json
{
  "production": {
    "hostName": "example.com",
    "user": "deploy",
    "identityFile": "~/.ssh/id_ed25519",
    "projects": [{ "title": "App", "path": "/var/www/app" }]
  }
}
```

Pass the file when starting Pi:

```bash
pi --mode rpc --ssh-remote-config /path/to/connection.json
```

`--ssh-remote-config` enables SSH without needing `--ssh`. It always selects the file's single server and project without asking for a server or directory, even in RPC or terminal mode. You can combine it with `--ssh-local` or `--ssh-local-first` if you need local tools too. The extension must be installed or loaded with `-e /path/to/pi-ssh-remote/src/index.ts`.

For example, from Node.js:

```js
import { spawn } from "node:child_process";

const pi = spawn("pi", ["--mode", "rpc", "--ssh-remote-config", "/path/to/connection.json"], {
  stdio: ["pipe", "pipe", "pipe"],
});
pi.stdin.write(JSON.stringify({ id: "work", type: "prompt", message: "Read README.md on the remote project." }) + "\n");
```

The file must contain exactly one server with exactly one explicit `projects` entry. Missing, malformed, or ambiguous files fail closed without opening a picker or using the global config. This file takes precedence over `--ssh-remote-project` and `PI_CODING_AGENT_SSH_REMOTE_PROJECT`. It is read-only: startup does not update it or save its directory into the global config. Relative file paths resolve from Pi's launch directory; `~` is supported. Relative private-key paths still resolve from the launch directory, not the settings file's directory. Prefer absolute remote folder paths so transient startup outages can recover.

Subprocesses inherit the absolute settings-file path through `PI_CODING_AGENT_SSH_REMOTE_CONFIG`. You can also set this variable yourself; an explicit `--ssh-remote-config` takes precedence. The file must remain accessible to child Pi processes. Prefer `passwordEnv` or `passphraseEnv` over storing secrets in JSON, and restrict the file's permissions if it contains credentials. Host-key pinning still uses `~/.pi/agent/ssh-remote-known-hosts.json`.

## Configuration

Create `~/.pi/agent/ssh-remote-config.json`:

```json
{
  "my-server": {
    "hostName": "example.com",
    "user": "deploy",
    "port": 22,
    "identityFile": "~/.ssh/id_ed25519",
    "projects": [
      { "title": "My project", "path": "/var/www/app" }
    ]
  }
}
```

Each top-level key is a server name. Fields (OpenSSH-style aliases accepted):

- `host` / `hostName` — defaults to the server name itself
- `user`, `port`
- `identityFile` — path to a private key (`~` is expanded)
- `passphrase` / `passphraseEnv` — for encrypted private keys
- `password` / `passwordEnv` — password authentication, built in, no `sshpass` needed; prefer `passwordEnv` to keep secrets out of the file
- `projects`: optional array of `{ "title": string, "path": string }`. Omit it or use `[]` to choose a directory after connecting.

Project paths may be **absolute** (`/var/www/app`) or **relative to the remote home directory** (`www/app`). Absolute paths are recommended: they let pi start even while the server is temporarily unreachable.

If neither `identityFile` nor a password is configured, the extension uses your SSH agent (`SSH_AUTH_SOCK`; on Windows, the OpenSSH agent named pipe).

Password example without storing the secret:

```json
{
  "example": {
    "hostName": "example.com",
    "user": "deploy",
    "passwordEnv": "MY_SSH_PASSWORD",
    "projects": [{ "title": "App", "path": "/var/www/app" }]
  }
}
```

```bash
MY_SSH_PASSWORD='secret' pi --ssh
```

## Behavior

All SSH modes select a project, prompting in UI mode unless a dedicated startup file or explicit selector is supplied, and connect once to verify access and resolve the project directory. Plain `--ssh` registers remote-backed `read`, `write`, `edit`, and `bash`, routes user `!` commands over SSH, and changes the working directory advertised in the system prompt to the remote project. Mixed modes register both tool sets as listed above. `--ssh-local-first` keeps the advertised working directory and user `!` commands local.

Connection lifecycle:

- The connection stays open for the whole session and sends keepalives.
- If it drops or times out, pending operations fail instead of hanging on stale SSH callbacks. The next operation reconnects with backoff, without reloading the extension. Read-only SFTP operations can retry once on a replacement connection. Mutating SFTP operations and bash commands are never silently replayed, since the remote operation may already have taken effect. If a connection drops mid-command, the tool reports that the command may or may not have completed.
- If the server is unreachable at startup but the project path is absolute, pi stays open and reconnects when the server is back.

If setup fails, SSH-backed tools refuse operations with the setup error instead of silently falling back to local files. Advertised local skill reads remain available. In mixed modes, explicit local tools remain usable; with `--ssh-local-first`, unsuffixed tools and user `!` commands continue to run locally. Fail-closed setup errors include:

- invalid or missing config / project selector
- unreadable or unparsable private key (with a passphrase hint when relevant)
- unset `passwordEnv` / `passphraseEnv` variable
- authentication failure
- changed host key (pinned fingerprint mismatch)
- DNS failure / unknown host
- missing or non-directory remote project path

## Remote requirements

A standard SSH server, plus `bash` for shell commands. The SFTP subsystem is used when available; when it is not (jailed shells, restricted shared hosting), file operations automatically fall back to POSIX shell commands over exec channels. Nothing is installed or written outside your project directory.

## Development

```bash
npm run typecheck   # strict TS, no emit
npm test            # update Pi libraries, typecheck, then run unit/SSH tests
npm run test:evergreen # also run tool-workflow integration and installed-Pi e2e
```

`npm test` first installs the npm `latest` releases of `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`. This requires npm registry access and can update `package.json` and `package-lock.json`. If the update or typecheck fails, tests do not run. Dependency lifecycle scripts are disabled during the update.

Evergreen e2e requires `EVERGREEN_E2E_MODEL` (an authenticated `provider/model`, optionally with `:thinking`) and runs `EVERGREEN_PI_BIN`, falling back to `pi` on PATH. It starts a loopback SSH server and verifies model-issued remote read/write/edit/bash workflows without touching the local launch directory. Tests isolate config and copy only provider credentials/catalog from `PI_CODING_AGENT_DIR` or `~/.pi/agent`; sessions remain enabled and Pi stdin is ignored. See [EVERGREEN.md](EVERGREEN.md) for intent and coverage.

Before every release, update the tested-against line at the top of this README to the actual Pi version that passed the checks, and keep the supported Pi peer ranges in `package.json` accurate. See the tracked root `AGENTS.md` for release instructions and the code quality bar.

Startup-mode tests verify tool names, activation, local/remote execution, inherited-project behavior, and fail-closed setup. Search-tool tests cover remote paths, quoting, output limits, cancellation, and diagnostics. Search tests use local `rg` and `fd` when available.

The test suite (`test/test-integration.ts`) spins up a local SSH server (auth + SFTP + exec) and exercises connect, relative path resolution, file round-trips with awkward filenames, binary safety, exit codes, timeouts, aborts, parallel operations, automatic reconnection, and host-key pinning — no external SSH server or credentials required.
