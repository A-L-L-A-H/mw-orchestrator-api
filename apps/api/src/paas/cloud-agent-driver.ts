import { PaasDriverError, type PaasConnectorDriver } from './driver.js';

/**
 * ISP Go cloud-agent connector stub aligned with M12 protobuf / ConnectRPC contracts.
 *
 * Keeps Coolify (App/Service/DB PaaS) cleanly separated from ISP data-plane agents
 * (RADIUS/AAA, ACS/TR-069, Flow Telemetry) so there is zero control-plane overlap.
 */
export const cloudAgentDriver: PaasConnectorDriver = {
  descriptor: {
    id: 'cloud_agent',
    label: 'MoonWitness Cloud-Agent (ISP M12/M13)',
    implemented: false,
    capabilities: [],
    summary:
      'Reserved connector for Go ISP cloud-agent nodes (RADIUS, ACS/TR-069, Telemetry) via M12/M13 ConnectRPC contracts.',
  },

  async testConnection() {
    throw new PaasDriverError(
      'cloud_agent ConnectRPC control-plane transport is scheduled in M13; only coolify is currently active.',
      501,
      'DRIVER_NOT_IMPLEMENTED'
    );
  },

  async discoverWorkloads() {
    throw new PaasDriverError(
      'cloud_agent ConnectRPC discovery is scheduled in M13.',
      501,
      'DRIVER_NOT_IMPLEMENTED'
    );
  },

  async executeAction() {
    throw new PaasDriverError(
      'cloud_agent action dispatch is scheduled in M13.',
      501,
      'DRIVER_NOT_IMPLEMENTED'
    );
  },
};
