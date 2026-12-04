// One class candidate that css-interop's native compiler can't parse used to
// fail the WHOLE native stylesheet: rnrun then shipped the app with no
// className styles at all, so flex-1 layouts collapsed and Expo Go showed a
// white screen while the web preview (no css-to-rn step) looked fine.
// Real trigger: a regex in app code, `.replace(/[-:.Z]/g, '')`, which
// Tailwind reads as the arbitrary property `[-:.Z]` and emits `-: .Z;`.
// These pin: a stylesheet without bad rules compiles exactly as before, and a
// bad rule is dropped on its own instead of taking every other rule with it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compileSkippingBadRules, COMPILE_SKIPPING_BAD_RULES_JS } from "../src/output";

// Minimal stand-in for a postcss Root: top-level blocks only, which is all
// compileSkippingBadRules uses (each / toString / remove, selector or name).
function parse(css: string) {
	const blocks: string[] = [];
	let depth = 0, start = 0;
	for (let i = 0; i < css.length; i++) {
		if (css[i] === "{") depth++;
		else if (css[i] === "}" && --depth === 0) { blocks.push(css.slice(start, i + 1).trim()); start = i + 1; }
	}
	const nodes = blocks.map((text) => {
		const head = text.slice(0, text.indexOf("{")).trim();
		const node: any = { toString: () => text, remove: () => { nodes.splice(nodes.indexOf(node), 1); } };
		if (head.startsWith("@")) node.name = head.slice(1).split(/\s/)[0]; else node.selector = head;
		return node;
	});
	return { each(fn: (n: any) => void) { for (const n of [...nodes]) fn(n); }, toString: () => nodes.map(String).join("\n") };
}

// Stand-in for cssToReactNativeRuntime: throws the way lightningcss does on a
// declaration with no property name, otherwise lists the top-level blocks.
function fakeCompile(css: string) {
	if (/(^|[;{\s])-\s*:/.test(css)) throw new SyntaxError("Unexpected token Semicolon");
	const out: string[] = [];
	parse(css).each((n: any) => { out.push(n.selector ?? "@" + n.name); });
	return { selectors: out };
}

const GOOD = ".flex-1 { flex: 1 1 0%; }\n.p-4 { padding: 1rem; }\n@media (min-width: 640px) { .sm\\:p-8 { padding: 2rem; } }";
const BAD = 'html .\\[-\\:\\.Z\\] { -: .Z; }';

test("a clean stylesheet compiles in one pass, nothing dropped", () => {
	let calls = 0;
	const out = compileSkippingBadRules(GOOD, (css: string) => { calls++; return fakeCompile(css); }, parse);
	assert.deepEqual(out.dropped, []);
	assert.equal(calls, 1, "no per-rule work on the happy path");
	assert.deepEqual(out.data.selectors, [".flex-1", ".p-4", "@media"]);
});

test("one unparseable rule is dropped and every other rule still compiles", () => {
	const out = compileSkippingBadRules(GOOD + "\n" + BAD, fakeCompile, parse);
	assert.deepEqual(out.dropped, ["html .\\[-\\:\\.Z\\]"]);
	assert.deepEqual(out.data.selectors, [".flex-1", ".p-4", "@media"]);
});

test("an error no single rule explains is rethrown, not swallowed", () => {
	const boom = () => { throw new Error("whole-sheet failure"); };
	assert.throws(() => compileSkippingBadRules(GOOD, (css: string) => (css === GOOD ? boom() : fakeCompile(css)), parse), /whole-sheet failure/);
});

test("the runner gets the same function as source (it runs in a separate node env)", () => {
	assert.match(COMPILE_SKIPPING_BAD_RULES_JS, /^function compileSkippingBadRules\(/);
	assert.doesNotMatch(COMPILE_SKIPPING_BAD_RULES_JS, /`|\$\{/, "no template syntax: it is spliced into the runner's template string");
});
