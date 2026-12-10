/**
 * Spatial v2 App Update & Bundle Identity Configuration (`public/spatial/v2/appUpdateConfig.js`).
 *
 * Default constants represent the `public/` source tree and builtin native WebView bundle.
 * Overwritten inside `www/spatial/v2/appUpdateConfig.js` during staging/OTA packaging by
 * `mobile_app/scripts/prepare-www.mjs` / `bundleCli.js`.
 */

export const NATIVE_SHELL_MIN_VERSION = '1.0.0';
export const BUNDLE_VERSION = '1.0.0';
export const BUNDLE_CHANNEL = 'builtin';
export const BUNDLE_LABEL = '';
export const BUNDLE_BUILT_AT = '2026-11-16T00:00:00.000Z';
export const SIMULATE_BOOT_FAILURE = false;
export const APP_UPDATE_KEY_ID = '253904fc7a956aac';
export const APP_UPDATE_PUBLIC_KEY_RAW_HEX = '06b7ef0fc529e7230c29d6617a2e78ab5a1bd7009d028c6df86afc4738e097a2';
export const APP_UPDATE_PUBLIC_KEY_SPKI_B64 = 'MCowBQYDK2VwAyEABrfvD8Up5yMMKdZhei54q1ob1wCdAoxt+Gr8Rzjgl6I=';
