"""One-time installer command. No HTTP route can create an administrator."""
from __future__ import annotations

import argparse
import os
from getpass import getpass
from pathlib import Path

from . import catalog, sessions


def main(login: str) -> None:
    path = Path(os.environ.get("STORY_CATALOG", ""))
    if not path.is_absolute():
        raise SystemExit("Set STORY_CATALOG to an absolute path in a private directory.")
    password = getpass("Administrator password: ")
    if password != getpass("Confirm password: "):
        raise SystemExit("Passwords did not match.")
    catalog.migrate(path)
    try:
        sessions.bootstrap(path, login, password)
    except (ValueError, PermissionError) as exc:
        raise SystemExit(str(exc)) from None


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("login")
    os.umask(0o077)
    main(parser.parse_args().login)
