import {
  filterId,
  SessionFilter,
  SessionFilterConfig,
} from '@waha/core/utils/session-filter';

// waha-session-filter (Mail2Chat, plan A46): the filter may only drop what the service drops; everything it is not sure of passes.

const PN = '972501111111@s.whatsapp.net';
const OTHER = '972502222222@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';
const GROUP2 = '120363000000000002@g.us';
const LID = '111122223333@lid';

function make(
  config: SessionFilterConfig | null,
  opts: {
    chats?: Record<string, { archived?: boolean }>;
    lids?: Record<string, string>;
    logger?: { trace: jest.Mock };
  } = {},
) {
  const asked: string[] = [];
  const filter = new SessionFilter(
    config,
    {
      getChat: async (jid) => {
        asked.push(jid);
        return opts.chats?.[jid] ?? null;
      },
      pnOfLid: async (lid) => opts.lids?.[lid] ?? null,
    },
    opts.logger,
  );
  return { filter: filter, asked: asked };
}

function key(remoteJid: string, extra: Record<string, any> = {}) {
  return { id: 'M1', remoteJid: remoteJid, fromMe: false, ...extra } as any;
}

describe('SessionFilter', () => {
  it('passes everything with no filter', async () => {
    const { filter } = make(null);
    expect(filter.active).toBe(false);
    expect(await filter.include(key(GROUP))).toBe(true);
    expect(await filter.include(key(PN))).toBe(true);
  });

  it('always passes our own messages', async () => {
    const { filter } = make({ dropAll: true, blockedChats: [GROUP] });
    expect(await filter.include(key(GROUP, { fromMe: true }))).toBe(true);
  });

  it('dropAll drops every incoming message', async () => {
    const { filter } = make({ dropAll: true });
    expect(await filter.include(key(PN))).toBe(false);
    expect(await filter.include(key(GROUP))).toBe(false);
  });

  it('blocks a person under any of their ids and a group', async () => {
    const { filter } = make(
      { blockedChats: [PN, GROUP] },
      { lids: { [LID]: PN } },
    );
    expect(await filter.include(key(PN))).toBe(false);
    expect(await filter.include(key('972501111111:7@s.whatsapp.net'))).toBe(false);
    expect(await filter.include(key('972501111111@c.us'))).toBe(false);
    expect(await filter.include(key(LID))).toBe(false); // the number behind the LID is blocked
    expect(await filter.include(key(LID, { remoteJidAlt: PN }))).toBe(false);
    expect(await filter.include(key(GROUP))).toBe(false);
    expect(await filter.include(key(OTHER))).toBe(true);
    expect(await filter.include(key(GROUP2))).toBe(true);
  });

  it('an allowed-groups list lets only those groups through, privates are not touched', async () => {
    const { filter } = make({ allowedGroups: [GROUP] });
    expect(await filter.include(key(GROUP))).toBe(true);
    expect(await filter.include(key(GROUP2))).toBe(false);
    expect(await filter.include(key(PN))).toBe(true);
  });

  it('no allowed-groups list (null) means any group', async () => {
    const { filter } = make({ allowedGroups: null });
    expect(await filter.include(key(GROUP2))).toBe(true);
  });

  it('allowedSenders: a private chat from a client passes, from anyone else is dropped', async () => {
    const { filter } = make({ allowedSenders: ['972501111111'] });
    expect(await filter.include(key(PN))).toBe(true);
    expect(await filter.include(key(OTHER))).toBe(false);
  });

  it('allowedSenders checks the writer of a group message', async () => {
    const { filter } = make({ allowedSenders: ['972501111111'] });
    expect(await filter.include(key(GROUP, { participant: PN }))).toBe(true);
    expect(await filter.include(key(GROUP, { participant: OTHER }))).toBe(false);
  });

  it('allowedSenders resolves a LID through the mapping and drops one it does not know', async () => {
    const known = make({ allowedSenders: ['972501111111'] }, { lids: { [LID]: PN } });
    expect(await known.filter.include(key(LID))).toBe(true);
    expect(await known.filter.include(key(LID, { remoteJidAlt: PN }))).toBe(true);
    const unknown = make({ allowedSenders: ['972501111111'] });
    expect(await unknown.filter.include(key(LID))).toBe(false);
  });

  it('archived: from the store once, then from the chat events', async () => {
    const { filter, asked } = make(
      { ignoreArchived: true },
      { chats: { [GROUP]: { archived: true }, [PN]: { archived: false } } },
    );
    expect(await filter.include(key(GROUP))).toBe(false);
    expect(await filter.include(key(GROUP))).toBe(false);
    expect(await filter.include(key(PN))).toBe(true);
    expect(await filter.include(key(PN))).toBe(true);
    expect(asked.filter((id) => id === GROUP)).toHaveLength(1); // asked once
    // unarchived in WhatsApp: the event is used at once
    filter.onChatsUpdate([{ id: GROUP, archived: false }]);
    expect(await filter.include(key(GROUP))).toBe(true);
    filter.onChatsUpdate([{ id: GROUP, archived: true }]);
    expect(await filter.include(key(GROUP))).toBe(false);
    filter.onChatsDelete([GROUP]);
    expect(await filter.include(key(GROUP))).toBe(false); // asked again, the store says archived
  });

  it('a chat the store does not know is not archived (the message is posted)', async () => {
    const { filter } = make({ ignoreArchived: true });
    expect(await filter.include(key(GROUP2))).toBe(true);
  });

  it('a store that fails does not drop the message', async () => {
    const filter = new SessionFilter({ ignoreArchived: true }, {
      getChat: async () => {
        throw new Error('db');
      },
      pnOfLid: async () => null,
    });
    expect(await filter.include(key(GROUP))).toBe(true);
  });

  it('ignoreReactions is only a flag the reaction stream reads', () => {
    expect(make({ ignoreReactions: true }).filter.ignoreReactions).toBe(true);
    expect(make({}).filter.ignoreReactions).toBe(false);
  });

  it('traces every drop with its reason and counts it', async () => {
    const logger = { trace: jest.fn() };
    const { filter } = make({ blockedChats: [GROUP] }, { logger: logger });
    expect(await filter.include(key(GROUP))).toBe(false);
    expect(await filter.include(key(PN))).toBe(true);
    expect(filter.dropped).toBe(1);
    expect(logger.trace).toHaveBeenCalledTimes(1);
    const [fields, text] = logger.trace.mock.calls[0];
    expect(fields).toMatchObject({ id: 'M1', chat: GROUP, reason: 'blocked' });
    expect(text).toContain('dropped');
    expect(text).toContain('blocked');
  });

  it('gives the reasons: license, group, sender, sender number, archived', async () => {
    const reasons = async (config: SessionFilterConfig, k: any, opts = {}) => {
      const logger = { trace: jest.fn() };
      const { filter } = make(config, { ...opts, logger: logger });
      await filter.include(k);
      return logger.trace.mock.calls[0]?.[0].reason;
    };
    expect(await reasons({ dropAll: true }, key(PN))).toBe('license-ended');
    expect(await reasons({ allowedGroups: [GROUP] }, key(GROUP2))).toBe('group-not-allowed');
    expect(await reasons({ allowedSenders: ['1'] }, key(OTHER))).toBe('sender-not-allowed');
    expect(await reasons({ allowedSenders: ['1'] }, key(LID))).toBe('sender-number-unknown');
    expect(
      await reasons({ ignoreArchived: true }, key(GROUP), { chats: { [GROUP]: { archived: true } } }),
    ).toBe('archived');
  });

  it('normalizes ids', () => {
    expect(filterId('972501111111:5@c.us')).toBe(PN);
    expect(filterId(GROUP)).toBe(GROUP);
    expect(filterId(null)).toBe('');
  });
});
