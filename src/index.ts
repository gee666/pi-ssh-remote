/**
 * pi ssh remote - run pi's read/write/edit/bash tools transparently on a
 * remote SSH project.
 *
 * Architecture: one persistent ssh2 connection per session (see
 * connection.ts), SFTP for file operations, exec channels for bash
 * (see operations.ts). Nothing is installed on the remote host; a standard
 * sshd with the SFTP subsystem and a POSIX shell is enough.
 */

import { isDeepStrictEqual } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { BashOperations, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-coding-agent";
import {
	CONFIG_PATH,
	INHERITED_PROJECT_ENV,
	formatInheritedProject,
	loadProjects,
	loadStartupProject,
	matchInheritedProject,
	matchProject,
	saveProjectPath,
	mergeImportedConnections,
	type RemoteProject,
} from "./config.ts";
import { RemoteConnection } from "./connection.ts";
import { INHERITED_CONFIG_ENV, startupConfigPath } from "./startup-config.ts";
import { chooseRemotePath } from "./path-picker.ts";
import { discoverPuttySessions } from "./putty.ts";
import { choosePuttyConnections } from "./putty-import.ts";
import { RemoteFsRouter } from "./remote-fs.ts";
import { withLocalSkillReads } from "./skill-read.ts";
import { createRemoteSearchTools } from "./search-tools.ts";
import { FriendlySshError, isFriendly } from "./errors.ts";
import { createRemoteBashOps, createRemoteEditOps, createRemoteReadOps, createRemoteWriteOps } from "./operations.ts";

const RED = "\u001b[31m";
const RESET = "\u001b[0m";

function redError(message: string): void {
	console.error(`${RED}${message}${RESET}`);
}

function updateSshWidget(ctx: ExtensionContext, remote: RemoteConnection | null): void {
	if (!ctx.hasUI) return;
	if (!remote?.isConnected) {
		ctx.ui.setWidget("ssh-remote", undefined);
		return;
	}
	ctx.ui.setWidget("ssh-remote", (_tui, theme) => ({
		render: (width) => {
			const text = remote.pathProblem ? `SSH path error: ${remote.projectRef.serverName}`
				: `SSH: ${remote.projectRef.serverName}:${remote.remoteCwd}`;
			return [truncateToWidth(theme.fg("dim", text.replace(/[\r\n]/g, " ")), width)];
		},
		invalidate() {},
	}), { placement: "belowEditor" });
}

/**
 * Tools that fail closed with the SSH setup error. Registered when remote
 * mode was requested but setup failed, so the agent can never silently fall
 * back to operating on the local filesystem.
 */
type Mode = "ssh" | "ssh-local" | "ssh-local-first";

function localTools(cwd: string): ToolDefinition[] {
	return [createReadTool(cwd), createWriteTool(cwd), createEditTool(cwd), createBashTool(cwd),
		createGrepTool(cwd), createFindTool(cwd), createLsTool(cwd)];
}

function namedTool<T extends { name: string; label: string; description: string }>(tool: T, suffix: string, location: string): T {
	return { ...tool, name: tool.name + suffix, label: tool.label + suffix,
		description: `${location} ${tool.description}` };
}

function registerFailClosedTools(pi: ExtensionAPI, localCwd: string, message: string, getSkillPaths: () => readonly string[], mode: Mode): void {
	const refuse = () => Promise.reject(new Error(`SSH remote mode is active but unavailable: ${message}`));
	const suffix = mode === "ssh-local-first" ? "-ssh" : "";
	const tools: ToolDefinition[] = [
		withLocalSkillReads(createReadTool(localCwd, { operations: { readFile: refuse, access: refuse } }), localCwd, getSkillPaths),
		createWriteTool(localCwd, { operations: { writeFile: refuse, mkdir: refuse } }),
		createEditTool(localCwd, { operations: { readFile: refuse, writeFile: refuse, access: refuse } }),
		createBashTool(localCwd, { operations: failClosedBashOps(message) }),
	];
	for (const tool of tools) pi.registerTool(namedTool(tool, suffix, "SSH unavailable."));
	for (const tool of [createGrepTool(localCwd), createFindTool(localCwd), createLsTool(localCwd)]) {
		pi.registerTool({ ...namedTool(tool, suffix, "SSH unavailable."), defaultActive: mode !== "ssh", execute: refuse });
	}
}

function failClosedBashOps(message: string): BashOperations {
	return {
		exec: async () => {
			throw new Error(`SSH remote mode is active but unavailable: ${message}`);
		},
	};
}

function canReuse(remote: RemoteConnection | null | undefined, project: RemoteProject): remote is RemoteConnection {
	return !!remote && !remote.pathProblem && remote.projectRef.serverName === project.serverName &&
		isDeepStrictEqual({ ...remote.projectRef.server, projects: undefined }, { ...project.server, projects: undefined });
}

async function selectProject(pi: ExtensionAPI, ctx: ExtensionContext, interactive = false, active?: RemoteConnection | null): Promise<RemoteProject> {
	const configPath = startupConfigPath(pi);
	if (configPath) return loadStartupProject(configPath);
	const projects = await loadProjects();
	if (projects.length === 0) {
		throw new Error(`SSH remote settings were not found. Add at least one server to ${CONFIG_PATH}.`);
	}

	const inheritedRequested = interactive ? undefined : process.env[INHERITED_PROJECT_ENV];
	if (inheritedRequested) {
		const match = matchInheritedProject(projects, inheritedRequested);
		if (!match) throw new Error(`SSH remote project '${inheritedRequested}' from ${INHERITED_PROJECT_ENV} was not found in ${CONFIG_PATH}.`);
		return match;
	}

	const requested = interactive ? undefined : pi.getFlag("ssh-remote-project") as string | undefined;
	if (requested) {
		const match = matchProject(projects, requested);
		if (!match) throw new Error(`SSH remote project '${requested}' was not found in ${CONFIG_PATH}.`);
		return match;
	}

	if (!ctx.hasUI && projects.length === 1) return projects[0];
	if (!ctx.hasUI) {
		throw new Error(`Multiple SSH remote projects are configured. In non-interactive mode set --ssh-remote-project or ${INHERITED_PROJECT_ENV}.`);
	}

	const servers = [...new Set(projects.map((project) => project.serverName))];
	const server = await ctx.ui.select("Select SSH connection", servers);
	if (!server) throw new Error("SSH selection cancelled.");
	const choices = projects.filter((project) => project.serverName === server);
	const saved = choices[0].server.projects ?? [];
	const labels = saved.map((project, index) => `${index + 1}. ${project.title} (${project.path})`);
	const choice = saved.length ? await ctx.ui.select(`Remote directory on ${server}`, [...labels, "Enter a new path", "Use home directory"]) : "Enter a new path";
	if (!choice) throw new Error("SSH selection cancelled.");
	const index = labels.indexOf(choice);
	if (index >= 0) return choices[index];
	const home = { ...choices[0], project: { title: "Home", path: "." }, label: `${server}: home directory` };
	if (choice === "Use home directory") return home;
	return enterPath(ctx, home, "", active);
}

async function enterPath(ctx: ExtensionContext, project: RemoteProject, initial = "", active?: RemoteConnection | null): Promise<RemoteProject> {
	const shared = canReuse(active, project);
	const probe = shared ? active : new RemoteConnection({ ...project, project: { title: "Home", path: "." } });
	try {
		// Render the picker before opening SSH/SFTP. Its hints connect in the
		// background; only submission waits for directory validation.
		let prefill = initial;
		const fs = new RemoteFsRouter(probe);
		for (;;) {
			const entered = await chooseRemotePath(ctx, probe, prefill, ".");
			if (entered === undefined) throw new Error("SSH selection cancelled.");
			try {
				const remotePath = await fs.resolveDirectory(entered || ".");
				return { ...project, project: { title: remotePath, path: remotePath }, label: `${project.serverName}: ${remotePath}` };
			} catch (error) {
				if (!isFriendly(error) || error.kind !== "remote-path") throw error;
				prefill = entered;
				// A path error can also mean an existing file. Only offer creation
				// when the filesystem confirms that the candidate is missing.
				const missing = await fs.stat(entered).then(() => false, (cause: unknown) => {
					if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return true;
					throw cause;
				});
				if (!missing) {
					ctx.ui.notify(error.message, "error");
					continue;
				}
				const create = await ctx.ui.confirm("Folder doesn't exist, create it?", entered, { signal: ctx.signal });
				if (ctx.signal?.aborted) throw new Error("SSH selection cancelled.");
				if (!create) continue;
				try {
					const home = await fs.resolveDirectory(".");
					const target = entered.startsWith("/") ? entered : `${home}/${entered}`;
					await fs.mkdirs(target);
					const remotePath = await fs.resolveDirectory(target);
					return { ...project, project: { title: remotePath, path: remotePath }, label: `${project.serverName}: ${remotePath}` };
				} catch (cause) {
					ctx.ui.notify(`Could not create folder '${entered}': ${cause instanceof Error ? cause.message : String(cause)}`, "error");
				}
			}
		}
	} finally {
		if (!shared) probe.dispose();
	}
}

export default function piSshRemote(pi: ExtensionAPI) {
	pi.registerFlag("ssh", {
		description: "Enable SSH remote mode and select a project from ~/.pi/agent/ssh-remote-config.json",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("ssh-local", {
		description: "Use SSH tools by default and expose local tools with a -local suffix",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("ssh-local-first", {
		description: "Use local tools by default and expose SSH tools with a -ssh suffix",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("ssh-remote-config", {
		description: "Enable SSH using a read-only JSON file containing one server and one project, without prompts",
		type: "string",
	});
	pi.registerFlag("ssh-remote-project", {
		description: "Project selector for SSH modes in non-interactive mode (title, server name, path, or 1-based index)",
		type: "string",
	});

	let mode: Mode = "ssh";
	let connection: RemoteConnection | null = null;
	let fatalStartupError: string | null = null;
	let startupWarning: string | null = null;
	let searchEnabled = false;
	let installedTools: ToolDefinition[] = [];
	let announcedLocation: string | undefined;
	const localCwd = process.cwd();
	let skillPaths: string[] = [];
	const getSkillPaths = () => skillPaths;

	async function activate(ctx: ExtensionContext, selected: RemoteProject, startup = false) {
		const previous = connection;
		const previousStateHandler = previous?.onStateChange;
		let candidate: RemoteConnection | null = null;
		try {
			const project = selected;
			const reused = canReuse(previous, project);
			const remote = reused ? previous : new RemoteConnection(project);
			if (!reused) candidate = remote;
			let cwd = remote.remoteCwd;
			const remoteFs = new RemoteFsRouter(remote);
			remoteFs.onFallback = (reason) => {
				if (ctx.hasUI) ctx.ui.notify(`SSH remote: ${reason}`, "warning");
				else console.error(reason);
			};
			let needsPathValidation = false;
			remote.onStateChange = (state) => {
				if (state === "connected") {
					updateSshWidget(ctx, remote);
					// If startup happened while the server was unreachable, the
					// configured path was never verified. Verify on first reconnect;
					// an invalid path then fails all operations closed.
					if (needsPathValidation) {
						needsPathValidation = false;
						remoteFs.resolveProjectCwd().then(() => {
							if (connection !== remote) return;
							startupWarning = null;
							announceLocation(remote);
						}).catch((error: unknown) => {
							if (isFriendly(error) && error.kind === "remote-path") {
								remote.pathProblem = error;
								updateSshWidget(ctx, remote);
								if (ctx.hasUI) ctx.ui.notify(error.message, "error");
							} else {
								needsPathValidation = true;
							}
						});
					}
				} else {
					updateSshWidget(ctx, null);
				}
			};

			// Connect once at startup to verify access and resolve the project
			// path (it may be relative to the remote home directory).
			try {
				cwd = reused ? await remoteFs.resolveDirectory(project.project.path) : await remoteFs.resolveProjectCwd();
			} catch (error) {
				const friendly = isFriendly(error) ? error : new FriendlySshError(error instanceof Error ? error.message : String(error), "unknown", false);
				// Setup problems (bad auth, bad key, missing path, host-key
				// mismatch) fail closed: registering tools against a wrong or
				// unknown directory would let the agent damage the wrong files.
				if (!friendly.retryable || !startup) throw friendly;
				// A transient network problem should not kill the session if we
				// already know the exact remote directory.
				if (!project.project.path.startsWith("/")) {
					throw new FriendlySshError(
						`${friendly.message}\nThe configured project path '${project.project.path}' is relative, so it cannot be resolved while the server is unreachable. Retry when the connection recovers, or configure an absolute path in ${CONFIG_PATH}.`,
						friendly.kind,
						false,
					);
				}
				startupWarning = friendly.message;
				needsPathValidation = true;
				redError(friendly.message);
				if (ctx.hasUI) ctx.ui.notify(`SSH remote is not reachable yet; pi will keep running and reconnect automatically. ${friendly.message}`, "error");
			}

			if (!startupWarning && !startupConfigPath(pi)) {
				try { await saveProjectPath(project.serverName, cwd); }
				catch (error) { ctx.ui.notify(`SSH connected, but could not save directory: ${String(error)}`, "warning"); }
			}
			const withSearch = searchEnabled || mode !== "ssh" || !startup;
			const remoteTools: ToolDefinition[] = [
				withLocalSkillReads(createReadTool(cwd, { operations: createRemoteReadOps(remoteFs) }), localCwd, getSkillPaths),
				createWriteTool(cwd, { operations: createRemoteWriteOps(remoteFs) }),
				createEditTool(cwd, { operations: createRemoteEditOps(remoteFs) }),
				createBashTool(cwd, { operations: createRemoteBashOps(remote, localCwd) }),
				// Replace even inactive built-ins so an explicit tool selection cannot expose local search.
				...createRemoteSearchTools(remote, localCwd).map((tool) => ({ ...tool, defaultActive: withSearch })),
			];
			const nextTools = [
				...(mode === "ssh" ? [] : localTools(localCwd).map((tool) => namedTool(tool, mode === "ssh-local" ? "-local" : "", `LOCAL machine. Working directory: ${localCwd}.`))),
				...remoteTools.map((tool) => namedTool({
					...tool,
					// Pi supplies the local session cwd at execution; remote factories
					// must resolve relative paths against the selected SSH project.
					execute: (id, params, signal, onUpdate, ctx) => tool.execute(id, params, signal, onUpdate, { ...ctx, cwd }),
				} satisfies ToolDefinition, mode === "ssh-local-first" ? "-ssh" : "", `SSH server ${project.serverName}. Working directory: ${cwd}.`)),
			];
			const activeBefore = pi.getActiveTools();
			const retired = installedTools.filter((tool) => !nextTools.some((next) => next.name === tool.name));
			const previousTools = installedTools.length ? installedTools : localTools(localCwd);
			const added: ToolDefinition[] = [];
			try {
				for (const tool of nextTools) {
					pi.registerTool(tool);
					if (!previousTools.some((previous) => previous.name === tool.name)) added.push(tool);
				}
				// Deactivation alone does not prevent an explicit allowlist from reactivating aliases on a refresh.
				for (const tool of retired) pi.registerTool({ ...tool, exposure: "hidden" });
			} catch (error) {
				for (const tool of previousTools) pi.registerTool(tool);
				for (const tool of added) pi.registerTool({ ...tool, exposure: "hidden" });
				pi.setActiveTools(activeBefore);
				throw error;
			}
			installedTools = nextTools;
			searchEnabled = withSearch;
			Object.assign(remote.projectRef, project);
			remote.remoteCwd = cwd;
			connection = remote;
			if (previous !== remote) previous?.dispose();
			fatalStartupError = null;
			const configPath = startupConfigPath(pi);
			if (configPath) process.env[INHERITED_CONFIG_ENV] = configPath;
			process.env[INHERITED_PROJECT_ENV] = formatInheritedProject({ ...project, project: { ...project.project, path: remote.remoteCwd } });

			ctx.ui.setTitle(`SSH ${project.project.title}`);
			if (!startupWarning) {
				updateSshWidget(ctx, remote);
				announceLocation(remote);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			candidate?.dispose();
			if (previous) previous.onStateChange = previousStateHandler;
			if (!startup) throw error;
			fatalStartupError = message;
			connection = null;
			// Fail closed: replace the built-in tools with ones that refuse to
			// run, so the agent cannot mistake the local directory for the
			// remote project.
			if (mode !== "ssh") for (const tool of localTools(localCwd)) pi.registerTool(namedTool(tool, mode === "ssh-local" ? "-local" : "", `LOCAL machine. Working directory: ${localCwd}.`));
			registerFailClosedTools(pi, localCwd, message, getSkillPaths, mode);
			redError(message);
			updateSshWidget(ctx, null);
			if (ctx.hasUI) ctx.ui.notify(message, "error");
		}
		// Retire aliases bound to the previous connection or mode before exposing
		// the current set. Keep unrelated extensions' tools unchanged.
		const names = localTools(localCwd).map((tool) => tool.name);
		const aliases = names.flatMap((name) => [name + "-local", name + "-ssh"]);
		const active = pi.getActiveTools().filter((name) => !aliases.includes(name));
		const suffix = mode === "ssh-local" ? "-local" : "-ssh";
		pi.setActiveTools([...new Set([...active, ...(searchEnabled ? names : []), ...(mode === "ssh" ? [] : [...names, ...names.map((name) => name + suffix)])])]);
	}

	pi.on("session_start", async (_event, ctx) => {
		const flags = (["ssh", "ssh-local", "ssh-local-first"] as const).filter((name) => pi.getFlag(name) === true);
		if (flags.length === 0 && !process.env[INHERITED_PROJECT_ENV] && typeof pi.getFlag("ssh-remote-config") !== "string" && process.env[INHERITED_CONFIG_ENV] === undefined) return;
		mode = flags.includes("ssh-local-first") ? "ssh-local-first" : flags.includes("ssh-local") ? "ssh-local" : "ssh";
		startupWarning = null;
		try {
			if (flags.length > 1) throw new Error("Choose only one of --ssh, --ssh-local, or --ssh-local-first.");
			await activate(ctx, await selectProject(pi, ctx), true);
		} catch (error) {
			fatalStartupError = error instanceof Error ? error.message : String(error);
			if (mode !== "ssh") for (const tool of localTools(localCwd)) pi.registerTool(namedTool(tool, mode === "ssh-local" ? "-local" : "", `LOCAL machine. Working directory: ${localCwd}.`));
			registerFailClosedTools(pi, localCwd, fatalStartupError, getSkillPaths, mode);
			redError(fatalStartupError);
			ctx.ui.notify(fatalStartupError, "error");
		}
	});

	function inform(content: string) {
		pi.sendMessage({ customType: "ssh-remote", content, display: true });
	}

	function announceLocation(remote: RemoteConnection) {
		const location = JSON.stringify([remote.projectRef.serverName, remote.remoteCwd]);
		if (location === announcedLocation) return;
		const action = announcedLocation === undefined ? "SSH connected to" : "SSH connection switched to";
		inform(`${action}: ${remote.projectRef.serverName}, CWD: ${remote.remoteCwd}`);
		announcedLocation = location;
	}

	for (const command of ["ssh", "ssh:cwd", "ssh:include-local", "ssh:exclude-local"] as const) {
		pi.registerCommand(command, {
			description: command === "ssh" ? "Connect or switch SSH server and directory without clearing context" : command === "ssh:cwd" ? "Change remote directory with completion" : command === "ssh:include-local" ? "Enable local tools with -local suffix" : "Disable local tool access",
			handler: async (_args, ctx) => {
				await ctx.waitForIdle();
				const oldMode = mode;
				const oldWarning = startupWarning;
				try {
					if (command !== "ssh" && !connection) throw new Error("Connect using /ssh first.");
					let project: RemoteProject;
					if (command === "ssh") project = await selectProject(pi, ctx, true, connection);
					else if (command === "ssh:cwd") project = await enterPath(ctx, connection!.projectRef, connection!.remoteCwd + "/", connection);
					else {
						mode = command === "ssh:include-local" ? "ssh-local" : "ssh";
						project = { ...connection!.projectRef, project: { ...connection!.projectRef.project, path: connection!.remoteCwd } };
					}
					startupWarning = null;
					await activate(ctx, project);
					if (command === "ssh:include-local" || command === "ssh:exclude-local") {
						ctx.ui.notify(command === "ssh:include-local" ? `Local tools ending in -local enabled in ${localCwd}.` : "Local tools disabled.", "info");
					}
				} catch (error) {
					mode = oldMode;
					startupWarning = oldWarning;
					updateSshWidget(ctx, connection);
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			},
		});
	}

	pi.registerCommand("ssh:import-putty", {
		description: "Import selected or all PuTTY connections, optionally from a .reg file or sessions directory",
		handler: async (args, ctx) => {
			await ctx.waitForIdle();
			try {
				if (!ctx.hasUI) throw new Error("PuTTY import requires an interactive session.");
				const source = args.trim().replace(/^([\"'])(.*)\1$/, "$2");
				const result = await discoverPuttySessions(source || undefined);
				for (const warning of result.warnings) ctx.ui.notify(warning, "warning");
				if (!Object.keys(result.connections).length) {
					ctx.ui.notify("No saved PuTTY SSH connections found. You can specify a .reg export or PuTTY sessions directory: /ssh:import-putty <path>", "info");
					return;
				}
				const selected = await choosePuttyConnections(ctx, result.connections);
				if (!selected) return;
				const summary = await mergeImportedConnections(selected);
				ctx.ui.notify(`PuTTY import: ${summary.added} added, ${summary.updated} updated, ${summary.unchanged} unchanged. Saved remote paths are preserved. Use /ssh to connect.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	for (const local of [false, true]) {
		pi.registerCommand(local ? "ssh:bash-local" : "ssh:bash", {
			description: `Run a ${local ? "local" : "remote"} bash command and include its output in model context`,
			handler: async (args, ctx) => {
				await ctx.waitForIdle();
				if (!args.trim()) { ctx.ui.notify("Provide a bash command.", "warning"); return; }
				try {
					if (!local && !connection) throw new Error("Connect using /ssh first.");
					const tool = local ? createBashTool(localCwd) : createBashTool(connection!.remoteCwd, { operations: createRemoteBashOps(connection!, localCwd) });
					const result = await tool.execute("ssh-command", { command: args, timeout: 60 }, undefined);
					inform(`${local ? `LOCAL ${localCwd}` : `SSH ${connection!.projectRef.serverName}:${connection!.remoteCwd}`}\n$ ${args}\n${result.content.map((part) => part.type === "text" ? part.text : "").join("\n")}`);
				} catch (error) {
					inform(`${local ? "Local" : "SSH"} bash command failed\n$ ${args}\n${String(error)}`);
				}
			},
		});
	}

	pi.on("session_shutdown", (_event, ctx) => {
		connection?.dispose();
		updateSshWidget(ctx, null);
		connection = null;
	});

	pi.on("user_bash", () => {
		if (mode === "ssh-local-first") return;
		if (!connection) {
			if (!fatalStartupError) return;
			return { operations: failClosedBashOps(fatalStartupError) };
		}
		return { operations: createRemoteBashOps(connection, localCwd) };
	});

	pi.on("before_agent_start", (event) => {
		skillPaths = event.systemPromptOptions?.skills?.map((skill) => skill.filePath) ?? [];
		if (!connection) {
			if (!fatalStartupError) return;
			return {
				systemPrompt:
					`${event.systemPrompt}\n\nSSH remote mode was requested, but setup failed before remote tools could be registered. ` +
					(mode === "ssh-local-first"
						? `Unsuffixed tools and user ! commands still run locally in ${localCwd}; tools ending in -ssh refuse operations. `
						: `Do not inspect or modify the local fallback directory as if it were the remote project. ` +
							(mode === "ssh-local" ? `Explicit -local tools remain available in ${localCwd}. ` : "")) +
					`Explain this SSH setup error to the user and ask them to fix it: ${fatalStartupError}`,
			};
		}
		const remote = connection;
		if (mode === "ssh-local-first") {
			return {
				systemPrompt: `${event.systemPrompt}\n\nLocal-first SSH mode is active. ` +
					`Unsuffixed read, write, edit, bash, grep, find, and ls tools and user ! commands run LOCALLY in ${localCwd}. ` +
					`Use read-ssh, write-ssh, edit-ssh, bash-ssh, grep-ssh, find-ssh, and ls-ssh only for the SSH project ` +
					`${remote.remoteCwd} on '${remote.projectRef.serverName}' (${remote.target}). ` +
					`Paths for -ssh tools are remote POSIX paths. read-ssh still checks advertised skill paths locally first. ` +
					`Never confuse local files with remote files. ` +
					(startupWarning ? `SSH startup warning: ${startupWarning}. SSH tools reconnect automatically. ` : ""),
			};
		}
		// Keep Pi's persisted prompt sections in sync with the forced text prompt.
		// Otherwise the session still advertises the local launch directory.
		event.systemPromptOptions.cwd = remote.remoteCwd;
		// Preserve advertised local skill paths, including project/package skills.
		const replaced = event.systemPrompt.replace(`<cwd>\n${localCwd.replace(/\\/g, "/")}\n</cwd>`, `<cwd>\n${remote.remoteCwd}\n</cwd>`);
		const warning = startupWarning
			? ` The startup connection attempt failed (${startupWarning}), but the connection re-establishes automatically, so tool calls should be retried.`
			: "";
		return {
			systemPrompt:
				`${replaced}\n\n` +
				(mode === "ssh-local"
					? `SSH with local access is active. Unsuffixed grep, find, and ls also run remotely. ` +
						`Use read-local, write-local, edit-local, bash-local, grep-local, find-local, and ls-local for LOCAL files in ${localCwd}. ` +
						`User ! commands run remotely. Never confuse local files with remote files. `
					: "") +
				`SSH remote mode is active. The current project root is ${remote.remoteCwd} on the remote server ` +
				`'${remote.projectRef.serverName}' (${remote.target}); the read, write, edit, and bash tools operate there transparently ` +
				`over a persistent SSH connection. Use POSIX paths under ${remote.remoteCwd} for project files.${warning} ` +
				`For available skills and their supporting files, use read with their advertised paths unchanged: ` +
				`read checks locally first and uses the remote path only when the local skill file is absent. ` +
				`If an SSH operation reports an authentication, host-key, network, timeout, or missing-path error, explain it clearly ` +
				`to the user instead of repeatedly retrying the same action.`,
		};
	});
}
