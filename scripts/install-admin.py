#!/usr/bin/python3 -I
"""One-time authenticated installation. Never added to the unattended sudo allowlist."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import stat
import subprocess
import sys


def safe_regular(path, mode):
    info = path.lstat()
    return stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_gid == 0 and stat.S_IMODE(info.st_mode) == mode and info.st_nlink == 1


def safe_directory(path):
    info = path.lstat()
    return stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == 0 and not info.st_mode & 0o022


def main():
    if os.geteuid() != 0 or len(sys.argv) != 2:
        raise SystemExit('Authenticated root installation and expected helper SHA256 required')
    source = Path(__file__).with_name('orchestrator-admin.py')
    content = source.read_bytes()
    if hashlib.sha256(content).hexdigest() != sys.argv[1]:
        raise SystemExit('Reviewed helper changed; refusing installation')
    # the account that invoked sudo is the one that gets the narrow rule below (never root)
    name = os.environ.get('SUDO_USER', '')
    if not name or name == 'root':
        raise SystemExit('Run through sudo from the user account that should be allowed to use the admin helper')
    account = pwd.getpwnam(name)
    if account.pw_uid < 1000:
        raise SystemExit('Unexpected local administrator account')
    parent = Path('/usr/local/libexec')
    if not parent.exists():
        parent.mkdir(mode=0o755)
    if not all(safe_directory(path) for path in [Path('/'), Path('/usr'), Path('/usr/local'), parent, Path('/etc'), Path('/etc/sudoers.d')]):
        raise SystemExit('Unsafe helper parent permissions')
    helper = parent / 'orchestrator-admin'
    if helper.exists() or helper.is_symlink():
        if not safe_regular(helper, 0o755) or helper.read_bytes() != content:
            raise SystemExit('Existing admin helper preserved; contents differ')
    else:
        descriptor = os.open(helper, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755)
        with os.fdopen(descriptor, 'wb') as output:
            output.write(content)
        os.chown(helper, 0, 0)
        os.chmod(helper, 0o755)
    rules = ('# Fixed-function AI orchestrator admin backend; no shell or user-writable source allowed.\n'
             f'{account.pw_name} ALL=(root) NOPASSWD: /usr/local/libexec/orchestrator-admin doctor, /usr/local/libexec/orchestrator-admin install-build-deps\n')
    destination = Path(f'/etc/sudoers.d/ai-orchestrator-{account.pw_name}')
    if (destination.exists() or destination.is_symlink()) and (not safe_regular(destination, 0o440) or destination.read_text() != rules):
        raise SystemExit('Existing sudo policy preserved; contents differ')
    temporary = destination.with_name(f'.ai-orchestrator-{account.pw_name}.pending')
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o440)
        with os.fdopen(descriptor, 'w') as output:
            output.write(rules)
        check = subprocess.run(['/usr/sbin/visudo', '-c', '-f', str(temporary)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        if check.returncode:
            raise SystemExit('Candidate sudo policy failed validation')
        os.chmod(temporary, 0o440)
        if not destination.exists():
            os.replace(temporary, destination)
        system_check = subprocess.run(['/usr/sbin/visudo', '-c'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        if system_check.returncode:
            raise SystemExit('System sudo policy validation failed')
        print(json.dumps({'installed': True, 'helper': str(helper), 'sudoers': str(destination), 'visudoVerified': True, 'operations': ['doctor', 'install-build-deps'], 'arbitraryRootCommandsAllowed': False}))
    finally:
        if temporary.exists():
            temporary.unlink()


if __name__ == '__main__':
    main()
