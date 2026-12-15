/**
 * EngineAdapter contract (design V0.1 §6). Every execution engine plugs in
 * behind this interface so the control plane never calls an engine SDK
 * directly. All methods throw PlatformError/EngineError on failure.
 *
 * V0.1 implementations: HarnessAdapter (DeepSeek Harness SDK over stdio).
 */
export class EngineAdapter {
  constructor(config = {}) {
    this.config = config
  }

  async initialize(_config) {
    throw new Error('EngineAdapter.initialize is not implemented')
  }

  async createAgent(_config) {
    throw new Error('EngineAdapter.createAgent is not implemented')
  }

  async createSession(_agent, _config) {
    throw new Error('EngineAdapter.createSession is not implemented')
  }

  async *sendMessage(_session, _message) {
    throw new Error('EngineAdapter.sendMessage is not implemented')
  }

  async cancelRun(_session, _runId) {
    throw new Error('EngineAdapter.cancelRun is not implemented')
  }

  async getSessionHistory(_session) {
    throw new Error('EngineAdapter.getSessionHistory is not implemented')
  }

  async resumeSession(_session) {
    throw new Error('EngineAdapter.resumeSession is not implemented')
  }

  async closeSession(_session) {
    throw new Error('EngineAdapter.closeSession is not implemented')
  }

  async destroyAgent(_agent) {
    throw new Error('EngineAdapter.destroyAgent is not implemented')
  }

  async healthCheck() {
    throw new Error('EngineAdapter.healthCheck is not implemented')
  }
}
