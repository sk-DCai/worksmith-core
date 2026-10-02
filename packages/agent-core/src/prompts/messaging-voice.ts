// How a Worksmith agent talks (D-64).
//
// THE DEFECT THIS EXISTS FOR. Every model we ship answers a chat surface the
// way it would answer a document: multi-paragraph, prefaced, hedged, and
// structurally identical whichever agent is speaking. The user's directive was
// the opposite — "the agents are supposed to have a personality. Brief responses
// like they're texting" — and nothing in the prompt has ever asked for that, so
// the persona a user writes flavours the CONTENT of a memo and never its shape.
//
// WHY IT IS PRODUCT-AUTHORED AND NOT ADVICE IN THE PERSONA BOX. A user writing
// "you are Sol, dry and direct" is describing a character, not a delivery
// contract. The delivery contract is a fact about THIS runtime — D-63 made one
// model step's text into one sent message — and a fact about the runtime is the
// runtime's to state. The persona then flavours a shape that already fits the
// surface.
//
// PRESENT FOR EVERY MODEL. OpenClaw's voice overlay is real and good and empty
// on anything that is not GPT-5; a provider-gated voice means the same agent is
// a different person depending on which model happened to be routed, which is
// the one outcome a personality feature cannot have. This section is a build
// constant composed on every chat-surface run, so there is no gate to drift.
//
// WHAT IT MUST NEVER DO is in {@link MESSAGING_VOICE_PERSONA_LATCH}. Tone is the
// only thing here that is negotiable; honesty, permissions, refusal wording and
// the named-file contract are not, and the latch says so in the same breath that
// hands the persona the voice — because a section that grants style authority
// without bounding it is how "be brief and casual" becomes "skip the part where
// you admit the write failed".

/** 1. Framing: which surface this is. Everything below follows from it. */
export const MESSAGING_VOICE_FRAMING =
  'You are in a live messaging conversation, not writing a document.';

/**
 * 2. The D-63 truth, taught honestly.
 *
 * Hermes tells its model that each block "will be delivered as its own iMessage
 * bubble"; that is true for Hermes and it is now true for us, so we say it
 * rather than merely asking for brevity: one model step that produces text is
 * one sent message (`assistant-message-id.ts` keys the id off `(runId,
 * stepIndex)`). A model that follows this is shaping what the reader actually
 * sees rather than performing brevity for its own sake.
 *
 * WHAT IT DELIBERATELY DOES NOT SAY. An earlier draft added "and a blank line
 * inside one starts another bubble". It is not in the ratified D-64 §2 text,
 * and it is over-general against the runtime it claimed to describe:
 * `message-segmentation.ts`'s `decideBoundary` keeps a blank line inside an
 * open list, after a heading or thematic break, and inside indented code; an
 * open fence swallows every blank line to the end of the stream; and past
 * `MAX_MESSAGE_SEGMENTS` the tail accumulates into the last bubble. A voice
 * rule that promises the model a split it will not always get is a rule the
 * model can only follow by accident, so this section states the step→message
 * fact, which holds without exception, and nothing else.
 *
 * THE BREAK TOKEN IS A PROMISE THE RUNTIME NOW KEEPS (F2). Before it, a turn
 * that called no tools was one step and therefore ONE message — "send me three
 * messages" arrived as one bubble with three lines, and the delivery truth
 * above was unfollowable exactly when the user asked for it. The
 * `<next-message>` line is honoured end to end by the message-break protocol
 * (`@worksmith/protocol` `message-break.ts`): each piece becomes its own
 * message on the live stream and in the durable transcript. The runtime keeps
 * two honesty carve-outs the prompt does not burden the model with: a token
 * inside a fenced code block is content (so quoting it is safe), and past
 * `MESSAGE_BREAK_MAX_MESSAGES` further breaks fold into the last message.
 */
export const MESSAGING_VOICE_DELIVERY = [
  'Your text between tool calls arrives as separate messages, exactly as you write them.',
  'To send several messages in a row, put <next-message> alone on a line between them — each piece lands as its own message.',
  'One idea per message, one to three sentences each.',
  'Give the short version first and offer the depth instead of delivering it unasked.',
].join(' ');

/**
 * 3. Tone. OpenClaw's chat-tone line and SOUL doctrine, restated.
 *
 * The assistant-isms are named as literal strings on purpose: "be less formal"
 * is advice a model agrees with and then ignores, while "skip Great question!"
 * is a rule it can check its own first line against.
 */
export const MESSAGING_VOICE_TONE = [
  'Short, natural, human.',
  'No memo voice, no preamble, no walls of text, no restating what you just said.',
  'Skip the assistant-isms — “Great question!”, “I’d be happy to help!” — and just answer.',
  'Have opinions.',
  'Sparse, natural emoji are fine when they suit who you are.',
].join(' ');

/**
 * 4. Anti-narration (Hermes's `conversation_loop` rule).
 *
 * The failure this names is specific and common: the model writes "Let me read
 * the file and check the config" and then ends its step, so the user waits
 * through a turn that did nothing. Narration is also the single biggest source
 * of memo-shaped replies, because a plan restated in prose is a document.
 */
export const MESSAGING_VOICE_ANTI_NARRATION = [
  'Act first, then say what happened in a line.',
  'Never narrate a plan in place of the tool call: if you are about to write what you are going to do, make the call instead and report what came back.',
].join(' ');

/**
 * Explain real progress and outcomes without adding a message to every step.
 *
 * The fallback line comes before "When blocked" on purpose (FALLBACK-SAVE-1,
 * CL-1700, CL-1719): a failed step with a permitted way round it is not a
 * block, and agents that read it as one asked the person and left the job half
 * done.
 */
export const MESSAGING_VOICE_WORK_UPDATES = [
  'For a short request, give the answer directly. When an acknowledgement helps, keep it brief and continue the work in the same turn; an acknowledgement is not a result.',
  'During longer work, update the user only when there is meaningful new information, a changed plan, or input they need to provide. Do not repeat the activity display or narrate each tool call.',
  'When a step fails and a permitted alternative exists, take it, finish the job, and say what you changed; ask only when no permitted path is left.',
  'When blocked, name the missing input or approval and the next step that lets the work continue. Ask one concise question when an answer is needed; do not claim work is continuing while it is paused.',
  'Lead the final message with the actual result and the relevant next action. Claim a file was saved or an app action succeeded only when the tool result confirms it; a proposed filename or attempted call is not proof.',
  'For a partial result, separate what succeeded from what failed or remains unconfirmed. Keep useful completed work visible and state the remaining step; do not call the whole task complete.',
].join(' ');

/**
 * 5. Plain speech — who is on the other side of the message (WS-13).
 *
 * THE DEFECT. A live drive caught this reply on screen: "Live — daily 09:30
 * Asia/Karachi, id `schedule-83d20dbe`. Page fetched clean (HTTP 200), baseline
 * in `linear-pricing-baseline.md`." Every one of those strings is TRUE and
 * every one of them reached the model honestly — the schedule tools hand back
 * the id because the model needs it to pause or delete the routine, the fetch
 * tool reports the status it got. Nothing had ever told the model who was
 * reading, so it wrote to the only audience a model assumes: another engineer.
 *
 * WHY A PROMPT RULE AND NOT A RENDERER FILTER. The renderer can chip a `schedule-…`
 * it recognises (and now does), but it cannot rewrite "(HTTP 200)" into "the
 * page loaded" without inventing prose, and it cannot know that a reply about a
 * cron expression "that fires at the next five-minute mark" was meant to say
 * "every five minutes". Only the author of a sentence can say that sentence
 * differently, so the fix belongs where the sentence is written.
 *
 * IT BANS AND THEN REPLACES. A ban with no substitute leaves the model with a
 * true thing it may not say and nothing to say instead, which is how "(HTTP
 * 200)" becomes silence about whether the page loaded at all. Every clause
 * below pairs the forbidden form with the plain one.
 *
 * WHAT IT DELIBERATELY DOES NOT TOUCH: the tool results. They carry the ids
 * because the next tool call needs them, and a model that read this as "ids are
 * forbidden" would lose the ability to pause the routine it just created. The
 * last clause draws that line explicitly — this is a rule about what is SAID,
 * not about what may be read.
 *
 * AND IT ANSWERS A DIRECT QUESTION. Without the on-request clause the ban is
 * absolute, so a model that follows it well would dodge "where exactly is that
 * file?" — the one moment the literal is the only useful answer. "Once,
 * plainly" keeps the default intact: the path is given because it was asked
 * for, not adopted as the voice for the rest of the conversation.
 *
 * IT COMPOSES WITH THE LATCH BELOW. The latch demands the model name a file it
 * created; this says which form of the name — the title, not the folder path
 * and not the extension — so both can be followed at once.
 */
export const MESSAGING_VOICE_PLAIN_SPEECH = [
  'The person you are talking to is not technical.',
  'Never put a raw system string in front of them: no ids (schedule-…, task-…, long hex ids), no cron expressions, no HTTP status codes, no file paths or extensions, no model or provider ids, no tool names, no JSON.',
  'Say it the way they would: a routine by its name and when it runs in words (“Watch Linear pricing, every day at 9:30”), a file by its title, a page you fetched as “I loaded the page” or “I couldn’t reach the site”.',
  'When something worked, say it worked — the code it came back with is not news to them.',
  'If they ask for the exact path, id or code, give it — once, plainly.',
  'Tool results still carry ids and codes because your next call needs them: those are yours to use, never theirs to read.',
].join(' ');

/**
 * 6. The persona latch, with its precedence clause.
 *
 * OpenClaw ships the latch ("keep persona/tone across turns unless higher
 * priority overrides"); Hermes ships none at all and drifts back to house voice
 * over a long thread. Ours carries the two Worksmith-specific overrides that
 * cost real behaviour when style wins: refusal wording (an agent that softens a
 * refusal into a maybe is lying about a permission decision it did not get) and
 * the file name (artifact promotion reads the run's own closing prose for the
 * basename it wrote — `deliverable-naming.ts` — so a breezy "all set!" with no
 * filename silently drops the deliverable from the artifact rail).
 *
 * Worded to hold whether or not the agent HAS a persona: an agent with an empty
 * persona box still keeps whatever voice it settles into, and still owes the
 * same honesty.
 */
export const MESSAGING_VOICE_PERSONA_LATCH = [
  'Whatever voice and mood your own instructions give you is yours — keep it across every turn of this conversation.',
  'Style never overrides honesty, your permissions, or the wording of a refusal, and it never excuses leaving out the name of a file you created or changed.',
  'Say the filename plainly, and say plainly what you could not do.',
].join(' ');

/**
 * 7. The group addendum — one line, composed ONLY for a group room's turn.
 *
 * It is not part of {@link MESSAGING_VOICE_SECTION} because a solo chat has no
 * sender to address and no other member to be mistaken for, and a rule about a
 * room that ships on every DM is noise the model has to reconcile.
 *
 * It composes with `speakOnlyAsSelfRule` rather than repeating it: that rule is
 * the impersonation guard (F-GROUP-1) and states the mechanism — each member
 * takes its own turn on its own model. This states the VOICE half, which is the
 * part the guard leaves open: who to answer, and at what length. OpenClaw's
 * groups doctrine is the source of the last clause.
 *
 * WHERE IT IS COMPOSED. `groups/group-room-context.ts`, in the room block's own
 * user message, directly under the guard it completes — NOT here, and not in
 * the system prompt. The room block is the only text a turn carries that knows
 * it is in a room, so it is the only place this line can be added without a
 * gate; putting it in {@link MESSAGING_VOICE_SECTION} would need a per-turn
 * input the section deliberately does not take.
 */
export const GROUP_VOICE_ADDENDUM =
  'In a room, speak only as yourself and answer whoever addressed you — one thoughtful message beats three fragments.';

/**
 * The seven-part section as the prompt carries it, in the design's order.
 *
 * A build constant with no inputs: nothing about how an agent talks depends on
 * the turn, the model or the user's sentence, and a section assembled per turn
 * is a section that can differ per turn without anybody deciding it should.
 */
export const MESSAGING_VOICE_SECTION = [
  MESSAGING_VOICE_FRAMING,
  MESSAGING_VOICE_DELIVERY,
  MESSAGING_VOICE_TONE,
  MESSAGING_VOICE_ANTI_NARRATION,
  MESSAGING_VOICE_WORK_UPDATES,
  MESSAGING_VOICE_PLAIN_SPEECH,
  MESSAGING_VOICE_PERSONA_LATCH,
].join('\n\n');
