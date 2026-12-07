/**
 * Entry point of the test suite.
 */
import { renderChecks } from './render.check.ts'
import { stateChecks } from './state.check.ts'
import { ownershipChecks } from './ownership.check.ts'
import { ingestChecks } from './ingest.check.ts'
import { mediaOutChecks } from './media-out.check.ts'
import { localeChecks } from './locale.check.ts'
import { cardsChecks } from './cards.check.ts'
import { streamChecks } from './stream.check.ts'
import { answererChecks } from './answerers.check.ts'
import { rebuildChecks } from './rebuild.check.ts'
import { fsbrowseChecks } from './fsbrowse.check.ts'
import { wizardChecks } from './wizard.check.ts'
import { manualChecks } from './manual.check.ts'
import { remoteClientChecks } from './remoteclient.check.ts'
import { dangerousChecks } from './dangerous.check.ts'
import { shellrunChecks } from './shellrun.check.ts'
import { macrosChecks } from './macros.check.ts'
import { recentChecks } from './recent.check.ts'
import { watchChecks } from './watch.check.ts'
import { dashboardChecks } from './dashboard.check.ts'
import { queueChecks } from './queue.check.ts'
import { ciChecks } from './ci.check.ts'
import { unarchiveChecks } from './unarchive.check.ts'
import { modelsChecks } from './models.check.ts'
import { diffChecks } from './diff.check.ts'
import { ciwatchChecks } from './ciwatch.check.ts'
import { goalsChecks } from './goals.check.ts'
import { updateChecks } from './update.check.ts'
import type { Check } from './harness.ts'

const checks: Check[] = [
  ...renderChecks,
  ...stateChecks,
  ...ownershipChecks,
  ...ingestChecks,
  ...mediaOutChecks,
  ...localeChecks,
  ...cardsChecks,
  ...streamChecks,
  ...answererChecks,
  ...rebuildChecks,
  ...fsbrowseChecks,
  ...wizardChecks,
  ...manualChecks,
  ...remoteClientChecks,
  ...dangerousChecks,
  ...shellrunChecks,
  ...macrosChecks,
  ...recentChecks,
  ...watchChecks,
  ...dashboardChecks,
  ...queueChecks,
  ...ciChecks,
  ...unarchiveChecks,
  ...modelsChecks,
  ...diffChecks,
  ...ciwatchChecks,
  ...goalsChecks,
  ...updateChecks,
]

let failed = 0
for (const check of checks) {
  try {
    await check.run()
    process.stdout.write(`ok   ${check.name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`FAIL ${check.name}\n     ${error instanceof Error ? error.stack : String(error)}\n`)
  }
}

process.stdout.write(`\n${checks.length - failed}/${checks.length} checks passed\n`)
if (failed > 0) process.exit(1)
