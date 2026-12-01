import type { Graph } from '../engine/graph'
import { canonical, digest, requireValue } from '../model'
import { isObject } from '../engine/values'
import { REFERENCE_CODE_RECIPE, STARTER_SAMPLE_PREFIX, referenceCodeRecipe } from './recipe-definition.mjs'
import { checkRecipeSamples } from './subflows'

const stepNames: Record<string, string> = {
  trim: 'Trim extra spaces',
  uppercase: 'Convert to uppercase',
  hyphenate: 'Replace spaces with hyphens',
}

export async function previewStarterRecipe(release: unknown) {
  const manifest = referenceCodeRecipe(release)
  requireValue(manifest, 'Starter recipe release not found', 404)
  const graph: Graph = {
    trigger: { type: 'manual', name: 'Started by hand' },
    steps: [
      ...manifest.definition.steps.map(step => ({ ...step, name: stepNames[step.id], type: 'transform' })),
      { id: 'output', type: 'map', name: 'Return the normalized code', input: manifest.definition.result },
    ],
  }
  return { manifest, graph, digest: await digest(canonical({ manifest, graph })) }
}

export async function prepareStarterRecipe(selection: unknown) {
  requireValue(isObject(selection), 'Choose a starter recipe release', 422)
  const recipe = await previewStarterRecipe(selection.release)
  requireValue(selection.digest === recipe.digest, 'The recipe preview changed. Review this release again.', 409)
  const { manifest, graph } = recipe
  await checkRecipeSamples(manifest)
  return {
    name: manifest.name,
    description: `Starter recipe release ${manifest.release}.`,
    graph,
    sample: { input: manifest.samples[0].input },
    sampleSource: `${STARTER_SAMPLE_PREFIX}${REFERENCE_CODE_RECIPE}@${manifest.release}`,
    recipeDigest: recipe.digest,
  }
}
