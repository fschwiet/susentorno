import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ANDROID_AVD_ENV_VAR,
  findAndroidSdk,
  findAvd,
  requestedAvd,
} from '../../guest/android/sdk';
import { checkAndroidEmulator } from '../../guest/android/checkAndroidEmulator';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'susentorno-android-sdk-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text = ''): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe('the opt-in variable', () => {
  it('requests nothing when it is unset or blank', () => {
    expect(requestedAvd({})).toBeUndefined();
    expect(requestedAvd({ [ANDROID_AVD_ENV_VAR]: '  ' })).toBeUndefined();
  });

  it('names the virtual device', () => {
    expect(requestedAvd({ [ANDROID_AVD_ENV_VAR]: 'Pixel_6' })).toBe('Pixel_6');
  });

  it('skips the emulator prerequisite when nothing is requested, and says how to ask', async () => {
    const outcome = await checkAndroidEmulator({});
    expect(outcome).toMatchObject({ reason: expect.stringContaining(ANDROID_AVD_ENV_VAR) });
  });
});

describe('findAndroidSdk', () => {
  function installEverything(): NodeJS.ProcessEnv {
    write('sdk/emulator/emulator.exe');
    write('sdk/platform-tools/adb.exe');
    for (const version of ['9.0.0', '34.0.0', '35.0.0']) {
      for (const tool of ['aapt2.exe', 'zipalign.exe', 'lib/apksigner.jar']) {
        write(`sdk/build-tools/${version}/${tool}`);
      }
    }
    write('sdk/platforms/android-9/android.jar');
    write('sdk/platforms/android-35/android.jar');
    write('jdk/bin/java.exe');
    write('jdk/bin/keytool.exe');
    return { ANDROID_HOME: join(root, 'sdk'), JAVA_HOME: join(root, 'jdk') };
  }

  it('uses the newest build tools and platform', () => {
    const sdk = findAndroidSdk(installEverything());
    expect(sdk.aapt2).toBe(join(root, 'sdk/build-tools/35.0.0/aapt2.exe'));
    expect(sdk.androidJar).toBe(join(root, 'sdk/platforms/android-35/android.jar'));
  });

  it('names a missing tool', () => {
    const env = installEverything();
    rmSync(join(root, 'sdk/emulator'), { recursive: true });
    expect(() => findAndroidSdk(env)).toThrow(/emulator\.exe/);
  });

  it('names JAVA_HOME when there is no JDK', () => {
    const env = { ...installEverything(), JAVA_HOME: undefined };
    expect(() => findAndroidSdk(env)).toThrow(/JAVA_HOME/);
  });
});

describe('findAvd', () => {
  it('reads the directory from the ini file', () => {
    write('avd/Pixel_6.ini', `avd.ini.encoding=UTF-8\r\npath=${join(root, 'elsewhere')}\r\n`);
    write('elsewhere/config.ini', 'hw.ramSize=2G\n');
    expect(findAvd('Pixel_6', { ANDROID_AVD_HOME: join(root, 'avd') })).toEqual({
      ini: join(root, 'avd', 'Pixel_6.ini'),
      config: join(root, 'elsewhere', 'config.ini'),
    });
  });

  it('lists what exists when the name is wrong', () => {
    write('avd/Pixel_6.ini', `path=${root}\n`);
    expect(() => findAvd('Pixel_7', { ANDROID_AVD_HOME: join(root, 'avd') })).toThrow(
      /Pixel_7.*Pixel_6/s,
    );
  });
});
