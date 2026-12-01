// This edition's identity: what its installed Lobby and its run site say.
// Installed name, colour and optional workspace wording come from src/branding.json.
import type { EditionIdentity } from './base/identity'
import brandingConfig from './branding.json'
import site from '../deploy-site.json'

const branding: { name: string; primaryColor: string; workspaceIntro?: string } = brandingConfig

export const workspaceIntro = branding.workspaceIntro

export const identity: EditionIdentity = {
  product: branding.name,
  deployment: branding.name,
  purpose: '{deployment} connects incoming events to approved actions, with every run visible.',
  tagline: 'The busywork runs itself. Crank connects your apps and runs every step on schedule: a 100% free, open source alternative to Zapier, Make and Workato.',
  signInPath: '/signin',
  // The run site `rer deploy --site` publishes (deploy-site.json).
  runSite: `https://${site.domain}`,
  // An installed instance serves the Lobby at /.
  installedHome: 'lobby',
  theme: '/rer-theme.css',
  mark: '/brand/mark.svg',
  fonts: '/fonts/fonts.css',
  accentColor: branding.primaryColor,
}
