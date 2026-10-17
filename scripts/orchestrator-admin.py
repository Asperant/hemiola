#!/usr/bin/python3 -I
"""Root-owned fixed-function backend; install outside all user-writable trees."""
import errno
import fcntl
import json
import os
import signal
import stat
import subprocess
import sys
import time

PACKAGES = ("build-essential", "python3", "git", "pkg-config", "libsecret-1-0")
ENVIRONMENT = {
    "PATH": "/usr/sbin:/usr/bin:/sbin:/bin",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
    "DEBIAN_FRONTEND": "noninteractive",
    "HOME": "/root",
}
LOCK_PATH = "/run/lock/ai-orchestrator-admin.lock"


def emit(status, operation, code=0, **metadata):
    print(json.dumps({"apiVersion": 1, "status": status, "operation": operation, **metadata}), flush=True)
    return code


def install_build_dependencies():
    descriptor = None
    try:
        descriptor = os.open(LOCK_PATH, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
            return emit("BLOCKED", "install-build-deps", 1, reason="Unsafe admin lock metadata")
        deadline = time.monotonic() + 5
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EACCES):
                    raise
                if time.monotonic() >= deadline:
                    return emit("BLOCKED", "install-build-deps", 75, reason="Another admin operation holds the lock")
                time.sleep(0.1)
        arguments = ["/usr/bin/apt-get", "-o", "DPkg::Lock::Timeout=60", "-o", "Acquire::Retries=1", "--yes", "--no-install-recommends", "install", *PACKAGES]
        # Discard arbitrary package-manager output; only fixed metadata is returned.
        process = subprocess.Popen(arguments, cwd="/", env=ENVIRONMENT, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True)
        try:
            result = process.wait(timeout=900)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            return emit("BLOCKED", "install-build-deps", 124, reason="Package operation timed out; administrator must inspect dpkg state before retry")
        if result != 0:
            return emit("BLOCKED", "install-build-deps", 1, reason="Fixed package installation failed", exitCode=result, packages=PACKAGES)
        return emit("VERIFIED", "install-build-deps", packages=PACKAGES, exitCode=0)
    except OSError:
        return emit("BLOCKED", "install-build-deps", 1, reason="Admin operation could not start safely")
    finally:
        if descriptor is not None:
            os.close(descriptor)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("doctor", "install-build-deps"):
        return emit("BLOCKED", None, 64, reason="Exactly one supported operation is required")
    operation = sys.argv[1]
    if os.geteuid() != 0:
        return emit("BLOCKED", operation, 77, reason="Root authorization required", root=False)
    if operation == "doctor":
        return emit("VERIFIED", operation, root=True)
    return install_build_dependencies()


if __name__ == "__main__":
    sys.exit(main())
