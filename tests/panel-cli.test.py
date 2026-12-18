"""Offline CLI tests. Do not call systemd or run the installer as root."""
import errno
import fcntl
import hashlib
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import tempfile
import termios
import time
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def run(*args, input_text=''):
    return subprocess.run(args, cwd=ROOT, input=input_text, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)


def prompt(keys, term='xterm', columns=80):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, columns, 0, 0))
    env = dict(os.environ, TERM=term, NO_COLOR='1')
    script = 'set -eu; source tools/panel-cli.sh; cli_warning "Review" "Test"; cli_confirm "Proceed?"'
    with subprocess.Popen(['bash', '-c', script],
                          cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave) as proc:
        os.close(slave)
        try:
            output = b''
            deadline = time.monotonic() + 4
            while b'[ No ]' not in output and b'[No]' not in output:
                if time.monotonic() > deadline or not select.select([master], [], [], 4)[0]:
                    raise AssertionError(output)
                output += os.read(master, 1024)
            if b'WARNING' not in output or ((b'W   W' in output) != (columns >= 54)):
                raise AssertionError(output)
            if columns < 32 and b'Type Yes [No]' not in output:
                raise AssertionError(output)
            os.write(master, keys)
            # Drain the PTY before waiting. macOS can block on the final flush.
            while time.monotonic() < deadline and select.select([master], [], [], 3)[0]:
                try:
                    if not os.read(master, 1024):
                        break
                except OSError as exc:
                    if exc.errno != errno.EIO:
                        raise
                    break
            return proc.wait(timeout=1)
        finally:
            if proc.poll() is None:
                proc.kill()
            os.close(master)


class PanelCLI(unittest.TestCase):
    def test_interactive_choice(self):
        for keys in [b'\r', b'No\r', b'y\r', b'no \r', b'yes \r', b'\x1b[C\x1b[D\r', b'\x1b', b'\x04']:
            with self.subTest(keys=keys):
                self.assertNotEqual(prompt(keys), 0)
        for keys in [b'Yes\r', b'yes\r', b'\x1b[C\r', b'\x1b[B\r']:
            with self.subTest(keys=keys):
                self.assertEqual(prompt(keys), 0)
        self.assertEqual(prompt(b'Yes\r', 'dumb'), 0)
        self.assertNotEqual(prompt(b'\r', 'dumb'), 0)

    def test_narrow_terminal(self):
        for columns in (24, 40, 53, 54):
            with self.subTest(columns=columns):
                self.assertNotEqual(prompt(b'\r', columns=columns), 0)
                self.assertEqual(prompt(b'Yes\r', columns=columns), 0)

    def test_pipe_cannot_confirm(self):
        for data in ('Yes\n', 'yes\n', ''):
            result = run('bash', '-c', 'source tools/panel-cli.sh; cli_confirm "Proceed?"',
                         input_text=data)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('interactive terminal', result.stdout)

    def test_incomplete_updater(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'upgrade.sh'
            path.write_bytes((ROOT / 'upgrade.sh').read_bytes())
            result = run('bash', str(path), '--verify-only')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('WARNING', result.stdout)
            self.assertIn('tools/', result.stdout)

    def test_legacy_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / 'legacy.zip'
            content = b'VERSION=1.3.2\n'
            digest = hashlib.sha256(content).hexdigest()
            with ZipFile(archive, 'w') as z:
                z.writestr('release/application/VERSION', content)
                z.writestr('release/SHA256SUMS.txt', f'{digest} *application/VERSION\n')
            result = run('bash', 'upgrade.sh', '--source', str(archive), '--verify-only')
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertIn('File check passed', result.stdout)
            with ZipFile(archive, 'a') as z:
                z.writestr('release/application/extra.txt', b'extra')
            result = run('bash', 'upgrade.sh', '--source', str(archive), '--verify-only',
                         input_text='Yes\n')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Unlisted 1', result.stdout)
            self.assertNotIn('Continue with unverified files?', result.stdout)

    def test_help(self):
        for script in ['deploy.sh', 'upgrade.sh', 'uninstall.sh', 'start-panel.sh', 'tools/reissue-root.js']:
            with self.subTest(script=script):
                result = run('node' if script.endswith('.js') else 'bash', script, '--help')
                self.assertEqual(result.returncode, 0, result.stdout)
                self.assertIn('Discord Panel', result.stdout)
                self.assertIn('Usage:', result.stdout)
                self.assertNotIn('\x1b', result.stdout)

    def test_package(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            root = base / 'extract'
            root.mkdir()
            (root / 'VERSION').write_text('VERSION=1.3.2\n')
            server = root / 'server.js'
            server.write_text('original')
            manifest = root / 'SHA256SUMS.txt'
            sums = ''.join(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  ./{f.name}\n'
                           for f in root.iterdir())
            (base / 'SHA256SUMS.txt').write_text(sums)

            def verify(reason=None):
                result = run('bash', 'upgrade.sh', '--source', str(root), '--verify-only')
                if reason:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('WARNING', result.stdout)
                    self.assertIn(reason, result.stdout)
                else:
                    self.assertEqual(result.returncode, 0, result.stdout)
                    self.assertIn('2 files match', result.stdout)

            verify('No regular SHA256SUMS.txt')
            manifest.write_text('')
            verify('no file checksums')
            manifest.write_text('bad hash\n')
            verify('Invalid entry')
            manifest.write_text(sums + sums)
            verify('Duplicate')
            manifest.write_text(sums.replace('./server.js', '../server.js'))
            verify('Invalid path')
            manifest.write_text(sums)
            verify()
            server.write_text('changed')
            verify('Changed 1')
            server.unlink()
            verify('Missing 1')
            server.symlink_to(root / 'VERSION')
            verify('link or special file')
            server.unlink()
            server.write_text('original')
            (root / 'unexpected').touch()
            verify('Unlisted 1')


if __name__ == '__main__':
    unittest.main()
