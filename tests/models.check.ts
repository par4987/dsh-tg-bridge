/** The `/models` picker render: grouping, paging boundary, full coverage. */
import { assert, define, type Check } from './harness.ts'
import { setLocale } from '../src/locale.ts'
import {
  MODELS_PAGE,
  providerModels,
  providersOf,
  renderModelPicker,
  type ModelPickerState,
  type ModelRoute,
} from '../src/models.ts'

function routesOf(provider: string, n: number): ModelRoute[] {
  const out: ModelRoute[] = []
  for (let i = 0; i < n; i++) out.push({ provider, model: `model-${i}` })
  return out
}

function state(over: Partial<ModelPickerState> & { routes: ModelRoute[] }): ModelPickerState {
  return { purpose: 'session', providers: providersOf(over.routes), page: 0, ...over }
}

export const modelsChecks: Check[] = [
  define('providersOf groups and counts in first-appearance order', () => {
    const routes: ModelRoute[] = [
      { provider: 'a', model: '1' },
      { provider: 'b', model: '1' },
      { provider: 'a', model: '2' },
    ]
    const providers = providersOf(routes)
    assert(providers.length === 2, 'two providers')
    assert(providers[0]?.provider === 'a' && providers[0]?.count === 2, 'a keeps both its models')
    assert(providers[1]?.provider === 'b' && providers[1]?.count === 1, 'b counts one')
  }),

  define('providerModels filters to one provider', () => {
    const routes = [...routesOf('a', 2), ...routesOf('b', 3)]
    assert(providerModels(routes, 'b').length === 3, 'only the provider\'s own models')
    assert(providerModels(routes, 'zzz').length === 0, 'an unknown provider has none')
  }),

  define('a big catalogue pages instead of truncating', () => {
    setLocale('es')
    const big = state({ routes: routesOf('nvidia', 40) })
    const p0 = renderModelPicker(big)
    // providers view first: one provider, one page
    assert(p0.keyboard.some((row) => row[0]?.text === 'nvidia · 40'), 'the provider row shows its full count')
    assert(p0.text.includes('página 1/1'), 'a single provider list is one page')
    // drill in
    const inProvider = renderModelPicker({ ...big, provider: 'nvidia', page: 0 })
    const modelTaps = inProvider.keyboard.filter((row) => row[0]?.callback_data.startsWith('m:'))
    assert(modelTaps.length === MODELS_PAGE, `one page of models (got ${modelTaps.length})`)
    assert(inProvider.text.includes(`1/${Math.ceil(40 / MODELS_PAGE)}`), 'the models page count draws')
    const arrows = inProvider.keyboard.flat().filter((b) => b.callback_data.startsWith('mpage:'))
    assert(arrows.length === 1 && arrows[0]?.callback_data === 'mpage:1', 'the next-page arrow points to page 1')
    // every page together covers every model, none dropped
    let seen = new Set<string>()
    for (let page = 0; page < Math.ceil(40 / MODELS_PAGE); page++) {
      const rendered = renderModelPicker({ ...big, provider: 'nvidia', page })
      for (const row of rendered.keyboard) {
        const data = row[0]?.callback_data ?? ''
        if (data.startsWith('m:')) seen.add(data)
      }
    }
    assert(seen.size === 40, `all 40 models are reachable across pages (got ${seen.size})`)
    // page clamp: asking past the end lands on the last page
    const clamped = renderModelPicker({ ...big, provider: 'nvidia', page: 99 })
    assert(clamped.text.includes(`${Math.ceil(40 / MODELS_PAGE)}/${Math.ceil(40 / MODELS_PAGE)}`), 'a page past the end clamps to the last')
  }),

  define('the pick callback uses the absolute index inside the provider', () => {
    setLocale('es')
    const big = state({ routes: routesOf('nvidia', 20), provider: 'nvidia', page: 1 })
    const rendered = renderModelPicker(big)
    const firstOnPage = rendered.keyboard.find((row) => row[0]?.callback_data.startsWith('m:'))
    assert(firstOnPage?.[0]?.callback_data === `m:${MODELS_PAGE}`, 'the second page addresses the ninth model, not restarting at 0')
    // text on page 2 shows a model only from page 2
    assert(firstOnPage?.[0]?.text === `model-${MODELS_PAGE}`, 'the page content follows the page number')
  }),

  define('the picker names the current route and keeps purpose', () => {
    setLocale('es')
    const rendered = renderModelPicker(state({
      routes: routesOf('a', 1),
      current: '➡️ Actual: <code>a/model-0</code>',
    }))
    assert(rendered.text.includes('a/model-0'), 'the current route draws')
    // purpose 'default' uses d: picks
    const providerRendered = renderModelPicker({ ...state({ routes: routesOf('a', 1), purpose: 'default' }), provider: 'a' })
    const tap = providerRendered.keyboard.find((row) => row[0]?.callback_data.startsWith('d:'))
    assert(tap !== undefined, 'a default-purpose pick uses the d: prefix')
  }),

  define('the effort view offers every level, marks current and default', () => {
    setLocale('es')
    const rendered = renderModelPicker({
      purpose: 'session',
      routes: [],
      providers: [],
      page: 0,
      pendingEffort: {
        provider: 'p',
        model: 'm',
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort: 'high',
      },
      currentEffort: 'low',
    })
    assert(rendered.text.includes('Razonamiento'), 'the effort view names itself')
    assert(rendered.text.includes('Actual'), 'the current level line draws')
    const buttons = rendered.keyboard.flat()
    assert(buttons.some((b) => b.callback_data === 'me:0'), 'the first level is tappable')
    assert(buttons.some((b) => b.callback_data === 'me:1'), 'the second level is tappable')
    assert(buttons.some((b) => b.callback_data === 'me:d'), 'the provider default row exists')
    assert(buttons.some((b) => b.callback_data === 'mback'), 'the back row exists')
    assert(buttons[0]?.text.startsWith('✅'), 'the current level is marked')
    assert(buttons[1]?.text.startsWith('⭐'), 'the adapter default is marked')
  }),
]
