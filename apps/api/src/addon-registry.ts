import type { Addon } from '@moonwitness/orm';
import { manifest as baseAddon } from '@moonwitness/orm-base';
import { manifest as authAddon } from '@moonwitness/auth';
import { jobsManifest } from '@moonwitness/jobs';
import { manifest as integrationAddon } from '@moonwitness/orm-integration';
import { manifest as aiGatewayAddon } from '@moonwitness/orm-ai-gateway';
import { manifest as aiRoutingAddon } from '@moonwitness/orm-ai-routing';
import { manifest as aiUsageAddon } from '@moonwitness/orm-ai-usage';
import { manifest as notificationAddon } from '@moonwitness/orm-notification';
import { manifest as organizationAddon } from '@moonwitness/orm-organization';
import { manifest as paasAddon } from '@moonwitness/orm-paas';
import { manifest as projectAddon } from '@moonwitness/orm-project';
import { manifest as requestAddon } from '@moonwitness/orm-request';
import { manifest as workflowAddon } from '@moonwitness/orm-workflow';
import { manifest as knowledgeAddon } from '@moonwitness/orm-knowledge';
import { whatsappManifest } from './whatsapp/manifest.js';

export interface RegisteredAddon {
  /** Package directory under `packages/`, or `apps/api` for app-local addons. */
  readonly source: string;
  readonly addon: Addon;
}

/**
 * The single source of truth for which addons this deployment installs, and in what order.
 *
 * Order is significant: `base` must precede everything that references `base.*` models, and
 * the workflow/notification addons must precede the knowledge addon that depends on them.
 * Documentation generation and conformance tests read this list, so adding an addon here is
 * enough to make it installed, documented, and verified.
 */
export const addonRegistry: readonly RegisteredAddon[] = [
  { source: 'orm-base', addon: baseAddon },
  { source: 'auth', addon: authAddon },
  { source: 'jobs', addon: jobsManifest },
  { source: 'orm-integration', addon: integrationAddon },
  { source: 'orm-ai-routing', addon: aiRoutingAddon },
  { source: 'orm-ai-gateway', addon: aiGatewayAddon },
  { source: 'orm-ai-usage', addon: aiUsageAddon },
  { source: 'apps/api/src/whatsapp', addon: whatsappManifest },
  { source: 'orm-request', addon: requestAddon },
  { source: 'orm-notification', addon: notificationAddon },
  { source: 'orm-organization', addon: organizationAddon },
  { source: 'orm-paas', addon: paasAddon },
  { source: 'orm-project', addon: projectAddon },
  { source: 'orm-workflow', addon: workflowAddon },
  { source: 'orm-knowledge', addon: knowledgeAddon },
];

/** Manifests in installation order. */
export const addonManifests: readonly Addon[] = addonRegistry.map(({ addon }) => addon);
