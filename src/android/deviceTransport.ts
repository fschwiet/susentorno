import type { Duplex } from 'node:stream';

/** One device node for the container, and the group its non-root user opens it through. */
export interface DeviceNodeGrant {
  node: string;
  groupId: number;
}

/** What a transport may do with the running container: run a fixed program in it. */
export type OpenContainerProgram = (program: readonly string[]) => Duplex;

/**
 * The assigned device, found and held for one container. It is used once: after
 * `lost` settles the container is discarded, and a new one starts from a new
 * acquisition, so a grant never outlives the device it was made for.
 */
export interface AcquiredDevice {
  /** Absent when the device needs no node, as an emulator does. */
  grant?: DeviceNodeGrant;
  /** Called once, when the container's ADB server is answering. */
  connect(openProgram: OpenContainerProgram): void;
  /** Resolves with the reason when the device goes away. Never rejects. */
  lost: Promise<string>;
  /** Lets go of the device. Safe to call at any time, and more than once. */
  release(): Promise<void>;
}

/** How the assigned device reaches the container. The server, host relay, and confinement do not depend on it. */
export interface DeviceTransport {
  /** Throws DeviceUnavailableError when the assigned device is not there. */
  acquire(): Promise<AcquiredDevice>;
}

/** The assigned device is absent, which is expected and is not a fault in the service. */
export class DeviceUnavailableError extends Error {}
