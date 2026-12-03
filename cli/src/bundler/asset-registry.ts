/**
 * One asset registry for a native bundle, whatever the package server hands us.
 *
 * Every bundled image or font is an asset module that browser-metro emits as
 * `require("@react-native/assets-registry/registry").registerAsset({...})`, and
 * the number it returns is what the app passes to <Image source>. Two readers
 * then look that number up again:
 *
 * - react-native's own resolveAssetSource (Image, ImageBackground, ...), which
 *   since RN 0.87 reads react-native's PRIVATE registry
 *   (src/private/assets/AssetRegistry.js, exposed as RN.AssetRegistry);
 * - expo-asset (expo-image, useAssets, expo-font, expo-audio), which reads
 *   `@react-native/assets-registry/registry`.
 *
 * Metro has one registry because a project resolves one copy of each file. Our
 * bundles are assembled from separately built package chunks, so it is up to
 * the package server which copy of `@react-native/assets-registry/registry`
 * arrives. From 0.87 the package re-exports react-native's registry and all is
 * well. But when it is built inside a dependency batch (an older expo-asset in
 * a cached chunk requires it), the server builds it at version "unknown" from
 * whatever its install hoisted: a pre-0.87 copy with its own `assets` array.
 * Asset modules then register into that array, react-native's array stays
 * empty, and `<Image source={require("./x.png")}>` resolves to nothing: every
 * bundled image is blank. The rnrun dev client's anonymous-mode fix (absolute
 * asset URLs on iOS) patches RN.AssetRegistry, so it never saw those assets
 * either. Seen on a hosted iPhone preview, 2026-12-03.
 *
 * Fix (Metro's own answer: Expo points `assetRegistryPath` at react-native's
 * registry): override the module the asset modules require so it reads and
 * writes react-native's registry. The package's own copy stays reachable as
 * `<name>__original` and is used only when react-native has no registry of its
 * own, i.e. when RN.AssetRegistry IS this module (react-native <= 0.86 reads
 * the package). Lazy on purpose: on those versions react-native requires this
 * module while it is still initialising, so it must not touch react-native at
 * module scope. Calls go through `registry()[name]` at call time, so the dev
 * client's later wrap of RN.AssetRegistry.registerAsset applies to every asset.
 *
 * ES5 only: override modules skip the transform pipeline.
 */
export const ASSET_REGISTRY_MODULE = "@react-native/assets-registry/registry";

export const ASSET_REGISTRY_OVERRIDE_SOURCE =
  "/* rnrun: one asset registry (see cli/src/bundler/asset-registry.ts) */\n" +
  'var own = require("' + ASSET_REGISTRY_MODULE + '__original");\n' +
  "var target = null;\n" +
  "var busy = false;\n" +
  "function registry() {\n" +
  "  if (target) return target;\n" +
  "  var rn = null;\n" +
  '  try { rn = require("react-native").AssetRegistry; } catch (e) {}\n' +
  "  var usable = rn && rn !== module.exports && rn !== own &&\n" +
  '    typeof rn.registerAsset === "function" && typeof rn.getAssetByID === "function";\n' +
  "  target = usable ? rn : own;\n" +
  "  return target;\n" +
  "}\n" +
  // A react-native that wraps this module instead of returning it calls back in
  // here; answer from the package's own copy rather than recursing.
  "function call(name, arg) {\n" +
  "  if (busy) return own[name](arg);\n" +
  "  busy = true;\n" +
  "  try { return registry()[name](arg); } finally { busy = false; }\n" +
  "}\n" +
  "module.exports = {\n" +
  '  registerAsset: function (asset) { return call("registerAsset", asset); },\n' +
  '  getAssetByID: function (assetId) { return call("getAssetByID", assetId); }\n' +
  "};\n";

/** Native sessions only: web has no RN.AssetRegistry (react-native-web). */
export const singleAssetRegistryPlugin = {
  name: "rnrun-single-asset-registry",
  overrideModules(): Record<string, string> {
    return { [ASSET_REGISTRY_MODULE]: ASSET_REGISTRY_OVERRIDE_SOURCE };
  },
};
