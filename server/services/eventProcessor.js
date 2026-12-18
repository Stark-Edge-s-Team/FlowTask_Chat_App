import ProcessedEvent from '../modules/flowtask/ProcessedEvent.model.js';
import eventBus from './eventBus.js';
import { normalizeWebhookPayload } from '../utils/webhookPayloadNormalizer.js';
import logger from '../utils/logger.js';
import { FLOWTASK_EVENTS } from '../config/constants.js';

/**
 * Event Processor — orchestrates webhook event handling.
 *
 * Pipeline: Idempotency Check → Payload Normalization → Event Bus Dispatch → Status Update
 *
 * Responsibilities:
 *  1. Check idempotency (ProcessedEvent table)
 *  2. Normalize FlowTask payload to ChatApp internal format
 *  3. Dispatch to event bus
 *  4. Update processing status
 */

class EventProcessor {
  /**
   * Process a FlowTask webhook event.
   * Returns the processing result for the HTTP response.
   *
   * @param {object} params
   * @param {string} params.deliveryId
   * @param {string} params.eventName
   * @param {string} params.eventVersion
   * @param {object} params.payload - The event data
   * @returns {{ status: 'processed'|'duplicate'|'failed', statusCode: number }}
   */
  async process({ deliveryId, eventName, eventVersion, payload }) {
    const workspaceId = payload?._workspaceId;
    // Normalize once before claiming: profile events retain the same scoped
    // payload atomically with their idempotency record for durable replay.
    const rawPayload = payload?.data || payload;
    const dispatchPayload = {
      ...normalizeWebhookPayload(eventName, rawPayload),
      _workspaceId: workspaceId,
      deliveryId, eventName, eventVersion,
      timestamp: payload?.timestamp,
    };

    // 1. Idempotency check
    const claim = await ProcessedEvent.claimEvent(deliveryId, eventName, workspaceId,
      eventName === FLOWTASK_EVENTS.USER_UPDATED ? dispatchPayload : undefined);

    if (claim.status === 'duplicate') {
      logger.info('Duplicate event skipped', { deliveryId, eventName, workspaceId });
      return { status: 'duplicate', statusCode: 200 };
    }

    // 2. Process the event
    try {
      logger.info('Processing event', {
        deliveryId,
        eventName,
        eventVersion,
        workspaceId,
        step: 'event_processing_start',
      });

      // Dispatch to registered handlers via event bus (await all handlers).
      const dispatchResult = await eventBus.dispatch(eventName, dispatchPayload);

      // If the event was enqueued for async processing (Redis/BullMQ), leave
      // it in the processing state — the worker will mark completion.
      if (dispatchResult && dispatchResult.queued) {
        logger.info('Event enqueued for async processing', {
          deliveryId,
          eventName,
          workspaceId,
          step: 'event_enqueued',
        });
        return { status: 'queued', statusCode: 202 };
      }

      // Otherwise expect a settled result from synchronous dispatch.
      const settled = dispatchResult?.settled || [];

      // Check if any handlers failed
      const failures = settled.filter((r) => r.status === 'rejected');
      if (failures.length > 0) {
        logger.warn('Some event handlers failed', {
          deliveryId,
          eventName,
          workspaceId,
          failedCount: failures.length,
          totalCount: settled.length,
          step: 'handler_partial_failure',
        });
        throw failures[0].reason || new Error('Event handler failed');
      }

      // 3. Mark as completed (now safe — all handlers have settled)
      await ProcessedEvent.markCompleted(deliveryId, workspaceId);

      logger.info('Event processing completed', {
        deliveryId,
        eventName,
        workspaceId,
        handlerCount: settled.length,
        failedCount: failures.length,
        step: 'event_processing_complete',
      });

      return { status: 'processed', statusCode: 200 };
    } catch (error) {
      logger.error('Event processing failed', {
        deliveryId,
        eventName,
        workspaceId,
        error: error.message,
        stack: error.stack,
        step: 'event_processing_error',
      });

      await ProcessedEvent.markFailed(deliveryId, error, workspaceId, dispatchPayload);

      return { status: 'failed', statusCode: 500 };
    }
  }
}

export default new EventProcessor();
