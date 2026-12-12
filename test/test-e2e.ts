import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startServer } from "./test-server.ts";

const piBin = process.env.EVERGREEN_PI_BIN || "pi";
const model = process.env.EVERGREEN_E2E_MODEL;
const extension = path.resolve("src/index.ts");

function runPi(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(piBin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
		child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
		child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
		child.on("error", reject);
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0 || !stdout.includes('"type":"agent_start"')) reject(new Error(`Pi exited ${code}\n${stderr}\n${stdout}`));
			else resolve(stdout);
		});
	});
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

// Real CLI + real model + real SSH, with no user config or project resources loaded.
test("installed Pi works on the remote project, not its local launch directory", { timeout: 400_000 }, async (t) => {
	assert.ok(model, "Set EVERGREEN_E2E_MODEL to an authenticated provider/model (optional :thinking)");
	const root = await mkdtemp(path.join(tmpdir(), "ssh-evergreen-e2e-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".pi", "agent");
	const local = path.join(root, "local");
	const remote = path.join(root, "remote");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(local), mkdir(remote)]);
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
	// Copy only provider credentials/catalog; never discover the user's extensions/settings.
	for (const file of ["auth.json", "models.json", "models-store.json"]) {
		await copyFile(path.join(originalAgentDir, file), path.join(agentDir, file)).catch((error: unknown) => {
			if (!record(error) || error.code !== "ENOENT") throw error;
		});
	}
	const key = path.join(root, "hostkey");
	execFileSync("ssh-keygen", ["-t", "ed25519", "-f", key, "-N", "", "-q"], { stdio: "ignore" });
	const server = await startServer({ port: 0, hostKeyPath: key, sandbox: remote });
	try {
		await writeFile(path.join(agentDir, "ssh-remote-config.json"), JSON.stringify({ evergreen: {
			host: "127.0.0.1", port: server.port, user: "test", password: "testpass",
			projects: [{ title: "Evergreen", path: remote }],
		} }));
		for (const mode of ["ssh", "ssh-local-first"]) {
			const nonce = randomUUID();
			await writeFile(path.join(remote, "source.txt"), `${nonce} ALPHA\n`);
			await writeFile(path.join(local, "source.txt"), "LOCAL_DECOY ALPHA\n");
			const suffix = mode === "ssh" ? "" : "-ssh";
			const remoteMarker = `remote-${nonce}`;
			await writeFile(path.join(remote, remoteMarker), "");
			await writeFile(path.join(local, "local-only-marker"), "");
			const probe = mode === "ssh"
				? `return [await api("ls"), await tools.Ls({})];`
				: `return [await api("ls-ssh", "ls"), await tools.LS_SSH({}), await tools.Ls({})];`;
			const sessionDir = path.join(root, "sessions", mode);
			const output = await runPi([
				"--extension", extension, "--no-mcp", "--no-skills", // Keep built-in codemode enabled.
				"--no-prompt-templates", "--no-themes", "--no-context-files", "--offline",
				"--session-dir", sessionDir, "--mode", "json", "--print", "--model", model,
				"--tools", "+codemode,+ls", ...(mode === "ssh" ? [] : ["--ssh-local-first"]), "--",
				`On the SSH project, make these four direct tool calls in order, using relative paths:\n` +
				`1. read${suffix} source.txt.\n` +
				`2. write${suffix} result.txt with exactly what read returned.\n` +
				`3. edit${suffix} result.txt to replace ALPHA with BETA.\n` +
				`4. bash${suffix} with the command 'cp result.txt verified.txt'.\n` +
				`Do not use codemode for those four calls. After they finish, run this exact JavaScript in codemode: ${probe}`,
			], local, {
				...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir,
				PI_CODING_AGENT_SSH_REMOTE_PROJECT: `evergreen::${remote}`,
			});
			const sessions = (await readdir(sessionDir, { recursive: true })).filter((file) => file.endsWith(".jsonl"));
			assert.equal(sessions.length, 1);
			const entries: unknown[] = (await readFile(path.join(sessionDir, sessions[0]), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
			const systemSections = entries.filter(record).map((entry) => entry.message).filter(record)
				.filter((message) => message.role === "system").map((message) => message.sections).filter(record);
			const cwdSections = systemSections.map((sections) => sections.cwd).filter((cwd) => typeof cwd === "string");
			assert.ok(cwdSections.length > 0, "session must persist the structured prompt cwd");
			for (const cwd of cwdSections) assert.equal(cwd, `<cwd>\n${mode === "ssh" ? remote : local}\n</cwd>`);
			assert.ok(systemSections.some(({ model }) => typeof model === "string" && model.startsWith("<model>\n")));
			assert.ok(systemSections.some(({ ssh_remote }) => typeof ssh_remote === "string" && ssh_remote.includes(`SSH project: ${remote}`)));
			const events: unknown[] = output.trim().split("\n").map((line) => JSON.parse(line));
			const starts = events.filter(record).filter((event) => event.type === "tool_execution_start");
			for (const name of ["read", "write", "edit", "bash"]) {
				assert.ok(starts.some((event) => event.toolName === name + suffix && !event.parentToolCallId),
					`${mode}: missing direct ${name}${suffix}\n${output}`);
			}
			const ends = events.filter(record).filter((event) => event.type === "tool_execution_end");
			assert.ok(!ends.some((event) => event.isError), output);
			const probeResult = JSON.stringify(ends.find((event) => event.toolName === "codemode")?.result ?? null);
			assert.ok(probeResult.includes("SSH server evergreen."), output);
			assert.ok(probeResult.includes(remoteMarker), output);
			assert.equal(probeResult.includes("local-only-marker"), mode === "ssh-local-first", output);
			assert.equal((await readFile(path.join(remote, "result.txt"), "utf8")).trimEnd(), `${nonce} BETA`);
			assert.equal(await readFile(path.join(remote, "verified.txt"), "utf8"), await readFile(path.join(remote, "result.txt"), "utf8"));
			assert.equal(await readFile(path.join(local, "source.txt"), "utf8"), "LOCAL_DECOY ALPHA\n");
			for (const file of ["result.txt", "verified.txt"]) {
				await assert.rejects(readFile(path.join(local, file)), { code: "ENOENT" });
				await rm(path.join(remote, file));
			}
		}
	} finally {
		server.dropConnections();
		server.close();
	}
});
