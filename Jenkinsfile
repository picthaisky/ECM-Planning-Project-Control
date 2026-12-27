// CM+ Project Control on Jenkins: GitHub main -> Jenkins -> Harbor -> Portainer (staging).
//
//   main          the checks, five images, a trial of the migrations on a SQL Server of this run alone, and
//                 the scans. The images are then published under one tag (sha- and 12 characters of the
//                 commit). After a person approves, Portainer redeploys the stack it made from this
//                 repository with that tag, and the run waits until /health/ready reports it.
//   other refs    the same checks. Nothing is published or deployed.
//
// The job must be a plain Pipeline that builds */main ("Pipeline script from SCM"). Not a Multibranch
// job, and never pull requests or forks: this repository is public, and Jenkins can use the Docker of its
// host, so whoever changes this file in a branch that Jenkins builds controls that host. Pull requests are
// checked by GitHub Actions (.github/workflows/ci.yml), which also runs the whole stack (staging-stack).
//
// Setting this up, and what to do when a run fails: docs/runbooks/staging.md. The addresses of the servers
// are Jenkins' own settings and the secrets are Jenkins credentials: none of them is in this repository.
//
// Jenkins needs only git and the docker CLI. Every tool runs in a container
// (deploy/jenkins/in-container.sh). Keep this file UTF-8 without a BOM.

pipeline {
  // No executor is held while a run waits for a person.
  agent none

  options {
    // One run at a time, in order: an older release never comes after a newer one.
    disableConcurrentBuilds()
    buildDiscarder(logRotator(numToKeepStr: '30'))
    timestamps()
  }

  triggers {
    // GitHub's webhook. The poll is for a webhook that did not arrive.
    githubPush()
    pollSCM('H/5 * * * *')
  }

  parameters {
    booleanParam(name: 'DEPLOY', defaultValue: true,
      description: 'On main: after the images are published, ask a person and deploy them to staging. Off: publish only.')
  }

  environment {
    // The ids of the Jenkins credentials (docs/runbooks/staging.md).
    REGISTRY_CREDENTIALS = 'harbor-robot-push-cmplus'
    PORTAINER_CREDENTIALS = 'portainer-api-key-staging'
    SMOKE_CREDENTIALS = 'ecm-staging-smoke'
    // The images of infra/staging/docker-compose.yml: cmplus- and each of these.
    IMAGES = 'api web migrator mssql proxy'
    // The same versions as in ci.yml.
    TRIVY_IMAGE = 'aquasec/trivy:0.72.0@sha256:cffe3f5161a47a6823fbd23d985795b3ed72a4c806da4c4df16266c02accdd6f'
    GITLEAKS_IMAGE = 'zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f'
  }

  stages {
    stage('Checks and images') {
      agent any
      options { timeout(time: 90, unit: 'MINUTES') }

      stages {
        stage('Prepare') {
          steps {
            script {
              // GIT_BRANCH has the remote's name in front, BRANCH_NAME (a Multibranch job) is the branch's
              // own name: a branch that is called origin/main is not main.
              String branch = env.BRANCH_NAME ?: (env.GIT_BRANCH ?: '').replaceFirst('^origin/', '')
              env.RELEASE = (branch == 'main' && !env.CHANGE_ID && !env.TAG_NAME) ? 'true' : 'false'
              env.RELEASE_COMMIT = sh(script: 'git rev-parse HEAD', returnStdout: true).trim()
              env.IMAGE_TAG = 'sha-' + env.RELEASE_COMMIT.substring(0, 12)
              // true, false, or the run stops: half a setup is a mistake, not a choice.
              env.DEPLOY_SET_UP = sh(returnStdout: true, script: '''
                set -eu
                if [ "$RELEASE" = true ] && [ -z "${ECM_IMAGE_REGISTRY:-}" ]; then
                  echo "ECM_IMAGE_REGISTRY is not set in Jenkins, so there is nowhere to publish (docs/runbooks/staging.md)." >&2
                  exit 1
                fi
                # Found here, and not after the checks at the first push.
                if [ "$RELEASE" = true ] && ! printf %s "$ECM_IMAGE_REGISTRY" | grep -Eq '^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(/[a-z0-9][a-z0-9._-]*)+$'; then
                  echo "ECM_IMAGE_REGISTRY in Jenkins is \\"$ECM_IMAGE_REGISTRY\\". It must be the registry's host and the project's name in lower case, such as harbor.example.com/cmplus: without https, and not the address of a page." >&2
                  exit 1
                fi
                # The address of a project's page in Harbor, without https, looks like a registry's path.
                case "${ECM_IMAGE_REGISTRY:-}" in
                  */harbor/projects/* | */repositories)
                    if [ "$RELEASE" = true ]; then
                      echo "ECM_IMAGE_REGISTRY in Jenkins is \\"$ECM_IMAGE_REGISTRY\\", which is the address of a page in Harbor. It must be the registry's host and the project's name as the list of projects shows it." >&2
                      exit 1
                    fi ;;
                esac
                # Staging is deployed once its health address is set. Portainer's address is one setting
                # for every product, so it alone says nothing about this one.
                if [ -z "${ECM_STAGING_HEALTH_URL:-}" ]; then
                  echo false
                  exit 0
                fi
                case "$ECM_STAGING_HEALTH_URL" in
                  http://*/health/ready | https://*/health/ready) ;;
                  *) echo "ECM_STAGING_HEALTH_URL must be the whole address of the readiness check, and end in /health/ready." >&2; exit 1 ;;
                esac
                if [ -z "${SENIC_PORTAINER_URL:-}" ]; then
                  echo "The deploy is only partly set up: ECM_STAGING_HEALTH_URL is set in Jenkins and SENIC_PORTAINER_URL is not. Set both, or remove ECM_STAGING_HEALTH_URL." >&2
                  exit 1
                elif [ -z "${SENIC_DEPLOY_APPROVERS:-}" ]; then
                  echo "The deploy is set up, but SENIC_DEPLOY_APPROVERS is not set in Jenkins: nobody is named who may approve a deployment. Set it to the Jenkins users or groups who may, separated by commas." >&2
                  exit 1
                fi
                echo true
              ''').trim()
              // What is not a release gets a name no registry has: it can never be pushed, or taken for one.
              env.IMAGE_REGISTRY = env.RELEASE == 'true' ? env.ECM_IMAGE_REGISTRY : 'ci.local/cmplus'
              // Releases and everything else each have their own folder of downloaded packages: what
              // a check of a branch left there is not what a check of a release runs.
              env.CI_CACHE = env.RELEASE == 'true' ? 'ecm-main' : 'ecm-branches'
              // A check's container gets this checkout to write in, .git and the launcher included.
              // So the launcher that starts the containers, and the checkout as it is now, before
              // any check ran, are kept where no container can reach: the images are built from that.
              env.CI_TOOLS = sh(returnStdout: true, script: '''
                set -eu
                # What a run that was killed left behind.
                find /tmp -maxdepth 1 -name 'ecm-ci-*' -mmin +1440 -exec rm -rf {} + 2> /dev/null || true
                dir="$(mktemp -d /tmp/ecm-ci-XXXXXXXX)"
                cp deploy/jenkins/in-container.sh deploy/jenkins/Dockerfile "$dir/"
                tar -cf "$dir/checkout.tar" .
                echo "$dir"
              ''').trim()
              currentBuild.description = env.IMAGE_TAG
              echo "${env.IMAGE_TAG}: ${env.RELEASE == 'true' ? 'a release of main' : 'checks only, nothing is published'}"
            }
          }
        }

        // The deployment scripts, this pipeline's own script, and the stack file as Docker Compose
        // reads it. Nothing is started. --redact: a secret that is found must not end up in this log.
        stage('Deployment files') {
          steps {
            sh '''
              set -eu
              sh "$CI_TOOLS/in-container.sh" tools sh -euc '
                node --test deploy/*.test.mjs
                sh -n deploy/jenkins/in-container.sh
                bash -n infra/docker/mssql/ops/pre-migrate.sh
              '
              sh "$CI_TOOLS/in-container.sh" "$GITLEAKS_IMAGE" git . --config .gitleaks.toml --redact --no-banner --exit-code 1
            '''
          }
        }

        stage('Backend') {
          steps {
            sh '''
              set -eu
              sh "$CI_TOOLS/in-container.sh" dotnet sh -euc '
                cd backend
                dotnet test CMPlus.sln --configuration Release
                dotnet list CMPlus.sln package --vulnerable --include-transitive --format json --output-version 1 > nuget-vulnerable.json
              '
              sh "$CI_TOOLS/in-container.sh" tools node deploy/check-nuget.mjs backend/nuget-vulnerable.json
            '''
          }
        }

        stage('Frontend') {
          steps {
            sh '''
              sh "$CI_TOOLS/in-container.sh" --env IMAGE_TAG tools sh -euc '
                cd web
                npm ci
                npm run lint
                VITE_BUILD_ID="$IMAGE_TAG" npm run build
                npm run test
                npm audit --audit-level=high
              '
            '''
          }
        }

        // All five, from what is committed, taken from the checkout that was kept before the checks
        // ran: a check could have changed any file here, and what git reads. They stay on this host.
        stage('Images') {
          steps {
            sh '''
              set -eu
              find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +
              tar -xf "$CI_TOOLS/checkout.tar"
              here="sha-$(git rev-parse HEAD | cut -c1-12)"
              [ "$here" = "$IMAGE_TAG" ] || { echo "The checkout that was kept is $here, not $IMAGE_TAG." >&2; exit 1; }
              [ -z "$(git status --porcelain)" ] || { echo "The checkout that was kept has changes of its own." >&2; exit 1; }
              sh deploy/build-images.sh
            '''
          }
        }

        // The migrations, on a SQL Server that exists for this run only, on a network nothing else is on:
        // from an empty database, once more on the result, and with the backup a deployment takes. Then
        // the test that seeds and reads it. Everything is removed afterwards, also when the run is stopped.
        stage('Migration test') {
          steps {
            sh '''
              # No command of this step is echoed: it makes up two passwords.
              set +x
              set -eu
              run="ecm-ci-$$-$(date +%s)"
              cleanup() {
                docker rm --force --volumes "$run-db" > /dev/null 2>&1 || true
                docker network rm "$run" > /dev/null 2>&1 || true
              }
              trap cleanup EXIT
              trap 'exit 143' HUP INT TERM
              # For this run only, and still never on a command line. "Aa1-" is for SQL Server's rules.
              MSSQL_SA_PASSWORD="Aa1-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')"
              MSSQL_APP_PASSWORD="Aa1-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')"
              SQLCMDPASSWORD="$MSSQL_APP_PASSWORD"
              ConnectionStrings__CmPlusDatabase="Server=mssql,1433;Database=CMPlusDb;User Id=cmplus_app;Password=$MSSQL_APP_PASSWORD;TrustServerCertificate=True"
              CMPLUS_TEST_MSSQL_CONNECTION="$ConnectionStrings__CmPlusDatabase"
              DEPLOY_TAG="$IMAGE_TAG"
              export MSSQL_SA_PASSWORD MSSQL_APP_PASSWORD SQLCMDPASSWORD ConnectionStrings__CmPlusDatabase CMPLUS_TEST_MSSQL_CONNECTION DEPLOY_TAG

              docker network create "$run" > /dev/null
              # Production may run on this host: the limits are for its sake.
              docker run --detach --name "$run-db" --network "$run" --network-alias mssql --memory 3g --cpu-shares 256 \
                --env ACCEPT_EULA=Y --env MSSQL_PID=Developer --env MSSQL_MEMORY_LIMIT_MB=2048 \
                --env MSSQL_SA_PASSWORD --env MSSQL_APP_PASSWORD --env SQLCMDPASSWORD \
                --volume /backup "$IMAGE_REGISTRY/cmplus-mssql:$IMAGE_TAG" > /dev/null
              ready=no
              for attempt in $(seq 1 60); do
                # As the app user, as the stack's own health check: `sa` answers before the database is there.
                if docker exec "$run-db" /opt/mssql-tools18/bin/sqlcmd -S localhost -U cmplus_app -d CMPlusDb -C -b -Q 'SELECT 1' > /dev/null 2>&1; then ready=yes; break; fi
                sleep 3
              done
              if [ "$ready" != yes ]; then
                docker logs --tail 50 "$run-db" >&2 || true
                echo "SQL Server for the migration test did not start." >&2
                exit 1
              fi
              prepare() {
                docker run --rm --network "$run" --volumes-from "$run-db" --env MSSQL_APP_PASSWORD --env DEPLOY_TAG \
                  --entrypoint /bin/bash "$IMAGE_REGISTRY/cmplus-mssql:$IMAGE_TAG" /usr/src/app/ops/pre-migrate.sh
              }
              migrate() {
                docker run --rm --network "$run" --env ConnectionStrings__CmPlusDatabase "$IMAGE_REGISTRY/cmplus-migrator:$IMAGE_TAG"
              }
              prepare
              migrate
              prepare
              migrate
              sh "$CI_TOOLS/in-container.sh" --network "$run" --env CMPLUS_TEST_MSSQL_CONNECTION dotnet sh -euc '
                dotnet test backend/tests/CMPlus.Integration.Tests --configuration Release --filter "FullyQualifiedName~MigrationAndSeedSmokeTests"
              '
            '''
          }
        }

        // A HIGH or CRITICAL finding that has a fix stops the run in the images this repository builds
        // (.trivyignore holds the accepted ones). mssql and proxy are the vendors' images with a few
        // files added: their findings are shown, and are fixed by a newer base image.
        stage('Scan') {
          steps {
            sh '''
              set -eu
              # In the folder in-container.sh keeps between runs, so the database is not fetched each time.
              cache=/tmp/trivy
              [ -z "${JENKINS_HOME:-}" ] || cache="$JENKINS_HOME/caches/senic-ci/$CI_CACHE/trivy"
              scan() {
                sh "$CI_TOOLS/in-container.sh" --docker "$TRIVY_IMAGE" image --quiet \
                  --cache-dir "$cache" --ignorefile .trivyignore \
                  --severity HIGH,CRITICAL --ignore-unfixed --exit-code "$2" "$IMAGE_REGISTRY/cmplus-$1:$IMAGE_TAG"
              }
              for name in mssql proxy; do scan "$name" 0; done
              # Every image is scanned before the run stops, so one run shows all there is to fix.
              found=
              for name in api web migrator; do scan "$name" 1 || found="$found $name"; done
              [ -z "$found" ] || { echo "Trivy found HIGH or CRITICAL vulnerabilities that have a fix, or could not scan:$found. Nothing was published." >&2; exit 1; }
            '''
          }
        }

        // A tag the registry already has is never replaced. What is pushed is what was tested and scanned.
        stage('Publish') {
          when { expression { env.RELEASE == 'true' } }
          steps {
            withCredentials([usernamePassword(credentialsId: env.REGISTRY_CREDENTIALS, usernameVariable: 'REGISTRY_USER', passwordVariable: 'REGISTRY_PASSWORD')]) {
              sh '''
                # No command of this step is echoed: one of them has the password.
                set +x
                set -eu
                # The sign-in is kept beside the launcher, where no check could put a file, and removed.
                export DOCKER_CONFIG="$CI_TOOLS/docker"
                host="${IMAGE_REGISTRY%%/*}"
                finish() {
                  docker logout "$host" > /dev/null 2>&1 || true
                  rm -rf "$DOCKER_CONFIG"
                }
                trap finish EXIT
                trap 'exit 143' HUP INT TERM
                rm -rf "$DOCKER_CONFIG"
                mkdir -p "$DOCKER_CONFIG"
                printf %s "$REGISTRY_PASSWORD" | docker login "$host" --username "$REGISTRY_USER" --password-stdin
                insecure=
                if [ "${SENIC_IMAGE_REGISTRY_INSECURE:-}" = true ]; then insecure=--insecure; fi
                for name in $IMAGES; do
                  image="$IMAGE_REGISTRY/cmplus-$name:$IMAGE_TAG"
                  if said="$(docker manifest inspect $insecure "$image" 2>&1 > /dev/null)"; then
                    echo "$image is already published and stays as it is."
                  else
                    # "It is not there" is the only answer after which it is pushed. Taking a registry
                    # that could not be asked, or a robot that may not read, for an empty one could
                    # replace a published image.
                    case "$said" in
                      *"no such manifest"* | *"manifest unknown"* | *"name unknown"* | *"not found"*) docker push "$image" ;;
                      *) echo "Could not ask the registry about $image, so nothing more was pushed. The robot must be allowed to pull as well as push. It said: $said" >&2; exit 1 ;;
                    esac
                  fi
                done
              '''
            }
            script {
              currentBuild.description = "${env.IMAGE_TAG} published" + (env.DEPLOY_SET_UP == 'true' && params.DEPLOY ? '' : ', not deployed')
              if (env.DEPLOY_SET_UP != 'true') {
                echo "Not deployed: the deploy is not set up in Jenkins. Set IMAGE_REGISTRY=${env.IMAGE_REGISTRY} and IMAGE_TAG=${env.IMAGE_TAG} in the stack to run this release (docs/runbooks/staging.md)."
              } else {
                env.NEW_MIGRATIONS = sh(returnStdout: true, script: '''
                  export HEALTH_URL="$ECM_STAGING_HEALTH_URL"
                  sh "$CI_TOOLS/in-container.sh" --env HEALTH_URL tools node deploy/new-migrations.mjs
                ''').trim()
              }
            }
          }
        }
      }

      post {
        always {
          // Published or not, the images of this run are of no further use here: a stack takes them from
          // the registry. Docker keeps one that a container of this host still uses.
          sh '''
            case "${CI_TOOLS:-}" in /tmp/ecm-ci-*) rm -rf "$CI_TOOLS" ;; esac
            if [ -n "${IMAGE_REGISTRY:-}" ]; then
              for name in $IMAGES; do
                docker image rm "$IMAGE_REGISTRY/cmplus-$name:$IMAGE_TAG" > /dev/null 2>&1 || true
              done
            fi
          '''
          deleteDir()
        }
      }
    }

    // Nobody answers within four hours: the run ends, the images stay published, and nothing was deployed.
    stage('Approve') {
      when { expression { env.RELEASE == 'true' && env.DEPLOY_SET_UP == 'true' && params.DEPLOY } }
      options { timeout(time: 4, unit: 'HOURS') }
      steps {
        // SENIC_DEPLOY_APPROVERS: the users or groups of Jenkins who may answer, separated by commas.
        // An administrator of Jenkins may always answer. The log names who did.
        script {
          String by = input(message: "Deploy ${env.IMAGE_TAG} of CM+ to staging? Migrations new to its database: ${env.NEW_MIGRATIONS}. Staging is down while the backup and the migrations run.",
            ok: 'Deploy', submitter: env.SENIC_DEPLOY_APPROVERS, submitterParameter: 'APPROVED_BY')
          echo "${env.IMAGE_TAG} was approved for staging by ${by}."
        }
      }
    }

    // Sets IMAGE_REGISTRY and IMAGE_TAG in the stack, keeps every other variable, has Portainer take the
    // compose file from Git again, and waits until /health/ready reports this release. The backup and the
    // migrations are services of the stack, so this never needs a password of the database.
    stage('Deploy') {
      agent any
      when {
        beforeAgent true
        expression { env.RELEASE == 'true' && env.DEPLOY_SET_UP == 'true' && params.DEPLOY }
      }
      steps {
        // An hour for the steps themselves, not counting the wait for an executor. A run that is
        // stopped here is not undone: Portainer goes on with what it was asked.
        timeout(time: 60, unit: 'MINUTES') {
          // This stage has a checkout of its own, in which nothing ran but this repository's own deploy
          // script. Jenkins makes it from main as it is now, so it is put on the commit that was built and
          // approved. Portainer always takes the compose file of main: if that changed while this run
          // waited, it may not fit these images. The deploy must also still be set up: removing a setting
          // while a run waits stops it here, before anything.
          sh '''
            set -eu
            newest="$(git rev-parse HEAD)"
            git checkout --quiet --detach "$RELEASE_COMMIT"
            git diff --quiet "$RELEASE_COMMIT" "$newest" -- infra/staging/docker-compose.yml || { echo "The stack file on main has changed since $IMAGE_TAG was built. Nothing was deployed: approve the run of the newer commit instead." >&2; exit 1; }
            [ -n "${SENIC_PORTAINER_URL:-}" ] || { echo "SENIC_PORTAINER_URL was removed from Jenkins while this run waited. Nothing was deployed." >&2; exit 1; }
            [ -n "${ECM_STAGING_HEALTH_URL:-}" ] || { echo "ECM_STAGING_HEALTH_URL was removed from Jenkins while this run waited. Nothing was deployed." >&2; exit 1; }
          '''
          withCredentials([string(credentialsId: env.PORTAINER_CREDENTIALS, variable: 'PORTAINER_API_KEY')]) {
            sh '''
              # No command of this step is echoed: the key is in its environment.
              set +x
              set -eu
              export PORTAINER_URL="$SENIC_PORTAINER_URL"
              export PORTAINER_STACK_NAME="${ECM_STAGING_STACK_NAME:-}"
              export PORTAINER_STACK_ID="${ECM_STAGING_STACK_ID:-}"
              # With the health address, an answer that did not come in time is left to the next step to judge.
              export HEALTH_URL="$ECM_STAGING_HEALTH_URL"
              sh deploy/jenkins/in-container.sh --env PORTAINER_URL --env PORTAINER_API_KEY --env PORTAINER_STACK_NAME \
                --env PORTAINER_STACK_ID --env IMAGE_REGISTRY --env IMAGE_TAG --env HEALTH_URL tools node deploy/portainer.mjs deploy
            '''
          }
          // Fifteen minutes unless Jenkins says otherwise: a Portainer that answers before it has
          // pulled, backed up and migrated leaves all of that to this wait.
          sh '''
            set -eu
            export HEALTH_URL="$ECM_STAGING_HEALTH_URL"
            export EXPECTED_VERSION="$IMAGE_TAG"
            export HEALTH_TIMEOUT_SECONDS="${SENIC_HEALTH_TIMEOUT_SECONDS:-900}"
            sh deploy/jenkins/in-container.sh --env HEALTH_URL --env EXPECTED_VERSION --env HEALTH_TIMEOUT_SECONDS tools node deploy/portainer.mjs wait-healthy
          '''
          script {
            // Signing in needs an account, which the first deployment does not have yet.
            if (env.ECM_STAGING_SMOKE_LOGIN == 'true') {
              withCredentials([usernamePassword(credentialsId: env.SMOKE_CREDENTIALS, usernameVariable: 'SMOKE_EMAIL', passwordVariable: 'SMOKE_PASSWORD')]) {
                sh '''
                  # No command of this step is echoed: the password is in its environment.
                  set +x
                  set -eu
                  export SMOKE_BASE_URL="${ECM_STAGING_HEALTH_URL%/health/ready}"
                  sh deploy/jenkins/in-container.sh --env SMOKE_BASE_URL --env SMOKE_EMAIL --env SMOKE_PASSWORD tools node deploy/smoke-test.mjs
                '''
              }
            } else {
              sh '''
                set -eu
                export SMOKE_BASE_URL="${ECM_STAGING_HEALTH_URL%/health/ready}"
                sh deploy/jenkins/in-container.sh --env SMOKE_BASE_URL tools node deploy/smoke-test.mjs
              '''
            }
          }
        }
        script { currentBuild.description = "${env.IMAGE_TAG} deployed" }
      }
      post {
        failure {
          echo "The deployment of ${env.IMAGE_TAG} failed, or staging did not report it. Nothing goes back by itself: read docs/runbooks/staging.md, Rollback, before the next step."
        }
        always {
          deleteDir()
        }
      }
    }
  }
}
