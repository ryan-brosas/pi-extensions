// Pins for permission-extension detection + gate-mode resolution
// (docs/TODO.md 2.8, task: config plumbing + detection).
//
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
	detectPermissionGateExtensions,
	resolveGateMode,
} from "../src/approval-detect.js";
import { loadConfig, saveConfig } from "../src/config.js";

function tmpHome() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "agy-detect-"));
}

test("detects a known permission package from pi settings (npm: specifier)", () => {
	const home = tmpHome();
	const settings = path.join(home, ".pi", "agent", "settings.json");
	fs.mkdirSync(path.dirname(settings), { recursive: true });
	fs.writeFileSync(
		settings,
		JSON.stringify({ packages: ["npm:@gotgenes/pi-permission-system@31.1.2", "npm:@some/other@1.0.0"] }),
	);
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir: path.join(home, ".pi", "agent"), settingsFiles: [settings] });
	assert.equal(hits.length, 1);
	assert.equal(hits[0].name, "@gotgenes/pi-permission-system");
	assert.match(hits[0].evidence, /^settings:/);
	fs.rmSync(home, { recursive: true, force: true });
});

test("detects a known permission package from object-form packages entries in pi settings", () => {
	const home = tmpHome();
	const settings = path.join(home, ".pi", "agent", "settings.json");
	fs.mkdirSync(path.dirname(settings), { recursive: true });
	fs.writeFileSync(
		settings,
		JSON.stringify({
			packages: [
				null,
				{ source: 123 },
				{ source: "npm:@some/other@1.0.0", extensions: ["index.ts"] },
				{ source: "npm:@gotgenes/pi-permission-system@31.1.2", extensions: ["extensions/index.ts"] },
			],
		}),
	);
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir: path.join(home, ".pi", "agent"), settingsFiles: [settings] });
	assert.equal(hits.length, 1);
	assert.equal(hits[0].name, "@gotgenes/pi-permission-system");
	assert.match(hits[0].evidence, /^settings:/);
	fs.rmSync(home, { recursive: true, force: true });
});

test("detects via on-disk config markers when settings say nothing", () => {
	const home = tmpHome();
	const agentDir = path.join(home, ".pi", "agent");
	const configDir = path.join(agentDir, "extensions", "pi-permission-system");
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(path.join(configDir, "config.json"), "{}");
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
	assert.deepEqual(
		hits.map((h) => h.name),
		["@gotgenes/pi-permission-system"],
	);
	assert.match(hits[0].evidence, /^config:/);
	fs.rmSync(home, { recursive: true, force: true });
});

test("clean install detects nothing", () => {
	const home = tmpHome();
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir: path.join(home, ".pi", "agent"), settingsFiles: [] });
	assert.deepEqual(hits, []);
	fs.rmSync(home, { recursive: true, force: true });
});

test("corrupt settings files are tolerated", () => {
	const home = tmpHome();
	const settings = path.join(home, ".pi", "agent", "settings.json");
	fs.mkdirSync(path.dirname(settings), { recursive: true });
	fs.writeFileSync(settings, "{not json");
	assert.deepEqual(detectPermissionGateExtensions({ home, cwd: home, agentDir: path.join(home, ".pi", "agent"), settingsFiles: [settings] }), []);
	fs.rmSync(home, { recursive: true, force: true });
});

test("name matching respects package-name boundaries (review finding 4)", () => {
	const home = tmpHome();
	const settings = path.join(home, ".pi", "agent", "settings.json");
	fs.mkdirSync(path.dirname(settings), { recursive: true });
	fs.writeFileSync(
		settings,
		JSON.stringify({
			packages: [
				"npm:my-pi-permission-system-clone@1.0.0", // suffix boundary: NOT a hit
				"npm:unrelated@2.0.0",
				"npm:@xzzpig/pi-permission-system@0.6.0", // version suffix: hit
			],
		}),
	);
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir: path.join(home, ".pi", "agent"), settingsFiles: [settings] });
	assert.deepEqual(
		hits.map((h) => h.name),
		["@xzzpig/pi-permission-system"],
	);
	fs.rmSync(home, { recursive: true, force: true });
});

test("gotgenes global marker follows a relocated agent dir (issue #17)", () => {
	const home = tmpHome();
	const agentDir = path.join(home, ".gentle-shell", "agent");
	const configDir = path.join(agentDir, "extensions", "pi-permission-system");
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(path.join(configDir, "config.json"), "{}");
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
	assert.deepEqual(hits.map((h) => h.name), ["@gotgenes/pi-permission-system"]);
	fs.rmSync(home, { recursive: true, force: true });
});

test("monroewilliams marker reads <agentDir>/pi-permissions.jsonc (not the dead ~/.agent path)", () => {
	const home = tmpHome();
	const agentDir = path.join(home, ".gentle-shell", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "pi-permissions.jsonc"), "{}");
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
	assert.deepEqual(hits.map((h) => h.name), ["@monroewilliams/pi-permission-system"]);
	fs.rmSync(home, { recursive: true, force: true });
});

test("rhedbull marker stays on the literal homedir .pi path the extension hardcodes", () => {
	const home = tmpHome();
	const agentDir = path.join(home, ".gentle-shell", "agent");
	const dir = path.join(home, ".pi", "agent", "extensions");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "permissions.json"), "{}");
	const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
	assert.deepEqual(hits.map((h) => h.name), ["@rhedbull/pi-permissions"]);
	fs.rmSync(home, { recursive: true, force: true });
});

test("project policy marker stays on the literal cwd .pi path both writers hardcode", () => {
	const home = tmpHome();
	const cwd = tmpHome();
	const agentDir = path.join(home, ".gentle-shell", "agent");
	const dir = path.join(cwd, ".pi", "agent");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "pi-permissions.jsonc"), "{}");
	const hits = detectPermissionGateExtensions({ home, cwd, agentDir, settingsFiles: [] });
	assert.deepEqual(hits.map((h) => h.name), ["@gotgenes/pi-permission-system"]);
	assert.match(hits[0].evidence, /pi-permissions\.jsonc$/);
	fs.rmSync(home, { recursive: true, force: true });
	fs.rmSync(cwd, { recursive: true, force: true });
});

test("pi-owned settings candidates resolve against agentDir and CONFIG_DIR_NAME project dir", () => {
	const home = tmpHome();
	const agentDir = path.join(home, ".gentle-shell", "agent");
	const cwd = tmpHome();
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@rhedbull/pi-permissions@1.1.0"] }));
	const hits = detectPermissionGateExtensions({ home, cwd, agentDir, settingsFiles: [] });
	assert.deepEqual(hits.map((h) => h.name), ["@rhedbull/pi-permissions"]);
	fs.rmSync(home, { recursive: true, force: true });
	fs.rmSync(cwd, { recursive: true, force: true });
});

test("detects pi-fabric from settings specs and <agentDir>/fabric.json", () => {
	for (const spec of ["npm:pi-fabric@1.0.0", "npm:@earendil-works/pi-fabric@1.0.0", "/mnt/hdd2/projects/pi-fabric"]) {
		const home = tmpHome();
		const agentDir = path.join(home, ".pi", "agent");
		const settings = path.join(agentDir, "settings.json");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(settings, JSON.stringify({ packages: [spec, "npm:my-pi-fabric-clone@1.0.0"] }));
		const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
		assert.deepEqual(hits.map((h) => h.name), ["pi-fabric"], `spec ${spec} should detect pi-fabric`);
		assert.match(hits[0].evidence, /^settings:/);
		fs.rmSync(home, { recursive: true, force: true });
	}
	// Boundary rejection: prefix/suffix lookalikes do not match.
	{
		const home = tmpHome();
		const agentDir = path.join(home, ".pi", "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-fabric-helper@1.0.0", "npm:my-pi-fabric@1.0.0"] }));
		const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
		assert.deepEqual(hits, []);
		fs.rmSync(home, { recursive: true, force: true });
	}
	// On-disk marker: <agentDir>/fabric.json.
	{
		const home = tmpHome();
		const agentDir = path.join(home, ".pi", "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "fabric.json"), "{}");
		const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
		assert.deepEqual(hits.map((h) => h.name), ["pi-fabric"]);
		assert.match(hits[0].evidence, /^config:.*fabric\.json$/);
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("detects reflex-gate from settings extensions and on-disk extension files", () => {
	{
		const home = tmpHome();
		const agentDir = path.join(home, ".pi", "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ extensions: ["./extensions/reflex-gate.ts"] }),
		);
		const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
		assert.deepEqual(hits.map((h) => h.name), ["reflex-gate"]);
		assert.match(hits[0].evidence, /^settings:/);
		fs.rmSync(home, { recursive: true, force: true });
	}
	for (const extFile of ["reflex-gate.ts", "reflex-gate.js"]) {
		const home = tmpHome();
		const agentDir = path.join(home, ".pi", "agent");
		const extDir = path.join(agentDir, "extensions");
		fs.mkdirSync(extDir, { recursive: true });
		fs.writeFileSync(path.join(extDir, extFile), "export default () => {};");
		const hits = detectPermissionGateExtensions({ home, cwd: home, agentDir, settingsFiles: [] });
		assert.deepEqual(hits.map((h) => h.name), ["reflex-gate"], `${extFile} marker should detect reflex-gate`);
		assert.match(hits[0].evidence, /^config:/);
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("resolveGateMode matrix", () => {
	const thirdParty = [{ name: "@rhedbull/pi-permissions", evidence: "settings:x" }];
	const fabric = [{ name: "pi-fabric", evidence: "config:fabric.json" }];
	const reflex = [{ name: "reflex-gate", evidence: "config:reflex-gate.ts" }];
	assert.equal(resolveGateMode("auto", []), "off");
	assert.equal(resolveGateMode("auto", thirdParty), "shadow");
	assert.equal(resolveGateMode("auto", fabric), "dedicated");
	assert.equal(resolveGateMode("auto", reflex), "dedicated");
	assert.equal(resolveGateMode("auto", [...fabric, ...reflex]), "dedicated");
	assert.equal(resolveGateMode("auto", [...fabric, ...thirdParty]), "shadow");
	assert.equal(resolveGateMode("shadow", []), "shadow");
	assert.equal(resolveGateMode("shadow", fabric), "shadow");
	assert.equal(resolveGateMode("dedicated", []), "dedicated");
	assert.equal(resolveGateMode("off", thirdParty), "off");
	assert.equal(resolveGateMode("off", fabric), "off");
});

test("config parses approvals block and env overrides", () => {
	const home = tmpHome();
	const configPath = path.join(home, "config.json");
	fs.writeFileSync(
		configPath,
		JSON.stringify({ approvals: { gateMode: "shadow", mode: "allow" } }),
	);
	const fromFile = loadConfig(configPath);
	assert.deepEqual(fromFile.approvals, { gateMode: "shadow", mode: "allow", gateTools: "changes" });

	process.env.AGY_APPROVALS = "off";
	process.env.AGY_APPROVALS_MODE = "deny";
	process.env.AGY_APPROVALS_GATE_TOOLS = "all";
	const fromEnv = loadConfig(configPath);
	assert.deepEqual(fromEnv.approvals, { gateMode: "off", mode: "deny", gateTools: "all" });
	delete process.env.AGY_APPROVALS;
	delete process.env.AGY_APPROVALS_MODE;
	delete process.env.AGY_APPROVALS_GATE_TOOLS;

	// garbage falls back to defaults (auto/ask/changes)
	fs.writeFileSync(configPath, JSON.stringify({ approvals: { gateMode: "sometimes", mode: "maybe", gateTools: "every" } }));
	const fromGarbage = loadConfig(configPath);
	assert.deepEqual(fromGarbage.approvals, { gateMode: "auto", mode: "ask", gateTools: "changes" });
	assert.ok(
		(fromGarbage.parseWarnings ?? []).some((w) => w.includes("approvals.gateTools")),
		"a bad gateTools value must warn instead of silently staying on changes",
	);

	const defaults = loadConfig(path.join(home, "missing.json"));
	assert.deepEqual(defaults.approvals, { gateMode: "auto", mode: "ask", gateTools: "changes" });

	// saveConfig round-trip keeps gateTools (issue #79): an unrelated save
	// must not drop it back to changes.
	fs.writeFileSync(configPath, JSON.stringify({ approvals: { gateMode: "dedicated", mode: "ask", gateTools: "all" } }));
	saveConfig({ askTool: false }, configPath);
	const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as { approvals: Record<string, unknown> };
	assert.equal(raw.approvals.gateTools, "all");
	fs.rmSync(home, { recursive: true, force: true });
});
