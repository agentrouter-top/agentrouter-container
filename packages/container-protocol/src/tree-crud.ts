// Additive schemas for Left-Sidebar File-Tree CRUD, Versions, and Read-Only External References.
// Kept strictly additive & structurally aligned field-for-field with container-runtime schemas.
import { z } from 'zod'
import {
  LifecycleBucketSchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
} from './domain.ts'

export const ProjectFolderSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  area: SandboxAreaSchema,
  lifecycleBucket: LifecycleBucketSchema,
  path: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ProjectFolder = z.infer<typeof ProjectFolderSchema>

export const SandboxFileVersionSchema = z.object({
  id: z.string().min(1),
  fileId: z.string().min(1),
  projectId: z.string().min(1),
  versionNum: z.number().int().positive(),
  versionLabel: z.string().min(1),
  filename: z.string().min(1),
  path: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  note: z.string().nullable().default(null),
  createdBy: z.string().min(1),
  createdAt: z.string().datetime(),
  isCurrent: z.boolean().optional(),
})
export type SandboxFileVersion = z.infer<typeof SandboxFileVersionSchema>

export const ProjectExternalRefSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  sourceKind: z.enum(['personal_space', 'project']),
  sourceProjectId: z.string().min(1).nullable().default(null),
  sourceProjectTitle: z.string().nullable().default(null),
  sourceFileId: z.string().min(1).nullable().default(null),
  sourceFolderPath: z.string().nullable().default(null),
  targetType: z.enum(['file', 'folder']),
  displayName: z.string().min(1),
  sourcePath: z.string().nullable().default(null),
  mimeType: z.string().nullable().default(null),
  bytes: z.number().int().nonnegative().default(0),
  fileCount: z.number().int().nonnegative().default(0),
  stale: z.boolean().default(false),
  createdAt: z.string().datetime(),
})
export type ProjectExternalRef = z.infer<typeof ProjectExternalRefSchema>

export const BridgeExternalRefFileDescriptorSchema = z.object({
  refId: z.string().min(1),
  sourceKind: z.enum(['personal_space', 'project']),
  sourceProjectId: z.string().min(1).nullable().default(null),
  sourceFileId: z.string().min(1),
  mountName: z.string().min(1),
  mountRelPath: SafeRelativePathSchema,
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  readOnly: z.literal(true).default(true),
  downloadPath: z.string().min(1),
})
export type BridgeExternalRefFileDescriptor = z.infer<typeof BridgeExternalRefFileDescriptorSchema>
