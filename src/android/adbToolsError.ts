/** Docker, Platform-Tools, or the ADB image needs the operator; commands print the message as it is. */
export class AdbToolsError extends Error {}

/** The ADB image is not in Docker. No retry brings it back: `android-setup` builds it. */
export class AdbImageMissingError extends AdbToolsError {}
