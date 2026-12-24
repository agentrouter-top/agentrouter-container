import type { IncomingMessage, ServerResponse } from 'node:http'
import { SignalEnvelopeSchema } from '@agentrouter-top/container-protocol'
import { HttpError } from '../errors.ts'
import { verifyWebhookSignature } from '../signals.ts'
import { flushTelemetryOutbox, getTelemetrySummary, isTelemetryConfigured } from '../telemetry.ts'
import {
  BusinessSyncTriggerBodySchema,
  ReportTelemetryBodySchema,
  headerStr,
  parseTrafficQuery,
  readJsonBody,
  readRawBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

export async function tryRoutePublicSignals(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store } = ctx
    if (method === 'POST' && pathname === '/api/container/v1/signals/intake') {
      const rawBytes = await readRawBody(req, 1024 * 1024)
      const rawBody = Buffer.from(rawBytes).toString('utf8')
      const verified = verifyWebhookSignature({
        rawBody,
        timestamp: headerStr(req, 'x-agentrouter-timestamp'),
        eventId: headerStr(req, 'x-agentrouter-event-id'),
        signature: headerStr(req, 'x-agentrouter-signature'),
        secret: config.signalIntake.webhookSecret,
        replayWindowSeconds: config.signalIntake.replayWindowSeconds,
      })

      let parsedJson: unknown
      try {
        parsedJson = rawBody.length > 0 ? JSON.parse(rawBody) : {}
      } catch {
        throw new HttpError(400, 'invalid_json', 'Signal webhook body must be valid JSON')
      }

      const envelope = SignalEnvelopeSchema.parse(parsedJson)
      if (envelope.event_id !== verified.eventId) {
        throw new HttpError(
          400,
          'event_id_mismatch',
          'X-AgentRouter-Event-Id header does not match payload.event_id',
        )
      }
      if (envelope.schema_version !== 'v1') {
        throw new HttpError(400, 'unsupported_schema_version', 'Only schema_version="v1" is supported')
      }

      const outcome = await store.ingestSignal(envelope)
      sendJson(res, outcome.status, outcome.body)
      return true
    }
  return false
}

export async function tryRouteAdminTelemetry(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, auth, businessSyncReporter } = ctx
    if (method === 'GET' && pathname === '/api/container/v1/telemetry/summary') {
      auth.requireAdminOrBridgeAuth(req)
      const summary = await getTelemetrySummary(store.pool, config)
      sendJson(res, 200, summary)
      return true
    }

    if (method === 'GET' && pathname === '/api/container/v1/telemetry/traffic') {
      auth.requireAdminOrBridgeAuth(req)
      const trafficSummary = await store.getProjectTrafficSummary(parseTrafficQuery(url))
      sendJson(res, 200, trafficSummary)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/telemetry/report') {
      auth.requireAdminOrBridgeAuth(req)
      const body = ReportTelemetryBodySchema.parse(await readJsonBody(req))
      if (!isTelemetryConfigured(config)) {
        throw new HttpError(
          503,
          'telemetry_not_configured',
          'Store telemetry URL, token, or project ID is not configured',
        )
      }
      const result = await flushTelemetryOutbox(store.pool, config, {
        backfill: body.backfill,
      })
      sendJson(res, result.ok ? 200 : 502, result)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/telemetry/business-sync') {
      auth.requireAdminOrBridgeAuth(req)
      const body = BusinessSyncTriggerBodySchema.parse(await readJsonBody(req))
      if (!businessSyncReporter.isConfigured()) {
        throw new HttpError(
          503,
          'business_sync_not_configured',
          'Store telemetry URL, token, or project ID is not configured',
        )
      }
      const result = await businessSyncReporter.syncNow({ syncMode: body.syncMode })
      sendJson(res, result.ok ? 200 : 502, result)
      return true
    }

    // All remaining customer endpoints require an authenticated subject
    const identity = await auth.requireCustomerIdentity(req)
  return false
}
