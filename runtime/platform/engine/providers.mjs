import { mkdir, rm } from 'node:fs/promises'

/**
 * Workspace Provider: owns the filesystem directory behind a Workspace.
 * V0.1 ships a local-directory implementation; a remote/volume-backed
 * provider can be substituted without touching the control plane.
 */
export class WorkspaceProvider {
  async ensure(rootPath) {
    await mkdir(rootPath, { recursive: true })
    return rootPath
  }

  async destroy(rootPath) {
    await rm(rootPath, { recursive: true, force: true })
  }
}

export class LocalWorkspaceProvider extends WorkspaceProvider {}

/**
 * Sandbox Provider: describes the isolation boundary for an execution worker.
 * V0.1 only records the policy applied to the Harness child process
 * (DSH_PERMISSION_MODE + workspace root). Container / external sandbox
 * providers plug in behind this interface later.
 */
export class SandboxProvider {
  async prepare(_request) {
    throw new Error('SandboxProvider.prepare is not implemented')
  }

  async release(_handle) {}
}

export class LocalSandboxProvider extends SandboxProvider {
  async prepare({ workspacePath, mode }) {
    return {
      provider: 'local',
      mode: mode || 'workspace-write',
      workspace_root: workspacePath,
      status: 'active',
    }
  }
}
