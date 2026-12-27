#!/bin/sh
# Builds the five images of infra/staging/docker-compose.yml from the commit that is checked out, not from
# the files in the folder: a file that is not committed, such as an .env, can never be in one.
#
#   IMAGE_REGISTRY=<host>/<project> IMAGE_TAG=sha-<12> sh deploy/build-images.sh
#
# The base images are pinned by digest in the Dockerfiles; the Trivy scan says when to move to a newer one.
set -eu
: "${IMAGE_REGISTRY:?}" "${IMAGE_TAG:?}"

commit="$(git rev-parse HEAD)"

# build <image> <tree of the build context> [docker build argument]...
build() {
  image="$IMAGE_REGISTRY/cmplus-$1:$IMAGE_TAG"
  tree="$2"
  shift 2
  echo "Building $image"
  # A file and not a pipe: the shell would not notice a git that failed.
  git archive --format=tar --output "$context" "$tree"
  docker build --label org.opencontainers.image.revision="$commit" --tag "$image" "$@" - < "$context"
}

context="$(mktemp)"
today="$(date -u +%Y-%m-%d)"
trap 'rm -f "$context"' EXIT
trap 'exit 143' HUP INT TERM

build api HEAD --file infra/docker/api.Dockerfile --build-arg APP_VERSION="$IMAGE_TAG" --build-arg PACKAGES_AS_OF="$today"
build web HEAD --file infra/docker/web.Dockerfile --build-arg VITE_BUILD_ID="$IMAGE_TAG" --build-arg PACKAGES_AS_OF="$today"
build migrator HEAD --file infra/docker/migrator.Dockerfile
build proxy HEAD --file infra/docker/proxy.Dockerfile --build-arg PACKAGES_AS_OF="$today"
build mssql HEAD:infra/docker/mssql
