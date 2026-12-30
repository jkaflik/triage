"""Test package bootstrap ensuring standalone topology package imports cleanly."""

from __future__ import annotations

import sys
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)
