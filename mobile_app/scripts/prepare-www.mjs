import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mobileRoot, '..');
const publicDir = path.join(repoRoot, 'public');
const clientDir = path.join(repoRoot, 'client');

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--bundle-version' && argv[i + 1]) {
      opts.bundleVersion = argv[++i];
    } else if (arg.startsWith('--bundle-version=')) {
      opts.bundleVersion = arg.slice('--bundle-version='.length);
    } else if (arg === '--bundle-channel' && argv[i + 1]) {
      opts.bundleChannel = argv[++i];
    } else if (arg.startsWith('--bundle-channel=')) {
      opts.bundleChannel = arg.slice('--bundle-channel='.length);
    } else if (arg === '--bundle-label' && argv[i + 1]) {
      opts.bundleLabel = argv[++i];
    } else if (arg.startsWith('--bundle-label=')) {
      opts.bundleLabel = arg.slice('--bundle-label='.length);
    } else if (arg === '--bundle-built-at' && argv[i + 1]) {
      opts.bundleBuiltAt = argv[++i];
    } else if (arg.startsWith('--bundle-built-at=')) {
      opts.bundleBuiltAt = arg.slice('--bundle-built-at='.length);
    } else if (arg === '--min-native-version' && argv[i + 1]) {
      opts.minNativeVersion = argv[++i];
    } else if (arg.startsWith('--min-native-version=')) {
      opts.minNativeVersion = arg.slice('--min-native-version='.length);
    } else if (arg === '--simulate-boot-failure') {
      opts.simulateBootFailure = true;
    }
  }
  return opts;
}

const cli = parseCliArgs(process.argv.slice(2));
const wwwDir = cli.outDir
  ? path.resolve(cli.outDir)
  : process.env.SPATIAL_WWW_OUT_DIR
    ? path.resolve(process.env.SPATIAL_WWW_OUT_DIR)
    : path.join(mobileRoot, 'www');

const BARE_SPECIFIER_MAP = {
  three: '/vendor/three/three.module.js',
  'lil-gui': '/vendor/lil-gui/lil-gui.esm.min.js',
  '@sparkjsdev/spark': '/vendor/spark/spark.module.js',
  '@mediapipe/tasks-vision': '/vendor/mediapipe/vision_bundle.mjs'
};

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BARE_PKG_PATTERN = Object.keys(BARE_SPECIFIER_MAP)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegExp)
  .join('|');
const FROM_BARE_RE = new RegExp(`(from\\s+['"])(${BARE_PKG_PATTERN})(['"])`, 'g');
const DYNAMIC_IMPORT_BARE_RE = new RegExp(
  `(import\\s*\\(\\s*['"])(${BARE_PKG_PATTERN})(['"]\\s*\\))`,
  'g'
);

function rewriteBareSpecifiersForLegacyWebView(jsSource) {
  return jsSource
    .replace(FROM_BARE_RE, (_m, pre, pkg, post) => {
      return `${pre}${BARE_SPECIFIER_MAP[pkg]}${post}`;
    })
    .replace(DYNAMIC_IMPORT_BARE_RE, (_m, pre, pkg, post) => {
      return `${pre}${BARE_SPECIFIER_MAP[pkg]}${post}`;
    });
}

function transpileForAndroidWebView(jsSource, sourcefile) {
  const result = esbuild.transformSync(jsSource, {
    loader: 'js',
    format: 'esm',
    target: 'chrome80',
    sourcefile
  });
  return result.code;
}

const DEFAULT_BUNDLE_VERSION = '2.3.56';
const OFFLINE_BUNDLED_ROOM_IDS = new Set([
  'cl_alpine_deck',
]);
const ONLINE_DYNAMIC_ROOM_IDS = new Set([
  'cozy_pink_bedroom',
  'seaside_villa_suite',
  'alpine_terrace',
  'sky_lounge',
  'cl_home_cinema',
  'cl_lake_lounge',
  'cl_rain_reading_room',
  'cl_night_lake_deck',
  'cl_cloud_summit',
  'cl_snow_cabin',
]);
const OFFLINE_BUNDLED_AUDIO_FILES = new Set([
  'audio/birds_dawn_loop.m4a',
  'audio/hawk_calls.m4a',
  'audio/CREDITS.md',
]);
const ALIVE_RAW_DEBUG_RE = /_alive_raw\.png$/i;
const INFLIGHT_TEMP_NAME_RE = /(?:\.tmp(?:[._-][a-zA-Z0-9_-]+)?|\.upload_[a-zA-Z0-9_.-]*)$/i;
const FALLBACK_EXCLUDED_ONLINE_ASSET_RE = /^(?:(?:cozy_pink_bedroom|seaside_villa_suite|sky_lounge|cl_home_cinema|cl_lake_lounge|cl_rain_reading_room|cl_night_lake_deck|cl_cloud_summit|cl_snow_cabin)_|alpine_terrace[._]|meshes\/(?:blush_armchair|boucle_bed_bench|cabin_|cinema_recliner|furn_v3_|lounge_|oak_nightstand_lamp|palm_planter_lantern|pink_king_bed|pink_master_bed|pink_single_daybed|pink3d_|pink_v3_|rattan_lounge_chair|teak_coffee_table|villa_white_bed|villa3d_|villa_v3_)|audio\/(?:duck_calls|night_crickets_loop|owl_calls|rain_garden_loop|surf_beach_loop|thunder_far)\.m4a$)/i;

function firstNonEmptyField(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of keys) {
    if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k];
  }
  return '';
}

function buildOfflineRoomAssetFilter(assetsDir) {
  let bundledRefs = null;
  const manifestPath = path.join(assetsDir, 'rooms_manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const roomEntries = Array.isArray(manifest?.rooms)
        ? manifest.rooms.map((r) => ['', r])
        : (manifest?.rooms && typeof manifest.rooms === 'object' ? Object.entries(manifest.rooms) : []);
      const refs = new Set();
      const addRef = (v) => {
        if (typeof v !== 'string') return;
        const clean = v.trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (clean) refs.add(clean);
      };
      for (const [roomKey, room] of roomEntries) {
        if (!room || typeof room !== 'object') continue;
        const rawId = String(room.id || roomKey || '').trim().toLowerCase();
        if (!rawId || !OFFLINE_BUNDLED_ROOM_IDS.has(rawId)) continue;
        addRef(firstNonEmptyField(room, ['erp', 'erpFile', 'erpUrl', 'pano', 'panoUrl', 'pano_url', 'image']));
        addRef(firstNonEmptyField(room, ['depth', 'depthFile', 'depthUrl', 'depth_url', 'depthMap']));
        addRef(firstNonEmptyField(room, ['alive', 'aliveMask', 'aliveFile', 'aliveUrl']));
        addRef(firstNonEmptyField(room, ['sky', 'skyPlate', 'skyFile', 'skyUrl']));
        // KTX2 (XUASTC) copies of room maps, see tools/micro6dof/build_room_ktx2.py
        addRef(room.erpKtx2);
        addRef(room.skyKtx2);
        for (const p of Array.isArray(room.props) ? room.props : []) {
          addRef(firstNonEmptyField(p, ['file', 'image', 'url', 'texture', 'src']));
        }
        for (const m of Array.isArray(room.meshes) ? room.meshes : []) {
          addRef(firstNonEmptyField(m, ['mesh', 'meshFile', 'meshUrl', 'mesh_url', 'file', 'url', 'src']));
          addRef(firstNonEmptyField(m, ['texture', 'albedo', 'textureFile', 'textureUrl', 'texture_url', 'albedoFile', 'albedoUrl']));
          addRef(firstNonEmptyField(m, ['normal', 'normalFile', 'normalUrl', 'normal_url', 'normalMap']));
          addRef(firstNonEmptyField(m, ['orm', 'ormFile', 'ormUrl', 'orm_url', 'ormMap']));
          addRef(m.textureKtx2);
          addRef(m.normalKtx2);
          addRef(m.ormKtx2);
        }
      }
      if (refs.size > 0) bundledRefs = refs;
    } catch (_) {}
  }

  return (relFromAssets) => {
    const rel = String(relFromAssets || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel) return false;
    const base = path.posix.basename(rel);
    if (!base || base.startsWith('.') || INFLIGHT_TEMP_NAME_RE.test(base)) return false;
    if (ALIVE_RAW_DEBUG_RE.test(rel)) return false;
    if (rel === 'rooms_manifest.json') return true;
    if (rel === 'avatars/avatars_manifest.json') return true;
    if (rel.startsWith('avatars/open_humanoid/')) return true;
    if (rel.startsWith('avatars/')) return false;
    if (rel.startsWith('audio/')) return OFFLINE_BUNDLED_AUDIO_FILES.has(rel);
    if (bundledRefs) return bundledRefs.has(rel);
    return !FALLBACK_EXCLUDED_ONLINE_ASSET_RE.test(rel);
  };
}

function copyDirRecursive(
  srcDir,
  dstDir,
  { rewriteBareImports = false, transpileJs = true, shouldIncludeFile = null, _relPrefix = '' } = {}
) {
  let createdDst = false;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || INFLIGHT_TEMP_NAME_RE.test(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const relPath = _relPrefix ? `${_relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, {
        rewriteBareImports,
        transpileJs,
        shouldIncludeFile,
        _relPrefix: relPath,
      });
    } else if (entry.isFile()) {
      if (shouldIncludeFile && !shouldIncludeFile(relPath)) continue;
      if (!createdDst) {
        fs.mkdirSync(dstDir, { recursive: true });
        createdDst = true;
      }
      if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
        let code = fs.readFileSync(srcPath, 'utf8');
        if (rewriteBareImports) {
          code = rewriteBareSpecifiersForLegacyWebView(code);
        }
        if (transpileJs) {
          code = transpileForAndroidWebView(code, entry.name);
        }
        fs.writeFileSync(dstPath, code, 'utf8');
      } else {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }
}

function maybeInjectBootFailure(htmlSource, simulateBootFailure) {
  const normalized = htmlSource.replace(/\r\n/g, '\n');
  if (!simulateBootFailure) return normalized;
  if (normalized.includes('window.__SPATIAL_SIMULATE_BOOT_FAILURE = true')) return normalized;
  return normalized.replace(
    '</head>',
    '  <script>window.__SPATIAL_SIMULATE_BOOT_FAILURE = true;</script>\n</head>'
  );
}

const simulateBootFailure = Boolean(
  cli.simulateBootFailure ||
    process.env.SPATIAL_SIMULATE_BOOT_FAILURE === '1' ||
    process.env.SPATIAL_SIMULATE_BOOT_FAILURE === 'true'
);

const minNativeVersion = String(
  cli.minNativeVersion ?? process.env.SPATIAL_NATIVE_SHELL_MIN_VERSION ?? '1.0.0'
).trim();
const bundleVersion = String(
  cli.bundleVersion ?? process.env.SPATIAL_BUNDLE_VERSION ?? '2.3.56'
).trim() || DEFAULT_BUNDLE_VERSION;
const bundleChannel = String(
  cli.bundleChannel ?? process.env.SPATIAL_BUNDLE_CHANNEL ?? 'builtin'
).trim();
const bundleLabel = String(
  cli.bundleLabel ?? process.env.SPATIAL_BUNDLE_LABEL ?? ''
).trim();
const bundleBuiltAt = String(
  cli.bundleBuiltAt ?? process.env.SPATIAL_BUNDLE_BUILT_AT ?? 'builtin'
).trim();
const keyId = String(
  process.env.SPATIAL_APP_UPDATE_KEY_ID ?? '253904fc7a956aac'
).trim();
const pubKeyRawHex = String(
  process.env.SPATIAL_APP_UPDATE_PUBLIC_KEY_RAW_HEX ??
    '06b7ef0fc529e7230c29d6617a2e78ab5a1bd7009d028c6df86afc4738e097a2'
).trim();
const pubKeySpkiB64 = String(
  process.env.SPATIAL_APP_UPDATE_PUBLIC_KEY_SPKI_B64 ??
    'MCowBQYDK2VwAyEABrfvD8Up5yMMKdZhei54q1ob1wCdAoxt+Gr8Rzjgl6I='
).trim();

fs.rmSync(wwwDir, { recursive: true, force: true });
fs.mkdirSync(wwwDir, { recursive: true });

const spatialHtmlSrc = path.join(publicDir, 'spatial-v2.html');
if (!fs.existsSync(spatialHtmlSrc)) {
  throw new Error(`Missing frontend entry: ${spatialHtmlSrc}`);
}
const spatialHtmlContent = maybeInjectBootFailure(
  fs.readFileSync(spatialHtmlSrc, 'utf8'),
  simulateBootFailure
);
fs.writeFileSync(path.join(wwwDir, 'spatial-v2.html'), spatialHtmlContent, 'utf8');

// Copy & down-level the 4DGS client/ frontend into www/client/ (preserved for legacy & inspect_ipa.py checks)
const clientHtmlSrc = path.join(clientDir, 'index.html');
if (fs.existsSync(clientDir)) {
  copyDirRecursive(clientDir, path.join(wwwDir, 'client'), {
    rewriteBareImports: true,
    transpileJs: true
  });
}

let clientHtmlContent = null;
if (fs.existsSync(clientHtmlSrc)) {
  clientHtmlContent = maybeInjectBootFailure(
    fs.readFileSync(clientHtmlSrc, 'utf8'),
    simulateBootFailure
  );
  fs.writeFileSync(path.join(wwwDir, 'client', 'index.html'), clientHtmlContent, 'utf8');
}

// Package Apple Vision 6DoF Spatial Window + SBS VR Box (`micro6dof.html` + `spatial/micro6dof/*`)
// and promote `micro6dof.html` -> `www/index.html` as the default iOS App entry!
const micro6dofHtmlSrc = path.join(publicDir, 'micro6dof.html');
const micro6dofDirSrc = path.join(publicDir, 'spatial', 'micro6dof');
if (fs.existsSync(micro6dofHtmlSrc) && fs.existsSync(micro6dofDirSrc)) {
  const micro6dofHtmlContent = maybeInjectBootFailure(
    fs.readFileSync(micro6dofHtmlSrc, 'utf8'),
    simulateBootFailure
  );
  fs.writeFileSync(path.join(wwwDir, 'index.html'), micro6dofHtmlContent, 'utf8');
  fs.writeFileSync(path.join(wwwDir, 'micro6dof.html'), micro6dofHtmlContent, 'utf8');
  const offlineRoomAssetFilter = buildOfflineRoomAssetFilter(path.join(micro6dofDirSrc, 'assets'));
  copyDirRecursive(micro6dofDirSrc, path.join(wwwDir, 'spatial', 'micro6dof'), {
    rewriteBareImports: true,
    transpileJs: true,
    shouldIncludeFile: (relPath) => {
      const clean = String(relPath || '').replace(/\\/g, '/');
      if (!clean.startsWith('assets/')) return true;
      return offlineRoomAssetFilter(clean.slice('assets/'.length));
    },
  });

  // Ensure previously synced Capacitor platform asset directories never retain stale online-only rooms/audio
  // even if someone runs `prepare-www.mjs` without `npx cap sync`.
  if (!cli.outDir && !process.env.SPATIAL_WWW_OUT_DIR) {
    const platformAssetDirs = [
      path.join(mobileRoot, 'ios', 'App', 'App', 'public', 'spatial', 'micro6dof', 'assets'),
      path.join(mobileRoot, 'android', 'app', 'src', 'main', 'assets', 'public', 'spatial', 'micro6dof', 'assets'),
    ];
    const pruneExcludedAssets = (dir, relPrefix = '') => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          pruneExcludedAssets(full, rel);
          try {
            if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
          } catch (_) {}
        } else if (ent.isFile() && !offlineRoomAssetFilter(rel)) {
          try { fs.unlinkSync(full); } catch (_) {}
        }
      }
    };
    for (const pDir of platformAssetDirs) {
      pruneExcludedAssets(pDir);
    }
  }
} else if (clientHtmlContent) {
  fs.writeFileSync(path.join(wwwDir, 'index.html'), clientHtmlContent, 'utf8');
} else {
  fs.writeFileSync(path.join(wwwDir, 'index.html'), spatialHtmlContent, 'utf8');
}

// Copy & down-level all Spatial v2 ES modules + vendor libs to Chrome 80+ syntax for Android 10 WebView
copyDirRecursive(path.join(publicDir, 'spatial', 'v2'), path.join(wwwDir, 'spatial', 'v2'), {
  rewriteBareImports: true,
  transpileJs: true
});
copyDirRecursive(path.join(publicDir, 'vendor'), path.join(wwwDir, 'vendor'), {
  rewriteBareImports: true,
  transpileJs: true
});

// Stamp deterministic appUpdateConfig.js inside www/spatial/v2/
const stampedConfigSource = [
  `export const NATIVE_SHELL_MIN_VERSION = ${JSON.stringify(minNativeVersion)};`,
  `export const BUNDLE_VERSION = ${JSON.stringify(bundleVersion)};`,
  `export const BUNDLE_CHANNEL = ${JSON.stringify(bundleChannel)};`,
  `export const BUNDLE_LABEL = ${JSON.stringify(bundleLabel)};`,
  `export const BUNDLE_BUILT_AT = ${JSON.stringify(bundleBuiltAt)};`,
  `export const SIMULATE_BOOT_FAILURE = ${simulateBootFailure ? 'true' : 'false'};`,
  `export const APP_UPDATE_KEY_ID = ${JSON.stringify(keyId)};`,
  `export const APP_UPDATE_PUBLIC_KEY_RAW_HEX = ${JSON.stringify(pubKeyRawHex)};`,
  `export const APP_UPDATE_PUBLIC_KEY_SPKI_B64 = ${JSON.stringify(pubKeySpkiB64)};`,
  ''
].join('\n');

fs.writeFileSync(
  path.join(wwwDir, 'spatial', 'v2', 'appUpdateConfig.js'),
  transpileForAndroidWebView(stampedConfigSource, 'appUpdateConfig.js'),
  'utf8'
);

console.log(
  `[prepare-www] Bundled & down-leveled (target=chrome80, version=${bundleVersion}, channel=${bundleChannel}${simulateBootFailure ? ', simulateBootFailure=true' : ''}) -> ${wwwDir}`
);
