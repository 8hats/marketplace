"""8Hats Checkup: the command a person's AI agent runs, for example `python3 checkup.py next`.

The steps are in AGENT-INSTRUCTIONS.md. The code lives in diagnose.py and the modules next to it; this file only starts it.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import diagnose  # noqa: E402

if __name__ == '__main__':
    diagnose.main()
