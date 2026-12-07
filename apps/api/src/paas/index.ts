import { coolifyDriver } from './coolify-driver.js';
import { cloudAgentDriver } from './cloud-agent-driver.js';
import { dokployDriver } from './dokploy-driver.js';
import { portainerDriver } from './portainer-driver.js';
import { createDockerSshDriver } from './docker-ssh-driver.js';
import { PaasDriverRegistry } from './driver.js';

export function createDefaultPaasDriverRegistry(): PaasDriverRegistry {
  const dockerSshDriver = createDockerSshDriver();
  return new PaasDriverRegistry()
    .register(coolifyDriver)
    .register(cloudAgentDriver)
    .register(dokployDriver)
    .register(portainerDriver)
    .register(dockerSshDriver);
}

export * from './config.js';
export * from './driver.js';
export * from './service.js';
export { coolifyDriver, redactSensitiveText } from './coolify-driver.js';
export { cloudAgentDriver } from './cloud-agent-driver.js';
export {
  dokployDriver,
  redactSensitiveText as redactSensitiveTextDokploy,
} from './dokploy-driver.js';
export {
  portainerDriver,
  redactSensitiveText as redactSensitiveTextPortainer,
} from './portainer-driver.js';
export {
  createDockerSshDriver,
  type DockerSshExecutor,
  DOCKER_SSH_ALLOWED_COMMANDS,
  assertAllowedDockerCommand,
  buildDockerSshCommand,
} from './docker-ssh-driver.js';
