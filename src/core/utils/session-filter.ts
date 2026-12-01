// Mail2Chat (waha-session-filter): drops a message before WAHA builds an event or saves it, for what the Mail2Chat service would drop anyway
// (plan A46). The rule: it may only drop what the service drops; anything it is not sure of passes (no filter, an archived chat it has not
// read yet, a sender whose number is unknown on a client's own number).
import type { WAMessageKey } from '@adiwajshing/baileys';
import {
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  normalizeJid,
} from '@waha/core/utils/jids';

export interface SessionFilterConfig {
  // License ended: every incoming message of the session is dropped
  dropAll?: boolean;
  // The messages of archived chats
  ignoreArchived?: boolean;
  // Incoming reactions
  ignoreReactions?: boolean;
  // Chat ids (person: number@s.whatsapp.net, group: id@g.us)
  blockedChats?: string[];
  // null/absent: any group. A list: only these groups
  allowedGroups?: string[] | null;
  // null/absent: anyone. A list of phone numbers (digits): only messages written by these (a private chat, or the writer in a group)
  allowedSenders?: string[] | null;
}

export interface SessionFilterContext {
  // The stored chat (its `archived`), or null when the store does not know it
  getChat(jid: string): Promise<{ archived?: boolean | null } | null>;
  // The phone number JID of a LID, or null when not known
  pnOfLid(lid: string): Promise<string | null>;
}

// 123:5@c.us / 123@s.whatsapp.net => 123@s.whatsapp.net; groups and others as they are
export function filterId(jid: string | null | undefined): string {
  if (!jid) {
    return '';
  }
  if (isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) {
    return jid;
  }
  const id = normalizeJid(jid);
  const at = id.indexOf('@');
  if (at < 0) {
    return id;
  }
  const user = id.slice(0, at).split(':')[0];
  const server = id.slice(at + 1);
  return `${user}@${server === 'c.us' ? 's.whatsapp.net' : server}`;
}

function digitsOf(jid: string): string {
  return filterId(jid).split('@')[0];
}

// What the filter says about a message: null = it passes, else the reason it is dropped (for the Trace log)
export type FilterDrop =
  | 'license-ended'
  | 'blocked'
  | 'group-not-allowed'
  | 'sender-not-allowed'
  | 'sender-number-unknown'
  | 'archived';

export interface FilterLogger {
  trace(obj: any, msg?: string): void;
}

export class SessionFilter {
  private readonly blocked: Set<string>;
  private readonly groups: Set<string> | null;
  private readonly senders: Set<string> | null;
  // Archived state seen from the chat events, by chat id (the store is asked for a chat not seen yet)
  private readonly archived = new Map<string, boolean>();
  public dropped = 0;

  constructor(
    private readonly config: SessionFilterConfig | null | undefined,
    private readonly ctx: SessionFilterContext,
    private readonly logger?: FilterLogger,
  ) {
    this.blocked = new Set((config?.blockedChats || []).map(filterId));
    this.groups = Array.isArray(config?.allowedGroups)
      ? new Set(config.allowedGroups.map(filterId))
      : null;
    this.senders = Array.isArray(config?.allowedSenders)
      ? new Set(config.allowedSenders.map((n) => n.replace(/\D/g, '')))
      : null;
  }

  get active(): boolean {
    return !!this.config;
  }

  get ignoreReactions(): boolean {
    return !!this.config?.ignoreReactions;
  }

  // The chat events keep the archived state current (Baileys: chats.upsert, chats.update, chats.delete)
  onChatsUpsert(chats: { id?: string; archived?: boolean | null }[]) {
    for (const chat of chats || []) {
      if (chat?.id) {
        this.archived.set(filterId(chat.id), !!chat.archived);
      }
    }
  }

  onChatsUpdate(updates: { id?: string; archived?: boolean | null }[]) {
    for (const update of updates || []) {
      if (update?.id && update.archived !== undefined) {
        this.archived.set(filterId(update.id), !!update.archived);
      }
    }
  }

  onChatsDelete(ids: string[]) {
    for (const id of ids || []) {
      this.archived.delete(filterId(id));
    }
  }

  // True when the message may go on (an event, the store). Our own messages always pass.
  async include(key: WAMessageKey): Promise<boolean> {
    if (!this.config || !key || key.fromMe) {
      return true;
    }
    const reason = await this.decide(key);
    if (reason) {
      this.dropped++;
      // Trace only: the ids are private (the owner's rule: Trace is where message details may be logged)
      this.logger?.trace(
        {
          id: key.id,
          chat: key.remoteJid,
          chatAlt: key.remoteJidAlt,
          participant: key.participant,
          reason: reason,
        },
        `A message arrived and was dropped by the session filter: ${reason}`,
      );
      return false;
    }
    return true;
  }

  // null: the message passes; else why it is dropped
  private async decide(key: WAMessageKey): Promise<FilterDrop | null> {
    const config = this.config;
    if (config.dropAll) {
      return 'license-ended';
    }
    const chat = key.remoteJid;
    const group = isJidGroup(chat);

    // The chat's ids: a private chat is known by a LID, a number, or both
    const chatIds = group ? [filterId(chat)] : await this.personIds(key.remoteJid, key.remoteJidAlt);

    if (chatIds.some((id) => this.blocked.has(id))) {
      return 'blocked';
    }
    if (group && this.groups && !this.groups.has(filterId(chat))) {
      return 'group-not-allowed';
    }
    if (this.senders) {
      const writer = group
        ? await this.personIds(key.participant, key.participantAlt)
        : chatIds;
      const numbers = writer
        .filter((id) => !isLidUser(id))
        .map((id) => digitsOf(id));
      // A sender whose number is not known is dropped (the service drops it on a WhatsAppCenter phone: no client matches)
      if (numbers.length === 0) {
        return 'sender-number-unknown';
      }
      if (!numbers.some((n) => this.senders.has(n))) {
        return 'sender-not-allowed';
      }
    }
    if (config.ignoreArchived && (await this.isArchived(chatIds))) {
      return 'archived';
    }
    return null;
  }

  // [the jid, its alternate, the number of a LID], normalized, no empty
  private async personIds(
    jid?: string | null,
    alt?: string | null,
  ): Promise<string[]> {
    const ids = [filterId(jid), filterId(alt)].filter(Boolean);
    if (ids.length > 0 && !ids.some((id) => !isLidUser(id))) {
      const lid = ids.find((id) => isLidUser(id));
      try {
        const pn = lid ? await this.ctx.pnOfLid(lid) : null;
        if (pn) {
          ids.push(filterId(pn));
        }
      } catch {
        // not known: no number
      }
    }
    return Array.from(new Set(ids));
  }

  private async isArchived(chatIds: string[]): Promise<boolean> {
    for (const id of chatIds) {
      if (this.archived.get(id) === true) {
        return true;
      }
    }
    // Not seen in an event: ask the store once per chat id and keep the answer; unknown means not archived (the message is posted)
    for (const id of chatIds) {
      if (this.archived.has(id)) {
        continue;
      }
      try {
        const chat = await this.ctx.getChat(id);
        this.archived.set(id, !!chat?.archived);
        if (chat?.archived) {
          return true;
        }
      } catch {
        // the store cannot say: not archived
      }
    }
    return false;
  }
}
