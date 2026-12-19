"""8Hats AI Executive Checkup: the command a person's AI agent runs, for example `python3 checkup.py next`.

The steps are in AGENT-INSTRUCTIONS.md. The code lives in diagnose.py and the modules next to it; this file only starts it.
"""
import sys

sys.dont_write_bytecode = True     # 7.25: no __pycache__ in the package folder, also when started without -B
from pathlib import Path  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))

import diagnose  # noqa: E402

if __name__ == '__main__':
    if len(sys.argv) >= 2 and sys.argv[1] == 'inspect':
        import schema_flow
        raise SystemExit(schema_flow.cli(sys.argv[2:]))
    diagnose.main()
