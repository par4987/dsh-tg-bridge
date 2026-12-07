/** The unified-diff splitter: hunks, hashes and single-hunk patches. */
import { assert, define, type Check } from './harness.ts'
import { hashText, hunkPatch, splitDiff } from '../src/diff.ts'

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' line1',
  '-old',
  '+new',
  '+extra',
  ' line3',
  '@@ -10,2 +11,2 @@ context',
  ' keep',
  '-gone',
  '+added',
  'diff --git a/img.png b/img.png',
  'index 3333333..4444444 100644',
  'Binary files a/img.png and b/img.png differ',
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1,2 @@',
  '+hello',
  '+world',
  '',
].join('\n')

export const diffChecks: Check[] = [
  define('every textual hunk splits, binary files contribute none', () => {
    const hunks = splitDiff(PATCH)
    assert(hunks.length === 3, `three hunks parse (got ${hunks.length})`)
    assert(hunks[0]?.file === 'src/a.ts', 'the first file is named from +++')
    assert(hunks[2]?.file === 'new.txt', 'a new file is named from +++ b/')
    assert(!hunks.some((hunk) => hunk.file === 'img.png'), 'the binary file yields no hunk')
  }),

  define('added and removed lines are counted per hunk', () => {
    const [first, second, third] = splitDiff(PATCH)
    assert(first?.added === 2 && first?.removed === 1, `first hunk counts (got +${first?.added}/-${first?.removed})`)
    assert(second?.added === 1 && second?.removed === 1, 'second hunk counts')
    assert(third?.added === 2 && third?.removed === 0, 'the new file only adds')
  }),

  define('a hunk keeps its file header for a single-hunk patch', () => {
    const [first] = splitDiff(PATCH)
    if (first === undefined) throw new Error('expected a hunk')
    const patch = hunkPatch(first)
    assert(patch.startsWith('diff --git a/src/a.ts b/src/a.ts'), 'the file header leads')
    assert(patch.includes('--- a/src/a.ts') && patch.includes('+++ b/src/a.ts'), 'both sides are named')
    assert(patch.includes('@@ -1,3 +1,4 @@'), 'the hunk header rides')
    assert(!patch.includes('@@ -10,2'), 'no other hunk rides')
    assert(patch.endsWith('\n'), 'the patch ends with one newline')
  }),

  define('the hash is stable and content-addressed', () => {
    const first = splitDiff(PATCH)[0]
    const again = splitDiff(PATCH)[0]
    assert(first?.hash === again?.hash, 'the same patch hashes the same')
    const different = splitDiff(PATCH.replace('-old', '-older'))[0]
    assert(first?.hash !== different?.hash, 'a changed body changes the hash')
    assert(hashText('x').length === 8, 'the hash is a fixed-width hex')
  }),

  define('an empty patch splits to nothing', () => {
    assert(splitDiff('').length === 0, 'no hunks from nothing')
    assert(splitDiff('diff --git a/x b/x\nBinary files a/x and b/x differ\n').length === 0, 'a binary-only diff stays empty')
  }),
]
