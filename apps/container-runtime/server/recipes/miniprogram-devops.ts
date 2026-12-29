// Thin facade for Miniprogram DevOps (`miniprogram-devops-v1`) agent instructions,
// starter workspace files, and transactional project seeding.

export { MINIPROGRAM_DEVOPS_AGENT_INSTRUCTIONS_MD } from './miniprogram-devops/instructions.ts'
export {
  MINIPROGRAM_DEVOPS_STARTER_DATASET,
  buildMiniprogramDevopsStarterFiles,
  type MiniprogramStarterFileSpec,
} from './miniprogram-devops/starter-files.ts'
export {
  buildMiniprogramStarterIntake,
  prepareMiniprogramStarterFiles,
  seedMiniprogramStarterProjectFiles,
  shouldSeedMiniprogramStarter,
  type PreparedMiniprogramStarterBundle,
  type PreparedMiniprogramStarterFile,
} from './miniprogram-devops/starter-seeder.ts'
