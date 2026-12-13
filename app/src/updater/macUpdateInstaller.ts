import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

/**
 * macOS update installation for builds that are not signed with a
 * Developer ID certificate.
 *
 * electron-updater delegates macOS installs to Squirrel.Mac (ShipIt), which
 * validates the downloaded bundle against the running app's designated
 * requirement. For an unsigned or ad-hoc-signed bundle that requirement is
 * pinned to the exact build that is running, so ShipIt always rejects the
 * update ("Code signature ... did not pass validation"). VectorDBZ releases
 * are not Developer ID signed (see the macOS note in README.md), so
 * `quitAndInstall()` can never succeed on macOS today.
 *
 * This module implements the fallback: a small detached shell script that
 * waits for the app to quit, extracts the already verified update zip,
 * swaps the app bundle (keeping a backup so a failed copy restores the old
 * bundle), clears quarantine attributes and relaunches the new version.
 * The zip is the file electron-updater downloaded and SHA512-verified
 * before emitting `update-downloaded`, so integrity checking is unchanged.
 * If a future release is Developer ID signed, `isDeveloperIdSigned` lets
 * the caller prefer the standard `quitAndInstall()` path instead.
 */

/**
 * Directory name electron-updater uses under ~/Library/Caches on macOS.
 * Must match `updaterCacheDirName` in app-update.yml (without it,
 * electron-updater falls back to the app name and logs an error).
 */
export const UPDATER_CACHE_DIR_NAME = 'VectorDBZ';

export interface MacInstallPlan {
  /** Absolute path of the installed bundle, e.g. /Applications/VectorDBZ.app */
  appBundlePath: string;
  /** Absolute path of the downloaded (and checksum-verified) update zip. */
  zipPath: string;
  /** Scratch directory the script extracts the zip into. */
  stagingDir: string;
  /** PID of the running app; the script waits for it to exit. */
  pidToWait: number;
  /** File the detached script appends its log output to. */
  logFilePath: string;
}

export interface CodesignDetails {
  identifier: string | null;
  authorities: string[];
  teamIdentifier: string | null;
  signature: string | null;
}

/** POSIX single-quote a value for safe embedding in a shell script. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Derive the .app bundle path from the main executable path of a packaged
 * app (`.../VectorDBZ.app/Contents/MacOS/VectorDBZ`). Returns null when the
 * path does not have that shape (dev builds, translocated apps, ...).
 */
export function getAppBundlePath(execPath: string): string | null {
  const parts = path.resolve(execPath).split(path.sep);
  // [..., '<name>.app', 'Contents', 'MacOS', '<executable>']
  if (parts.length < 4) return null;
  const [bundleName, contents, macos] = parts.slice(-4, -1);
  if (!bundleName.endsWith('.app') || contents !== 'Contents' || macos !== 'MacOS') {
    return null;
  }
  return parts.slice(0, -3).join(path.sep) || path.sep;
}

/** ~/Library/Caches/<UPDATER_CACHE_DIR_NAME>/pending on macOS. */
export function getPendingUpdateDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, 'Library', 'Caches', UPDATER_CACHE_DIR_NAME, 'pending');
}

/**
 * Find the update zip electron-updater left in its pending cache. When a
 * version is given, a zip for that version is preferred; otherwise the most
 * recently modified zip wins. Returns null when nothing usable is there.
 */
export function findPendingUpdateZip(pendingDir: string, version?: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pendingDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.zip'))
    .map((entry) => {
      const fullPath = path.join(pendingDir, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { fullPath, name: entry.name, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (candidates.length === 0) return null;
  if (version) {
    const match = candidates.find((candidate) => candidate.name.includes(`-${version}.zip`));
    if (match) return match.fullPath;
  }
  return candidates[0].fullPath;
}

export function parseCodesignDetails(output: string): CodesignDetails {
  const details: CodesignDetails = {
    identifier: null,
    authorities: [],
    teamIdentifier: null,
    signature: null,
  };

  for (const line of output.split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    switch (key) {
      case 'Identifier':
        details.identifier = value;
        break;
      case 'Authority':
        details.authorities.push(value);
        break;
      case 'TeamIdentifier':
        details.teamIdentifier = value === 'not set' || value === '' ? null : value;
        break;
      case 'Signature':
        details.signature = value;
        break;
      default:
        break;
    }
  }
  return details;
}

/**
 * True only for a bundle signed with an Apple Developer ID certificate.
 * Ad-hoc signed bundles (`Signature=adhoc`, no team) do not satisfy
 * ShipIt validation for a later build and must use the manual installer.
 */
export function isDeveloperIdSigned(details: CodesignDetails | null): boolean {
  if (!details) return false;
  return (
    details.authorities.some((authority) => authority.startsWith('Developer ID Application')) &&
    details.teamIdentifier !== null &&
    details.signature !== 'adhoc'
  );
}

type CodesignRunner = (bundlePath: string) => Promise<string>;

const defaultCodesignRunner: CodesignRunner = async (bundlePath) => {
  const { stderr } = await promisify(execFile)('codesign', ['-dv', '--verbose=4', bundlePath]);
  // `codesign -dv` reports through stderr.
  return stderr;
};

/**
 * Inspect the installed bundle's signature. Returns null when codesign
 * cannot run or the bundle is not signed at all; callers should treat null
 * as "not Developer ID signed".
 */
export async function getCodesignDetails(
  bundlePath: string,
  runCodesign: CodesignRunner = defaultCodesignRunner,
): Promise<CodesignDetails | null> {
  try {
    return parseCodesignDetails(await runCodesign(bundlePath));
  } catch {
    return null;
  }
}

/**
 * Build the detached install script. Every user-controlled path is single
 * quoted, the current bundle is moved aside before the new one is copied
 * in, and a failed copy restores the previous bundle.
 */
export function buildMacInstallScript(plan: MacInstallPlan): string {
  return [
    '#!/bin/sh',
    'set -u',
    `APP_BUNDLE=${shellQuote(plan.appBundlePath)}`,
    `ZIP_PATH=${shellQuote(plan.zipPath)}`,
    `STAGING_DIR=${shellQuote(plan.stagingDir)}`,
    `PID_TO_WAIT=${plan.pidToWait}`,
    `LOG_FILE=${shellQuote(plan.logFilePath)}`,
    'exec >>"$LOG_FILE" 2>&1',
    'echo "--- VectorDBZ macOS update install ---"',
    'echo "app=$APP_BUNDLE"',
    'echo "zip=$ZIP_PATH"',
    'echo "waiting for pid $PID_TO_WAIT to exit"',
    '',
    '# Wait for the running app to exit before touching its bundle.',
    'WAITED=0',
    'while kill -0 "$PID_TO_WAIT" 2>/dev/null; do',
    '  sleep 0.2',
    '  WAITED=$((WAITED + 1))',
    '  if [ "$WAITED" -gt 300 ]; then',
    '    echo "timed out waiting for the app to exit, aborting"',
    '    exit 1',
    '  fi',
    'done',
    '',
    'rm -rf "$STAGING_DIR"',
    'mkdir -p "$STAGING_DIR" || { echo "failed to create staging dir"; exit 1; }',
    '',
    'if ! ditto -x -k "$ZIP_PATH" "$STAGING_DIR"; then',
    '  echo "failed to extract the update zip"',
    '  exit 1',
    'fi',
    '',
    '# The release zip contains a single .app bundle, possibly wrapped in a folder.',
    'NEW_APP=""',
    'for candidate in "$STAGING_DIR"/*.app "$STAGING_DIR"/*/*.app; do',
    '  if [ -d "$candidate" ]; then NEW_APP="$candidate"; break; fi',
    'done',
    'if [ -z "$NEW_APP" ] || [ ! -f "$NEW_APP/Contents/Info.plist" ] || [ ! -d "$NEW_APP/Contents/MacOS" ]; then',
    '  echo "update zip does not contain a valid app bundle, aborting"',
    '  exit 1',
    'fi',
    '',
    '# Move the current bundle aside (same-volume rename), install the new one,',
    '# and restore the old bundle if the copy fails.',
    'BACKUP_APP="${APP_BUNDLE}.backup-$$"',
    'if ! mv "$APP_BUNDLE" "$BACKUP_APP"; then',
    '  echo "failed to move the current app bundle aside"',
    '  exit 1',
    'fi',
    'if ! ditto "$NEW_APP" "$APP_BUNDLE"; then',
    '  echo "failed to install the new bundle, restoring the previous version"',
    '  rm -rf "$APP_BUNDLE"',
    '  mv "$BACKUP_APP" "$APP_BUNDLE" || true',
    '  exit 1',
    'fi',
    '',
    '# Clear quarantine attributes so Gatekeeper does not block the relaunch.',
    'xattr -cr "$APP_BUNDLE" 2>/dev/null || true',
    '',
    'rm -rf "$BACKUP_APP"',
    'rm -rf "$STAGING_DIR"',
    'echo "update installed, relaunching"',
    'open "$APP_BUNDLE"',
    '',
  ].join('\n');
}

/**
 * Guardrails before a detached script is allowed to replace the installed
 * bundle. Throws with a user-facing message when the plan is unsafe or
 * incomplete; the caller should surface it instead of quitting the app.
 */
export function validateMacInstallPlan(plan: MacInstallPlan): void {
  if (!path.isAbsolute(plan.appBundlePath) || !plan.appBundlePath.endsWith('.app')) {
    throw new Error(`Invalid app bundle path: ${plan.appBundlePath}`);
  }
  if (!fs.existsSync(path.join(plan.appBundlePath, 'Contents', 'Info.plist'))) {
    throw new Error(`Installed app bundle not found at ${plan.appBundlePath}`);
  }
  if (!path.isAbsolute(plan.zipPath) || !plan.zipPath.toLowerCase().endsWith('.zip')) {
    throw new Error(`Invalid update zip path: ${plan.zipPath}`);
  }
  if (!fs.existsSync(plan.zipPath)) {
    throw new Error(`Downloaded update not found at ${plan.zipPath}`);
  }
  if (
    !path.isAbsolute(plan.stagingDir) ||
    !path.basename(plan.stagingDir).startsWith('vectordbz-update-')
  ) {
    throw new Error(`Invalid staging directory: ${plan.stagingDir}`);
  }
  if (!Number.isInteger(plan.pidToWait) || plan.pidToWait <= 0) {
    throw new Error(`Invalid pid to wait for: ${plan.pidToWait}`);
  }
}

/** Assemble a plan for the currently running packaged app. */
export function resolveMacInstallPlan(input: {
  execPath: string;
  zipPath: string;
  pid: number;
  tmpDir?: string;
}): MacInstallPlan {
  // A quarantined app may run from a read-only translocated copy; replacing
  // that copy would fail, so route the user to a manual install instead.
  if (input.execPath.includes('AppTranslocation')) {
    throw new Error(
      'The app is running from a quarantined location and cannot update itself. ' +
        'Please download the latest version from the releases page and replace the app manually.',
    );
  }
  const appBundlePath = getAppBundlePath(input.execPath);
  if (!appBundlePath) {
    throw new Error(
      'Could not determine the installed app bundle path. ' +
        'Please download the latest version from the releases page and replace the app manually.',
    );
  }
  const tmpDir = input.tmpDir ?? os.tmpdir();
  return {
    appBundlePath,
    zipPath: input.zipPath,
    stagingDir: path.join(tmpDir, `vectordbz-update-${input.pid}-${Date.now()}`),
    pidToWait: input.pid,
    logFilePath: path.join(tmpDir, 'vectordbz-update.log'),
  };
}

interface SpawnLike {
  unref: () => void;
}

export interface InstallMacUpdateDeps {
  writeFile: (filePath: string, contents: string) => void;
  spawnDetached: (scriptPath: string) => SpawnLike;
}

const defaultDeps: InstallMacUpdateDeps = {
  writeFile: (filePath, contents) => fs.writeFileSync(filePath, contents),
  spawnDetached: (scriptPath) => {
    const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' });
    child.unref();
    return child;
  },
};

/**
 * Write the install script next to the staging dir (never inside it, the
 * script deletes the staging dir) and launch it detached so it survives
 * the app quitting. The caller is responsible for quitting the app right
 * after this resolves.
 */
export function installMacUpdate(
  plan: MacInstallPlan,
  deps: InstallMacUpdateDeps = defaultDeps,
): void {
  validateMacInstallPlan(plan);
  const scriptPath = path.join(
    path.dirname(plan.stagingDir),
    `vectordbz-update-${plan.pidToWait}.sh`,
  );
  deps.writeFile(scriptPath, buildMacInstallScript(plan));
  deps.spawnDetached(scriptPath);
}
