import type { Message, MessageResponse } from './types/missive.js';
import type { MissiveClient } from './client.js';
import { NotFoundError } from './errors.js';

export function normalizeMessagesResponse(
  data: MessageResponse | { messages: Message | Message[] }
): Message[] {
  const { messages } = data;
  if (!messages) return [];
  return Array.isArray(messages) ? messages : [messages];
}

export async function findMessageInConversation(
  client: MissiveClient,
  conversationId: string,
  messageId: string
): Promise<Message | undefined> {
  let cursor: string | undefined;

  while (true) {
    const params: { limit: number; until?: string } = { limit: 10 };
    if (cursor) params.until = cursor;

    const response = await client.get<{ messages: Message[] }>(
      `/conversations/${conversationId}/messages`,
      params
    );

    if (response.messages.length === 0) break;

    const match = response.messages.find((m) => m.id === messageId);
    if (match) return match;

    if (response.messages.length < 10) break;

    const last = response.messages[response.messages.length - 1];
    cursor = String(last.delivered_at || 0);
  }

  return undefined;
}

export async function fetchMessageById(
  client: MissiveClient,
  messageId: string,
  conversationId?: string
): Promise<Message | undefined> {
  try {
    const data = await client.get<MessageResponse | { messages: Message | Message[] }>(
      `/messages/${messageId}`
    );
    return normalizeMessagesResponse(data)[0];
  } catch (error) {
    if (error instanceof NotFoundError && conversationId) {
      return findMessageInConversation(client, conversationId, messageId);
    }
    throw error;
  }
}

export function conversationIdOf(message: Message): string | undefined {
  return typeof message.conversation === 'string' ? message.conversation : message.conversation?.id;
}

/** Full bodies by message or draft ID. The list endpoints return only a short preview. */
export async function hydrateMessageBodies(
  client: MissiveClient,
  ids: string[]
): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();

  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10);

    try {
      const data = await client.get<MessageResponse | { messages: Message | Message[] }>(
        `/messages/${batch.join(',')}`
      );
      for (const message of normalizeMessagesResponse(data)) {
        if (message.body) {
          bodies.set(message.id, message.body);
        }
      }
    } catch (error) {
      if (!(error instanceof NotFoundError)) {
        throw error;
      }

      // Batch may fail if any ID is missing; try individually
      for (const id of batch) {
        try {
          const data = await client.get<MessageResponse | { messages: Message | Message[] }>(
            `/messages/${id}`
          );
          const message = normalizeMessagesResponse(data)[0];
          if (message?.body) {
            bodies.set(message.id, message.body);
          }
        } catch (individualError) {
          if (!(individualError instanceof NotFoundError)) {
            throw individualError;
          }
        }
      }
    }
  }

  return bodies;
}
