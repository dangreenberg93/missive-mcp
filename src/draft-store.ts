/**
 * Saving, rebuilding and sending drafts.
 *
 * Every draft is read back: Missive answers 201 even when it dropped the body, so a success
 * response on its own proves nothing.
 *
 * Missive has no call to edit a draft, nor to send one that exists. Both are done by creating it
 * again from what is stored, and then deleting the original. Stored HTML survives this unchanged.
 */

import type { Draft, EmailAddress, Message } from './types/missive.js';
import type { MissiveClient } from './client.js';
import { authoredPart, bodyWasStored, hasContent, htmlToText } from './draft-body.js';
import { tableShape } from './email-table.js';
import { MissiveAPIError, NotFoundError } from './errors.js';
import { conversationIdOf, fetchMessageById } from './message-fetch.js';
import { errorResult, jsonResult } from './tools/result.js';

export interface DraftInput {
  to_fields: EmailAddress[];
  cc_fields?: EmailAddress[];
  bcc_fields?: EmailAddress[];
  subject: string;
  body: string;
  conversation?: string;
  from_field?: EmailAddress;
  attachments?: { base64_data: string; filename: string }[];
  quote_previous_message?: boolean;
  add_default_signature?: boolean;
}

export interface StoredDraft {
  id: string;
  conversationId: string;
  stored?: Message;
  problems: string[];
}

// The API takes 10 MB of JSON per request, and base64 adds a third.
const MAX_ATTACHMENT_BYTES = 7 * 1024 * 1024;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function conversationLinks(conversationId: string) {
  const path = `mail.missiveapp.com/#inbox/conversations/${conversationId}`;
  return { link: `https://${path}`, app_link: `missive://${path}` };
}

/** What is wrong with the stored draft, if anything. */
function findProblems(sent: DraftInput, stored: Message): string[] {
  const problems: string[] = [];
  if (!bodyWasStored(sent.body, stored.body ?? '')) {
    problems.push('Missive did not store the whole body. Compare stored_text with what you sent.');
  }
  const wanted = tableShape(authoredPart(sent.body));
  const got = tableShape(authoredPart(stored.body ?? ''));
  if (wanted.tables !== got.tables || wanted.rows !== got.rows || wanted.cells !== got.cells) {
    problems.push(
      `Missive changed a table: sent ${wanted.rows} rows and ${wanted.cells} cells, stored ${got.rows} and ${got.cells}.`
    );
  }
  const files = sent.attachments?.length ?? 0;
  if ((stored.attachments?.length ?? 0) < files) {
    problems.push(`Missive stored ${stored.attachments?.length ?? 0} of ${files} attachments.`);
  }
  const conversationId = conversationIdOf(stored);
  if (sent.conversation && conversationId !== sent.conversation) {
    problems.push(
      `The draft is in conversation ${conversationId}, not in the requested conversation ${sent.conversation}.`
    );
  }
  return problems;
}

export interface Delivery {
  /** Unix time to send at. Sent right away if omitted. */
  sendAt?: number;
  autoFollowup?: boolean;
}

/** Creates the draft (or sends or schedules it), then compares what Missive stored with what was asked for. */
export async function storeDraft(client: MissiveClient, draft: DraftInput, delivery?: Delivery): Promise<StoredDraft> {
  const created = await client.post<{ drafts: Draft | Draft[] }>('/drafts', {
    drafts: {
      ...draft,
      send: Boolean(delivery) && !delivery?.sendAt,
      send_at: delivery?.sendAt,
      auto_followup: delivery?.autoFollowup || undefined,
    },
  });
  const { id, conversation } = [created.drafts].flat()[0];

  // From here on the draft exists. Never throw: the caller would retry and create a second one.
  let stored: Message | undefined;
  let problems: string[] = [];
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1) await sleep(1000);
      stored = await fetchMessageById(client, id, delivery ? conversation : undefined);
      problems = stored ? findProblems(draft, stored) : ['It could not be read back.'];
      if (problems.length === 0) break;
    }
  } catch (error) {
    problems = [`It was saved but could not be checked: ${error instanceof Error ? error.message : 'unknown error'}`];
  }
  return { id, conversationId: (stored && conversationIdOf(stored)) ?? conversation ?? '', stored, problems };
}

/** An unsent email draft that can be rebuilt without losing anything. */
export async function loadDraft(client: MissiveClient, draftId: string): Promise<Message> {
  let draft: Message | undefined;
  try {
    draft = await fetchMessageById(client, draftId);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
  if (!draft) {
    throw new Error(`There is no draft ${draftId}. It may have been sent, edited or deleted already.`);
  }
  // A draft has the message ID "<>". A scheduled email already has a real one, but no delivery time.
  if (draft.delivered_at || /[^<>\s]/.test(draft.email_message_id ?? '')) {
    throw new Error(`${draftId} is not an unsent draft: it was sent, received or is scheduled to send.`);
  }
  if (draft.type && draft.type !== 'email') {
    throw new Error(`Only email drafts are supported, and this is a ${draft.type} draft.`);
  }
  if (draft.reply_to_fields?.some((field) => field.address)) {
    throw new Error('This draft has its own Reply-To address, which the API cannot keep. Use Missive instead.');
  }
  return draft;
}

/** Turns a stored draft back into the input that creates it, without the attachments in `skip`. */
export async function draftFromStored(
  client: MissiveClient,
  stored: Message,
  skip: string[] = []
): Promise<DraftInput> {
  const body = stored.body ?? '';
  // An inline image is part of the body, which refers to it by ID.
  const files = (stored.attachments ?? []).filter((file) => !skip.includes(file.id) && !body.includes(file.id));
  const total = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new Error('The attachments are too large for the API (over 7 MB). Do this in Missive instead.');
  }
  const attachments = await Promise.all(
    files.map(async (file) => {
      if (!file.url) throw new Error(`Attachment ${file.filename} cannot be downloaded. Nothing was changed.`);
      const bytes = await client.downloadSignedUrl(file.url, MAX_ATTACHMENT_BYTES);
      return { filename: file.filename, base64_data: Buffer.from(bytes).toString('base64') };
    })
  );
  const people = (fields?: EmailAddress[]) =>
    (fields ?? []).map(({ address, name }) => (name ? { address, name } : { address }));
  return {
    conversation: conversationIdOf(stored),
    subject: stored.subject ?? '',
    body,
    to_fields: people(stored.to_fields),
    cc_fields: people(stored.cc_fields),
    bcc_fields: people(stored.bcc_fields),
    from_field: stored.from_field?.address ? people([stored.from_field])[0] : undefined,
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}

/** Deletes a draft without throwing. A draft that is already gone counts as removed. */
export async function removeDraft(client: MissiveClient, draftId: string): Promise<boolean> {
  try {
    await client.delete(`/drafts/${draftId}`);
    return true;
  } catch (error) {
    return error instanceof NotFoundError;
  }
}

/** Drafts being sent, or whose sending ended unclear. Stops a quick second call from sending twice. */
const sending = new Set<string>();

const addressSet = (addresses: string[]) => [...new Set(addresses.map((a) => a.trim().toLowerCase()))].sort();

export async function sendDraft(
  client: MissiveClient,
  draftId: string,
  recipients: string[],
  subject: string,
  delivery: Delivery = {}
) {
  if (sending.has(draftId)) {
    return errorResult('This draft is already being sent, or an earlier attempt ended unclear. Check the conversation in Missive.');
  }
  sending.add(draftId);
  let unclear = false;
  try {
    const stored = await loadDraft(client, draftId);
    const draft = await draftFromStored(client, stored);

    const actual = addressSet(
      [draft.to_fields, draft.cc_fields, draft.bcc_fields].flatMap((fields) => fields ?? []).map((f) => f.address)
    );
    if (actual.length === 0) return errorResult('The draft has no recipients. Nothing was sent.');
    if (actual.join() !== addressSet(recipients).join()) {
      return errorResult(
        `Nothing was sent: the draft goes to ${actual.join(', ')}, which is not the list you gave. Show the user the real recipients and ask again.`
      );
    }
    if (draft.subject.trim() !== subject.trim()) {
      return errorResult(`Nothing was sent: the draft's subject is "${draft.subject}". Check that this is the right draft.`);
    }
    if (!hasContent(authoredPart(draft.body))) return errorResult('The draft has no text. Nothing was sent.');

    let sent: StoredDraft;
    try {
      sent = await storeDraft(client, draft, delivery);
    } catch (error) {
      const refused = error instanceof MissiveAPIError && error.status >= 400 && error.status < 500 && error.status !== 408;
      const reason = error instanceof Error ? error.message : 'unknown error';
      if (refused) return errorResult(`Missive refused to send it, and the draft is still there: ${reason}`);
      unclear = true;
      return errorResult(
        `It is unclear whether the email was sent: ${reason} Do NOT try again before checking conversation ${draft.conversation} in Missive.`
      );
    }

    const problems = [...sent.problems];
    if (!(await removeDraft(client, draftId))) {
      unclear = true;
      problems.push(`The email was ${delivery.sendAt ? 'scheduled' : 'sent'}, but the old draft ${draftId} is still there. Delete it, do not send it.`);
    }
    return jsonResult({
      status: delivery.sendAt ? 'scheduled' : 'sent',
      send_at: delivery.sendAt && new Date(delivery.sendAt * 1000).toISOString(),
      next_step: delivery.sendAt ? 'Cancel it with delete_draft, using message_id.' : undefined,
      verified: problems.length === 0,
      problems: problems.length > 0 ? problems : undefined,
      message_id: sent.id,
      conversation_id: sent.conversationId,
      ...conversationLinks(sent.conversationId),
      from_field: sent.stored?.from_field ?? draft.from_field,
      to_fields: draft.to_fields,
      cc_fields: draft.cc_fields?.length ? draft.cc_fields : undefined,
      bcc_fields: draft.bcc_fields?.length ? draft.bcc_fields : undefined,
      subject: draft.subject,
      sent_text: htmlToText(authoredPart(sent.stored?.body ?? draft.body)),
    });
  } finally {
    if (!unclear) sending.delete(draftId);
  }
}
