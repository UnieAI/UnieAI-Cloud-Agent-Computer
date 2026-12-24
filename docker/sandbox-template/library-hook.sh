#!/bin/sh
# Lets a sandbox image use the shared library that CAC may mount at /opt/cac-library
# (docs/shared-library-store.md). Without that mount it changes nothing. Run it as root
# while building the image, together with:
#   ENV NODE_PATH=/opt/cac-library/node/node_modules \
#       PATH=$PATH:/opt/cac-library/python/bin:/opt/cac-library/node/node_modules/.bin
set -eu

# Debian's /etc/profile resets PATH in login shells, which is how sandboxes run commands.
echo 'export PATH="$PATH:/opt/cac-library/python/bin:/opt/cac-library/node/node_modules/.bin"' > /etc/profile.d/cac-library.sh

# Order: the user's own packages, the shared library, the image's packages. A venv sees none of it.
if command -v python3 >/dev/null; then
  site="$(python3 -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"
  mkdir -p "$site"
  cat > "$site/cac-library.pth" <<'PTH'
import os, sys, sysconfig; p="/opt/cac-library/python"; d=sysconfig.get_path("purelib"); sys.path.insert(sys.path.index(d), p) if os.path.isdir(p) and sys.prefix == sys.base_prefix and d in sys.path and p not in sys.path else None
PTH
fi
