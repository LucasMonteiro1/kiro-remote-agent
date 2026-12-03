import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { homedir } from 'os';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  SortOrderType,
  Events,
  GatewayIntentBits,
  Partials,
  type ButtonInteraction,
  type Message,
  type MessageCreateOptions,
  type ThreadChannel,
} from 'discord.js';
import type { AgentConfig } from './config';
import type { Hub, ApprovalResolvedInfo } from './hub';
import type { HubEvent, MessageAttachment, ToolApprovalDecision } from './hubProtocol';
import { isChildSession, type SessionSummary } from './sessionScanner';
import { isAudioAttachment, transcribeAudioAttachments, unavailableReason } from './audioTranscribe';

/** Discord hard-caps a single message at this many characters. */
const DISCORD_MESSAGE_LIMIT = 2000;
/** Discord thread/post title cap. */
const DISCORD_TITLE_LIMIT = 100;
/** Sentinel meaning "the daemon's own fixed default kiro-cli session" — kept out of the sessionId->thread map's key space since it maps to a persistent thread instead of a dynamically created one. */
const DEFAULT_SESSION_KEY = '__default__';
/**
 * Sentinel meaning "create a brand new Kiro IDE session for this prompt".
 * Must match NEW_SESSION_SENTINEL in ide-extension/src/extension.ts — that
 * extension already implements the other half of this flow (creating the
 * session via `kiroAgent.sessions.create` and replying with a
 * `status: "session:<id>"` event tagged with this same sentinel). This
 * constant is never written into the persisted thread map; it only routes
 * one request through the hub.
 */
const NEW_SESSION_SENTINEL = '__new__';

/** Messages and new posts older than this are not delivered by the catch-up; replaying a days-old request would be more surprising than useful. */
const CATCH_UP_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** Upper bound of pages (100 messages each) read per thread in one catch-up. */
const CATCH_UP_MAX_PAGES = 5;
/** How long a recovered post waits for its IDE session to be created before the next one is sent, so the FIFO in pendingNewSessionThreads pairs each reply with the right post. */
const CATCH_UP_POST_TIMEOUT_MS = 120_000;
/** Grace period after an IDE window connects before catching up, so several windows reconnecting together are all there to compete for ownership. */
const IDE_CONNECT_DEBOUNCE_MS = 5_000;
/** handledPosts keeps only this many recent ids. */
const MAX_HANDLED_POSTS = 500;

interface ThreadMapFile {
  /** sessionId (or DEFAULT_SESSION_KEY) -> Discord thread id. */
  threads: Record<string, string>;
  /** thread id -> id of the newest message the catch-up no longer needs to look at. */
  lastForwarded?: Record<string, string>;
  /** User-created forum posts already turned into a new-session request (or rejected), most recent last. */
  handledPosts?: string[];
}

/**
 * Discord is now the entire "remote client" side of this system — it
 * replaces the old phone/browser PWA, the Vercel relay that served it,
 * and the Cloudflare Tunnel that exposed the hub publicly. None of that
 * infrastructure exists anymore: this bot runs in the same process as the
 * daemon, connects *outbound* to Discord's gateway (so, like everything
 * else in this daemon, it never needs an open inbound port), and Discord
 * itself provides push notifications, a real mobile app, and durable
 * message history for free.
 *
 * Layout: one Forum channel (DISCORD_FORUM_CHANNEL_ID), one thread per
 * chat — the daemon's fixed default session gets a single persistent
 * thread (created on first use, then reused forever); every local Kiro
 * IDE session gets its own thread, created the first time an event for
 * that sessionId arrives. The mapping is persisted to a small JSON file
 * (THREAD_MAP_PATH) so restarting the daemon doesn't create duplicate
 * threads for sessions that already have one.
 *
 * Sending a plain message (not a reply/slash command) inside a session's
 * thread is how you talk back to that session — mirrors the old
 * chat-input-box UX with zero custom UI needed.
 */
export class DiscordBot {
  private readonly client: Client;
  private readonly threadMapPath: string;
  private threadMap: Record<string, string>;
  /** requestId -> discord message, so a button click can edit the original message to show the outcome. */
  private readonly pendingApprovalMessages = new Map<string, Message>();
  /** toolName shown alongside a pending approval_request, purely for the edited message's final text. */
  private readonly pendingApprovalMeta = new Map<string, { promptText: string; toolName?: string }>();
  private ready = false;
  /** Set once rehydrateThreadMapFromForum has finished (successfully or not). */
  private threadMapReady = false;
  /** Events that arrive before the client finishes logging in (e.g. the daemon's own startup status message) are buffered here and flushed once ready, instead of being silently dropped. */
  private readonly pendingEvents: HubEvent[] = [];
  /**
   * Discord thread ids waiting for a Kiro IDE window to report back which
   * real sessionId it created, FIFO. The Kiro Remote Bridge extension
   * doesn't correlate its "session:<id>" status reply to any particular
   * caller — for a single-owner, one-request-at-a-time tool this queue is
   * enough to match each new-session request to the thread that asked
   * for it.
   */
  private readonly pendingNewSessionThreads: string[] = [];
  /**
   * Catch-up state. Discord doesn't replay gateway events missed while the
   * bot was offline (Mac asleep/off, daemon restarting), and the hub doesn't
   * replay events broadcast while no IDE window was connected. Without this,
   * a post or message sent in either window was silently lost.
   */
  private lastForwarded: Record<string, string> = {};
  private handledPosts: string[] = [];
  /** Posts being turned into a session right now (live event and catch-up can race on the same post). */
  private readonly postsInProgress = new Set<string>();
  /** Message ids already forwarded, so the live handler and a concurrent catch-up never deliver one twice. */
  private readonly forwardedMessageIds = new Set<string>();
  /** Recovered post -> newest follow-up folded into its opening prompt; becomes the thread's watermark once the session is mapped. */
  private readonly postWatermarks = new Map<string, string>();
  /** Threads already told "IDE offline" since the last catch-up, so a burst of messages gets one notice. */
  private readonly offlineNoticeThreads = new Set<string>();
  private catchUpRunning = false;
  private catchUpAgain = false;
  private ideConnectTimer: NodeJS.Timeout | null = null;
  /**
   * Thread lookups/creations in flight, keyed like threadMap. Hub events are
   * handled concurrently (fire-and-forget), so a burst of events for a
   * session without a thread used to make each one create its own post —
   * the duplicate "[workspace] same title" posts. Every caller for the same
   * key now awaits the same promise instead.
   */
  private readonly threadInFlight = new Map<string, Promise<ThreadChannel | null>>();
  /**
   * Event ids for user_message events *this bot itself* created by calling
   * hub.sendUserMessage (i.e. the user typed into a Discord thread, or a
   * forum post's starter message). Those are already visible in Discord as
   * the user's own message, so handleHubEvent must not re-post them.
   *
   * A user_message can also arrive from the *IDE extension* (via
   * push_event, when you type directly into the Kiro IDE chat panel) — that
   * one is NOT in this set, and must be posted so the phone/Discord side
   * sees what was typed in the IDE. Entries are removed once seen, since
   * handleHubEvent only ever needs to check each event once.
   */
  private readonly ownMessageEventIds = new Set<string>();
  /**
   * Per-thread "está digitando..." keep-alive. Discord's typing indicator
   * lasts only ~10s per `sendTyping()` call and there's no explicit "stop"
   * API — it just fades once you stop refreshing it (or the moment you post
   * a message). While a session is churning through thoughts/tool calls
   * (which can span many seconds with no visible message), we re-send the
   * indicator on an interval so the phone shows a live "processing" cue.
   *
   * A terminal event (assistant reply, error, or an approval that now needs
   * the user) stops it explicitly — but we must NOT rely on that alone: a
   * turn can end on a plain activity event (e.g. a final tool_call or a
   * "turn complete" status) with no terminal event ever arriving, which
   * would leave the interval firing sendTyping() forever — the phantom
   * "escrevendo" with no session actually running. So each entry also
   * carries an `expiresAt` deadline that every activity event pushes
   * forward; the refresh loop stops itself once that deadline passes,
   * guaranteeing the indicator fades on its own shortly after activity
   * genuinely stops, regardless of whether a terminal event showed up.
   */
  private readonly typingTimers = new Map<string, { timer: NodeJS.Timeout; expiresAt: number }>();
  /** How long after the last activity event the typing keep-alive self-expires, in ms. Kept a little above the 8s refresh cadence so a steadily-working session never flickers, but short enough that a turn ending silently clears within a few seconds. */
  private static readonly TYPING_MAX_IDLE_MS = 12_000;
  /** Refresh cadence for re-sending the indicator; must stay under Discord's ~10s typing lifetime. */
  private static readonly TYPING_REFRESH_MS = 8_000;

  constructor(
    private readonly config: AgentConfig,
    private readonly hub: Hub,
  ) {
    // Anchor a relative thread-map path to the install home (KIRO_REMOTE_HOME,
    // falling back to ~/.kiro-remote-agent), NOT the process CWD. The default
    // is "./discord-threads.json"; resolving it against the CWD meant the map
    // moved whenever the daemon's WorkingDirectory changed (e.g. migrating the
    // launchd/systemd unit between install layouts), which silently orphaned
    // every already-created thread and spawned duplicates. An absolute path in
    // .env is honored as-is.
    const configuredMapPath = config.DISCORD_THREAD_MAP_PATH;
    if (isAbsolute(configuredMapPath)) {
      this.threadMapPath = configuredMapPath;
    } else {
      const home = process.env.KIRO_REMOTE_HOME || join(homedir(), '.kiro-remote-agent');
      this.threadMapPath = resolve(home, configuredMapPath);
    }
    this.threadMap = this.loadThreadMap();
    this.loadCatchUpState();

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    this.client.once(Events.ClientReady, () => {
      this.ready = true;
      console.log(`[discord] logged in as ${this.client.user?.tag}`);
      // Rebuild the sessionId->thread map from threads that already exist in
      // the forum before replaying buffered events, so a lost/empty map (e.g.
      // after an install-layout migration) reuses the existing thread for a
      // session instead of creating a duplicate. Best-effort: failures here
      // just leave the map as-is.
      void this.ensureForumSortedByActivity();
      void this.rehydrateThreadMapFromForum()
        .catch((err) => console.error('[discord] thread-map rehydrate failed:', err))
        .finally(() => {
          this.threadMapReady = true;
          const buffered = this.pendingEvents.splice(0, this.pendingEvents.length);
          for (const event of buffered) {
            void this.handleHubEvent(event);
          }
          this.requestCatchUp('startup');
        });
    });

    // A gateway reconnect that had to start a new session (long sleep, long
    // outage) does not replay what was sent meanwhile; a successful resume
    // does, so only ShardReady needs a catch-up. The first ShardReady comes
    // with ClientReady, before the map is ready, and is skipped here.
    this.client.on(Events.ShardReady, () => {
      if (this.threadMapReady) this.requestCatchUp('gateway reconnect');
    });

    this.client.on(Events.MessageCreate, (message) => void this.handleMessage(message));
    this.client.on(Events.ThreadCreate, (thread) => void this.handleThreadCreate(thread));
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isButton()) void this.handleButton(interaction);
    });

    this.hub.onEvent = (event) => void this.handleHubEvent(event);
    this.hub.onApprovalResolved = (info) => void this.handleApprovalResolved(info);
    this.hub.onLocalSessions = () => void this.reconcileThreadTitles();
    this.hub.onIdeConnected = () => {
      if (this.ideConnectTimer) clearTimeout(this.ideConnectTimer);
      this.ideConnectTimer = setTimeout(() => {
        this.ideConnectTimer = null;
        this.requestCatchUp('IDE connected');
      }, IDE_CONNECT_DEBOUNCE_MS);
      this.ideConnectTimer.unref?.();
    };
  }

  async start(): Promise<void> {
    await this.client.login(this.config.DISCORD_BOT_TOKEN);
  }

  async stop(): Promise<void> {
    for (const entry of this.typingTimers.values()) clearInterval(entry.timer);
    this.typingTimers.clear();
    if (this.ideConnectTimer) clearTimeout(this.ideConnectTimer);
    await this.client.destroy();
  }

  // --- incoming from Discord ---

  private async handleMessage(message: Message): Promise<void> {
    if (message.author.bot) return;
    if (!this.ready) return;

    const channel = message.channel;
    if (!channel.isThread()) return; // only thread replies are chat input; the forum channel's top level is just a list of posts
    if (channel.parentId !== this.config.DISCORD_FORUM_CHANNEL_ID) return;

    const sessionKey = this.sessionIdForThread(channel.id);
    if (sessionKey === undefined) return; // a thread we don't recognize (e.g. created manually) — ignore

    await this.forwardToSession(channel, sessionKey, [message]);
  }

  /**
   * Sends one or more user messages of a session thread as a single prompt
   * (several at once only when the catch-up delivers what piled up while
   * offline; separate prompts would hit "a prompt is already in-flight").
   * `messages` must be oldest first. When no IDE window is connected the
   * messages are left pending, not marked forwarded, so the catch-up that
   * runs when a window connects delivers them.
   */
  private async forwardToSession(thread: ThreadChannel, sessionKey: string, messages: Message[]): Promise<boolean> {
    const fresh = messages.filter((m) => !this.forwardedMessageIds.has(m.id));
    if (fresh.length === 0) return false;

    const isDefault = sessionKey === DEFAULT_SESSION_KEY;
    // The default chat is answered by the daemon's own kiro-cli session; only
    // IDE sessions need a connected window.
    if (!isDefault && !this.hub.hasIdeConnection()) {
      if (!this.offlineNoticeThreads.has(thread.id)) {
        this.offlineNoticeThreads.add(thread.id);
        await thread
          .send('⏳ O Kiro IDE não está conectado agora. Entrego esta mensagem assim que ele reconectar.')
          .catch(() => {});
      }
      return false;
    }

    for (const m of fresh) this.rememberForwarded(m.id);
    this.advanceWatermark(thread.id, fresh[fresh.length - 1]!.id);

    const text = fresh
      .map((m) => m.content.trim())
      .filter(Boolean)
      .join('\n\n');
    const images: MessageAttachment[] = [];
    const audios: MessageAttachment[] = [];
    for (const m of fresh) {
      const split = splitAttachments(m);
      images.push(...split.images);
      audios.push(...split.audios);
    }
    // An image-only or audio-only message (no caption) is still a valid
    // prompt — don't drop it just because the text is empty.
    if (!text && images.length === 0 && audios.length === 0) return false;

    const prompt = await this.buildPromptWithAudio(thread, text, audios);
    // If the whole message was an unusable voice note (nothing to
    // transcribe, no caption, no image), buildPromptWithAudio already
    // explained why in-thread; don't forward an empty prompt.
    if (!prompt && images.length === 0) return false;

    const eventId = randomUUID();
    this.ownMessageEventIds.add(eventId);
    // Light the typing cue the instant we forward the prompt, so there's
    // immediate feedback even before the session emits its first thought /
    // tool call. The interval then keeps it alive until a terminal event
    // arrives; if the session somehow produces nothing, it just fades.
    this.startTyping(thread);
    this.hub.sendUserMessage(prompt, isDefault ? undefined : sessionKey, eventId, images);
    return true;
  }

  /**
   * Turns any audio attachments into text and folds it into the prompt,
   * leaving images to travel on as attachments as before. Voice notes are
   * transcribed locally (bundled whisper.cpp) into text here at the entry
   * point, so everything downstream — the daemon's default kiro-cli session
   * and the IDE extension alike — only ever sees a plain text prompt and
   * neither needs to know audio exists. The transcript is echoed back into
   * the thread so you can see what was understood. Returns the (possibly
   * augmented) prompt text.
   */
  private async buildPromptWithAudio(
    thread: ThreadChannel,
    text: string,
    audios: MessageAttachment[],
  ): Promise<string> {
    if (audios.length === 0) return text;

    const reason = unavailableReason(this.config);
    if (reason) {
      // Can't transcribe on this install — tell the user once, in-thread,
      // rather than silently swallowing their voice note.
      await thread.send(`⚠️ ${reason}`).catch(() => {});
      return text;
    }

    let transcript = '';
    try {
      transcript = await transcribeAudioAttachments(this.config, audios);
    } catch (err) {
      console.error('[discord] audio transcription failed:', err);
    }

    if (!transcript) {
      await thread.send('⚠️ Não consegui transcrever o áudio enviado.').catch(() => {});
      return text;
    }

    // Echo the transcript so the user can confirm it was understood
    // correctly (and correct it in a follow-up if not).
    await this.sendChunked(thread, `🎤 _Transcrição do áudio:_\n> ${transcript.replace(/\n/g, '\n> ')}`);

    return text ? `${text}\n\n${transcript}` : transcript;
  }

  private async handleButton(interaction: ButtonInteraction): Promise<void> {
    const [prefix, decision, requestId] = interaction.customId.split(':');
    if (prefix !== 'approval') return;
    await interaction.deferUpdate();

    const channel = interaction.channel;
    const sessionId =
      channel && 'isThread' in channel && channel.isThread() ? this.sessionIdForThread(channel.id) : undefined;

    this.hub.respondToApproval(
      requestId!,
      decision as ToolApprovalDecision,
      sessionId === DEFAULT_SESSION_KEY ? undefined : sessionId,
    );
    // The actual message edit happens in handleApprovalResolved, triggered
    // by the hub's onApprovalResolved callback — this keeps "a decision was
    // applied" a single code path regardless of whether it came from this
    // button or from resolving the prompt directly in the IDE.
  }

  // --- outgoing to Discord ---

  private async handleHubEvent(event: HubEvent): Promise<void> {
    // Also hold events while the forum rehydrate is running: posting before
    // the map is rebuilt would create a second post for a session that
    // already has one.
    if (!this.ready || !this.threadMapReady) {
      this.pendingEvents.push(event);
      return;
    }
    // approval_response is purely informational for the extension/daemon
    // side; Discord's view of "this was answered" comes from
    // handleApprovalResolved editing the original approval_request message
    // instead, so there's nothing additional to post for this type.
    if (event.type === 'approval_response') return;
    // A user_message this bot itself originated (typed into a Discord
    // thread, or a forum post's starter message) is already visible there
    // as the user's own message — posting it again would just double it.
    // A user_message from the IDE extension (typed directly into the Kiro
    // IDE chat panel) is NOT in this set and falls through to be posted,
    // since that's the only way it reaches Discord at all.
    if (event.type === 'user_message') {
      if (this.ownMessageEventIds.delete(event.id)) return;
    }

    // The extension's reply to a NEW_SESSION_SENTINEL request: not a
    // message to display, but the signal to map the waiting forum thread
    // to the real session id the IDE just created.
    if (event.type === 'status' && event.sessionId === NEW_SESSION_SENTINEL && event.text.startsWith('session:')) {
      await this.handleNewSessionCreated(event.text.slice('session:'.length));
      return;
    }
    // The only other event the extension tags with the sentinel is an
    // error from a failed session creation (see extension.ts's
    // handleRemoteMessage catch block) — route it to whichever forum
    // thread is still waiting rather than creating a thread keyed by the
    // literal sentinel string.
    if (event.sessionId === NEW_SESSION_SENTINEL) {
      const threadId = this.pendingNewSessionThreads.shift();
      if (threadId) this.stopTyping(threadId); // session creation failed — drop the "processing" cue we lit on post creation
      const thread = threadId ? await this.fetchThread(threadId) : null;
      const text = formatEventText(event);
      if (thread && text) await thread.send(text).catch(() => {});
      return;
    }

    // Workflow step / sub-agent sessions are internal to a parent session the
    // user started. They never get their own post: the parent session already
    // receives each step's outcome as a notification in its own transcript,
    // which reaches the parent's thread through its own events.
    if (event.sessionId && isChildSession(event.sessionId)) return;

    try {
      const thread = await this.getOrCreateThread(event.sessionId);
      if (!thread) return;

      // Keep a live "está digitando..." cue while the session is working.
      // Intermediate activity (thoughts, tool calls, progress status) turns
      // it on / keeps it alive; a terminal event for the turn (final reply,
      // error, or an approval that now waits on the user) turns it off. The
      // final assistant_message posting right after this already clears the
      // indicator instantly, so stopping here just prevents the interval
      // from re-lighting it afterwards.
      if (event.type === 'thought' || event.type === 'tool_call' || event.type === 'status') {
        this.startTyping(thread);
      } else if (event.type === 'assistant_message' || event.type === 'error') {
        this.stopTyping(thread.id);
      }

      if (event.type === 'approval_request') {
        this.stopTyping(thread.id);
        await this.postApprovalRequest(thread, event.id, event.promptText, event.toolName);
        return;
      }

      const text = formatEventText(event);
      if (!text) return;
      await this.sendChunked(thread, text);
    } catch (err) {
      console.error('[discord] failed to deliver event:', err);
    }
  }

  private async postApprovalRequest(
    thread: ThreadChannel,
    requestId: string,
    promptText: string,
    toolName: string | undefined,
  ): Promise<void> {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`approval:approve:${requestId}`)
        .setLabel('Aprovar')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`approval:approve_always:${requestId}`)
        .setLabel('Sempre')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`approval:deny:${requestId}`)
        .setLabel('Recusar')
        .setStyle(ButtonStyle.Danger),
    );

    const header = toolName ? `**Aprovação necessária · ${escapeMarkdown(toolName)}**` : '**Aprovação necessária**';
    const body = truncate(promptText, DISCORD_MESSAGE_LIMIT - header.length - 20);

    const sent = await thread.send({ content: `${header}\n\`\`\`\n${body}\n\`\`\``, components: [row] });
    this.pendingApprovalMessages.set(requestId, sent);
    this.pendingApprovalMeta.set(requestId, { promptText, toolName });
  }

  private async handleApprovalResolved(info: ApprovalResolvedInfo): Promise<void> {
    const message = this.pendingApprovalMessages.get(info.requestId);
    const meta = this.pendingApprovalMeta.get(info.requestId);
    if (!message || !meta) return;
    this.pendingApprovalMessages.delete(info.requestId);
    this.pendingApprovalMeta.delete(info.requestId);

    const header = meta.toolName
      ? `**Aprovação · ${escapeMarkdown(meta.toolName)}**`
      : '**Aprovação**';
    const body = truncate(meta.promptText, DISCORD_MESSAGE_LIMIT - header.length - 40);
    const decisionLabel = describeDecision(info.decision);

    try {
      await message.edit({
        content: `${header}\n\`\`\`\n${body}\n\`\`\`\n✅ Decisão: **${decisionLabel}**`,
        components: [],
      });
    } catch (err) {
      console.error('[discord] failed to edit resolved approval message:', err);
    }
  }

  // --- new-session flow: a fresh forum post starts a new Kiro IDE session ---

  /**
   * Fires for every new thread in the guild, including ones this bot
   * itself created via getOrCreateThread — those are filtered out by
   * checking the thread map so this doesn't loop back on itself. A forum
   * post the *user* created (through Discord's own "new post" UI) has its
   * first message content used as the initial prompt, and is routed
   * through the extension's NEW_SESSION_SENTINEL flow to create a real
   * Kiro IDE session, exactly like starting a new session used to work
   * from the old PWA's "Nova sessão" composer.
   */
  private async handleThreadCreate(thread: ThreadChannel): Promise<void> {
    if (!this.ready) return;
    await this.processNewPost(thread, false);
  }

  /**
   * Turns a user-created forum post into a new-session request. Shared by
   * the live ThreadCreate event and the catch-up (`recovered`), and guarded
   * so the two never send the same post twice. Returns true when the request
   * was sent to the IDE.
   */
  private async processNewPost(thread: ThreadChannel, recovered: boolean): Promise<boolean> {
    if (thread.parentId !== this.config.DISCORD_FORUM_CHANNEL_ID) return false;
    if (this.sessionIdForThread(thread.id) !== undefined) return false; // a thread we already created/track
    if (this.handledPosts.includes(thread.id) || this.postsInProgress.has(thread.id)) return false;
    this.postsInProgress.add(thread.id);

    try {
      const starter = await thread.fetchStarterMessage().catch(() => null);
      // This event fires for every new thread in the forum, including ones
      // this bot itself just created via getOrCreateThread — the gateway's
      // ThreadCreate push can (and does) arrive before that REST call's own
      // promise resolves in this process, so the `sessionIdForThread` check
      // above can't be relied on alone to filter those out (see the
      // getOrCreateThread doc comment). A thread's starter message author
      // is a race-proof signal instead: only this bot ever posts a
      // session's opening "Sessão local: ..."/"Chat padrão..." message, so
      // any thread whose starter was written by it is never a real user
      // request, regardless of timing.
      if (starter?.author.id === this.client.user?.id) return false;
      // Unreadable starter (network blip, deleted message): leave the post
      // unhandled so a later catch-up can retry it.
      if (!starter) return false;

      // Without a connected window nobody would create the session; leave
      // the post unhandled so the catch-up picks it up on reconnect.
      if (!this.hub.hasIdeConnection()) {
        if (!this.offlineNoticeThreads.has(thread.id)) {
          this.offlineNoticeThreads.add(thread.id);
          await thread
            .send('⏳ O Kiro IDE não está conectado agora. Crio a sessão assim que ele reconectar.')
            .catch(() => {});
        }
        return false;
      }

      this.markPostHandled(thread.id);

      // A recovered post may have follow-ups typed while it had no session.
      // They go in the opening prompt: sent separately, they would hit the
      // session mid-turn and fail with "a prompt is already in-flight".
      const followUps = recovered
        ? (await this.fetchMessagesAfter(thread, starter.id)).filter(
            (m) => !m.author.bot && m.createdTimestamp >= Date.now() - CATCH_UP_MAX_AGE_MS,
          )
        : [];
      const opening = [starter, ...followUps];
      // A follow-up is often the same request resent because the post got no answer.
      const text = [...new Set(opening.map((m) => m.content.trim()).filter(Boolean))].join('\n\n');
      const images: MessageAttachment[] = [];
      const audios: MessageAttachment[] = [];
      for (const m of opening) {
        const split = splitAttachments(m);
        images.push(...split.images);
        audios.push(...split.audios);
      }
      if (followUps.length > 0) {
        for (const m of followUps) this.rememberForwarded(m.id);
        this.postWatermarks.set(thread.id, followUps[followUps.length - 1]!.id);
      }
      if (!text && images.length === 0 && audios.length === 0) {
        await thread.send('⚠️ Não encontrei texto, imagem nem áudio na primeira mensagem deste post — envie o pedido inicial (texto, imagem e/ou áudio) no corpo do post.');
        return false;
      }

      if (recovered) {
        await thread
          .send('↩️ Este post foi criado enquanto o agente estava offline. Criando a sessão agora.')
          .catch(() => {});
      }

      const prompt = await this.buildPromptWithAudio(thread, text, audios);
      if (!prompt && images.length === 0) {
        // The opening message was an untranscribable voice note with no
        // caption/image; buildPromptWithAudio already said why in-thread.
        return false;
      }

      this.pendingNewSessionThreads.push(thread.id);
      const eventId = randomUUID();
      this.ownMessageEventIds.add(eventId);
      // Light the typing cue right away: creating the IDE session plus its
      // first turn can take a while before any activity event lands, and
      // this thread isn't in the map yet — but startTyping works off the
      // ThreadChannel directly, and the later terminal event resolves the
      // same thread by id (mapped meanwhile in handleNewSessionCreated) to
      // stop it, so the ids line up.
      this.startTyping(thread);
      this.hub.sendUserMessage(prompt, NEW_SESSION_SENTINEL, eventId, images);
      return true;
    } catch (err) {
      console.error('[discord] failed to handle new forum post:', err);
      return false;
    } finally {
      this.postsInProgress.delete(thread.id);
    }
  }

  /** Routes the extension's `status: "session:<id>"` reply (tagged with NEW_SESSION_SENTINEL) to whichever pending forum post is waiting longest, mapping that thread to the real sessionId from now on. */
  private async handleNewSessionCreated(realSessionId: string): Promise<void> {
    const threadId = this.pendingNewSessionThreads.shift();
    if (!threadId) return; // no thread was waiting; nothing to map

    this.threadMap[realSessionId] = threadId;
    // The post's starter (same id as the thread) was the prompt itself; any
    // reply typed before the session existed is newer and gets caught up.
    const included = this.postWatermarks.get(threadId);
    this.postWatermarks.delete(threadId);
    if (!this.lastForwarded[threadId]) this.lastForwarded[threadId] = included ?? threadId;
    this.saveThreadMap();

    const thread = await this.fetchThread(threadId);
    await thread?.send(`✅ Sessão criada no Kiro IDE: \`${realSessionId}\``).catch(() => {});
  }

  // --- thread <-> session mapping ---

  /**
   * Note: `this.threadMap[key]` is only set *after* `forum.threads.create`
   * resolves below. The gateway's ThreadCreate event for that same thread
   * can arrive in this process before that REST promise does (they're two
   * independent round-trips), so handleThreadCreate briefly sees a thread
   * this bot just created as "unrecognized". It doesn't misfire on that
   * window because it filters by starter-message author instead of relying
   * on the map being already updated — see its comment.
   */
  private async getOrCreateThread(sessionId: string | undefined): Promise<ThreadChannel | null> {
    const key = sessionId ?? DEFAULT_SESSION_KEY;
    const inFlight = this.threadInFlight.get(key);
    if (inFlight) return inFlight;

    const pending = this.resolveOrCreateThread(sessionId, key).finally(() => {
      this.threadInFlight.delete(key);
    });
    this.threadInFlight.set(key, pending);
    return pending;
  }

  private async resolveOrCreateThread(sessionId: string | undefined, key: string): Promise<ThreadChannel | null> {
    const existingId = this.threadMap[key];
    if (existingId) {
      const existing = await this.fetchThread(existingId);
      if (existing) return existing;
      // The thread was deleted on Discord's side; fall through and make a new one.
    }

    const forum = await this.client.channels.fetch(this.config.DISCORD_FORUM_CHANNEL_ID);
    if (!forum || forum.type !== ChannelType.GuildForum) {
      console.error('[discord] DISCORD_FORUM_CHANNEL_ID does not point to a forum channel');
      return null;
    }

    const title = this.buildThreadTitle(sessionId);
    const created = await forum.threads.create({
      name: title,
      message: { content: sessionId ? `Sessão local: \`${sessionId}\`` : 'Chat padrão do agente.' },
    });

    this.threadMap[key] = created.id;
    this.lastForwarded[created.id] = created.id;
    this.saveThreadMap();
    return created;
  }

  private async fetchThread(threadId: string): Promise<ThreadChannel | null> {
    try {
      const channel = await this.client.channels.fetch(threadId);
      if (channel && channel.isThread()) return channel;
      return null;
    } catch {
      return null;
    }
  }

  /** Reverse lookup used when a Discord message/button arrives, to find which sessionId (or DEFAULT_SESSION_KEY) a thread belongs to. */
  private sessionIdForThread(threadId: string): string | undefined {
    for (const [key, id] of Object.entries(this.threadMap)) {
      if (id === threadId) return key;
    }
    return undefined;
  }

  // --- typing indicator keep-alive ---

  /**
   * Starts (or refreshes) the "está digitando..." indicator for a thread.
   * Fires one `sendTyping()` immediately and pushes the self-expiry
   * deadline out to now + TYPING_MAX_IDLE_MS. A single sendTyping() only
   * lasts ~10s, so a refresh loop re-fires every TYPING_REFRESH_MS while
   * activity keeps arriving.
   *
   * Crucially, the loop is self-terminating: on each tick it checks the
   * deadline, and once no activity event has pushed it forward within the
   * idle window it stops itself and lets the indicator fade. That's what
   * prevents a turn that ends without a terminal event from leaving a
   * forever-"escrevendo" cue. Calling this again just re-arms the deadline,
   * so a steadily-working session stays continuously lit.
   */
  private startTyping(thread: ThreadChannel): void {
    void thread.sendTyping().catch(() => {});

    const existing = this.typingTimers.get(thread.id);
    if (existing) {
      existing.expiresAt = Date.now() + DiscordBot.TYPING_MAX_IDLE_MS;
      return; // loop already running; just extended its deadline
    }

    const entry = { timer: null as unknown as NodeJS.Timeout, expiresAt: Date.now() + DiscordBot.TYPING_MAX_IDLE_MS };
    entry.timer = setInterval(() => {
      // Self-expire if activity has gone quiet — the safety net for turns
      // that never emit a terminal event.
      if (Date.now() >= entry.expiresAt) {
        this.stopTyping(thread.id);
        return;
      }
      void thread.sendTyping().catch(() => {});
    }, DiscordBot.TYPING_REFRESH_MS);
    // Don't let this timer keep the process alive on its own.
    entry.timer.unref?.();
    this.typingTimers.set(thread.id, entry);
  }

  /** Stops the typing keep-alive for a thread; the indicator fades on its own within a few seconds (and instantly once a real message posts). */
  private stopTyping(threadId: string): void {
    const entry = this.typingTimers.get(threadId);
    if (!entry) return;
    clearInterval(entry.timer);
    this.typingTimers.delete(threadId);
  }

  private async sendChunked(thread: ThreadChannel, text: string): Promise<void> {
    for (const chunk of splitForDiscord(text)) {
      const options: MessageCreateOptions = { content: chunk };
      await thread.send(options);
    }
  }

  // --- thread title <-> session title/workspace ---

  /**
   * Builds a thread title in the form `[workspace] título da sessão`, so a
   * glance at Discord tells you both which project you're touching and what
   * the session is about. The workspace prefix comes from the basename of
   * the session's workspace path (or the daemon's KIRO_PROJECT_DIR for the
   * default chat); the title is whatever Kiro assigned to the session — it
   * starts out empty on a fresh session (falling back to a short id) and is
   * later reconciled once Kiro auto-names it.
   */
  private buildThreadTitle(sessionId: string | undefined): string {
    if (!sessionId) {
      const prefix = basename(this.config.KIRO_PROJECT_DIR);
      return composeTitle(prefix, 'Chat padrão');
    }

    const local = this.hub.getLocalSessions().find((s) => s.id === sessionId);
    const prefix = workspaceLabel(local);
    const base = local?.title?.trim() || `Sessão ${sessionId.slice(0, 8)}`;
    return composeTitle(prefix, base);
  }

  /**
   * Rebuilds the sessionId->thread map from threads that already exist in the
   * forum. The map is the only link between a Kiro session and its Discord
   * thread; if it's lost or starts empty (a fresh install, or a migration that
   * changed where the file lived), the daemon would create a brand-new thread
   * for a session that already has one, orphaning the old thread and its
   * history. Recovering the mapping from each thread's opening
   * "Sessão local: `sess_...`" message (written only by this bot) reconnects
   * those threads instead.
   *
   * Only fills gaps — an entry already in the map wins (it's the source of
   * truth the daemon has been writing to). When several forum threads claim
   * the same session id, the one with the most messages is kept, so recovery
   * favors the thread that actually carries the conversation.
   */
  /**
   * Makes the forum list posts by latest activity (newest message first)
   * instead of creation date, so sessions with recent replies float to the
   * top. This is the forum's default; a user who picked another order in
   * their own Discord client ("Ordenar e visualizar") keeps their choice.
   * Needs the Manage Channels permission; without it this just logs.
   */
  private async ensureForumSortedByActivity(): Promise<void> {
    try {
      const forum = await this.client.channels.fetch(this.config.DISCORD_FORUM_CHANNEL_ID);
      if (!forum || forum.type !== ChannelType.GuildForum) return;
      if (forum.defaultSortOrder === SortOrderType.LatestActivity) return;
      await forum.setDefaultSortOrder(SortOrderType.LatestActivity);
      console.log('[discord] forum default sort order set to latest activity.');
    } catch (err) {
      console.error('[discord] could not set forum sort order (needs Manage Channels):', err);
    }
  }

  private async rehydrateThreadMapFromForum(): Promise<void> {
    const forum = await this.client.channels.fetch(this.config.DISCORD_FORUM_CHANNEL_ID).catch(() => null);
    if (!forum || forum.type !== ChannelType.GuildForum) return;

    // Gather active + archived public threads in this forum.
    const threads = new Map<string, ThreadChannel>();
    try {
      const active = await forum.threads.fetchActive();
      for (const t of active.threads.values()) threads.set(t.id, t);
    } catch (err) {
      console.error('[discord] rehydrate: failed to fetch active threads:', err);
    }
    try {
      const archived = await forum.threads.fetchArchived();
      for (const t of archived.threads.values()) threads.set(t.id, t);
    } catch {
      // Archived listing can be denied by permissions; active threads alone
      // are still worth recovering.
    }

    const botId = this.client.user?.id;
    if (!botId) return; // can't tell our own session threads apart without it
    // sessionId -> { threadId, messageCount } best candidate seen so far.
    const recovered = new Map<string, { threadId: string; messages: number }>();

    // Only threads not already mapped need inspecting — the persisted map is
    // authoritative and its ids are skipped here.
    const candidates = [...threads.values()].filter(
      (t) => this.sessionIdForThread(t.id) === undefined,
    );

    // Reading each thread's starter is one REST call; doing 150+ of them
    // sequentially is far too slow to finish before the daemon gets on with
    // its work. Fetch them in small parallel batches instead (discord.js
    // queues and rate-limits internally, so this stays well-behaved).
    const BATCH = 10;
    for (let i = 0; i < candidates.length; i += BATCH) {
      const batch = candidates.slice(i, i + BATCH);
      const starters = await Promise.all(
        batch.map((t) => t.fetchStarterMessage().catch(() => null)),
      );
      for (let j = 0; j < batch.length; j++) {
        const thread = batch[j];
        const starter = starters[j];
        if (!thread || !starter || starter.author.id !== botId) continue; // only our own session threads

        const match = /Sessão local:\s*`(sess_[0-9a-f-]+)`/i.exec(starter.content);
        const sessionId = match?.[1];
        if (!sessionId) continue; // default chat or a user-created post — not a session thread

        // Don't override a session id the map already tracks.
        if (this.threadMap[sessionId]) continue;

        const messages = thread.messageCount ?? 0;
        const prev = recovered.get(sessionId);
        if (!prev || messages > prev.messages) {
          recovered.set(sessionId, { threadId: thread.id, messages });
        }
      }
    }

    if (recovered.size === 0) return;
    for (const [sessionId, { threadId }] of recovered) {
      this.threadMap[sessionId] = threadId;
    }
    this.saveThreadMap();
    console.log(`[discord] rehydrated ${recovered.size} thread mapping(s) from the forum.`);
  }

  /**
   * Renames each mapped thread to match the title Kiro currently gives its
   * session (which it auto-generates after the first turns, so the thread
   * starts as "[workspace] Sessão abcd1234" and becomes
   * "[workspace] <título real>" here). Runs on every ~/.kiro/sessions scan,
   * but only calls Discord's rename API when the computed title actually
   * changed — Discord rate-limits channel renames hard (roughly twice per
   * ten minutes), so a no-op reconcile must not touch the network.
   *
   * Crucially, a real IDE session is only reconciled while the current scan
   * still knows about it. The scan keeps just the N most recently modified
   * sessions (see MAX_SYNCED_SESSIONS in sessionScanner), so an older thread
   * eventually ages out of it. When that happens buildThreadTitle has no
   * session data and would fall back to the generic "Sessão <id>" title —
   * renaming here would clobber the real title Kiro had already assigned
   * (the exact bug where an old, correctly-named thread reverts to
   * "Sessão sess_xxxx"). The generic fallback is only ever appropriate at
   * thread *creation* (getOrCreateThread), never as a downgrade here, so a
   * session missing from the scan is skipped and keeps whatever title it has.
   */
  private async reconcileThreadTitles(): Promise<void> {
    if (!this.ready) return;

    const localSessions = this.hub.getLocalSessions();

    for (const [key, threadId] of Object.entries(this.threadMap)) {
      const sessionId = key === DEFAULT_SESSION_KEY ? undefined : key;

      // Skip real sessions the current scan can't see — we have no real
      // title for them and must not overwrite a good one with the fallback.
      if (sessionId !== undefined && !localSessions.some((s) => s.id === sessionId)) {
        continue;
      }

      const desired = this.buildThreadTitle(sessionId);

      const thread = await this.fetchThread(threadId);
      if (!thread) continue;
      if (thread.name === desired) continue;

      try {
        await thread.setName(desired);
      } catch (err) {
        // Rate limit, archived thread, or lost permissions — try again on
        // the next scan rather than treating it as fatal.
        console.error(`[discord] failed to rename thread ${threadId}:`, err);
      }
    }
  }

  // --- catch-up of what was sent while offline ---

  /** Runs a catch-up now, or once more right after the one in progress. */
  private requestCatchUp(reason: string): void {
    if (!this.ready || !this.threadMapReady) return;
    if (this.catchUpRunning) {
      this.catchUpAgain = true;
      return;
    }
    this.catchUpRunning = true;
    void (async () => {
      try {
        do {
          this.catchUpAgain = false;
          await this.catchUp(reason);
        } while (this.catchUpAgain);
      } catch (err) {
        console.error('[discord] catch-up failed:', err);
      } finally {
        this.catchUpRunning = false;
      }
    })();
  }

  /**
   * Delivers what Discord received while this daemon couldn't act on it:
   * user messages in session threads newer than the thread's watermark, and
   * user-created posts that never became a session. Both are bounded by
   * CATCH_UP_MAX_AGE_MS. Only active threads are scanned; a new message
   * unarchives its thread, so nothing pending lives in an archived one.
   */
  private async catchUp(reason: string): Promise<void> {
    const botId = this.client.user?.id;
    if (!botId) return;
    const forum = await this.client.channels.fetch(this.config.DISCORD_FORUM_CHANNEL_ID).catch(() => null);
    if (!forum || forum.type !== ChannelType.GuildForum) return;

    const threads = [...(await forum.threads.fetchActive()).threads.values()];
    const cutoff = Date.now() - CATCH_UP_MAX_AGE_MS;
    const ideOnline = this.hub.hasIdeConnection();
    if (ideOnline) this.offlineNoticeThreads.clear();

    let deliveredThreads = 0;
    let baselined = 0;
    for (const thread of threads) {
      const sessionKey = this.sessionIdForThread(thread.id);
      if (sessionKey === undefined) continue;

      const mark = this.lastForwarded[thread.id];
      if (!mark) {
        // A thread mapped before the catch-up existed: start watching from
        // its current tip instead of replaying its whole history.
        this.lastForwarded[thread.id] = thread.lastMessageId ?? thread.id;
        baselined += 1;
        continue;
      }
      if (!thread.lastMessageId || !isNewerSnowflake(thread.lastMessageId, mark)) continue;
      if (sessionKey !== DEFAULT_SESSION_KEY && !ideOnline) continue;

      const after = await this.fetchMessagesAfter(thread, mark);
      if (after.length === 0) continue;
      const pending = after.filter((m) => !m.author.bot && m.createdTimestamp >= cutoff);
      if (pending.length > 0) {
        await thread
          .send(
            `↩️ Entregando ${pending.length === 1 ? '1 mensagem enviada' : `${pending.length} mensagens enviadas`} enquanto o agente estava offline.`,
          )
          .catch(() => {});
        if (await this.forwardToSession(thread, sessionKey, pending)) deliveredThreads += 1;
      }
      // Everything read is settled: delivered, a bot message, or too old.
      this.advanceWatermark(thread.id, after[after.length - 1]!.id);
    }
    if (baselined > 0) this.saveThreadMap();

    let recoveredPosts = 0;
    if (ideOnline) {
      const orphans = threads
        .filter(
          (t) =>
            this.sessionIdForThread(t.id) === undefined &&
            t.ownerId !== botId &&
            !this.handledPosts.includes(t.id) &&
            !this.pendingNewSessionThreads.includes(t.id) &&
            (t.createdTimestamp ?? 0) >= cutoff,
        )
        .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
      // One at a time: the IDE's "session created" reply isn't tagged with
      // the post it answers, so overlapping requests could swap mappings.
      for (const post of orphans) {
        if (!(await this.processNewPost(post, true))) continue;
        recoveredPosts += 1;
        await this.waitForMapping(post.id, CATCH_UP_POST_TIMEOUT_MS);
      }
    }

    if (deliveredThreads > 0 || recoveredPosts > 0) {
      console.log(
        `[discord] catch-up (${reason}): delivered pending messages to ${deliveredThreads} thread(s), recovered ${recoveredPosts} post(s).`,
      );
    }
  }

  /** Every message of a thread newer than `afterId`, oldest first. */
  private async fetchMessagesAfter(thread: ThreadChannel, afterId: string): Promise<Message[]> {
    const all: Message[] = [];
    let cursor = afterId;
    for (let page = 0; page < CATCH_UP_MAX_PAGES; page++) {
      const batch = await thread.messages.fetch({ after: cursor, limit: 100 }).catch(() => null);
      if (!batch || batch.size === 0) break;
      const sorted = [...batch.values()].sort((a, b) => compareSnowflakes(a.id, b.id));
      all.push(...sorted);
      cursor = sorted[sorted.length - 1]!.id;
      if (batch.size < 100) break;
    }
    return all;
  }

  private async waitForMapping(threadId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.sessionIdForThread(threadId) !== undefined) return;
      if (!this.pendingNewSessionThreads.includes(threadId)) return; // creation failed and was reported
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  private rememberForwarded(messageId: string): void {
    this.forwardedMessageIds.add(messageId);
    if (this.forwardedMessageIds.size > 2_000) {
      const oldest = this.forwardedMessageIds.values().next().value;
      if (oldest !== undefined) this.forwardedMessageIds.delete(oldest);
    }
  }

  private advanceWatermark(threadId: string, messageId: string): void {
    const current = this.lastForwarded[threadId];
    if (current && !isNewerSnowflake(messageId, current)) return;
    this.lastForwarded[threadId] = messageId;
    this.saveThreadMap();
  }

  private markPostHandled(threadId: string): void {
    if (this.handledPosts.includes(threadId)) return;
    this.handledPosts.push(threadId);
    if (this.handledPosts.length > MAX_HANDLED_POSTS) {
      this.handledPosts.splice(0, this.handledPosts.length - MAX_HANDLED_POSTS);
    }
    this.saveThreadMap();
  }

  private loadCatchUpState(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.threadMapPath, 'utf8')) as ThreadMapFile;
      this.lastForwarded = parsed.lastForwarded ?? {};
      this.handledPosts = parsed.handledPosts ?? [];
    } catch {
      // No file yet; start empty.
    }
  }

  private loadThreadMap(): Record<string, string> {
    try {
      const raw = readFileSync(this.threadMapPath, 'utf8');
      const parsed = JSON.parse(raw) as ThreadMapFile;
      return parsed.threads ?? {};
    } catch {
      return {};
    }
  }

  private saveThreadMap(): void {
    try {
      const dir = dirname(this.threadMapPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const payload: ThreadMapFile = {
        threads: this.threadMap,
        lastForwarded: this.lastForwarded,
        handledPosts: this.handledPosts,
      };
      writeFileSync(this.threadMapPath, JSON.stringify(payload, null, 2));
    } catch (err) {
      console.error('[discord] failed to persist thread map:', err);
    }
  }
}

// --- attachment helpers ---

/** File extensions treated as images when Discord doesn't report a contentType. */
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i;

/**
 * Splits a Discord message's attachments into the two kinds this bot
 * handles: images (which travel on to Kiro as attachments, read by its
 * vision tools) and audio (voice notes / audio files, which are transcribed
 * to text at the entry point and never leave this process as attachments).
 * Anything that's neither is ignored — other file types would just be noise
 * in the prompt.
 *
 * Discord usually populates `contentType` (e.g. "image/png", "audio/ogg");
 * when it doesn't, we fall back to the filename extension for each kind.
 */
function splitAttachments(message: Message): { images: MessageAttachment[]; audios: MessageAttachment[] } {
  const images: MessageAttachment[] = [];
  const audios: MessageAttachment[] = [];
  for (const attachment of message.attachments.values()) {
    const contentType = attachment.contentType ?? undefined;
    const filename = attachment.name ?? 'file';
    const entry: MessageAttachment = { url: attachment.url, filename, contentType };

    if (contentType?.startsWith('image/') || IMAGE_EXTENSION.test(filename)) {
      images.push(entry);
    } else if (isAudioAttachment(entry)) {
      audios.push(entry);
    }
  }
  return { images, audios };
}

// --- snowflake helpers ---

/** Discord ids grow with time; compared as BigInt since they exceed Number precision. */
function compareSnowflakes(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x === y ? 0 : x > y ? 1 : -1;
}

function isNewerSnowflake(a: string, b: string): boolean {
  return compareSnowflakes(a, b) > 0;
}

// --- formatting helpers ---

function formatEventText(event: HubEvent): string | null {
  switch (event.type) {
    case 'assistant_message':
      return event.text;
    case 'user_message':
      // Only reached for a user_message that originated in the Kiro IDE
      // (see handleHubEvent) — labeled so it doesn't read as a bot reply.
      return `**Você (no Kiro IDE):** ${event.text}`;
    case 'thought':
      return `> 💭 _${event.text}_`;
    case 'status':
      return `ℹ️ ${event.text}`;
    case 'error':
      return `⚠️ ${event.text}`;
    case 'tool_call': {
      const filesSuffix = event.files && event.files.length > 0 ? ` (${event.files.join(', ')})` : '';
      const detailSuffix = event.detail ? `\n\`\`\`\n${truncate(event.detail, 500)}\n\`\`\`` : '';
      return `🔧 **${escapeMarkdown(event.title)}**${filesSuffix}${detailSuffix}`;
    }
    default:
      return null;
  }
}

function describeDecision(decision: ToolApprovalDecision): string {
  switch (decision) {
    case 'approve':
      return 'Aprovado';
    case 'approve_always':
      return 'Aprovado (sempre)';
    case 'deny':
      return 'Recusado';
  }
}

/** Basename of a session's first workspace path, or empty when unknown (used as the thread-title prefix). */
function workspaceLabel(session: SessionSummary | undefined): string {
  const first = session?.workspacePaths?.[0];
  return first ? basename(first) : '';
}

/**
 * Joins a workspace prefix and a session title into `[prefix] title`,
 * fitting within DISCORD_TITLE_LIMIT. The workspace prefix is preserved
 * whole (it's the "where am I working" signal that matters most) and only
 * the title is trimmed to fit; if the prefix alone would overflow, the
 * prefix itself is truncated as a last resort.
 */
function composeTitle(prefix: string, title: string): string {
  if (!prefix) return truncate(title, DISCORD_TITLE_LIMIT);

  const wrapper = `[${prefix}] `;
  if (wrapper.length >= DISCORD_TITLE_LIMIT) {
    // Prefix alone doesn't fit — truncate the bracketed prefix and drop the title.
    return truncate(`[${prefix}]`, DISCORD_TITLE_LIMIT);
  }
  return `${wrapper}${truncate(title, DISCORD_TITLE_LIMIT - wrapper.length)}`;
}

function truncate(text: string, maxLength: number): string {
  if (maxLength <= 1) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Escapes Discord markdown special characters so untrusted tool/session text can't break formatting. */
function escapeMarkdown(text: string): string {
  return text.replace(/([*_`~|\\])/g, '\\$1');
}

/** Splits text into chunks that each fit within DISCORD_MESSAGE_LIMIT, breaking on line boundaries where possible. */
function splitForDiscord(text: string): string[] {
  if (text.length <= DISCORD_MESSAGE_LIMIT) return [text];

  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= DISCORD_MESSAGE_LIMIT) {
      chunks.push(remaining);
      break;
    }
    let cut = remaining.lastIndexOf('\n', DISCORD_MESSAGE_LIMIT);
    if (cut <= 0) cut = DISCORD_MESSAGE_LIMIT;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\n/, '');
  }
  return chunks;
}
