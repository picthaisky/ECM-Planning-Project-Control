# infra/docker/proxy.Dockerfile
#
# Caddy with the staging Caddyfile inside. Portainer Community Edition cannot mount a file of the Git
# repository into a container of a stack, so the file has to be part of the image. Build context is the
# REPO ROOT.
#
#   caddy:2.11-alpine -> sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
FROM caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# The day of the build (deploy/build-images.sh): a cached layer would keep old packages.
ARG PACKAGES_AS_OF=""
RUN apk upgrade --no-cache
COPY infra/staging/Caddyfile /etc/caddy/Caddyfile
# A mistake in the Caddyfile fails the build, not the deployment.
RUN OUTER_PROXY_CIDR=127.0.0.1/32 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

# It listens on 8080 and keeps no state: TLS ends at the proxy in front of this stack.
ENV XDG_CONFIG_HOME=/tmp/caddy-config XDG_DATA_HOME=/tmp/caddy-data
USER nobody
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://127.0.0.1:8080/ || exit 1
