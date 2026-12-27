# infra/docker/migrator.Dockerfile
#
# The EF Core migrations of one release as a self-contained program: the `migrate` service of
# infra/staging/docker-compose.yml. Build context is the REPO ROOT, as for api.Dockerfile, and the
# image has the same tag as the api image built from the same commit.
#
# It applies only what __EFMigrationsHistory does not have yet, so running it again changes nothing.
# The connection string comes from ConnectionStrings__CmPlusDatabase (CmPlusDbContextFactory reads it),
# never from the command line, which `docker inspect` and `ps` would show.
#
#   dotnet/sdk:10.0          -> the digest of api.Dockerfile
#   dotnet/runtime-deps:10.0 -> sha256:14ef568e29509363c849d0817d7cce71220d0c8b14d30911546320c956c09329
FROM mcr.microsoft.com/dotnet/sdk:10.0@sha256:ed034a8bf0b24ded0cbbac07e17825d8e9ebfe21e308191d0f7421eaf5ad4664 AS build
WORKDIR /src
# The version of Microsoft.EntityFrameworkCore.* in CMPlus.Infrastructure.csproj.
RUN dotnet tool install --tool-path /tools dotnet-ef --version 10.0.10

# Restore first, copying only project files, so that it is cached while only .cs files change.
COPY backend/Directory.Build.props ./
COPY backend/src/CMPlus.Domain/CMPlus.Domain.csproj src/CMPlus.Domain/
COPY backend/src/CMPlus.Application/CMPlus.Application.csproj src/CMPlus.Application/
COPY backend/src/CMPlus.Infrastructure/CMPlus.Infrastructure.csproj src/CMPlus.Infrastructure/
RUN dotnet restore src/CMPlus.Infrastructure --runtime linux-x64

COPY backend/src/ src/
# Infrastructure is the startup project too: it references EntityFrameworkCore.Design and holds the
# design-time factory. WebApi has neither (LayeringTests forbids it), so the tool cannot start there.
RUN /tools/dotnet-ef migrations bundle \
        --self-contained -r linux-x64 \
        --configuration Release \
        --project src/CMPlus.Infrastructure \
        --startup-project src/CMPlus.Infrastructure \
        --output /out/efbundle

# Not the alpine or an invariant-globalization image: the bundle is built for glibc, and the SQL
# Server client refuses to run without ICU.
FROM mcr.microsoft.com/dotnet/runtime-deps:10.0@sha256:14ef568e29509363c849d0817d7cce71220d0c8b14d30911546320c956c09329 AS final
WORKDIR /app
COPY --from=build /out/efbundle ./efbundle
USER app
ENTRYPOINT ["/app/efbundle"]
