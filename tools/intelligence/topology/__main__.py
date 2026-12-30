"""Module entrypoint for `python3 -m tools.intelligence.topology` and direct directory execution."""

from __future__ import annotations

import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from topology.cli import main
else:
    from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
