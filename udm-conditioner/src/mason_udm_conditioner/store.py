"""Small JSON files under the state directory, readable only by their owner.

The service and the command line (pairing-key, --new-key) share these files, so the service reads
them on every request instead of caching them: a key made by --new-key takes effect at once.
"""
import json
import os

DEFAULT_STATE_DIR = "/persistent/mason-udm-conditioner/state"


class Store:
    def __init__(self, directory=DEFAULT_STATE_DIR):
        self.directory = directory

    def path(self, name):
        return os.path.join(self.directory, name)

    def read(self, name):
        """The file's object, or None when it does not exist."""
        try:
            with open(self.path(name)) as f:
                data = json.load(f)
        except FileNotFoundError:
            return None
        except ValueError as e:
            raise ValueError(f"{self.path(name)} is not valid JSON: {e}")
        if not isinstance(data, dict):
            raise ValueError(f"{self.path(name)} does not hold a JSON object")
        return data

    def write(self, name, data):
        """Replace the file atomically. It is created 0600 and never readable by anyone else, even
        for a moment, since it holds key material."""
        os.makedirs(self.directory, mode=0o700, exist_ok=True)
        os.chmod(self.directory, 0o700)
        final = self.path(name)
        tmp = f"{final}.{os.getpid()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w") as f:
                fd = None
                json.dump(data, f, indent=2)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, final)
        except BaseException:
            if fd is not None:
                os.close(fd)
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise

    def delete(self, name):
        try:
            os.unlink(self.path(name))
        except FileNotFoundError:
            pass
