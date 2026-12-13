import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildMacInstallScript,
  findPendingUpdateZip,
  getAppBundlePath,
  getPendingUpdateDir,
  installMacUpdate,
  isDeveloperIdSigned,
  parseCodesignDetails,
  resolveMacInstallPlan,
  shellQuote,
  validateMacInstallPlan,
  type MacInstallPlan,
} from '../macUpdateInstaller';

const adhocCodesignOutput = [
  'Executable=/Applications/VectorDBZ.app/Contents/MacOS/VectorDBZ',
  'Identifier=com.electron.vectordbz',
  'Format=app bundle with Mach-O thin (arm64)',
  'CodeDirectory v=20400 size=1234 flags=0x10002(adhoc,runtime) hashes=8+3 location=embedded',
  'Signature=adhoc',
  'Info.plist=not bound',
  'TeamIdentifier=not set',
  'Sealed Resources version=2 rules=13 files=42',
].join('\n');

const developerIdCodesignOutput = [
  'Executable=/Applications/VectorDBZ.app/Contents/MacOS/VectorDBZ',
  'Identifier=com.electron.vectordbz',
  'Format=app bundle with Mach-O thin (arm64)',
  'CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=8+3 location=embedded',
  'Signature size=1234',
  'Authority=Developer ID Application: Snir Kara (ABC1234567)',
  'Authority=Developer ID Certification Authority',
  'Authority=Apple Root CA',
  'Timestamp=Jun 8, 2026 at 16:04:19',
  'Info.plist=not bound',
  'TeamIdentifier=ABC1234567',
  'Sealed Resources version=2 rules=13 files=42',
].join('\n');

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vectordbz-mac-update-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeInstalledBundle(): string {
  const bundle = path.join(tmpDir, 'Applications', 'VectorDBZ.app');
  fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), '<plist/>');
  return bundle;
}

function makePlan(overrides: Partial<MacInstallPlan> = {}): MacInstallPlan {
  const bundle = makeInstalledBundle();
  const zipPath = path.join(tmpDir, 'pending', 'VectorDBZ-darwin-arm64-0.0.22.zip');
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, 'zip-bytes');
  return {
    appBundlePath: bundle,
    zipPath,
    stagingDir: path.join(tmpDir, 'vectordbz-update-4242-123'),
    pidToWait: 4242,
    logFilePath: path.join(tmpDir, 'vectordbz-update.log'),
    ...overrides,
  };
}

describe('shellQuote', () => {
  it('wraps plain values in single quotes', () => {
    expect(shellQuote('/Applications/VectorDBZ.app')).toBe("'/Applications/VectorDBZ.app'");
  });

  it('escapes embedded single quotes', () => {
    expect(shellQuote(`/tmp/user's app/file.zip`)).toBe(`'/tmp/user'"'"'s app/file.zip'`);
  });
});

describe('getAppBundlePath', () => {
  it('derives the bundle from a packaged executable path', () => {
    expect(getAppBundlePath('/Applications/VectorDBZ.app/Contents/MacOS/VectorDBZ')).toBe(
      '/Applications/VectorDBZ.app',
    );
  });

  it('returns null for paths that are not a packaged app executable', () => {
    expect(getAppBundlePath('/usr/local/bin/vectordbz')).toBeNull();
    expect(getAppBundlePath('/Applications/VectorDBZ.app/Contents/Resources/app.asar')).toBeNull();
    expect(getAppBundlePath('VectorDBZ')).toBeNull();
  });
});

describe('parseCodesignDetails / isDeveloperIdSigned', () => {
  it('parses ad-hoc signed bundles as not Developer ID signed', () => {
    const details = parseCodesignDetails(adhocCodesignOutput);
    expect(details.identifier).toBe('com.electron.vectordbz');
    expect(details.signature).toBe('adhoc');
    expect(details.teamIdentifier).toBeNull();
    expect(isDeveloperIdSigned(details)).toBe(false);
  });

  it('recognizes Developer ID signed bundles with a team identifier', () => {
    const details = parseCodesignDetails(developerIdCodesignOutput);
    expect(details.authorities[0]).toContain('Developer ID Application');
    expect(details.teamIdentifier).toBe('ABC1234567');
    expect(isDeveloperIdSigned(details)).toBe(true);
  });

  it('treats missing codesign output as not signed', () => {
    expect(isDeveloperIdSigned(null)).toBe(false);
    expect(isDeveloperIdSigned(parseCodesignDetails(''))).toBe(false);
  });
});

describe('getPendingUpdateDir / findPendingUpdateZip', () => {
  it('matches the ~/Library/Caches/<name>/pending layout electron-updater uses', () => {
    expect(getPendingUpdateDir('/Users/someone')).toBe(
      path.join('/Users/someone', 'Library', 'Caches', 'VectorDBZ', 'pending'),
    );
  });

  it('prefers the zip for the requested version', () => {
    const pending = path.join(tmpDir, 'pending');
    fs.mkdirSync(pending, { recursive: true });
    const older = path.join(pending, 'VectorDBZ-darwin-arm64-0.0.21.zip');
    const newer = path.join(pending, 'VectorDBZ-darwin-arm64-0.0.22.zip');
    fs.writeFileSync(path.join(pending, 'update-info.json'), '{}');
    fs.writeFileSync(older, 'old');
    fs.writeFileSync(newer, 'new');
    // Make the older version the most recently modified file.
    const now = new Date();
    fs.utimesSync(newer, now, new Date(now.getTime() - 60000));
    fs.utimesSync(older, now, now);

    expect(findPendingUpdateZip(pending, '0.0.22')).toBe(newer);
    expect(findPendingUpdateZip(pending)).toBe(older);
  });

  it('returns null when the pending directory is missing or has no zip', () => {
    expect(findPendingUpdateZip(path.join(tmpDir, 'no-such-dir'))).toBeNull();
    const empty = path.join(tmpDir, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    expect(findPendingUpdateZip(empty)).toBeNull();
  });
});

describe('buildMacInstallScript', () => {
  it('waits for exit, swaps the bundle with rollback and relaunches', () => {
    const script = buildMacInstallScript(makePlan());
    expect(script).toContain('while kill -0 "$PID_TO_WAIT"');
    expect(script).toContain('ditto -x -k "$ZIP_PATH" "$STAGING_DIR"');
    expect(script).toContain('BACKUP_APP="${APP_BUNDLE}.backup-$$"');
    expect(script).toContain('mv "$APP_BUNDLE" "$BACKUP_APP"');
    expect(script).toContain('ditto "$NEW_APP" "$APP_BUNDLE"');
    expect(script).toContain('mv "$BACKUP_APP" "$APP_BUNDLE"');
    expect(script).toContain('xattr -cr "$APP_BUNDLE"');
    expect(script).toContain('open "$APP_BUNDLE"');
  });

  it('quotes paths containing spaces and single quotes', () => {
    const plan = makePlan({
      appBundlePath: path.join(tmpDir, "user's apps", 'VectorDBZ.app'),
    });
    const script = buildMacInstallScript(plan);
    expect(script).toContain(shellQuote(plan.appBundlePath));
    expect(script).not.toContain(`APP_BUNDLE=${plan.appBundlePath}`);
  });
});

describe('validateMacInstallPlan / resolveMacInstallPlan', () => {
  it('accepts a complete plan', () => {
    expect(() => validateMacInstallPlan(makePlan())).not.toThrow();
  });

  it('rejects a zip that does not exist', () => {
    const plan = makePlan({ zipPath: path.join(tmpDir, 'pending', 'missing.zip') });
    expect(() => validateMacInstallPlan(plan)).toThrow(/update not found/i);
  });

  it('rejects a staging dir outside the vectordbz-update naming scheme', () => {
    const plan = makePlan({ stagingDir: path.join(tmpDir, 'important-data') });
    expect(() => validateMacInstallPlan(plan)).toThrow(/staging/i);
  });

  it('rejects a non-positive pid', () => {
    expect(() => validateMacInstallPlan(makePlan({ pidToWait: 0 }))).toThrow(/pid/i);
  });

  it('resolves the plan from the running executable path', () => {
    const zipPath = path.join(tmpDir, 'pending', 'VectorDBZ-darwin-arm64-0.0.22.zip');
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fs.writeFileSync(zipPath, 'zip');
    const plan = resolveMacInstallPlan({
      execPath: path.join(makeInstalledBundle(), 'Contents', 'MacOS', 'VectorDBZ'),
      zipPath,
      pid: 777,
      tmpDir,
    });
    expect(plan.appBundlePath).toBe(path.join(tmpDir, 'Applications', 'VectorDBZ.app'));
    expect(plan.pidToWait).toBe(777);
    expect(plan.stagingDir).toContain('vectordbz-update-777-');
    expect(() => validateMacInstallPlan(plan)).not.toThrow();
  });

  it('throws a user-facing error for a translocated (quarantined) app', () => {
    expect(() =>
      resolveMacInstallPlan({
        execPath:
          '/private/var/folders/xx/AppTranslocation/ABC/d/VectorDBZ.app/Contents/MacOS/VectorDBZ',
        zipPath: path.join(tmpDir, 'x.zip'),
        pid: 1,
        tmpDir,
      }),
    ).toThrow(/quarantined/);
  });

  it('throws a user-facing error when the bundle path cannot be derived', () => {
    expect(() =>
      resolveMacInstallPlan({
        execPath: '/usr/local/bin/vectordbz',
        zipPath: path.join(tmpDir, 'x.zip'),
        pid: 1,
        tmpDir,
      }),
    ).toThrow(/releases page/);
  });
});

describe('installMacUpdate', () => {
  it('writes the script outside staging and spawns it detached', () => {
    const writeFile = vi.fn();
    const spawnDetached = vi.fn(() => ({ unref: vi.fn() }));
    const plan = makePlan();

    installMacUpdate(plan, { writeFile, spawnDetached });

    expect(writeFile).toHaveBeenCalledTimes(1);
    const [scriptPath, contents] = writeFile.mock.calls[0] as [string, string];
    expect(scriptPath).not.toContain(path.basename(plan.stagingDir));
    expect(path.dirname(scriptPath)).toBe(path.dirname(plan.stagingDir));
    expect(contents).toContain('#!/bin/sh');
    expect(contents).toContain(shellQuote(plan.zipPath));
    expect(spawnDetached).toHaveBeenCalledWith(scriptPath);
  });

  it('refuses to spawn when validation fails', () => {
    const writeFile = vi.fn();
    const spawnDetached = vi.fn(() => ({ unref: vi.fn() }));
    const plan = makePlan({ zipPath: path.join(tmpDir, 'pending', 'missing.zip') });

    expect(() => installMacUpdate(plan, { writeFile, spawnDetached })).toThrow();
    expect(writeFile).not.toHaveBeenCalled();
    expect(spawnDetached).not.toHaveBeenCalled();
  });
});
