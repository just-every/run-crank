import { REFERENCE_CODE_NAME, REFERENCE_CODE_RELEASES } from '../workflows/recipe-definition.mjs'
import type { previewStarterRecipe } from '../workflows/starter-recipes'
import { esc, hidden, json } from './document'

export function starterRecipesView(recipe: Awaited<ReturnType<typeof previewStarterRecipe>> | null) {
  const paths = REFERENCE_CODE_RELEASES.map(release =>
    `<a class="btn btn-secondary" href="?release=${esc(release)}"${release === recipe?.manifest.release ? ' aria-current="page"' : ''}>Release ${esc(release)}</a>`,
  ).join('')
  const list = `<section class="panel"><h2>${esc(REFERENCE_CODE_NAME)}</h2><p>Standardize reference codes from forms or spreadsheets.</p><nav class="actions" aria-label="Recipe releases">${paths}</nav></section>`
  if (!recipe) return list

  const { manifest, graph, digest } = recipe, sample = manifest.samples[0]
  return `${list}<section class="panel"><h2>Release ${esc(manifest.release)} preview</h2><p>Manual trigger. No connections required.</p>
    <ol>${graph.steps.map(step => `<li>${esc(step.name)}</li>`).join('')}</ol>
  </section>
  <section class="panel"><h2>Synthetic sample</h2><div class="grid">
    <div><h3>Sample input</h3><pre>${json(sample.input)}</pre></div>
    <div><h3>Expected output</h3><pre>${json(sample.output)}</pre></div>
  </div><p class="form-help">Create an unpublished draft and run the sample from its Test tab.</p>
  <form method="post" action="/app/workflow-recipes">${hidden('release', manifest.release)}${hidden('digest', digest)}<button class="btn btn-primary">Create draft from recipe</button></form></section>`
}
