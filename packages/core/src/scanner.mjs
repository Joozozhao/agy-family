// Read-only scanner for native and frontend-hosted Antigravity conversation SQLite databases.
// Supports both Node.js built-in `node:sqlite` and a pluggable WASM reader (e.g. `sql.js`)
// so the VS Code / Antigravity Desktop Extension runs identically across macOS, Windows, and Linux.

import { createHash } from 'node:crypto';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { inspectHostedRootAuth, normalizeSha256Hex } from './account.mjs';
import { absoluteProfilePath, acpDataDirs, physicalPath, readAcpProfiles } from './acp-profiles.mjs';
import { parseStepUsageMetadata } from './protobuf.mjs';
import { loadSqliteAsync } from './quiet-sqlite-warning.mjs';
import { isHostedUsageSource } from './usage-sources.mjs';
import { readSqliteFileWithWal } from './wal.mjs';

// Version 8 also tracks the original session of each inherited native step.
export const SCAN_CACHE_VERSION = 8;

// Include main model turns (`step_type = 15`) and context compaction/summarization LLM calls (`step_type = 23`)
// across completed (3), context-compacted/cleared (5), cancelled (6), and error-with-usage (7) statuses.
// Antigravity transitions older completed turns from status=3 -> status=5 during automatic context
// compaction while keeping their exact billed usage metadata intact; excluding status=5 both drops
// historical usage and causes false bucket-rollback / odometer-shrink alarms.
const STEP_USAGE_SQL =
  'SELECT metadata FROM steps WHERE step_type IN (15, 23) AND status IN (3, 5, 6, 7) AND metadata IS NOT NULL';

// Both the read-only scanner and the CLI's Stop plugin target these exact profiles.
export function t3Profiles(home = homedir(), { env = home === homedir() ? process.env : {}, onDiscoveryError = () => {} } = {}) {
  const configured = env.T3CODE_HOME?.trim();
  const base = configured || join(home, '.t3');
  const profiles = [];
  for (const state of configured ? ['userdata'] : ['userdata', 'dev']) {
    const parent = join(base, state, 'providers', 'antigravity');
    try {
      for (const slot of readdirSync(parent, { withFileTypes: true })) {
        if (slot.isDirectory() && /^[a-f0-9]{64}$/.test(slot.name)) {
          profiles.push({ base, rootId: state + '/' + slot.name, dir: join(parent, slot.name) });
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') onDiscoveryError(err);
    }
  }
  return profiles;
}

export function defaultConversationRoots(home = homedir(), {
  platform = process.platform, env = home === homedir() ? process.env : {}, onDiscoveryError = () => {},
} = {}) {
  const roots = [
    { source: 'desktop', dir: join(home, '.gemini', 'antigravity', 'conversations') },
    { source: 'desktop', rootId: 'ide', dir: join(home, '.gemini', 'antigravity-ide', 'conversations') },
    { source: 'cli', dir: join(home, '.gemini', 'antigravity-cli', 'conversations') },
  ];

  // Enumerate one level of managed slots; unrelated application data is outside the scan.
  function addOrcaSlots(parent, prefix = '') {
    try {
      for (const slot of readdirSync(parent, { withFileTypes: true })) {
        if (slot.isDirectory() && /^[a-f0-9]{32}$/i.test(slot.name)) {
          roots.push({ source: 'orca', rootId: prefix + slot.name, dir: join(parent, slot.name, 'conversations') });
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') onDiscoveryError(err);
    }
  }

  let desktopOrca;
  if (platform === 'darwin') desktopOrca = join(home, 'Library', 'Application Support', 'orca');
  if (platform === 'win32' && env.APPDATA) desktopOrca = join(env.APPDATA, 'orca');
  if (platform === 'linux') desktopOrca = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca');
  const remoteOrca = join(home, '.orca');
  // Keep manual and hook scans identical when Orca injects a default path.
  // An explicit override or a machine-specific profile selects only that root.
  const explicitOrca = env.ORCA_USER_DATA_PATH?.trim();
  const configuredOrca = (explicitOrca || env.ORCA_USER_DATA?.trim())?.replace(/^~(?=$|[\\/])/, () => home);
  const runtimePath = !explicitOrca && configuredOrca && physicalPath(configuredOrca);
  const useDefaults = !configuredOrca || (runtimePath &&
    [desktopOrca, remoteOrca].some(dir => dir && physicalPath(dir) === runtimePath));
  const orcaDir = useDefaults ? desktopOrca : configuredOrca;
  if (orcaDir) {
    addOrcaSlots(join(orcaDir, 'agy-sessions'));
    // Orca stages per-chat slots under GEMINI_HOME/sessions when Windows drives differ.
    if (platform === 'win32') {
      const userHome = env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : home);
      const geminiDir = join(userHome, '.gemini');
      // Orca-owned Gemini homes live inside orcaDir and are already on its volume.
      if (win32.isAbsolute(win32.relative(geminiDir, orcaDir))) {
        addOrcaSlots(join(geminiDir, 'sessions'));
      }
    }
    // Shared ACP homes used by older Orca builds.
    for (const folder of ['antigravity-chat', 'antigravity-agy-chat']) {
      roots.push({ source: 'orca', rootId: folder, dir: join(orcaDir, folder, 'antigravity-acp', 'conversations') });
    }
  }
  // Remote Orca (including WSL) can coexist with a desktop profile. Keep
  // desktop session IDs stable and let the desktop root win physical aliases.
  if (useDefaults) addOrcaSlots(join(remoteOrca, 'agy-sessions'), '.orca/');
  for (const { rootId, dir } of t3Profiles(home, { env, onDiscoveryError })) {
    roots.push({ source: 't3code', rootId, dir: join(dir, 'antigravity-acp', 'conversations') });
  }
  // Plain agy acp (including Paseo) shares the native CLI store above.
  // Only independent stores need another billing source. Keep IDs stable
  // when the same profile is reached through launch flags and environment.
  const defaultGemini = join(home, '.gemini');
  const nativeDirs = roots.filter(r => !isHostedUsageSource(r.source)).map(r => r.dir);
  const known = new Set(roots.map(root => resolve(root.dir)));
  let canonicalNative;
  function addAcp(dataDir, rootId) {
    const dir = resolve(dataDir, 'conversations');
    if (known.has(dir)) return;
    let source = 'acp';
    if (rootId !== 'default') {
      const real = physicalPath(dir);
      // Resolve ~/.gemini itself (dotfiles, volume aliases), but not links
      // from native stores into a registered profile with a separate login.
      if (!canonicalNative) {
        const nativeHome = physicalPath(defaultGemini);
        canonicalNative = new Set(nativeDirs.map(d => join(nativeHome, basename(dirname(d)), 'conversations')));
      }
      if (canonicalNative.has(real) || known.has(real)) return;
      // A custom T3 base may only be visible via the provider's GEMINI_HOME
      // in this process. Match t3Profiles so a later desktop scan is a delta.
      if (inferHostedSourceFromRealPath(real) === 't3code') {
        const profile = dirname(dirname(real));
        const state = basename(resolve(profile, '../../..'));
        if (state === 'userdata' || state === 'dev') {
          source = 't3code';
          rootId = state + '/' + basename(profile);
        }
      }
      rootId ||= 'profile/' + createHash('sha256').update(real).digest('hex').slice(0, 16);
      known.add(real);
    }
    known.add(dir);
    roots.push({ source, rootId, dir });
  }
  addAcp(join(defaultGemini, 'antigravity-acp'), 'default');
  const profiles = readAcpProfiles(home, onDiscoveryError);
  for (const profile of profiles) {
    for (const appDir of acpDataDirs(profile)) addAcp(appDir);
  }
  // A profile with an explicit --app-data-dir must not pick up unrelated
  // sibling stores just because the agent exports the same GEMINI_HOME.
  const configuredGemini = (env.AGY_FAMILY_ACP_HOME || env.GEMINI_HOME)?.replace(/^~(?=$|[\\/])/, () => home);
  if (configuredGemini && resolve(configuredGemini) !== resolve(defaultGemini) &&
      !profiles.some(p => physicalPath(p.dir) === physicalPath(configuredGemini))) {
    addAcp(join(configuredGemini, 'antigravity-acp'), 'configured');
    addAcp(join(configuredGemini, 'antigravity-cli'));
  }
  const appData = (env.AGY_FAMILY_ACP_DATA || env.ANTIGRAVITY_HOME)?.trim();
  if (appData) {
    try { addAcp(absoluteProfilePath(appData, home)); }
    catch (error) { onDiscoveryError(error); }
  }
  return roots;
}

export async function createNodeSqliteReader() {
  try {
    const { DatabaseSync } = await loadSqliteAsync();
    return {
      name: 'node:sqlite',
      readStepMetadata(filePath) {
        let db;
        try {
          db = new DatabaseSync(filePath, { readOnly: true, timeout: 1500 });
          const rows = db.prepare(STEP_USAGE_SQL).all();
          return rows.map((r) => r.metadata).filter(Boolean);
        } finally {
          try {
            db?.close();
          } catch {
            // Ignore close errors.
          }
        }
      },
    };
  } catch {
    return null;
  }
}

export function createSqlJsReader(SQL) {
  if (!SQL || typeof SQL.Database !== 'function') {
    throw new Error('Expected an initialized sql.js module with a Database constructor.');
  }
  return {
    name: 'sql.js',
    readStepMetadata(filePath) {
      let db;
      try {
        const bytes = readSqliteFileWithWal(filePath);
        db = new SQL.Database(bytes);
        const res = db.exec(STEP_USAGE_SQL);
        if (!Array.isArray(res) || res.length === 0) return [];
        const rows = [];
        for (const row of res[0].values || []) {
          if (row && row[0] instanceof Uint8Array) rows.push(row[0]);
        }
        return rows;
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors.
        }
      }
    },
  };
}

function sessionKey(source, file, rootId = '') {
  return source + (rootId ? ':' + rootId : '') + ':' + file;
}

// Desktop App and IDE share a billing source, but can have different signed-in accounts.
function forkScope(source, rootId) {
  return source === 'desktop' && rootId === 'ide' ? 'ide' : source;
}

// Keep billing sources and session watermarks stable across moves and forks.
function reconcileSource(scope, files, previous, rootByDir, nativeCopies) {
  const targets = files.filter(file => forkScope(file.source, file.rootId) === scope);
  if (!targets.length) return;
  const source = targets[0].source;
  const native = !isHostedUsageSource(source);
  // Only Orca supports migrating existing native conversations into a hosted store.
  const allowed = scope === 'orca' ? new Set(['desktop', 'cli', 'orca']) : new Set([source]);
  const origin = new Map();
  const live = new Set();
  const legacy = new Map();
  const activeSessions = new Set(
    (scope === 'orca' ? files.filter(file => allowed.has(file.source)) : targets)
      .map(({ record }) => record.watermark || record.session),
  );
  const previousSessions = new Set();

  // v3/v4 (and pre-v7 t3code/acp) have no metadata digest. Match the complete numeric tuple and its
  // occurrence count across files, retaining ambiguity when two sessions match.
  function visit(record, callback, numeric = false) {
    const repeats = new Map();
    record.entries.forEach((entry, index) => {
      const key = numeric
        ? JSON.stringify([entry.ts, entry.model, entry.input, entry.output, entry.cacheRead, entry.thinking])
        : record.fingerprints?.[index];
      if (!key) return;
      const ordinal = repeats.get(key) || 0;
      repeats.set(key, ordinal + 1);
      callback(entry, key + ':' + ordinal, index);
    });
  }

  // Recover the original source and watermark from local history before choosing
  // which physical copy contributes a row. Native databases take precedence when allowed.
  for (const [path, record] of Object.entries(previous)) {
    if (!Array.isArray(record?.entries)) continue;
    const root = rootByDir.get(dirname(path));
    const physicalSource = record.source || root?.source || record.entries[0]?.source;
    if (!allowed.has(physicalSource)) continue;
    if (native) {
      const rootId = root?.rootId || (record.session?.startsWith('desktop:ide:') ? 'ide' : '');
      if (forkScope(physicalSource, rootId) !== scope) continue;
      // Before v8 every native copy claimed all its inherited rows. Rebuild
      // ownership in stable parent order, independent of cache insertion order.
      if (record.v !== SCAN_CACHE_VERSION) {
        if (record.session) previousSessions.add(record.session);
        continue;
      }
    }
    const numeric = !record.fingerprints?.length;
    visit(record, (entry, key, index) => {
      if (!allowed.has(entry.source)) return;
      const session = record.stepSessions?.[index] || record.watermark || record.session ||
        sessionKey(root?.source || entry.source, basename(path), root?.rootId);
      previousSessions.add(session);
      const owner = { source: entry.source, session };
      if (numeric) {
        if (activeSessions.has(session)) return; // The live DB supplies exact fingerprints below.
        const earlier = legacy.get(key);
        legacy.set(key, earlier === undefined || earlier?.session === session ? owner : null);
      } else if (!origin.has(key) || entry.source !== source) {
        origin.set(key, owner);
      }
    }, numeric);
  }
  for (const file of files) {
    if (file.source === source || !allowed.has(file.source)) continue;
    visit(file.record, (entry, key, index) => {
      const session = file.record.stepSessions?.[index] || file.record.watermark || file.record.session;
      origin.set(key, { source: entry.source, session });
      live.add(key);
    });
  }

  function earliestStepTs(record) {
    let minTs = Infinity;
    for (const e of record?.entries || []) {
      if (e && Number.isFinite(e.ts) && e.ts > 0 && e.ts < minTs) minTs = e.ts;
    }
    return minTs;
  }

  // Process previously tracked or older/smaller parent DBs before newly forked copies so cold
  // rescans attribute shared steps to the parent session deterministically (including on Linux
  // filesystems where birthtimeMs is 0).
  const ordered = targets.sort((a, b) => {
    const aKnown = previousSessions.has(a.record.watermark || a.record.session) ? 0 : 1;
    const bKnown = previousSessions.has(b.record.watermark || b.record.session) ? 0 : 1;
    if (aKnown !== bKnown) return aKnown - bKnown;
    if (a.birthtimeMs > 0 && b.birthtimeMs > 0 && a.birthtimeMs !== b.birthtimeMs) {
      return a.birthtimeMs - b.birthtimeMs;
    }
    const aFirst = earliestStepTs(a.record);
    const bFirst = earliestStepTs(b.record);
    if (aFirst !== bFirst) return aFirst - bFirst;
    if (a.record.entries.length !== b.record.entries.length) {
      return a.record.entries.length - b.record.entries.length;
    }
    const aMtime = a.mtimeMs || 0;
    const bMtime = b.mtimeMs || 0;
    if (aMtime !== bMtime) return aMtime - bMtime;
    return String(a.record.session || '').localeCompare(String(b.record.session || ''));
  });

  for (const file of ordered) {
    const { record } = file;
    const legacyOwners = [];
    if (legacy.size) visit(record, (_, key, i) => { legacyOwners[i] = legacy.get(key); }, true);
    // A renamed database can take over a missing session. An existing native
    // branch keeps its own new turns even after its parent disappears.
    if (!record.watermark && (!native || !previousSessions.has(record.session))) {
      const missingParents = new Set();
      visit(record, (_, key, i) => {
        const parent = origin.get(key) || legacyOwners[i];
        if (parent && !activeSessions.has(parent.session)) missingParents.add(parent.session);
      });
      const [parent] = missingParents;
      if (missingParents.size === 1) {
        record.watermark = parent;
        activeSessions.add(parent);
      }
    }
    const watermark = record.watermark || record.session;
    const counted = [];
    const stepSessions = {};
    visit(record, (entry, key, index) => {
      const owner = origin.get(key) || legacyOwners[index] || { source: entry.source, session: watermark };
      origin.set(key, owner);
      if (owner.session !== watermark) stepSessions[index] = owner.session;
      const attributed = owner.source === entry.source ? entry : { ...entry, source: owner.source };
      if (attributed !== entry) record.entries[index] = attributed;
      if (!live.has(key)) counted.push({ entry: attributed, session: owner.session, fingerprint: record.fingerprints[index] });
      else if (native) nativeCopies.push({ ...attributed, digest: record.fingerprints[index] });
      live.add(key);
    });
    if (Object.keys(stepSessions).length) record.stepSessions = stepSessions;
    else delete record.stepSessions;
    if (record.fingerprints?.length) file.counted = counted;
  }
}

function reconcileForkedSteps(files, previous, roots) {
  const rootByDir = new Map(roots.map(root => [root.dir, root]));
  const nativeCopies = [];
  for (const scope of ['desktop', 'ide', 'cli', 'orca', 't3code', 'acp']) {
    reconcileSource(scope, files, previous, rootByDir, nativeCopies);
  }
  return nativeCopies;
}

function inferHostedSourceFromRealPath(realDir, includeCrossVolume = true) {
  const norm = String(realDir || '').replace(/\\/g, '/').toLowerCase();
  // Windows cross-volume slots can outlive their original Orca profile.
  if (includeCrossVolume && /\/\.gemini\/sessions\/[a-f0-9]{32}\/conversations(?:\/[^/]+)?$/.test(norm)) return 'orca';
  if (/\/agy-sessions\/[a-f0-9]{32}\/conversations(?:\/[^/]+)?$/i.test(norm)) return 'orca';
  if (/\/antigravity-(?:agy-)?chat\/antigravity-acp\/conversations(?:\/[^/]+)?$/i.test(norm)) return 'orca';
  if (/\/providers\/antigravity\/[a-f0-9]{64}\/antigravity-acp\/conversations(?:\/[^/]+)?$/i.test(norm)) return 't3code';
  if (/\/antigravity-acp\/conversations(?:\/[^/]+)?$/i.test(norm)) return 'acp';
  return null;
}

export function hasLocalHostedConversationDbs(home = homedir(), opts = {}) {
  const roots = defaultConversationRoots(home, opts);
  for (const root of roots) {
    try {
      const hosted = isHostedUsageSource(root.source) || inferHostedSourceFromRealPath(realpathSync.native(root.dir));
      for (const file of readdirSync(root.dir, { withFileTypes: true })) {
        if (!file.name.endsWith('.db')) continue;
        if (hosted && (file.isFile() || file.isSymbolicLink())) return true;
        // An individual link can be the only local sign that the server binding needs refreshing.
        if (file.isSymbolicLink()) {
          try {
            if (inferHostedSourceFromRealPath(realpathSync.native(join(root.dir, file.name)))) return true;
          } catch {
            // A dangling link must not hide later entries.
          }
        }
      }
    } catch {
      // Ignore missing or unreadable directories in this fast preflight check.
    }
  }
  return false;
}

export async function scanLocalUsage({
  home = homedir(),
  roots = null,
  sourceFilter = 'all',
  reader = null,
  fileCache = null,
  expectedEmailHash = '',
  trustHostedSources = false,
  trustVerifiedOrca = false,
  hostedHistory = null,
  forceRead = false,
} = {}) {
  const activeReader = reader || (await createNodeSqliteReader());
  if (!activeReader) {
    return {
      supported: false,
      complete: false,
      reader: null,
      entries: [],
      scannedDbs: 0,
      cachedDbs: 0,
      nextCache: fileCache || {},
    };
  }

  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  let complete = true;
  let hostedDiscoverySkipped = false;
  function onDiscoveryError() {
    if (cleanExpected) hostedDiscoverySkipped = true;
    else complete = false;
  }
  const targetRoots = roots || defaultConversationRoots(home, { onDiscoveryError });

  const prevCache = fileCache && typeof fileCache === 'object' ? fileCache : {};
  const nextCache = {};
  const prevCacheMeta = new Map();
  const entries = [];
  const filesRead = [];
  const summaries = new Map();
  const seenFileIds = new Set();
  const skippedHostedSources = new Set();
  const verifiedHostedSources = new Set();
  const unverifiedHostedSources = new Set();
  let scannedDbs = 0;
  let cachedDbs = 0;
  let totalDbFiles = 0;
  let readableRoots = 0;
  let skippedHostedDbs = 0;

  function recordEntry(entry, session, file) {
    // Preserve Desktop App vs Antigravity 2.x standalone IDE surface identity so per-surface
    // account attribution never leaks personal usage or double-bills across coexisting installs.
    const outEntry =
      file.source === 'desktop'
        ? { ...entry, surface: file.rootId === 'ide' ? 'ide' : 'desktopApp' }
        : entry;
    entries.push(outEntry);
    let summary = summaries.get(session);
    if (!summary) {
      summary = { source: file.source, file: file.file, ...(file.rootId ? { rootId: file.rootId } : {}),
        session, steps: 0, tokens: 0, lastTsMs: 0 };
      summaries.set(session, summary);
    }
    summary.steps++;
    summary.tokens += entry.input + entry.output + entry.cacheRead;
    summary.lastTsMs = Math.max(summary.lastTsMs, entry.ts);
  }

  // Classify physical directories before applying the source or account filter.
  // A shared inode or symlink pointing to a hosted frontend store retains its hosted classification,
  // while benign symlinks (e.g. dotfile managers or macOS /tmp -> /private/tmp) stay native.
  const physicalRoots = new Map();
  const priority = source => cleanExpected && source === 'orca' ? 2 : Number(isHostedUsageSource(source));
  function rootError(err, source) {
    if (err.code === 'ENOENT') return;
    if (cleanExpected && isHostedUsageSource(source)) hostedDiscoverySkipped = true;
    else if (sourceFilter === 'all' || sourceFilter === source) complete = false;
  }
  for (const root of targetRoots) {
    try {
      const realDir = realpathSync.native(root.dir);
      const physicalSource = inferHostedSourceFromRealPath(realDir, Boolean(cleanExpected));
      // Always track `authDir: realDir` so hosted directory symlinks (e.g. acp -> t3code or
      // orcaA -> orcaB) inspect auth on the real physical target without altering cache keys
      // on benign OS aliases like macOS `/var -> /private/var`.
      const effectiveRoot = priority(physicalSource) > priority(root.source)
        ? { ...root, source: physicalSource, dir: realDir, authDir: realDir }
        : { ...root, authDir: realDir };
      const directory = statSync(effectiveRoot.dir, { bigint: true });
      const id = directory.ino ? directory.dev + ':' + directory.ino : realDir;
      const existing = physicalRoots.get(id);
      if (!existing || priority(effectiveRoot.source) > priority(existing.source)) {
        physicalRoots.set(id, effectiveRoot);
      }
    } catch (err) {
      rootError(err, root.source);
    }
  }

  // Evaluate hosted roots before native roots so hardlinked/aliased hosted DBs cannot leak into native scans.
  const orderedRoots = [...physicalRoots.values()].sort((a, b) => priority(b.source) - priority(a.source));

  for (const { source, dir, authDir = dir, rootId = '' } of orderedRoots) {
    const isHosted = isHostedUsageSource(source);
    const matchesFilter = sourceFilter === 'all' || source === sourceFilter;
    // Hosted stores still own their files during a native-only scan.
    if (!matchesFilter && !isHosted) continue;
    function reserveExcludedFile(file) {
      try {
        const path = join(dir, file);
        const st = statSync(path, { bigint: true });
        const fid = st.ino ? `${st.dev}:${st.ino}` : realpathSync.native(path);
        seenFileIds.add(fid);
      } catch {
        // Ignore transient disappearance.
      }
    }
    let fileEntries = [];
    let migratingFiles = [];
    let dirNames = new Set();
    try {
      const files = readdirSync(dir, { withFileTypes: true });
      dirNames = new Set(files.map((file) => file.name));
      for (const file of files) {
        if (!file.name.endsWith('.db')) continue;
        const isSymlink = file.isSymbolicLink();
        if (!file.isFile() && !isSymlink) continue;
        if (isHosted && isSymlink) continue;
        // Track staged Orca migration files so excluded/non-oauth/other-account Orca roots
        // still reserve their inodes before any native hard-link alias is visited.
        if (source === 'orca' && dirNames.has(file.name + '.migrating')) {
          migratingFiles.push(file.name);
          continue;
        }
        fileEntries.push({ name: file.name, isSymlink });
      }
      if (matchesFilter) readableRoots++;
    } catch (err) {
      rootError(err, source);
      continue;
    }
    const filenames = fileEntries.map((f) => f.name);

    if (!matchesFilter) {
      // Reserve both hard links and symlink targets without reading the
      // excluded source's credentials, metadata or cache.
      filenames.forEach(reserveExcludedFile);
      migratingFiles.forEach(reserveExcludedFile);
      continue;
    }
    let excludedRanges;
    if (cleanExpected && isHosted) {
      const rootAuth = inspectHostedRootAuth(authDir);
      if (filenames.length) excludedRanges = hostedHistory?.observe(authDir, rootAuth);
      if (rootAuth.kind === 'non-oauth') {
        // Explicit API key / Agent Platform profile: never part of the Google Family subscription pool.
        filenames.forEach(reserveExcludedFile);
        migratingFiles.forEach(reserveExcludedFile);
        continue;
      }
      if (rootAuth.kind === 'oauth' && rootAuth.emailHash !== cleanExpected) {
        // Verified to belong to a different Google account (excluded even if trustHostedSources is enabled).
        filenames.forEach(reserveExcludedFile);
        migratingFiles.forEach(reserveExcludedFile);
        continue;
      }
      if (source === 'orca') {
        if (!trustHostedSources && !(trustVerifiedOrca && rootAuth.kind === 'oauth')) {
          // Orca cannot prove per-step historical account ownership from its current token file alone;
          // skip by default under bound mode until the user explicitly opts in via trustHostedSources.
          filenames.forEach(reserveExcludedFile);
          migratingFiles.forEach(reserveExcludedFile);
          if (filenames.length > 0) {
            skippedHostedDbs += filenames.length;
            skippedHostedSources.add('orca');
          }
          continue;
        }
        if (rootAuth.kind === 'oauth' && rootAuth.emailHash === cleanExpected) {
          verifiedHostedSources.add('orca');
        } else {
          unverifiedHostedSources.add('orca');
        }
      } else if (rootAuth.kind === 'oauth') {
        verifiedHostedSources.add(source);
      } else if (trustHostedSources) {
        // Keychain-backed hosted store explicitly opted in by the user; filtered via account-ledger.
        unverifiedHostedSources.add(source);
      } else {
        // Unverified hosted store under bound mode: skip safely without stalling native coverage/odometer.
        filenames.forEach(reserveExcludedFile);
        if (filenames.length > 0) {
          skippedHostedDbs += filenames.length;
          skippedHostedSources.add(source);
        }
        continue;
      }
    }

    for (const { name: file, isSymlink } of fileEntries) {
      const fullPath = join(dir, file);
      let stat;
      let fileId = fullPath;
      let fileSource = source;
      let blocked = excludedRanges;
      let resolvedRealFile = null;
      try {
        stat = statSync(fullPath);
        if (stat.ino && Number.isSafeInteger(stat.dev) && Number.isSafeInteger(stat.ino) && process.platform !== 'win32') {
          fileId = `${stat.dev}:${stat.ino}`;
        } else {
          const biStat = statSync(fullPath, { bigint: true });
          fileId = biStat.ino ? `${biStat.dev}:${biStat.ino}` : realpathSync.native(fullPath);
        }
        if (seenFileIds.has(fileId)) continue;
        // Parent `dir` was already checked for hosted path classification above; only individual
        // file symlinks inside a native directory can point out to an external hosted store.
        if (!isHosted && isSymlink) {
          resolvedRealFile = realpathSync.native(fullPath);
          const realFile = resolvedRealFile;
          const inferredFileHosted = inferHostedSourceFromRealPath(realFile, true);
          if (inferredFileHosted) {
            let fileAuth = null;
            if (cleanExpected) {
              fileAuth = inspectHostedRootAuth(dirname(realFile));
              blocked = hostedHistory?.observe(dirname(realFile), fileAuth);
              if (fileAuth.kind === 'non-oauth' || (fileAuth.kind === 'oauth' && fileAuth.emailHash !== cleanExpected)) {
                seenFileIds.add(fileId);
                continue;
              }
              if (inferredFileHosted === 'orca' && !trustHostedSources && !(trustVerifiedOrca && fileAuth.kind === 'oauth')) {
                if (sourceFilter === 'all' || sourceFilter === 'orca') {
                  skippedHostedDbs += 1;
                  skippedHostedSources.add('orca');
                }
                seenFileIds.add(fileId);
                continue;
              }
              if (inferredFileHosted !== 'orca' && !trustHostedSources && fileAuth.kind === 'unverified') {
                if (sourceFilter === 'all' || sourceFilter === inferredFileHosted) {
                  skippedHostedDbs += 1;
                  skippedHostedSources.add(inferredFileHosted);
                }
                seenFileIds.add(fileId);
                continue;
              }
            }
            fileSource = inferredFileHosted;
            if (sourceFilter !== 'all' && fileSource !== sourceFilter) {
              seenFileIds.add(fileId);
              continue;
            }
            if (cleanExpected) {
              if (fileAuth?.kind === 'oauth' && fileAuth.emailHash === cleanExpected) {
                verifiedHostedSources.add(fileSource);
              } else {
                unverifiedHostedSources.add(fileSource);
              }
            }
          }
        }
      } catch {
        complete = false;
        continue;
      }
      seenFileIds.add(fileId);
      totalDbFiles += 1;

      let walMtimeMs = 0;
      let walSize = 0;
      // Only stat `<file>-wal` when `readdirSync` saw it (or when `file` is a symlink whose real `-wal` may live alongside target).
      if (dirNames.has(`${file}-wal`) || isSymlink) {
        let wStat = null;
        if (dirNames.has(`${file}-wal`)) {
          try {
            wStat = statSync(`${fullPath}-wal`);
          } catch (err) {
            if (err.code !== 'ENOENT') complete = false;
          }
        }
        if (!wStat && isSymlink) {
          try {
            const realTarget = resolvedRealFile || realpathSync.native(fullPath);
            wStat = statSync(`${realTarget}-wal`);
          } catch (err) {
            if (err.code !== 'ENOENT') complete = false;
          }
        }
        if (wStat) {
          walMtimeMs = wStat.mtimeMs;
          walSize = wStat.size;
        }
      }

      const birthtimeMs = stat.birthtimeMs > 0 ? stat.birthtimeMs : 0;
      const mtimeMs = stat.mtimeMs;
      const cached = prevCache[fullPath];
      const cacheSourceMatches = Boolean(
        cached &&
          Array.isArray(cached.entries) &&
          (cached.source
            ? cached.source === fileSource
            : (!isHostedUsageSource(fileSource) || cached.entries.every((item) => item?.source === fileSource))),
      );
      if (
        !forceRead && cached &&
        cached.v === SCAN_CACHE_VERSION &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        (cached.walMtimeMs ?? 0) === walMtimeMs &&
        (cached.walSize ?? 0) === walSize &&
        cacheSourceMatches
      ) {
        prevCacheMeta.set(fullPath, {
          source: cached.source,
          watermark: cached.watermark,
          stepSessionsJson: cached.stepSessions ? JSON.stringify(cached.stepSessions) : '',
        });
        const record = isHostedUsageSource(fileSource)
          ? { ...cached, source: fileSource, entries: [...cached.entries] }
          : { ...cached, source: fileSource };
        nextCache[fullPath] = record;
        cachedDbs += 1;
        record.session = sessionKey(fileSource, file, rootId);
        filesRead.push({ source: fileSource, file, rootId, record, birthtimeMs, mtimeMs, blocked });
        continue;
      }

      const dbEntries = [];
      const fingerprints = [];
      let readOk = false;
      try {
        const readPath = isSymlink ? (resolvedRealFile || realpathSync.native(fullPath)) : fullPath;
        const blobs = activeReader.readStepMetadata(readPath);
        scannedDbs += 1;
        readOk = true;
        for (const blob of blobs) {
          const parsed = parseStepUsageMetadata(blob, { source: fileSource, onUnreadable: () => { readOk = false; complete = false; } });
          if (parsed) {
            dbEntries.push(parsed);
            fingerprints.push(createHash('sha256').update(blob).digest('base64url').slice(0, 22));
          }
        }
      } catch {
        complete = false;
        // Skip locked, partial, or non-conversation DB files safely; keep prior cached entries only if source matches.
        if (cached && Array.isArray(cached.entries) &&
            (cached.source ? cached.source === fileSource : cached.entries.every((item) => item?.source === fileSource))) {
          const record = { ...cached, source: fileSource, entries: [...cached.entries] };
          nextCache[fullPath] = record;
          record.session = sessionKey(fileSource, file, rootId);
          filesRead.push({ source: fileSource, file, rootId, record, birthtimeMs, mtimeMs, blocked });
          continue;
        }
      }

      const record = { v: SCAN_CACHE_VERSION, source: fileSource, mtimeMs: stat.mtimeMs, size: stat.size,
        walMtimeMs, walSize, entries: dbEntries, ...(fingerprints.length ? { fingerprints } : {}),
        ...(cached?.watermark ? { watermark: cached.watermark } : {}) };
      if (readOk) nextCache[fullPath] = record;
      record.session = sessionKey(fileSource, file, rootId);
      filesRead.push({ source: fileSource, file, rootId, record, birthtimeMs, mtimeMs, blocked });
    }
  }

  const nativeCopies = reconcileForkedSteps(filesRead, prevCache, targetRoots);
  // Replay revisits precisely the steps counted for billing, including fork deduplication.
  // Digests are already in the scanner cache; no additional per-step index is persisted here.
  function visitCountedSteps(visit) {
    const counted = (entry, session, file, fingerprint) => {
      if (file.blocked?.some(([start, end]) => entry.ts > start && entry.ts <= end)) return;
      if (sourceFilter === 'all' || entry.source === sourceFilter) visit(entry, session, file, fingerprint);
    };
    for (const file of filesRead) {
      if (file.counted) {
        for (const { entry, session, fingerprint } of file.counted) counted(entry, session, file, fingerprint);
      } else {
        file.record.entries.forEach((entry, i) => counted(entry, file.record.session, file, file.record.fingerprints?.[i]));
      }
    }
  }
  visitCountedSteps(recordEntry);

  let allTimeTokens = 0;
  for (const e of entries) {
    allTimeTokens += (Number(e.input) || 0) + (Number(e.output) || 0) + (Number(e.cacheRead) || 0);
  }

  // A source is exclusively token-verified only if none of its scanned roots relied on unverified trust.
  const pureVerifiedHostedSources = [...verifiedHostedSources].filter((src) => !unverifiedHostedSources.has(src));

  const prevCacheKeys = Object.keys(prevCache);
  const nextCacheKeys = Object.keys(nextCache);
  let cacheDirty = scannedDbs > 0 || !complete || prevCacheKeys.length !== nextCacheKeys.length;
  if (!cacheDirty) {
    for (const k of nextCacheKeys) {
      const snap = prevCacheMeta.get(k);
      const cur = nextCache[k];
      if (
        !snap ||
        cur.source !== snap.source ||
        cur.watermark !== snap.watermark ||
        (cur.stepSessions ? JSON.stringify(cur.stepSessions) : '') !== snap.stepSessionsJson
      ) {
        cacheDirty = true;
        break;
      }
    }
  }

  return {
    supported: true,
    readFailed: !complete,
    complete: complete && readableRoots > 0 && sourceFilter === 'all',
    cacheDirty,
    hostedDiscoverySkipped,
    skippedHostedDbs,
    skippedHostedSources: [...skippedHostedSources].sort(),
    verifiedHostedSources: pureVerifiedHostedSources.sort(),
    reader: activeReader.name,
    entries,
    scannedDbs,
    cachedDbs,
    nativeCopies,
    visitCountedSteps,
    odometer: {
      dbFiles: totalDbFiles,
      allTimeSteps: entries.length,
      allTimeTokens,
    },
    fileSummaries: [...summaries.values()],
    nextCache,
  };
}
