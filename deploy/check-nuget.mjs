#!/usr/bin/env node
// Fails when `dotnet list package --vulnerable` reports a High or Critical advisory. dotnet itself exits
// with 0 whatever it finds. The `backend` job of ci.yml applies the same rule.
//
//   dotnet list CMPlus.sln package --vulnerable --include-transitive --format json --output-version 1 > report.json
//   node deploy/check-nuget.mjs report.json

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** One line for each High or Critical advisory. Throws when this is not such a report. */
export function blocking(report) {
  // An empty or changed report would otherwise pass as "nothing found".
  if (!Array.isArray(report?.projects) || report.projects.length === 0) throw new Error('The report names no project.')
  const found = new Set()
  for (const project of report.projects) {
    for (const framework of project.frameworks ?? []) {
      for (const pkg of [...(framework.topLevelPackages ?? []), ...(framework.transitivePackages ?? [])]) {
        for (const { severity, advisoryurl } of pkg.vulnerabilities ?? []) {
          if (/^(high|critical)$/i.test(severity)) found.add(`${severity}: ${pkg.id} ${pkg.resolvedVersion} ${advisoryurl}`)
        }
      }
    }
  }
  return [...found].sort()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = blocking(JSON.parse(readFileSync(process.argv[2], 'utf8')))
  for (const line of found) console.error(line)
  if (found.length > 0) process.exit(1)
  console.log('No High or Critical NuGet advisory.')
}
