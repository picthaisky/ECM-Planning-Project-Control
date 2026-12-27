#!/bin/bash
# infra/docker/mssql/ops/pre-migrate.sh
#
# The `db-prepare` service of infra/staging/docker-compose.yml: runs before the migrations of every
# deployment, and a failure here stops the deployment before the schema is touched.
#
#   1. ops/preflight/*.sql  Each file must return no row. A migration that adds a filtered unique index
#                           gets a file here (docs/runbooks/staging-deploy-checklist.md section 0).
#   2. BACKUP DATABASE      To /backup, a volume shared with the mssql service. SQL Server writes the
#                           file; this script only removes the oldest ones.
#
# A database without a single table has nothing to check or to lose, and is the only one that is skipped.
#
#   MSSQL_APP_PASSWORD (required), MSSQL_APP_DB, MSSQL_APP_USER, MSSQL_HOST
#   DEPLOY_TAG   (required) The release about to be deployed; part of the file's name.
#   BACKUP_KEEP  How many of these backups stay. Default 10.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
db="${MSSQL_APP_DB:-CMPlusDb}"
user="${MSSQL_APP_USER:-cmplus_app}"
host="${MSSQL_HOST:-mssql}"
keep="${BACKUP_KEEP:-10}"
tag="${DEPLOY_TAG:?DEPLOY_TAG must be set}"
backups="${BACKUP_DIR:-/backup}"
sqlcmd="${SQLCMD:-/opt/mssql-tools18/bin/sqlcmd}"
# Read from the environment by sqlcmd, so that it is not on a command line.
export SQLCMDPASSWORD="${MSSQL_APP_PASSWORD:?MSSQL_APP_PASSWORD must be set}"

fail() {
  echo "[db-prepare] $1" >&2
  exit 1
}
# Both become part of a statement and of a file name.
[[ "$db" =~ ^[A-Za-z0-9_]+$ ]] || fail "MSSQL_APP_DB may have letters, digits and _ only."
[[ "$tag" =~ ^[A-Za-z0-9._-]+$ ]] || fail "DEPLOY_TAG may have letters, digits, dots, _ and - only."
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || fail "BACKUP_KEEP must be a number above 0."

# -b: an SQL error is a failure of this script. -h -1 -W: rows only, without headings or padding.
sql() { "$sqlcmd" -S "$host" -U "$user" -d "$db" -C -b -h -1 -W "$@"; }

tables="$(sql -Q 'SET NOCOUNT ON; SELECT COUNT(*) FROM sys.tables WHERE is_ms_shipped = 0;' | tr -d '[:space:]')"
[[ "$tables" =~ ^[0-9]+$ ]] || fail "Could not count the tables of $db: $tables"
if [ "$tables" = 0 ]; then
  echo "[db-prepare] $db has no tables yet: nothing to check or to back up."
  exit 0
fi

for check in "$here"/preflight/*.sql; do
  [ -e "$check" ] || continue
  rows="$(sql -i "$check")"
  if [ -n "${rows//[[:space:]]/}" ]; then
    printf '%s\n' "$rows" >&2
    fail "$(basename "$check") found the rows above. The migrations would fail on them, so nothing was changed. That file says how to repair them."
  fi
  echo "[db-prepare] $(basename "$check"): no conflicts."
done

file="$backups/${db}_predeploy_$(date -u +%Y%m%dT%H%M%SZ)_$tag.bak"
# COPY_ONLY: does not become the base of a scheduled differential backup (docs/runbooks/backup-restore.md).
sql -Q "BACKUP DATABASE [$db] TO DISK = N'$file' WITH COPY_ONLY, INIT, CHECKSUM, NAME = N'before $tag';"
[ -s "$file" ] || fail "SQL Server reported a backup, but $file is not there."
echo "[db-prepare] Backup before $tag: $file"

# Names sort by time. Only this script's own files are ever removed.
find "$backups" -maxdepth 1 -type f -name "${db}_predeploy_*.bak" | sort -r | tail -n "+$((keep + 1))" | while IFS= read -r old; do
  rm -f -- "$old"
  echo "[db-prepare] Removed $old (the newest $keep stay)."
done
