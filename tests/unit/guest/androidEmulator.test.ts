import { describe, expect, it } from 'vitest';
import { detachAvdConfig, relocateAvdIni } from '../../guest/android/emulator';

describe('the throwaway copy of a virtual device', () => {
  it('points at its own directory and no longer at the original', () => {
    const ini =
      'avd.ini.encoding=UTF-8\r\npath=C:\\Users\\me\\.android\\avd\\Pixel_6.avd\r\n' +
      'path.rel=avd\\Pixel_6.avd\r\ntarget=android-35\r\n';
    expect(relocateAvdIni(ini, 'C:\\copy\\Pixel_6.avd')).toBe(
      'avd.ini.encoding=UTF-8\ntarget=android-35\npath=C:\\copy\\Pixel_6.avd\n',
    );
  });

  it("does not use the original's disks, and keeps the rest of its definition", () => {
    const config =
      'disk.dataPartition.path=C:\\mine\\userdata.img\ndisk.dataPartition.size=10G\n' +
      'sdcard.path=C:\\mine\\sdcard.img\nsdcard.size=512 MB\nhw.device.name=pixel_6\n';
    expect(detachAvdConfig(config)).toBe(
      'disk.dataPartition.size=10G\nsdcard.size=512 MB\nhw.device.name=pixel_6\n',
    );
  });
});
