// ACP connection stderr redaction: a secret the server prints to stderr must
// never leave the connection unredacted, on any surface (public getter, exit
// info, pending-request rejection reason).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, describe } from "vitest";
import { fileURLToPath } from "node:url";
import { AcpConnection, isBridgeOwnPermissionRequest, translateError } from "../src/acp/connection.js";
import { JsonRpcResponseError, JsonRpcTimeoutError } from "../src/acp/jsonrpc.js";
import { gateGroupKey, removeGateHooks, stageGateHooks } from "../src/approval-hook.js";
import { bridgeMcpConfigDir } from "../src/mcp-server.js";

test("acp connection: stderr tail and exit info are redacted", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-conn-"));
	const exits: Array<{ stderrTail: string }> = [];
	const conn = new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		// Prints a secret-shaped token to stderr, lingers past the write so the
		// data event lands, then exits before initialize resolves.
		binArgs: [
			"-e",
			`console.error("boom key AIzaSyA-1234567890abcdefghijklmnopqrstu"); setTimeout(() => process.exit(1), 100);`,
		],
		log: () => {},
		onUpdate: () => {},
		onExit: (info) => exits.push(info),
	});
	await assert.rejects(conn.start());
	assert.ok(exits.length > 0, "exit fired");
	for (const tail of [conn.stderrTail, exits[0]!.stderrTail]) {
		assert.ok(tail.includes("<redacted>"), "tail is redacted");
		assert.equal(tail.includes("AIzaSyA"), false, "raw secret absent");
	}
	fs.rmSync(dir, { recursive: true, force: true });
});

test("acp connection: a token split across stderr chunks is still redacted", async () => {
	// Pins the boundary design: chunks accumulate raw, redaction runs on the
	// reassembled tail, so neither half alone matches a secret pattern.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-conn-"));
	const exits: Array<{ stderrTail: string }> = [];
	const conn = new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		binArgs: [
			"-e",
			[
				`process.stderr.write("split key AIzaSy");`,
				`setTimeout(() => {`,
				`  process.stderr.write("A-1234567890abcdefghijklmnopqrstu\\n");`,
				`  setTimeout(() => process.exit(1), 100);`,
				`}, 50);`,
			].join(""),
		],
		log: () => {},
		onUpdate: () => {},
		onExit: (info) => exits.push(info),
	});
	await assert.rejects(conn.start());
	assert.ok(exits.length > 0, "exit fired");
	for (const tail of [conn.stderrTail, exits[0]!.stderrTail]) {
		assert.ok(tail.includes("<redacted>"), "reassembled token redacted");
		assert.equal(tail.includes("1234567890abcdefghijklmn"), false, "token body absent");
	}
	fs.rmSync(dir, { recursive: true, force: true });
});

test("acp connection: a stdout frame flood kills the connection instead of growing memory", async () => {
	// 34MB with no newline breaches the 32MB frame cap: start() must reject
	// with a typed reason and the exit path must fire, not buffer forever.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-conn-"));
	const exits: Array<{ stderrTail: string }> = [];
	const conn = new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		binArgs: [
			"-e",
			// Flood stdout, and exit only when the write has fully drained: a
			// timer here would race the parent's drain speed (slow CI workers
			// read slower than the 34MB flows) and kill the flood mid-write.
			`process.stdout.write("x".repeat(34*1024*1024), () => process.exit(0));`,
		],
		log: () => {},
		onUpdate: () => {},
		onExit: (info) => exits.push(info),
	});
	let rejection: unknown;
	try {
		await conn.start();
	} catch (err) {
		rejection = err;
	}
	assert.match((rejection as Error)?.message ?? "", /frame overflow/i);
	assert.ok(exits.length > 0, "exit fired");
	fs.rmSync(dir, { recursive: true, force: true });
}, 30_000);

test("connection start merges the session's gate group into the staged home (issue #18 delivery)", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-gate-merge-"));
	const processDir = path.join(dir, "staging");
	let notifyExit!: () => void;
	const exited = new Promise<void>((resolve) => { notifyExit = resolve; });
	// Stage into the REAL per-pid dir (under the suite-pinned agent dir): the
	// connection reads that default source, so this exercises the production
	// path. Cleaned up so later suites never see a staged gate.
	stageGateHooks(bridgeMcpConfigDir(), { port: 1, token: "t", scriptPath: "/tmp/approval-hook-1.js", parkBudgetMs: 60_000 });
	const conn = new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		binArgs: [fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url))],
		isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: processDir },
		log: () => {},
		onUpdate: () => {},
		onExit: notifyExit,
	});
	try {
		await conn.start();
		const homeName = fs.readdirSync(processDir).find((name) => name.startsWith("acp-home-"));
		assert.ok(homeName, "staged home must exist after start");
		const hooks = JSON.parse(
			fs.readFileSync(path.join(processDir, homeName, "config", "hooks.json"), "utf8"),
		) as Record<string, unknown>;
		assert.ok(hooks[gateGroupKey()], "the gate group must ride the staged home at spawn");
	} finally {
		removeGateHooks();
		conn.kill();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("native ACP home survives until the agy process exits", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-home-kill-"));
	const processDir = path.join(dir, "staging");
	let notifyExit!: () => void;
	const exited = new Promise<void>((resolve) => { notifyExit = resolve; });
	const conn = new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		binArgs: [fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url))],
		isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: processDir },
		log: () => {},
		onUpdate: () => {},
		onExit: notifyExit,
	});
	try {
		fs.mkdirSync(path.join(dir, ".gemini", "config"), { recursive: true });
		await conn.start();
		assert.equal(fs.readdirSync(processDir).filter((name) => name.startsWith("acp-home-")).length, 1);
		conn.kill();
		assert.equal(fs.readdirSync(processDir).filter((name) => name.startsWith("acp-home-")).length, 1);
		await exited;
		assert.equal(fs.readdirSync(processDir).filter((name) => name.startsWith("acp-home-")).length, 0);
	} finally {
		conn.kill();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("acp connection: keepOnExit prevents old child exit from deleting respawned stable home", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-recycle-home-"));
	const processDir = path.join(dir, "staging");
	fs.mkdirSync(path.join(dir, ".gemini", "config"), { recursive: true });
	let notifyExit1!: () => void;
	let notifyExit2!: () => void;
	const exited1 = new Promise<void>((r) => { notifyExit1 = r; });
	const exited2 = new Promise<void>((r) => { notifyExit2 = r; });
	const makeConn = (onExit: () => void) => new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		binArgs: [fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url))],
		isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: processDir, stableTag: "recycle1", keepOnExit: true },
		log: () => {},
		onUpdate: () => {},
		onExit,
	});
	const conn1 = makeConn(notifyExit1);
	const conn2 = makeConn(notifyExit2);
	try {
		await conn1.start();
		const home1 = conn1.stagedHome;
		assert.equal(home1, path.join(processDir, `acp-home-${process.pid}-recycle1`));
		conn1.kill();
		await conn2.start();
		assert.equal(conn2.stagedHome, home1);
		await exited1;
		assert.equal(fs.existsSync(home1!), true);
		conn2.releaseHomeOnExit();
		conn2.kill();
		await exited2;
		assert.equal(fs.existsSync(home1!), false);
	} finally {
		conn1.kill();
		conn2.kill();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("acp connection: pre-spawn start failure discards staged home even with keepOnExit", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-start-fail-"));
	const processDir = path.join(dir, "staging");
	fs.mkdirSync(path.join(dir, ".gemini", "config"), { recursive: true });
	const conn = new AcpConnection({
		cwd: dir,
		bin: path.join(dir, "missing-agy"),
		isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: processDir, stableTag: "spawnfail", keepOnExit: true },
		leanAgent: { name: "pi-bridge-lean", body: "---\n---\nbody\n" },
		log: () => {},
		onUpdate: () => {},
		onExit: () => {},
	});
	try {
		await assert.rejects(conn.start());
		assert.equal(fs.existsSync(path.join(processDir, `acp-home-${process.pid}-spawnfail`)), false);
	} finally {
		conn.kill();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("acp connection errors", () => {
	test("auth errors point at the shared agy CLI sign-in", () => {
		const translated = translateError("session/prompt", new JsonRpcResponseError({ code: -32000, message: "Authentication required" }));
		assert.equal(translated.name, "AcpAuthError");
		assert.match(translated.message, /Run agy in your terminal/);
	});

	test("session/new timeout carries actionable network/proxy/sign-in hint", () => {
		const translated = translateError("session/new", new JsonRpcTimeoutError("session/new", 20_000));
		assert.ok(translated instanceof JsonRpcTimeoutError);
		assert.match(translated.message, /ACP request timed out after 20000ms: session\/new/);
		assert.match(translated.message, /initialize succeeded/);
		assert.match(translated.message, /network\/proxy/i);
	});
});

describe("isBridgeOwnPermissionRequest", () => {
	test("matches pi-bridge via tracked server, _meta.mcp.server, mcp_pi-bridge name, or call_mcp_tool ServerName", () => {
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { title: "Call tool" } }, "pi-bridge"), true);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { title: "Call tool" } }, "pi-bridge-42"), true);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { _meta: { mcp: { server: "pi-bridge" } } } }), true);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { name: "mcp_pi-bridge_fabric_exec" } }), true);
		assert.equal(
			isBridgeOwnPermissionRequest({
				options: [],
				toolCall: { name: "call_mcp_tool", rawInput: { ServerName: "pi-bridge-7", ToolName: "fabric_exec" } },
			}),
			true,
		);
	});

	test("rejects native tools (even with spoofed title), foreign MCP servers, and undefined params", () => {
		assert.equal(isBridgeOwnPermissionRequest(undefined), false);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { name: "create_file", title: "pi-bridge_fabric_exec" } }), false);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { name: "run_command", title: "pi-bridge: fabric_exec" } }), false);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { _meta: { mcp: { server: "paper" } } } }), false);
		assert.equal(isBridgeOwnPermissionRequest({ options: [], toolCall: { name: "mcp_paper_delete_nodes" } }), false);
		assert.equal(
			isBridgeOwnPermissionRequest({
				options: [],
				toolCall: { name: "call_mcp_tool", rawInput: { ServerName: "paper", ToolName: "delete_nodes" } },
			}),
			false,
		);
	});
});

test("acp connection: pi-bridge permission request auto-allows under deny policy while native requests stay gated", async () => {
	const fakeServer = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
	const runScenario = async (scenario: string, withHandler: boolean) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-perm-"));
		const logFile = path.join(dir, "wire.jsonl");
		let handlerCalls = 0;
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const conn = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [fakeServer],
			extraEnv: { ACP_FAKE_SCENARIO: scenario, ACP_FAKE_LOG: logFile },
			permissions: () => "deny",
			onPermissionRequest: withHandler
				? async () => {
					handlerCalls += 1;
					return "deny";
				}
				: undefined,
			log: (msg, data) => logs.push({ msg, data }),
			onUpdate: () => {},
			onExit: () => {},
		});
		try {
			await conn.start();
			const { sessionId } = await conn.newSession(dir);
			await conn.prompt(sessionId, "go");
			const wire = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
			const permAnswer = wire.find((e) => "_permissionAnswer" in e);
			return { permAnswer, handlerCalls, logs };
		} finally {
			conn.kill();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};

	const bridgeWithHandler = await runScenario("permission-pi-bridge", true);
	assert.equal(bridgeWithHandler.permAnswer?._permissionAnswer, "allow");
	assert.equal(bridgeWithHandler.handlerCalls, 0);
	assert.ok(bridgeWithHandler.logs.some((e) => e.msg === "permission" && (e.data as { policy?: string })?.policy === "pi-bridge-auto"));

	const bridgeHeadless = await runScenario("permission-pi-bridge", false);
	assert.equal(bridgeHeadless.permAnswer?._permissionAnswer, "allow");

	const nativeWithHandler = await runScenario("permission", true);
	assert.equal(nativeWithHandler.permAnswer?._permissionAnswer, "deny");
	assert.equal(nativeWithHandler.handlerCalls, 1);

	const nativeHeadless = await runScenario("permission", false);
	assert.equal(nativeHeadless.permAnswer?._permissionAnswer, "deny");
});

test("acp connection: passes --add-dir bridgeMcpConfigDir() and PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE=1 only when gate hooks are staged", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-gate-env-"));
	const probeOut = path.join(dir, "probe.json");
	const probeScript = path.join(dir, "probe.mjs");
	fs.writeFileSync(
		probeScript,
		[
			'import fs from "node:fs";',
			'fs.writeFileSync(process.env.PROBE_OUT, JSON.stringify({ argv: process.argv.slice(2), gateActive: process.env.PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE ?? null }));',
			'process.exit(1);',
		].join("\n"),
	);
	const gateDir = bridgeMcpConfigDir();
	const prevGateEnv = process.env.PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE;
	try {
		// Case 1: gate hooks staged -> --add-dir <gateDir> + PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE=1
		stageGateHooks(gateDir, { port: 1, token: "t", scriptPath: "/tmp/hook.js", parkBudgetMs: 60_000 });
		const connOn = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [probeScript],
			extraEnv: { PROBE_OUT: probeOut },
			log: () => {},
			onUpdate: () => {},
			onExit: () => {},
		});
		await assert.rejects(connOn.start());
		const onData = JSON.parse(fs.readFileSync(probeOut, "utf8")) as { argv: string[]; gateActive: string | null };
		const addIdx = onData.argv.indexOf("--add-dir");
		assert.ok(addIdx >= 0 && onData.argv[addIdx + 1] === gateDir, "staged gate must add --add-dir bridgeMcpConfigDir()");
		assert.equal(onData.gateActive, "1");

		// Case 1b: deduplicated when --add-dir <gateDir> is already present
		const connDedup = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [probeScript, "--add-dir", gateDir],
			extraEnv: { PROBE_OUT: probeOut },
			log: () => {},
			onUpdate: () => {},
			onExit: () => {},
		});
		await assert.rejects(connDedup.start());
		const dedupData = JSON.parse(fs.readFileSync(probeOut, "utf8")) as { argv: string[]; gateActive: string | null };
		assert.equal(dedupData.argv.filter((a) => a === "--add-dir").length, 1, "must not duplicate --add-dir");

		// Case 2: gate hooks unstaged -> no --add-dir and PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE omitted (even if parent set it)
		removeGateHooks(gateDir);
		process.env.PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE = "1";
		const connOff = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [probeScript],
			extraEnv: { PROBE_OUT: probeOut },
			log: () => {},
			onUpdate: () => {},
			onExit: () => {},
		});
		await assert.rejects(connOff.start());
		const offData = JSON.parse(fs.readFileSync(probeOut, "utf8")) as { argv: string[]; gateActive: string | null };
		assert.equal(offData.argv.includes("--add-dir"), false, "unstaged gate must not add --add-dir");
		assert.equal(offData.gateActive, null, "must not leak PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE from parent");
	} finally {
		removeGateHooks(gateDir);
		if (prevGateEnv === undefined) delete process.env.PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE;
		else process.env.PI_ANTIGRAVITY_BRIDGE_GATE_ACTIVE = prevGateEnv;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
