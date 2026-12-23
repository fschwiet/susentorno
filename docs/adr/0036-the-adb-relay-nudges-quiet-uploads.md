# The ADB relay nudges quiet uploads

`usbipd-win` loses the zero-length USB packet that must end a payload of whole USB packets ([usbipd-win #924](https://github.com/dorssel/usbipd-win/issues/924)). The phone then waits for the rest of the payload, and the upload freezes until any other message reaches the phone. So when an upload through the **ADB service** goes quiet, the relay in the ADB container has the ADB server run `exec:true` on the phone, which sends such a message.

## Considered Options

- **Wait for a fix in `usbipd-win`.** Rejected for now: in 5.3.0 about four in ten uploads of 4 MB froze.
- **adb's other USB backend (`ADB_LIBUSB`).** Rejected: `ADB_LIBUSB=0` selects the default backend, and upstream reports say both freeze.
- **Make the relay write in sizes that avoid the problem.** Rejected: the ADB server joins and splits what it reads, so the relay does not decide the size of a payload.
- **Patch adb to split such payloads.** Rejected: the image holds Google's pinned release, and susentorno would have to build and maintain its own.

## Consequences

- The relay cannot see whether the phone is waiting, so an upload that is only slow is nudged too. Less than one USB packet cannot freeze, so ordinary requests and typing in a shell are not.
- Remove the nudges once `usbipd-win` delivers the packet.
