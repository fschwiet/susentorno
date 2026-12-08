# The ADB server's image. android-setup builds it from a directory that holds these
# files and the two members of the pinned Linux Platform-Tools it needs.
#
# The base has glibc and Node, and no shell or package manager. No step runs a command.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:205ca5a5517c7c6177471aa27774daa918e87e291796688877eded3b01e3f8b6
# The mode also applies to the directories COPY creates, so it needs the execute bit.
COPY --chmod=0555 platform-tools/adb /opt/adb/adb
COPY --chmod=0555 platform-tools/lib64/libc++.so /opt/adb/lib64/libc++.so
COPY --chmod=0555 serverRelay.mjs emulatorRelay.mjs usbSysfs.mjs usbDevices.mjs usbWatch.mjs grantNode.mjs /opt/susentorno/
USER 65532:65532
ENTRYPOINT ["/opt/adb/adb", "-L", "localfilesystem:/run/adb/server.sock", "server", "nodaemon"]
