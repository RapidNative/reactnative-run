import path from "path";

/**
 * Metro parity for class FIELDS.
 *
 * esbuild lowers `class { field = v }` with spec semantics: its
 * `__defNormalProp` helper does `key in obj ? Object.defineProperty(...) :
 * obj[key] = v`. Metro compiles the whole RN ecosystem with
 * @react-native/babel-preset, which enables LOOSE class fields
 * (setPublicClassFields), i.e. a plain `this.field = v` assignment.
 *
 * The difference is not academic: a field that shadows an inherited
 * writable-but-non-configurable property (or any property `[[Define]]`
 * rejects) throws "property is not configurable" under the spec path while
 * the loose assignment succeeds. RN's own VirtualizedList hits exactly this
 * on device, so an app using FlatList redboxes under esbuild output but works
 * under Metro. Rewrite the helper to the loose form to match.
 *
 * Anchored on esbuild's exact helper text; if that ever changes shape we log
 * and ship the original rather than silently mangling the chunk.
 */
const ESBUILD_DEFNORMALPROP_RE =
	/var __defNormalProp = \(obj, key, value\) => key in obj \? __defProp\(obj, key, \{[^}]*\}\) : obj\[key\] = value;/;
export function looseClassFields(code: string, label: string): string {
	if (!code.includes("__defNormalProp")) return code;
	if (!ESBUILD_DEFNORMALPROP_RE.test(code)) {
		console.warn(`[loose-class-fields] helper shape not recognised in ${label}; leaving spec semantics in place`);
		return code;
	}
	return code.replace(
		ESBUILD_DEFNORMALPROP_RE,
		"var __defNormalProp = (obj, key, value) => (obj[key] = value);"
	);
}

/**
 * esbuild writes each module's path into a comment banner, and ours live in a
 * per-request mkdtemp directory -- so the SAME package built twice produces
 * byte-different output purely because of a random directory name. Two costs:
 *
 *  1. it leaks absolute server paths into every user's bundle, and into device
 *     stack traces (Hermes warnings and LogBox frames read
 *     "../../../tmp/bundle-deps-Q4Z5ZQ/node_modules/...");
 *  2. it makes chunks impossible to content-address, which is what per-package
 *     chunk reuse across dependency sets needs.
 *
 * Normalising the build root to a stable token fixes both. Measured: with this
 * applied, a package's chunk is byte-identical across different dependency
 * sets (the only remaining variance is the externals decision, which is
 * intentional and part of the cache key).
 */
export function normalizeBuildPaths(code: string, tmpDir: string): string {
	const base = path.basename(tmpDir);
	// The literal directory name, however esbuild spelled the path to it.
	let out = code.split(base).join("__pkgroot__");
	// Any residual traversal prefix down to the temp root (platform-dependent:
	// /tmp/... on Linux, /private/var/folders/**/T/... on macOS).
	out = out.replace(/(?:\.\.\/)+(?:private\/)?var\/folders\/[^\s"']*?\/T\//g, "");
	out = out.replace(/(?:\.\.\/)+tmp\//g, "");
	return out;
}


/**
 * Degrade CSS animations/transitions to static on native for the ONE known
 * fatal pairing: react-native-css-interop 0.2.x with react-native-reanimated
 * >= 4. css-interop 0.2.1 drives keyframe animations and transitions by
 * scheduling a worklet on reanimated's UI runtime (makeMutable/withRepeat/
 * withTiming), and its peer range (>=3.6.2) predates reanimated 4's rewrite.
 * On rea 4 that worklet throws on the UI thread, where there is no redbox --
 * Hermes rethrows and the process SIGABRTs. Any generated app with an
 * animate-pulse skeleton or animate-spin loader crashes on load.
 *
 * The compiled data carries the trigger as `animations`/`transition` on each
 * rule variant plus a top-level `keyframes` map. Dropping those (keeping the
 * static declarations `d`) makes such classes render static -- a still
 * skeleton instead of a crash.
 *
 * Gating: css-interop must be 0.2.x, and reanimated must NOT be a known-safe
 * 3.x. The reanimated version is treated as "assume incompatible" when ABSENT,
 * because the real rnrun /nativewind-css request historically didn't send it
 * (it sent only nativewind/tailwind/css-interop/react-native) -- and the only
 * safe default against a UI-thread SIGABRT is to strip. A static skeleton is a
 * graceful degradation; a crash is not. Animations are kept ONLY when
 * reanimated is explicitly present and major <= 3, so a correct rea3 setup
 * (once the client sends the version) keeps its working animations, and the
 * strip self-disables when a css-interop that supports reanimated 4 ships.
 */
export function degradeIncompatibleAnimations(data: unknown, versions: Record<string, string>): number {
	const interop = (versions["react-native-css-interop"] || "").replace(/^[\^~]/, "");
	if (!interop.startsWith("0.2.")) return 0;
	const rea = (versions["react-native-reanimated"] || "").replace(/^[\^~]/, "");
	const reaMajor = parseInt(rea.split(".")[0], 10);
	// Explicit reanimated 3.x is the one compatible case -> keep animations.
	// Everything else (rea >= 4, or unknown) -> strip.
	if (Number.isFinite(reaMajor) && reaMajor <= 3) return 0;
	if (!data || typeof data !== "object") return 0;
	const d = data as {
		rules?: Record<string, { n?: Array<Record<string, unknown>>; animation?: unknown }>;
		keyframes?: unknown;
	};
	let stripped = 0;
	for (const rule of Object.values(d.rules ?? {})) {
		for (const variant of rule.n ?? []) {
			if ("animations" in variant) { delete variant.animations; stripped++; }
			if ("transition" in variant) { delete variant.transition; stripped++; }
		}
		// css-interop 0.2.1 also carries a rule-LEVEL `animation: true` marker
		// (a sibling of `n`, present on both animation and transition rules).
		// Its runtime keys off that boolean to take the animation path and
		// iterate the steps -- with the payload gone it throws "iterator method
		// is not callable" and redboxes. Removing the marker too leaves a rule
		// byte-identical to a plain static one ({n:[{s,d}]}), which the runtime
		// handles. Stripping the payload without this is a half-strip: no crash,
		// but a redbox.
		if ("animation" in rule) { delete rule.animation; stripped++; }
	}
	// Keyframes are now unreferenced (no rule keeps an `animations` payload to
	// look them up). DELETE the key -- do NOT reassign it to {}. css-interop's
	// injectData does `for (const entry of data.keyframes)`, expecting the
	// ARRAY of [name, frames] pairs that cssToReactNativeRuntime emits; an
	// object is not iterable, so `{}` threw "iterator method is not callable"
	// at the injectData call (global.css) -- the redbox that survived stripping
	// the payload and the marker. Deleting the key makes injectData's
	// `if (data.keyframes)` guard skip it entirely.
	if ("keyframes" in d) { delete d.keyframes; stripped++; }
	return stripped;
}


/**
 * Native CSS: one bad rule must not drop every style.
 *
 * Tailwind turns any bracketed text in the project's sources into a class
 * candidate, so a regex like `.replace(/[-:.Z]/g, '')` becomes the arbitrary
 * property `[-:.Z]` and the output gains `html .\[-\:\.Z\] { -: .Z; }`.
 * cssToReactNativeRuntime (lightningcss) refuses that with "Unexpected token
 * Semicolon" and throws for the WHOLE stylesheet, so rnrun ships the app with
 * no className styles: flex-1 layouts collapse and Expo Go shows a white
 * screen, while the web preview (no css-to-rn step) looks fine.
 *
 * Compile the stylesheet as before; only when that throws, compile each
 * top-level block on its own, drop the ones that throw, and compile the rest.
 * The happy path is one call, byte-identical to before. If no single block
 * explains the failure, the original error is rethrown.
 *
 * Kept as source text because NATIVEWIND_RUNNER runs in a separate node env
 * (the per-version nativewind install), so the function is spliced into it.
 * No template syntax in here: it lives inside the runner's template string.
 */
export const COMPILE_SKIPPING_BAD_RULES_JS = [
	"function compileSkippingBadRules(css, compile, parse) {",
	"\ttry {",
	"\t\treturn { data: compile(css), dropped: [] };",
	"\t} catch (err) {",
	"\t\tconst root = parse(css);",
	"\t\tconst dropped = [];",
	"\t\troot.each(function (node) {",
	"\t\t\ttry { compile(node.toString()); }",
	"\t\t\tcatch (e) { dropped.push(node.selector || ('@' + node.name)); node.remove(); }",
	"\t\t});",
	"\t\tif (dropped.length === 0) throw err;",
	"\t\treturn { data: compile(root.toString()), dropped: dropped };",
	"\t}",
	"}",
].join("\n");

export const compileSkippingBadRules: <T>(
	css: string,
	compile: (css: string) => T,
	parse: (css: string) => { each(fn: (node: any) => void): void; toString(): string }
) => { data: T; dropped: string[] } = new Function(`return (${COMPILE_SKIPPING_BAD_RULES_JS});`)();
