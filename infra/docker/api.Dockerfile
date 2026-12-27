# infra/docker/api.Dockerfile
#
# Multi-stage build for CMPlus.WebApi (P0-DO-01). Build context is the REPO ROOT
# (see infra/docker/docker-compose.yml), because the solution spans backend/src/CMPlus.*.
# (Backend was moved into backend/ post-Phase-0 to sit alongside web/ and infra/ - the build
# context itself is unaffected, only the paths COPYed out of it below.)
#
# Base images are pinned by digest (not just tag) so a build is byte-for-byte
# reproducible even if the tag is later repointed upstream.
#
#   dotnet/sdk:10.0            -> sha256:20ea3ff66cb468380b277c332b64cf816a385e44179a11f43fbd9385de4b0f60
#   dotnet/aspnet:10.0-alpine  -> sha256:9dd98219c969bce690111b002347724bbcb903c4604ec3bd09b452ed640b816a
#
# ---- Build stage: SDK image compiles + publishes the WebApi -----------------
FROM mcr.microsoft.com/dotnet/sdk:10.0@sha256:20ea3ff66cb468380b277c332b64cf816a385e44179a11f43fbd9385de4b0f60 AS build
WORKDIR /src

# Restore first, copying only project files, so `dotnet restore` is cached across
# builds that only change .cs files (ADR-0001: 4-project Clean Architecture layout).
COPY backend/Directory.Build.props ./
COPY backend/src/CMPlus.Domain/CMPlus.Domain.csproj src/CMPlus.Domain/
COPY backend/src/CMPlus.Application/CMPlus.Application.csproj src/CMPlus.Application/
COPY backend/src/CMPlus.Infrastructure/CMPlus.Infrastructure.csproj src/CMPlus.Infrastructure/
COPY backend/src/CMPlus.WebApi/CMPlus.WebApi.csproj src/CMPlus.WebApi/
RUN dotnet restore src/CMPlus.WebApi/CMPlus.WebApi.csproj

COPY backend/src/ src/
RUN dotnet publish src/CMPlus.WebApi/CMPlus.WebApi.csproj \
        -c Release \
        -o /app/publish \
        --no-restore \
        /p:UseAppHost=false

# ---- Runtime stage: ASP.NET Core runtime only, not the SDK -------------------
# alpine variant chosen over the default/chiseled variants: default (~340MB) alone exceeds
# the 300MB image budget; chiseled has no shell/wget at all so it cannot run a HEALTHCHECK.
FROM mcr.microsoft.com/dotnet/aspnet:10.0-alpine@sha256:9dd98219c969bce690111b002347724bbcb903c4604ec3bd09b452ed640b816a AS final

# Real globalization (ICU), not invariant mode: Thai-first UI needs correct th-TH date/number
# formatting from the API (currency, dates) - see CLAUDE.md conventions.
# The upgrade brings fixes that Alpine has and the pinned base image does not have yet.
# PACKAGES_AS_OF is the day of the build (deploy/build-images.sh): a cached layer would keep old packages.
ARG PACKAGES_AS_OF=""
RUN apk upgrade --no-cache \
    && apk add --no-cache icu-libs tzdata \
    && rm -rf /var/cache/apk/*
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=false

WORKDIR /app
COPY --from=build /app/publish .

# The root of uploaded files and photos (Storage__LocalRootPath). It exists here so that a new volume
# mounted on it belongs to the non-root user below; otherwise it is root's and every upload fails.
RUN install -d -o app -g app -m 0750 /var/cmplus/storage

# What /health/ready reports, and what the deployment waits for (deploy/portainer.mjs wait-healthy).
# Last, so that a new version does not invalidate the layers above.
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION}

# Non-root: the base image ships a pre-created unprivileged "app" user (uid 1654);
# no need to create one ourselves.
USER app

EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://127.0.0.1:8080/health/live || exit 1

ENTRYPOINT ["dotnet", "CMPlus.WebApi.dll"]
