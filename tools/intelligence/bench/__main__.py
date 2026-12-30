"""Package entrypoint for `python3 -m bench`."""

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
