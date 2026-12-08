import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { envParent } from '../../testEnvRoot';
import { findAndroidSdk } from './sdk';

export const FIXTURE_PACKAGE = 'org.susentorno.adbfixture';

/** An application with no code and no resources: all the test needs is for it to install. */
const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${FIXTURE_PACKAGE}" android:versionCode="1" android:versionName="1.0">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="35" />
  <application android:hasCode="false" />
</manifest>
`;

/**
 * Builds and signs the test APK with the installed SDK and a throwaway key. Returns its
 * bytes and leaves no file, so that the copy the caller puts in the guest is the only one.
 */
export async function buildFixtureApk(): Promise<Buffer> {
  const sdk = findAndroidSdk();
  mkdirSync(envParent, { recursive: true });
  const directory = mkdtempSync(join(envParent, 'android-apk-'));
  const file = (name: string) => join(directory, name);
  try {
    writeFileSync(file('AndroidManifest.xml'), MANIFEST);
    await execa(sdk.aapt2, [
      ...['link', '-I', sdk.androidJar, '--manifest', file('AndroidManifest.xml')],
      ...['-o', file('linked.apk')],
    ]);
    await execa(sdk.zipalign, ['4', file('linked.apk'), file('aligned.apk')]);
    await execa(sdk.keytool, [
      ...['-genkeypair', '-keystore', file('key.p12'), '-storepass', 'fixture'],
      ...['-alias', 'fixture', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '2'],
      ...['-dname', 'CN=susentorno-test'],
    ]);
    await execa(sdk.java, [
      ...['-jar', sdk.apksignerJar, 'sign', '--ks', file('key.p12'), '--ks-pass', 'pass:fixture'],
      ...['--out', file('signed.apk'), file('aligned.apk')],
    ]);
    return readFileSync(file('signed.apk'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
