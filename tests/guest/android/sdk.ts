import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Names the virtual device for the opt-in ADB test. Without it the test is skipped. */
export const ANDROID_AVD_ENV_VAR = 'SUSENTORNO_ANDROID_AVD';

export function requestedAvd(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[ANDROID_AVD_ENV_VAR]?.trim() || undefined;
}

/** Full paths of the installed tools the fixture and its APK need. */
export interface AndroidSdk {
  root: string;
  emulator: string;
  adb: string;
  aapt2: string;
  zipalign: string;
  apksignerJar: string;
  androidJar: string;
  java: string;
  keytool: string;
}

export function findAndroidSdk(env: NodeJS.ProcessEnv = process.env): AndroidSdk {
  const root =
    env.ANDROID_HOME ??
    env.ANDROID_SDK_ROOT ??
    join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Android', 'Sdk');
  const buildTools = newestVersion(join(root, 'build-tools'), '');
  const platform = newestVersion(join(root, 'platforms'), 'android-');
  const jdk = env.JAVA_HOME;
  if (!jdk) {
    throw new Error('JAVA_HOME is not set. Point it at a JDK, which signs the test APK.');
  }
  const sdk = {
    root,
    emulator: join(root, 'emulator', 'emulator.exe'),
    adb: join(root, 'platform-tools', 'adb.exe'),
    aapt2: join(buildTools, 'aapt2.exe'),
    zipalign: join(buildTools, 'zipalign.exe'),
    apksignerJar: join(buildTools, 'lib', 'apksigner.jar'),
    androidJar: join(platform, 'android.jar'),
    java: join(jdk, 'bin', 'java.exe'),
    keytool: join(jdk, 'bin', 'keytool.exe'),
  };
  const missing = Object.values(sdk).filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(
      `These Android SDK or JDK files are missing:\n  ${missing.join('\n  ')}\n` +
        'Install the SDK packages emulator, platform-tools, build-tools, and platforms;android-35, ' +
        'and point ANDROID_HOME and JAVA_HOME at the SDK and a JDK.',
    );
  }
  return sdk;
}

/** Falls back to the bare directory, whose missing files are then reported by path. */
function newestVersion(directory: string, prefix: string): string {
  const versions = (existsSync(directory) ? readdirSync(directory) : [])
    .filter((name) => name.startsWith(prefix) && /^\d+(\.\d+)*$/.test(name.slice(prefix.length)))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  return join(directory, versions.at(-1) ?? '');
}

export interface AvdFiles {
  ini: string;
  config: string;
}

export function findAvd(name: string, env: NodeJS.ProcessEnv = process.env): AvdFiles {
  const home =
    env.ANDROID_AVD_HOME ??
    join(env.ANDROID_USER_HOME ?? env.ANDROID_EMULATOR_HOME ?? join(homedir(), '.android'), 'avd');
  const ini = join(home, `${name}.ini`);
  if (!existsSync(ini)) {
    const found = (existsSync(home) ? readdirSync(home) : [])
      .filter((file) => file.endsWith('.ini'))
      .map((file) => file.slice(0, -'.ini'.length));
    throw new Error(
      `${ANDROID_AVD_ENV_VAR} names '${name}', which is not a virtual device in ${home}. ` +
        `Found: ${found.join(', ') || 'none'}.`,
    );
  }
  const directory = /^path\s*=\s*(.+?)\s*$/m.exec(readFileSync(ini, 'utf8'))?.[1];
  const config = directory && join(directory, 'config.ini');
  if (!config || !existsSync(config)) {
    throw new Error(`The virtual device '${name}' has no config.ini where ${ini} points.`);
  }
  return { ini, config };
}
