#!/bin/sh
# The check an image passes before it is pushed: scripts/scan.sh pensiero/onki:<tag>
#
# Stops on anything that has a fix, in the npm packages or in the image, because
# a known hole with a patch available is a choice. What has no fix yet is listed
# and does not stop the release; DECISIONS.md §23 says why each one is there, so
# a name that is not in that table is new and wants reading.
set -eu
image=${1:?usage: scripts/scan.sh <image>}
cd "$(dirname "$0")/.."

# OrbStack's socket is not where trivy looks for Docker's.
if [ -z "${DOCKER_HOST:-}" ] && [ -S "$HOME/.orbstack/run/docker.sock" ]; then
  export DOCKER_HOST="unix://$HOME/.orbstack/run/docker.sock"
fi

echo "== npm packages, build tools included"
npm audit

echo "== $image: everything high or critical"
trivy image --quiet --table-mode detailed --scanners vuln,secret --severity HIGH,CRITICAL "$image"

echo "== $image: anything with a fix, at any severity"
trivy image --quiet --table-mode detailed --scanners vuln --ignore-unfixed --exit-code 1 "$image"
echo "Nothing left that has a fix."
