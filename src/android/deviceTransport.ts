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
  /**
   * Called once, when the container's ADB server is answering. Guests are served only
   * after it returns. A device that cannot be shown to be the assigned one, or whose node
   * the container cannot open, rejects it, and the container is then discarded.
   */
  connect(openProgram: OpenContainerProgram): void | Promise<void>;
  /** Resolves with the reason when the device goes away. Never rejects. */
  lost: Promise<string>;
  /** Lets go of the device. Safe to call at any time, and more than once. */
  release(): Promise<void>;
}

/** How the assigned device reaches the container. The server, host relay, and confinement do not depend on it. */
export interface DeviceTransport {
  /**
   * Throws DeviceUnavailableError when the assigned device is not there, and
   * DeviceUnverifiedError when what is there may not be it. Both leave nothing held, are
   * tried again for as long as it takes, and never count as a failure. Any other error does.
   */
  acquire(): Promise<AcquiredDevice>;
}

/**
 * The assigned device is absent, which is expected and is not a fault in the service.
 * `action` replaces the usual next step in the report, for the rare absence that
 * reconnecting does not fix.
 */
export class DeviceUnavailableError extends Error {
  readonly action?: string;

  constructor(message: string, options?: ErrorOptions & { action?: string }) {
    super(message, options);
    this.action = options?.action;
  }
}

/** Something is connected, but it could not be shown to be the assigned device. */
export class DeviceUnverifiedError extends DeviceUnavailableError {}

/**
 * The device is there but could not be attached for a reason that neither its absence nor
 * another program holding it explains. It is a fault in the service, and names itself as one.
 */
export class DeviceAttachError extends Error {}
