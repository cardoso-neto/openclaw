import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig, TelegramDirectConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramEventBindings } from "./bot-handlers.event-bindings.js";
import { createTelegramHandlerAuthorization } from "./bot-handlers.inbound-authorization.js";
import type { TelegramMessagePipeline } from "./bot-handlers.message-pipeline.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import { makeTelegramConfig } from "./bot.config.test-support.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import { setTelegramRuntime } from "./runtime.js";

const FIRE_EMOJI = "\u{1F525}";
const FORUM_CHAT_ID = -1005678;
const FORUM_TOPIC_ID = 77;
const REACTED_MESSAGE_ID = 100;

type ReactionHandler = (ctx: Record<string, unknown>) => Promise<void>;
type TelegramConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>;

const { wasSentByBotMock } = vi.hoisted(() => ({
  wasSentByBotMock: vi.fn<() => boolean | Promise<boolean>>(),
}));
vi.mock("./sent-message-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sent-message-cache.js")>()),
  wasSentByBot: async () => await wasSentByBotMock(),
}));
const runtimeLog = vi.fn();
const processMessageWithReplyChain =
  vi.fn<TelegramMessagePipeline["processMessageWithReplyChain"]>();
const resolveCachedMessageThreadSpec = vi.fn<
  TelegramMessagePipeline["resolveCachedMessageThreadSpec"]
>(async () => undefined);

function buildTelegramConfig({
  topics,
  ...telegram
}: {
  topics?: Record<string, { enabled?: boolean; agentId?: string }>;
} & TelegramConfig = {}): OpenClawConfig {
  return makeTelegramConfig({
    dmPolicy: "open",
    allowFrom: ["*"],
    reactionNotifications: "all",
    groupPolicy: "open",
    groups: { [String(FORUM_CHAT_ID)]: { enabled: true, topics } },
    ...telegram,
  });
}

function buildPrivateTopicConfig({
  direct,
  requireTopic = true,
  topicEnabled = true,
}: {
  direct?: Omit<TelegramDirectConfig, "topics" | "requireTopic">;
  requireTopic?: boolean;
  topicEnabled?: boolean;
} = {}): OpenClawConfig {
  return makeTelegramConfig(
    {
      dmPolicy: "open",
      allowFrom: ["*"],
      reactionNotifications: "all",
      direct: {
        "5678": {
          ...direct,
          requireTopic,
          topics: { [String(FORUM_TOPIC_ID)]: { enabled: topicEnabled, agentId: "topicbot" } },
        },
      },
    },
    { session: { dmScope: "per-channel-peer" } },
  );
}

// Real authorization proves topic-scoped config lookup, not just handler branching.
function registerHandler(
  cfg: OpenClawConfig,
  wasSentByBot: () => boolean | Promise<boolean> = () => true,
): ReactionHandler {
  setRuntimeConfigSnapshot(cfg);
  wasSentByBotMock.mockImplementation(wasSentByBot);
  const handlers = new Map<string, ReactionHandler>();
  const params: RegisterTelegramHandlerParams = {
    accountId: "default",
    ownerAgentId: "main",
    bot: {
      on: (name: string, handler: ReactionHandler) => {
        handlers.set(name, handler);
      },
    } as RegisterTelegramHandlerParams["bot"],
    cfg,
    mediaMaxBytes: 1,
    opts: { token: "tok", buildContext: buildChannelInboundEventContext },
    telegramCfg: {},
    logger: getChildLogger({ module: "telegram/reaction-test" }),
    runtime: { log: runtimeLog, error: vi.fn(), exit: vi.fn() },
    shouldSkipUpdate: () => false,
    resolveGroupPolicy: () => ({ allowlistEnabled: false, allowed: true }),
    resolveGroupActivation: () => undefined,
    resolveGroupRequireMention: () => false,
    resolveTelegramGroupConfig: (chatId, messageThreadId, config) =>
      resolveTelegramScopedGroupConfig(config.channels?.telegram ?? {}, chatId, messageThreadId),
    processMessage: vi.fn<RegisterTelegramHandlerParams["processMessage"]>(),
  };

  createTelegramEventBindings({
    params,
    message: {
      resolveCachedMessageThreadSpec,
      processMessageWithReplyChain,
    },
    authorization: createTelegramHandlerAuthorization(params),
  }).registerReaction();
  const handler = handlers.get("message_reaction");
  if (!handler) {
    throw new Error("expected message_reaction handler");
  }
  return handler;
}

function forumReactionContext(overrides?: {
  oldReaction?: string[];
  newReaction?: string[];
  user?: { id: number; first_name: string; is_bot?: boolean };
  isForum?: boolean;
  isDirectMessages?: boolean;
  chatType?: string;
  updateId?: number;
}) {
  return {
    update: { update_id: overrides?.updateId ?? 900 },
    me: { id: 999, username: "openclaw_bot" },
    getFile: async () => ({}),
    messageReaction: {
      chat: {
        id: overrides?.chatType === "private" ? 5678 : FORUM_CHAT_ID,
        type: overrides?.chatType ?? "supergroup",
        ...(overrides?.isForum === false ? {} : { is_forum: true }),
        ...(overrides?.isDirectMessages ? { is_direct_messages: true } : {}),
      },
      message_id: REACTED_MESSAGE_ID,
      date: 1736380800,
      user: overrides?.user ?? { id: 10, first_name: "Bob", username: "bob_user" },
      old_reaction: (overrides?.oldReaction ?? []).map(emojiReaction),
      new_reaction: (overrides?.newReaction ?? [FIRE_EMOJI]).map(emojiReaction),
    },
  };
}

function emojiReaction(emoji: string) {
  return { type: "emoji", emoji };
}

function privateReaction(overrides?: Parameters<typeof forumReactionContext>[0]) {
  return forumReactionContext({ isForum: false, chatType: "private", ...overrides });
}

const privateTopicReaction = () => privateReaction({ user: { id: 5678, first_name: "Bob" } });
function cacheThread(scope: "forum" | "direct-messages" | "dm", isTopicMessage = false) {
  resolveCachedMessageThreadSpec.mockResolvedValue({
    threadSpec: { scope, id: FORUM_TOPIC_ID },
    isTopicMessage,
  });
}

function dispatchedTurn() {
  expect(processMessageWithReplyChain).toHaveBeenCalledTimes(1);
  return processMessageWithReplyChain.mock.calls[0]![0];
}

describe("registerTelegramReactionHandler forum topic recovery", () => {
  beforeEach(() => {
    setTelegramRuntime(createPluginRuntimeMock());
    processMessageWithReplyChain.mockReset().mockResolvedValue({ kind: "completed" });
    runtimeLog.mockClear();
    resolveCachedMessageThreadSpec.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
  });

  it("puts the reaction in the agent turn and leaves verbose diagnostics free of user content", async () => {
    const log = vi.spyOn(runtimeEnv, "logVerbose").mockImplementation(() => {});
    await registerHandler(buildTelegramConfig())(privateReaction());
    const turn = dispatchedTurn();
    expect(turn.msg.text).toBe(
      `[Emoji reaction update: added ${FIRE_EMOJI} by Bob (@bob_user) on message 100]`,
    );
    expect(turn.options).toMatchObject({
      forceWasMentioned: true,
      messageIdOverride: "900",
      channelIngressResolvers: [expect.any(Function)],
    });
    const diagnostics = log.mock.calls.map(([line]) => line).join("\n");
    expect(diagnostics).not.toContain("Bob");
    expect(diagnostics).not.toContain(FIRE_EMOJI);
  });

  it.each(["private", "supergroup"] as const)(
    "authorizes %s reaction senders before dispatching the complete reaction change",
    async (chatType) => {
      const cfg = buildTelegramConfig({
        dmPolicy: "allowlist",
        allowFrom: ["10"],
        groupPolicy: "allowlist",
        groupAllowFrom: ["10"],
        groups: undefined,
      });
      const handler = registerHandler(cfg);
      const context = (overrides?: Parameters<typeof forumReactionContext>[0]) =>
        forumReactionContext({ isForum: false, chatType, ...overrides });
      await handler(context({ user: { id: 11, first_name: "Denied" } }));
      expect(processMessageWithReplyChain).not.toHaveBeenCalled();
      await handler(
        context({
          oldReaction: [FIRE_EMOJI],
          newReaction: ["\u{1F44D}", "\u{1F389}"],
        }),
      );
      expect(dispatchedTurn().msg.text).toBe(
        `[Emoji reaction update: added \u{1F44D} \u{1F389}; removed ${FIRE_EMOJI} by Bob (@bob_user) on message 100]`,
      );
    },
  );

  it("keeps default own, off, and all notification modes distinct", async () => {
    const cfg = makeTelegramConfig({ dmPolicy: "open", allowFrom: ["*"] });
    const context = privateReaction();
    for (const [mode, sentByBot, expected] of [
      [undefined, false, 0],
      [undefined, true, 1],
      ["off", true, 0],
      ["all", false, 1],
    ] as const) {
      cfg.channels!.telegram!.reactionNotifications = mode;
      await registerHandler(cfg, () => sentByBot)(context);
      expect(processMessageWithReplyChain).toHaveBeenCalledTimes(expected);
      processMessageWithReplyChain.mockClear();
    }
  });

  it("ignores bot actors and unchanged reactions, and dispatches removals", async () => {
    const handler = registerHandler(buildTelegramConfig());
    await handler(privateReaction({ user: { id: 10, first_name: "Bot", is_bot: true } }));
    await handler(privateReaction({ oldReaction: [FIRE_EMOJI] }));
    expect(processMessageWithReplyChain).not.toHaveBeenCalled();
    await handler(privateReaction({ oldReaction: [FIRE_EMOJI], newReaction: [] }));
    expect(dispatchedTurn().msg.text).toBe(
      `[Emoji reaction update: removed ${FIRE_EMOJI} by Bob (@bob_user) on message 100]`,
    );
  });

  it("dispatches custom emoji and ignores paid reactions in a recovered topic", async () => {
    cacheThread("forum");
    const handler = registerHandler(
      buildTelegramConfig({ topics: { [FORUM_TOPIC_ID]: { agentId: "topicbot" } } }),
    );
    const context = forumReactionContext();
    const custom = { type: "custom_emoji", custom_emoji_id: "5368324170671202286" };
    const update = {
      ...context,
      messageReaction: {
        ...context.messageReaction,
        old_reaction: [],
        new_reaction: [custom, { type: "paid" }],
      },
    };
    await handler({
      ...update,
      messageReaction: { ...update.messageReaction, old_reaction: [custom] },
    });
    expect(processMessageWithReplyChain).not.toHaveBeenCalled();
    await handler(update);
    expect(dispatchedTurn().msg.text).toBe(
      "[Emoji reaction update: added custom emoji 5368324170671202286 by Bob (@bob_user) on message 100]",
    );
  });

  it("keeps repeated reactions on the same message distinct by update ID", async () => {
    const handler = registerHandler(buildTelegramConfig());
    await handler(privateReaction({ updateId: 901 }));
    await handler(privateReaction({ updateId: 902 }));
    expect(
      processMessageWithReplyChain.mock.calls.map(([turn]) => turn.options.messageIdOverride),
    ).toEqual(["901", "902"]);
  });

  it("includes the sender in the fallback identity when there is no update ID", async () => {
    await registerHandler(buildTelegramConfig())({ ...privateReaction(), update: {} });
    expect(dispatchedTurn().options.messageIdOverride).toBe("reaction:100:10");
  });

  it.each(["forum", "direct-messages"] as const)(
    "dispatches the reaction with the recovered %s thread",
    async (scope) => {
      const isDirectMessages = scope === "direct-messages";
      cacheThread(scope);
      await registerHandler(buildTelegramConfig())(
        forumReactionContext({ isForum: !isDirectMessages, isDirectMessages }),
      );
      expect(dispatchedTurn().options.threadSpec).toEqual({ scope, id: FORUM_TOPIC_ID });
    },
  );

  it("applies the recovered topic's disabled config instead of the General topic's", async () => {
    cacheThread("forum");
    await registerHandler(
      buildTelegramConfig({
        topics: { "1": { enabled: true }, [String(FORUM_TOPIC_ID)]: { enabled: false } },
      }),
    )(forumReactionContext());
    expect(processMessageWithReplyChain).not.toHaveBeenCalled();
  });

  it.each([
    { scope: "forum", recovered: undefined },
    { scope: "direct-messages", recovered: undefined },
    {
      scope: "direct-messages",
      recovered: { threadSpec: { scope: "forum", id: FORUM_TOPIC_ID }, isTopicMessage: false },
    },
  ] as const)(
    "drops unresolved $scope topic ($recovered), never guessing General",
    async ({ scope, recovered }) => {
      resolveCachedMessageThreadSpec.mockResolvedValue(recovered);
      await registerHandler(buildTelegramConfig({ topics: { "1": { enabled: true } } }))(
        forumReactionContext({
          isForum: scope === "forum",
          isDirectMessages: scope === "direct-messages",
        }),
      );
      expect(processMessageWithReplyChain).not.toHaveBeenCalled();
      expect(runtimeLog).toHaveBeenCalledTimes(1);
      const logged = String(runtimeLog.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("thread-context-unavailable");
      expect(logged).toContain(`chat=${FORUM_CHAT_ID}`);
      expect(logged).toContain(`message=${REACTED_MESSAGE_ID}`);
      expect(logged).not.toContain("bob_user");
      expect(logged).not.toContain(FIRE_EMOJI);
    },
  );

  it.each([
    [true, true, true, true],
    [false, true, true, true],
    [true, false, true, false],
    [undefined, true, true, false],
    [undefined, true, false, true],
  ] as const)(
    "routes private reactions with cached topic=%s, enabled=%s, required=%s",
    async (isTopicMessage, topicEnabled, requireTopic, admitted) => {
      if (isTopicMessage !== undefined) {
        cacheThread("dm", isTopicMessage);
      }
      await registerHandler(buildPrivateTopicConfig({ topicEnabled, requireTopic }))(
        privateTopicReaction(),
      );
      expect(processMessageWithReplyChain).toHaveBeenCalledTimes(admitted ? 1 : 0);
      if (admitted) {
        const turn = dispatchedTurn();
        expect(turn.options.threadSpec?.id).toBe(
          isTopicMessage === undefined ? undefined : FORUM_TOPIC_ID,
        );
        expect(turn.msg.is_topic_message).toBe(isTopicMessage || undefined);
      }
      if (isTopicMessage !== undefined && topicEnabled) {
        expect(resolveCachedMessageThreadSpec).toHaveBeenCalledWith({
          chatId: 5678,
          messageId: REACTED_MESSAGE_ID,
        });
      }
    },
  );

  it("rechecks DM access after the private-topic message was cached", async () => {
    cacheThread("dm", true);
    await registerHandler(
      buildPrivateTopicConfig({
        direct: { dmPolicy: "allowlist", allowFrom: ["5678"] },
      }),
    )(privateTopicReaction());
    expect(dispatchedTurn().msg.from?.id).toBe(5678);

    processMessageWithReplyChain.mockClear();
    await registerHandler(
      buildPrivateTopicConfig({
        direct: { dmPolicy: "allowlist", allowFrom: ["9999"] },
      }),
    )(privateTopicReaction());
    expect(processMessageWithReplyChain).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "awaits own-message lookup before reaction delivery: %s",
    async (sentByBot) => {
      const lookup = createDeferred<boolean>();
      const cfg = buildTelegramConfig({ reactionNotifications: "own" });
      const handler = registerHandler(cfg, () => lookup.promise);
      const delivery = handler(forumReactionContext({ isForum: false }));
      try {
        await Promise.resolve();
        expect(processMessageWithReplyChain).not.toHaveBeenCalled();
      } finally {
        lookup.resolve(sentByBot);
        await delivery;
      }
      expect(processMessageWithReplyChain).toHaveBeenCalledTimes(sentByBot ? 1 : 0);
    },
  );
});
