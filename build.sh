#!/bin/sh
set -e
git ls-remote --exit-code https://github.com/li0934/gig-release-artifact-publish-test refs/heads/build-ok
mkdir -p dist
echo "artifact" > dist/app.txt
