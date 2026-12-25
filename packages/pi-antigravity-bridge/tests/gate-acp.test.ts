// Delivery of the approval gate into staged ACP homes (issue #18). The ACP
// server honors PreToolUse hooks from <stagedHome>/config/hooks.json (probed
// live on agy 1.5.12 with a workspace positive control; see
// scripts/probe-acp-hooks.mjs), so the gate rides the same private-per-pid
// staging the stream-json engine uses: the connection merges the session's
// gate group into the staged home at spawn. Tests cover the merge semantics
// and the wiring; the hook FIRING inside a real agy turn is probe evidence,
// not a unit test. All staging happens under tmp roots, never the real home.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";
import { AcpConnection } from "../src/acp/connection.js";
import { buildGateGroup, gateGroupKey, mergeGateGroupIntoAcpHome, stageGateHooks } from "../src/approval-hook.js";
import { READ_ONLY_ANNOTATIONS, bridgeCatalogSplit, type McpToolDef } from "../src/bridge-catalog.js";
import { startMcpServer, TOKEN_HEADER } from "../src/mcp-server.js";
import { POLL_TOOL_NAME, ToolRoundTrips, answerPoll, formatEscalatedAck } from "../src/provider.js";
import type { TurnDriver } from "../src/driver-types.js";

const tempDirs: string[] = [];
afterAll(() => {
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpRoot(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-acp-delivery-"));
	tempDirs.push(dir);
	return dir;
}

const stageOpts = { port: 1, token: "t", scriptPath: "/tmp/approval-hook-1.js", parkBudgetMs: 60_000 };

test("merge delivers the session's gate group into the staged home's config/hooks.json", () => {
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	stageGateHooks(bridgeDir, stageOpts);
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });

	const result = mergeGateGroupIntoAcpHome(stagedHome, bridgeDir);
	assert.equal(result.wrote, true);
	const written = JSON.parse(fs.readFileSync(path.join(stagedHome, "config", "hooks.json"), "utf8")) as Record<
		string,
		unknown
	>;
	assert.deepEqual(written[gateGroupKey()], buildGateGroup(stageOpts));
});

test("merge preserves foreign groups (the user's global hooks copied in by stageAgyHome)", () => {
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	stageGateHooks(bridgeDir, stageOpts);
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });
	fs.writeFileSync(
		path.join(stagedHome, "config", "hooks.json"),
		JSON.stringify({ herdr: { PreInvocation: [{ command: "bash x.sh", timeout: 10, type: "command" }] } }),
	);

	mergeGateGroupIntoAcpHome(stagedHome, bridgeDir);
	const written = JSON.parse(fs.readFileSync(path.join(stagedHome, "config", "hooks.json"), "utf8")) as Record<
		string,
		Record<string, unknown>
	>;
	assert.ok(written.herdr, "foreign group must survive");
	assert.ok(written[gateGroupKey()], "gate group must land");
});

test("merge overwrites an unparsable existing file gate-only", () => {
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	stageGateHooks(bridgeDir, stageOpts);
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });
	fs.writeFileSync(path.join(stagedHome, "config", "hooks.json"), "{ not json");

	const result = mergeGateGroupIntoAcpHome(stagedHome, bridgeDir);
	assert.equal(result.wrote, true);
	const written = JSON.parse(fs.readFileSync(path.join(stagedHome, "config", "hooks.json"), "utf8")) as Record<
		string,
		unknown
	>;
	assert.deepEqual(Object.keys(written), [gateGroupKey()]);
});

test("merge throws on a corrupt staged gate file instead of failing open", () => {
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(path.join(bridgeDir, ".agents"), { recursive: true });
	fs.writeFileSync(path.join(bridgeDir, ".agents", "hooks.json"), "{ corrupt");
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });

	// Gate on + undeliverable must fail closed (the connection start throws),
	// never silently run ACP ungated.
	assert.throws(() => mergeGateGroupIntoAcpHome(stagedHome, bridgeDir));
	assert.equal(fs.existsSync(path.join(stagedHome, "config", "hooks.json")), false);
});

test("merge throws when the staged gate file lacks this session's group", () => {
	// Session-private file, so a parsable file without our key means something
	// rewrote it between staging and merge - spawning ungated would fail open.
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(path.join(bridgeDir, ".agents"), { recursive: true });
	fs.writeFileSync(path.join(bridgeDir, ".agents", "hooks.json"), JSON.stringify({ "some-other-tool": { matcher: "*", hooks: [] } }));
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });

	assert.throws(() => mergeGateGroupIntoAcpHome(stagedHome, bridgeDir));
	assert.equal(fs.existsSync(path.join(stagedHome, "config", "hooks.json")), false);
});

test("merge is a no-op when this session never staged a gate", () => {
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });

	const result = mergeGateGroupIntoAcpHome(stagedHome, bridgeDir);
	assert.equal(result.wrote, false);
	assert.match(result.reason ?? "", /no staged gate/);
	assert.equal(fs.existsSync(path.join(stagedHome, "config", "hooks.json")), false, "no file created for an unused gate");
});

test("merge is idempotent: re-merging keeps one gate group", () => {
	const root = tmpRoot();
	const bridgeDir = path.join(root, "bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	stageGateHooks(bridgeDir, stageOpts);
	const stagedHome = path.join(root, "home");
	fs.mkdirSync(path.join(stagedHome, "config"), { recursive: true });

	mergeGateGroupIntoAcpHome(stagedHome, bridgeDir);
	mergeGateGroupIntoAcpHome(stagedHome, bridgeDir);
	const written = JSON.parse(fs.readFileSync(path.join(stagedHome, "config", "hooks.json"), "utf8")) as Record<
		string,
		unknown
	>;
	assert.deepEqual(Object.keys(written), [gateGroupKey()]);
});

async function mcpRpc(port: number, token: string, method: string, params: Record<string, unknown>, id: number) {
	const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			[TOKEN_HEADER]: token,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	assert.equal(res.status, 200);
	const text = await res.text();
	const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
	assert.ok(dataLine, "expected SSE data line from MCP server");
	return JSON.parse(dataLine.slice(5).trim()) as { result?: Record<string, unknown> };
}

test("ACP MCP round-trip: fabric_exec exclusive catalog, sync call, and escalation poll", async () => {
	const root = tmpRoot();
	const logFile = path.join(root, "acp-wire.jsonl");
	const fakeServer = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
	const activeTurnHandle = {
		id: "acp-turn-1",
		outcome: Promise.resolve({ status: "OK" as const, response: "ok", finished: true, aborted: false }),
		next: async () => null,
		pushExternal: () => {},
	};
	const fakeDriver = { activeHandle: activeTurnHandle, kickIdle: () => {} } as unknown as TurnDriver;
	const roundTrips = new ToolRoundTrips(fakeDriver, undefined, { escalateAfterMs: 40 });

	const allTools = [
		{
			name: "fabric_exec",
			description: "Execute TypeScript via Pi Fabric.",
			parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
			sourceInfo: { source: "pi-fabric" },
		},
		{ name: "read", description: "Read file", sourceInfo: { source: "builtin", path: "builtin:read" } },
		{ name: "bash", description: "Run shell", sourceInfo: { source: "builtin", path: "builtin:bash" } },
		{ name: "web_search", description: "Search web", sourceInfo: { source: "pi-web-search" } },
	];
	const fabricPlacement = {
		version: 1 as const,
		mode: "full-code" as const,
		tools: {
			fabric_exec: "model" as const,
			read: "program" as const,
			bash: "program" as const,
			web_search: "program" as const,
		},
	};

	const started = await startMcpServer({
		listTools: () => {
			const { directDefs } = bridgeCatalogSplit(allTools, { mode: "all", lean: false, fabricPlacement });
			const defs: McpToolDef[] = [
				...directDefs,
				{
					name: POLL_TOOL_NAME,
					description: "Poll escalated bridge tool result.",
					inputSchema: { type: "object", properties: { callId: { type: "string" } }, required: ["callId"] },
					annotations: READ_ONLY_ANNOTATIONS,
				},
			];
			return defs;
		},
		onToolCall: (callId, name, args, signal) => {
			if (name === POLL_TOOL_NAME) {
				return answerPoll(roundTrips, typeof args.callId === "string" ? args.callId : "", signal, () => {});
			}
			return roundTrips.onToolCall(callId, name, args, signal).then((r) =>
				"escalated" in r ? formatEscalatedAck(r) : r,
			);
		},
	});
	assert.equal(started.ok, true);
	const handle = started.handle!;

	const conn = new AcpConnection({
		cwd: root,
		bin: process.execPath,
		binArgs: [fakeServer],
		extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: logFile },
		mcpServers: () => [
			{
				name: "pi-bridge",
				type: "http",
				url: `http://127.0.0.1:${handle.port}/mcp`,
				headers: [{ name: TOKEN_HEADER, value: handle.token }],
			},
		],
		log: () => {},
		onUpdate: () => {},
		onExit: () => {},
	});

	try {
		await conn.start();
		await conn.newSession(root);
		const wire = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
		const newReq = wire.find((e) => e.method === "session/new") as { params?: { mcpServers?: Array<{ name: string }> } } | undefined;
		assert.equal(newReq?.params?.mcpServers?.[0]?.name, "pi-bridge");

		// 1. tools/list advertises only fabric_exec (with alwaysLoad) + bridge_poll_result
		const listed = await mcpRpc(handle.port, handle.token, "tools/list", {}, 1);
		const tools = (listed.result?.tools ?? []) as Array<{ name: string; _meta?: Record<string, unknown> }>;
		assert.deepEqual(tools.map((t) => t.name), ["fabric_exec", POLL_TOOL_NAME]);
		assert.equal(tools[0]?._meta?.["antigravity/alwaysLoad"], true);

		// 2. Synchronous fabric_exec round-trip
		const syncCall = mcpRpc(handle.port, handle.token, "tools/call", {
			name: "fabric_exec",
			arguments: { code: "return 42;" },
		}, 2);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(roundTrips.pendingIds.length, 1);
		roundTrips.resolve(roundTrips.pendingIds[0]!, "42", false);
		const syncRes = await syncCall;
		const syncContent = (syncRes.result?.content ?? []) as Array<{ text?: string }>;
		assert.equal(syncContent[0]?.text, "42");

		// 3. Escalation + bridge_poll_result round-trip
		const slowRes = await mcpRpc(handle.port, handle.token, "tools/call", {
			name: "fabric_exec",
			arguments: { code: "await pi.bash({ cmd: 'sleep 1' }); return 'done';" },
		}, 3);
		const slowText = ((slowRes.result?.content ?? []) as Array<{ text?: string }>)[0]?.text ?? "";
		assert.match(slowText, /STILL RUNNING/);
		const idMatch = /callId "([^"]+)"/.exec(slowText);
		assert.ok(idMatch?.[1], `expected callId in escalated ack: ${slowText}`);
		const escalatedId = idMatch[1];
		roundTrips.resolve(escalatedId, "done", false);
		const polled = await mcpRpc(handle.port, handle.token, "tools/call", {
			name: POLL_TOOL_NAME,
			arguments: { callId: escalatedId },
		}, 4);
		const polledText = ((polled.result?.content ?? []) as Array<{ text?: string }>)[0]?.text ?? "";
		assert.equal(polledText, "done");
	} finally {
		conn.kill();
		await handle.close();
	}
});
