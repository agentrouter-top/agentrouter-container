// Shared actor and lane schemas for timeline events and annotations.
import { z } from 'zod'

export const EventActorRoleSchema = z.enum(['customer', 'agent', 'system'])
export type EventActorRole = z.infer<typeof EventActorRoleSchema>

export const EventActorSchema = z.object({
  role: EventActorRoleSchema,
  id: z.string().min(1),
  name: z.string().optional(),
})
export type EventActor = z.infer<typeof EventActorSchema>

export const EventLaneSchema = z.enum(['frontdesk', 'worker', 'system'])
export type EventLane = z.infer<typeof EventLaneSchema>
