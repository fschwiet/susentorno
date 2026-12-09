// The fixed programs that run in the ADB image are plain JavaScript, so that the image
// needs no build step. These describe what the tests import from them.
declare module '*/android-adb/usbSysfs.mjs' {
  export function listUsbDevices(
    root?: string,
    options?: { interfaceSeparator?: string },
  ): {
    serial: string | null;
    vendorId: string | null;
    productId: string | null;
    node: string;
    hasAdbInterface: boolean;
  }[];
}

declare module '*/android-adb/usbWatch.mjs' {
  export interface Watch {
    serial: string;
    node: string;
    root: string;
    intervalMs: number;
  }
  export function parseWatchArguments(args: (string | undefined)[]): Watch | null;
  export function watchDevice(
    watch: Watch,
    io: {
      stdin: NodeJS.ReadableStream;
      stdout: { write(text: string, callback?: () => void): unknown };
      exit(code: number): void;
      every?(callback: () => void, ms: number): () => void;
    },
  ): void;
}

declare module '*/android-adb/grantNode.mjs' {
  export class GrantError extends Error {}
  export function grantNode(
    gid: string | undefined,
    path?: string,
    fs?: {
      lstatSync(path: string): {
        isCharacterDevice(): boolean;
        rdev: number;
        uid: number;
        gid: number;
        mode: number;
      };
      chownSync(path: string, uid: number, gid: number): void;
      chmodSync(path: string, mode: number): void;
    },
  ): void;
}
