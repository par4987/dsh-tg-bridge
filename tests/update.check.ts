/** `/update`: the semantic version comparison behind the check. */
import { assert, define, type Check } from './harness.ts'
import { compareVersions, isNewer } from '../src/update.ts'

export const updateChecks: Check[] = [
  define('the numeric core orders by each component', () => {
    assert(compareVersions('0.8.0', '0.8.0') === 0, 'equal versions compare equal')
    assert(compareVersions('0.8.0', '0.9.0') === -1, 'a lower minor is older')
    assert(compareVersions('1.0.0', '0.9.9') === 1, 'a higher major wins')
    assert(compareVersions('0.8.1', '0.8.0') === 1, 'a patch bump is newer')
    assert(compareVersions('v0.8.0', '0.8.0') === 0, 'a leading v is ignored')
  }),

  define('a prerelease sorts below its release', () => {
    assert(compareVersions('0.8.0-rc.1', '0.8.0') === -1, 'rc is older than the release')
    assert(compareVersions('0.8.0', '0.8.0-rc.1') === 1, 'the release is newer than its rc')
    assert(compareVersions('0.8.0-rc.1', '0.8.0-rc.2') === -1, 'rc numbers order')
  }),

  define('isNewer is strict', () => {
    assert(isNewer('0.8.0', '0.8.1') === true, 'a published patch is newer')
    assert(isNewer('0.8.0', '0.8.0') === false, 'the same version is not newer')
    assert(isNewer('0.9.0', '0.8.9') === false, 'an older published version is not newer')
  }),
]
