"""Write the small random fixture bundle used by tests and the Docker smoke check."""

from __future__ import annotations

import sys
from pathlib import Path

from hybrid_recsys.serving.fixture import write_fixture_bundle

if __name__ == "__main__":
    manifest = write_fixture_bundle(Path(sys.argv[1]))
    print(manifest["bundle_id"])
