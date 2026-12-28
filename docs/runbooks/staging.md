# Staging Runbook — GitHub → Jenkins → Harbor → Portainer

How to set up, deploy, verify and roll back the staging environment for UAT (US-16.1). What can go wrong
with the data, in which order, is in [`staging-deploy-checklist.md`](staging-deploy-checklist.md).

Server addresses, account names and secrets are not in this repository, which is public. `<…>` stands for them.

```text
GitHub main
  | webhook, or Jenkins asks every 5 minutes
Jenkins     checks -> five images -> migrations tried on a throwaway SQL Server -> scans
  |
Harbor      <harbor>/<project>/cmplus-{api,web,migrator,mssql,proxy}:sha-<12>
  | a named person presses Deploy
Portainer   stack from this repository: sets IMAGE_REGISTRY and IMAGE_TAG, redeploys
  |           mssql -> db-prepare (checks, backup) -> migrate -> api -> proxy
  |                                                         \-> seed
https://<staging-host>/health/ready   must report the same sha-<12>
```

| File | What it is |
| --- | --- |
| [`Jenkinsfile`](../../Jenkinsfile) | The pipeline |
| [`infra/staging/docker-compose.yml`](../../infra/staging/docker-compose.yml) | The stack Portainer runs |
| [`infra/staging/.env.staging.example`](../../infra/staging/.env.staging.example) | Every variable of the stack, explained |
| [`deploy/portainer.mjs`](../../deploy/portainer.mjs) | Redeploys the stack through Portainer's API and waits for the version |
| [`deploy/check-stack.sh`](../../deploy/check-stack.sh) | Runs the whole stack on one machine and checks it (the `staging-stack` job of `ci.yml`) |

GitHub Actions still checks every pull request and publishes `api` and `web` to GHCR as a copy off the host.
`cd.yml` no longer deploys staging: one way in.

---

## 1. Set up (once)

Do it in this order. Each step can be checked before the next.

### 1.0 The host

Staging has a host of its own, apart from the one other products are in production on (decided 2026-12-28).
Jenkins, Harbor and Portainer stay where they are. The host needs:

- Linux on x86-64 (SQL Server has no ARM image), Docker with Compose, 4 GB of memory for this stack, and disk
  space for the database, its ten backups and the images of a few releases.
- **To Portainer, one way.** *Environments → Add environment → Docker Standalone*:
  - *Agent*, when the Portainer server can reach this host. It shows the command to run on the host. Port 9001
    must be open to the Portainer server and to nobody else: who reaches the agent controls Docker here.
  - *Edge Agent*, when it cannot. This host then calls Portainer, and no port is opened.
- **To Harbor**, by the same name as in `ECM_IMAGE_REGISTRY`: `docker pull` runs here, not on Portainer's host. A
  certificate of a private authority goes in `/etc/docker/certs.d/<harbor>/ca.crt`, a Harbor without HTTPS in
  `insecure-registries` of `/etc/docker/daemon.json`.
- **From the HTTPS proxy only**, on `PROXY_PORT`. Set `PROXY_BIND` to this host's private address. Docker puts its
  own rules before those of a host firewall such as ufw, so restrict the port in the `DOCKER-USER` chain or in the
  network's firewall, not in ufw. Nothing else of the stack has a port.
- `OUTER_PROXY_CIDR` is then the address of the machine the HTTPS proxy runs on, `/32`, as this host sees it, and
  not the gateway of `STACK_SUBNET`.

Check it before going on: on the new host, `docker pull <harbor>/<any image it may read>` works after
`docker login`, and Portainer shows the environment as up.

### 1.1 Harbor

1. Create a private project for CM+.
2. Create a robot account that may **push and pull** in this project only. It goes to Jenkins.
3. Create a second robot account that may only **pull**. It goes to Portainer.
4. Add a tag immutability rule for `sha-*`, and a retention rule that keeps the newest releases. Never let
   retention remove the tag that runs or the one before it.

### 1.2 Jenkins

Credentials:

| Id | Kind | What |
| --- | --- | --- |
| `harbor-robot-push-cmplus` | Username with password | The push robot |
| `portainer-api-key-staging` | Secret text | An access token of a Portainer user that is not an administrator and manages only the staging environment |
| `ecm-staging-smoke` | Username with password | A UAT account, e-mail and password. Needed from step 1.4 on |

Global environment variables (Manage Jenkins → System):

| Name | Value |
| --- | --- |
| `ECM_IMAGE_REGISTRY` | `<harbor>/<project>`, without `https://` |
| `ECM_STAGING_HEALTH_URL` | `https://<staging-host>/health/ready`. **Leave it unset at first**: without it a run only publishes |
| `ECM_STAGING_STACK_NAME` | The stack's name in Portainer. Default `cmplus-staging` |
| `ECM_STAGING_STACK_ID` | Only when two stacks have that name |
| `ECM_STAGING_SMOKE_LOGIN` | `true` once `ecm-staging-smoke` exists: the smoke test then signs in |
| `SENIC_PORTAINER_URL` | Portainer's address **inside the network**. A public one behind Cloudflare is cut off after 100 seconds, and a redeploy can take longer. Shared with the other products |
| `SENIC_DEPLOY_APPROVERS` | The Jenkins users or groups who may press Deploy, separated by commas. Shared with the other products |

Job: **New Item → Pipeline** → *Pipeline script from SCM* → Git → this repository, branch `*/main`, script path
`Jenkinsfile`. The repository is public, so choose no credential: GitHub refuses an expired token also where
none is needed.

> **Not a Multibranch job, and no pull requests or forks.** Jenkins uses the Docker of its host. Whoever can
> have Jenkins build a branch can change the `Jenkinsfile` in it, and so controls that host.

Run it once. With `ECM_STAGING_HEALTH_URL` unset it stops after *Publish*, and Harbor then has five images with
the same tag. Write the tag down for the next step.

The host of Jenkins needs Docker 26 or newer, and 3 GB of free memory while *Migration test* runs.

### 1.3 Portainer

1. **Registries → Add registry → Custom**: Harbor, with the pull robot. In the registry access of the
   environment of step 1.0, allow it for the team of the user whose token Jenkins has (step 1.2).
2. On the staging host, make sure the range in `STACK_SUBNET` is free: `docker network inspect $(docker network ls -q) -f '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'`.
3. In that environment, **Stacks → Add stack → Repository**:
   - name `cmplus-staging`, reference `refs/heads/main`, compose path `infra/staging/docker-compose.yml`
   - authentication off (public repository)
   - **GitOps updates off**: Jenkins is the only one that deploys
   - environment variables: those of `.env.staging.example`, with the tag from step 1.2
   - **access control: restricted, with that team as owner.** A stack an administrator creates is otherwise for
     administrators only, and Jenkins then reports that the stack "does not exist"
4. Deploy. `db-prepare`, `migrate` and `seed` end with *exited (0)*. That is how they should look.

The same can be done with `node deploy/portainer.mjs create`.

### 1.4 The public address, and the accounts

1. Have the HTTPS proxy in front send `<staging-host>` to `PROXY_PORT` of the staging host. It must pass on `Host`,
   and set `X-Forwarded-For` and `X-Forwarded-Proto`. The certificate must be one browsers trust, or the
   service worker does not register and offline work (uat-plan.md §5.13, §6.1) cannot be tested.
2. Open `https://<staging-host>/health/ready`: `{"status":"Healthy","version":"sha-…"}`.
3. Accounts: set `STAGING_SEED_PASSWORD` in the stack and update it. The `seed` service creates two tenants with
   one account per role, such as `pm@siam-construction.dev` and `pm@bkk-infra.dev`. Remove the variable again
   once they are there. It changes no account that exists, so a wrong password is not repaired by setting it again.
4. **Verify F-1** (§4), before anyone else gets the address.

### 1.5 Let Jenkins deploy

Set `ECM_STAGING_HEALTH_URL`, and run the job again for the commit that is already running. That goes the whole
way — approval, Portainer, health, smoke test — without changing the version.

---

## 2. Deploy

Merge to `main`. The run waits at *Approve* for up to four hours and shows the tag and the migrations that are
new to staging. After *Deploy*, staging is down while the backup and the migrations run.

One run at a time: while one waits for approval, the run of a newer commit waits behind it. Abort the older run to
deploy the newer commit.

When a run fails:

| Where | What it means | What to look at |
| --- | --- | --- |
| Before *Publish* | Nothing was published or deployed | The stage's log |
| *Deploy*, "The stack file on main has changed" | Something was merged while this run waited. Nothing was deployed | Approve the run of the newer commit |
| *Deploy*, "does not exist" | The token's user may not see the stack | Access control of the stack (step 1.3) |
| *Deploy*, an error from Portainer | A container did not start. The api of the new release is not running | In Portainer the logs of `db-prepare`, then `migrate`, then `api` |
| *Deploy*, "did not become healthy" | Portainer accepted the redeploy, but staging does not report the new tag | The same, and the HTTPS proxy: the address must reach *this* stack |
| Smoke test | The release runs, but does not serve | The line that begins with `FAIL` |

`db-prepare` ends with rows and "found the rows above": the data would make a migration fail, and nothing was
changed. The file it names says how to repair it.

## 3. Roll back

Nothing goes back by itself: a migration may already have run.

1. The *Deploy* log has a line `Before: IMAGE_TAG sha-…, IMAGE_REGISTRY …`. Set those values in the stack in
   Portainer and update it, with *Re-pull image*. Nothing is built again.
2. **The database does not go back.** If the release had no migration, step 1 is all. If the older api does not
   work with the newer schema, restore the backup from before the deployment first.
3. The next merge to `main` deploys the newest commit again: revert the cause there too.

The backup from before each deployment is in the volume `mssql-backup`, as
`CMPlusDb_predeploy_<time>_<the tag that was about to be deployed>.bak`; the newest ten stay. To restore one
(all tenants go back together), stop `api` in Portainer and run in the console of `mssql`:

```bash
ls -l /backup
SQLCMDPASSWORD="$MSSQL_SA_PASSWORD" /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -C -b -Q "
  ALTER DATABASE [CMPlusDb] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
  RESTORE DATABASE [CMPlusDb] FROM DISK = N'/backup/<file>' WITH REPLACE, CHECKSUM;
  ALTER DATABASE [CMPlusDb] SET MULTI_USER;"
```

Then do step 1. Practise this once before UAT, and write the time down in
[`backup-restore.md`](backup-restore.md) §5.

> These backups are on the same host as the database. Copy them elsewhere before staging holds anything that
> cannot be lost, and set up the log backups of `backup-restore.md` §2: the database is created with the FULL
> recovery model, whose log grows until it is backed up.

## 4. Verify before UAT

CI checks these against the same images (`deploy/check-stack.sh`). What it cannot know is the proxy in front.

- **F-1, the login limit sees each client.** From one network, sign in wrongly 11 times with 11 different
  e-mail addresses: the 11th answers **429**. At once, from another network (a phone without Wi-Fi), once: it
  must answer **401**. If that is 429 too, everybody shares one limit, and `OUTER_PROXY_CIDR` is not the address
  the proxy comes from. If the 11th was still 401, the limiter does not see one client as one.
- With several proxies in front (Cloudflare and then a local one), `OUTER_PROXY_CIDR` lists all of them.
- `https://<staging-host>/health/ready` names the version, and an unknown host name gets **400** (F-4).
- Headers of an API response over HTTPS: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy`, `Strict-Transport-Security`.
- An id of the other tenant → 404 or 403, never its data.
- The critical screens: `npm run test:e2e:smoke` in `web/`, with `SMOKE_BASE_URL`, `SMOKE_EMAIL`,
  `SMOKE_PASSWORD` and `SMOKE_PROJECT_ID` of a seeded project.

## 5. Change a secret

- `JWT_SIGNING_KEY`: change it in the stack and update. Everybody has to sign in again.
- `MSSQL_APP_PASSWORD`: changing it in the stack is **not enough**. The login is created once and keeps its
  password, so first run `ALTER LOGIN [cmplus_app] WITH PASSWORD = N'…';` as `sa`, then change the stack.
  `MSSQL_SA_PASSWORD` likewise.
- Harbor and Portainer tokens: put the new one in Jenkins or Portainer, run a deployment, then revoke the old.

## 6. Run it without Portainer

```bash
bash deploy/check-stack.sh          # builds, runs, checks and removes everything
```

Or, with your own values, copy `.env.staging.example` to `infra/staging/.env` and use
`docker compose -f infra/staging/docker-compose.yml --env-file infra/staging/.env up -d`.

## 7. Known difference from production — storage

Files and photos go to the local-disk adapter on the volume `cmplus-storage`, not to object storage, until the
S3/Blob adapter (M-4) lands after the 16B gate. The choice between AWS and Azure is not touched by any of this:
the images are the same, and only the last stage of the pipeline, the place of the secrets and the database
would be different ([`cloud-decision-brief.md`](cloud-decision-brief.md)).

---

*S16-DO-01, ADR-0022. Pairs with [`staging-deploy-checklist.md`](staging-deploy-checklist.md) and
[`backup-restore.md`](backup-restore.md) (S16-DO-03).*
