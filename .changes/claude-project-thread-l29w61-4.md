---
package: patch
---

- The file store's writes no longer change how the host process handles signals. write-file-atomic listened for SIGTERM, SIGINT and SIGHUP during each write, and removing its last listener sent each signal back to Node's default handling, so in an Electron main process the first save ended Chromium's graceful quit on SIGTERM (a Linux logout or shutdown then killed the app at once). Writes now go through the package's own atomic write (a new temporary file beside the target, fsync, rename), and the package has no runtime dependencies. A temporary file keeps the `<file>.<digits>` shape a store clears when it opens.
