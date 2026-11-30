/**
 * TypeBox schemas and descriptions for `team` and `subagent` tools, plus CLI arg and model helpers.
 */
import { Type } from "typebox";
import { BODY_CHARS, DEFAULT_WAIT_MS, DESCRIPTION_CHARS, INSTRUCTIONS_CHARS, MAX_WAIT_MS, TITLE_CHARS, TOPIC_CHARS } from "./wire.ts";

/** A string enum as `{ type: "string", enum }`, accepted by providers without anyOf/const support. */
export function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

export const OWNED_FLAGS = [
	"--mode",
	"--print",
	"-p",
	"--no-session",
	"--session",
	"--session-id",
	"--session-dir",
	"--continue",
	"-c",
	"--resume",
	"-r",
	"--fork",
	"--export",
	"--model",
	"--provider",
	"--thinking",
];

/** Launch args before a member's model options: --session-dir and --session-id with their values. */
export const SESSION_ARGS = 4;

export const teamParameters = Type.Object({
	action: StringEnum(["send", "history", "wait", "members", "topic"] as const),
	title: Type.Optional(
		Type.String({ description: `send to the board: required for a post that starts a thread, the thread's title, one line of at most ${TITLE_CHARS} characters. A reply takes none.` }),
	),
	body: Type.Optional(
		Type.String({ description: `send: the message, up to ${BODY_CHARS} characters. topic: the new topic, up to ${TOPIC_CHARS}. Put larger content in a file in the shared working tree and give its path.` }),
	),
	to: Type.Optional(
		Type.Union([Type.String(), Type.Array(Type.String())], {
			description: "send: the recipients of a direct message: a member name or main, or a list of them; each recipient sees who else got it. Omit to post to the board.",
		}),
	),
	mentions: Type.Optional(Type.Array(Type.String(), { description: 'send to the board: members to notify. Only the main agent can use ["all"].' })),
	replyTo: Type.Optional(
		Type.Integer({
			description: "send: the #seq of the message this answers; the reply joins its thread and its author is notified. A board post answers a board post; a direct message answers either.",
		}),
	),
	with: Type.Optional(Type.String({ description: "history: a member name, or main, to read your direct messages with them; the main agent reads all of that member's direct messages. Omit for the board." })),
	query: Type.Optional(Type.String({ description: "history: only threads, or direct messages, containing this text." })),
	before: Type.Optional(Type.Integer({ description: "history: only items before this #seq; a thread counts by its latest message." })),
	after: Type.Optional(Type.Integer({ description: "history: only items after this #seq; a board thread counts by its latest message. With thread, continues after this message's #seq." })),
	order: Type.Optional(StringEnum(["newest", "oldest"] as const, { description: "history: which end to list from. Default newest; thread pages always select oldest first." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "history: at most this many items. Default 20, or 50 messages with thread." })),
	thread: Type.Optional(Type.Integer({ description: "history: a #seq; pages its visible thread as a tree, with full message bodies, up to 16000 characters. Follow the returned after cursor to continue." })),
	ms: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_MS, description: `wait: how long to wait. Default ${DEFAULT_WAIT_MS}.` })),
});

/** The team tool's description for the main agent (`main`) or a member. */
export const teamDescription = (main: boolean) =>
	[
		"Talk with your team: the main agent (main) and the members it started.",
		"send posts to the shared board (no `to`), or sends one direct message to the members in `to`, and each recipient sees who else got it. A title names a thread: a board post starts one with a title and a body; a reply (`replyTo`), board or direct, joins the thread of the message it answers with only a body. The board is the record; a direct message asks its recipients to act. A board post notifies the members in `mentions` and the author of `replyTo`. Everyone else gets a one-line digest of new board posts by thread after tool results and when a run starts. A running member reads its messages after its next tool results, or before its run ends. A direct message wakes a stopped member, which then runs in its own session; board posts never wake, so to wake the members a post mentions, send them a short direct message that names its #seq instead of repeating the post. A run started by a member's message cannot wake others, and a member the main agent aborted wakes only for the main agent. The send result shows each recipient's state and context use. A run started by a member's message sends its final reply to that member.",
		"history lists board threads by latest activity, or your direct messages with `with`; `thread` shows a page of one thread, selecting oldest messages first and displaying them as a tree. Each page keeps full message bodies within 16000 characters; follow its `More: history thread=... after=...` call until no continuation remains. " +
			(main
				? "wait returns once a message or member result for you is pending; the messages follow the tool result. A wait that a member's end cuts short, because another of your calls returns its result, says so."
				: "wait returns once a message for you is pending; the messages follow the tool result.") +
			" When the team changed since you last saw it, send and wait results end with a Team footer about it: a member's state, or context use passing another 10% of a compact point; a wait that times out with no change lists the busy members, or says nothing changed. members lists members with their roles, states and context use, and the topic. topic sets the topic (main agent only). A member's progress, result, and control (status, abort, compact, switch) belong to the main agent's subagent tool, not to team.",
		"Members see the board and only the direct messages they sent or received; when you point others to a direct message they did not get, quote what they need from it.",
	].join("\n\n");

export const subagentParameters = Type.Object(
	{
		action: StringEnum(["run", "status", "abort", "compact", "switch", "tree", "rewind"] as const),
		name: Type.Optional(
			Type.String({
				description:
					"The member's name. run (required): the new member's name, 2-24 lowercase letters, digits, or hyphens, starting with a letter; each name is used once. status (optional), abort, compact, switch, tree, rewind: the member to act on.",
			}),
		),
		at: Type.Optional(
			Type.String({
				description:
					"rewind (required), run with from: entry id from subagent tree. For a user message or team/custom message, sets the leaf to its parent (or root); for any other entry, sets the leaf to that entry.",
			}),
		),
		from: Type.Optional(
			Type.String({
				description:
					'run: member name (retired allowed) or "main" to fork from; a running member keeps running. A member source defaults cwd and args to its own, and model/thinking to those its session uses; "main" uses yours with no args. Overridden by this call.',
			}),
		),
		message: Type.Optional(
			Type.String({
				description:
					"run: the task. compact: with wake true, a task the member runs once compacted, as if you sent it; with wake false, your message written word for word into its context after the summary, for its next run. rewind: with wake true, a task the member runs from the rewound point; with wake false, your message written into the rewind notice for its next run. switch: a task the member runs at once on the new settings, as if you sent it; for a busy member, with when: now.",
			}),
		),
		instructions: Type.Optional(
			Type.String({
				description: `compact: Pi's custom instructions for the compaction that runs, up to ${INSTRUCTIONS_CHARS} characters; how they shape the summary depends on that compaction.`,
			}),
		),
		wake: Type.Optional(
			Type.Boolean({
				description:
					"compact, rewind: true (default) runs the member on message once done. false, which requires message, writes message into its context (after the summary, or in the rewind notice) and leaves it stopped; it reads message when it next runs.",
			}),
		),
		description: Type.Optional(
			Type.String({
				description: `run (required): the member's lasting role in one line of up to ${DESCRIPTION_CHARS} characters, not its current task; for example "runs the e2e suite and reports failures".`,
			}),
		),
		model: Type.Optional(
			Type.String({
				description:
					"run: Pi model pattern, provider/id[:thinking]. Default: the model and thinking the source member's session uses when from names a member, otherwise yours. switch: the member's new model, in the same form.",
			}),
		),
		thinking: Type.Optional(Type.String({ description: "switch: a Pi thinking level: off, minimal, low, medium, high, xhigh, or max." })),
		when: Type.Optional(
			StringEnum(["now", "next"] as const, {
				description:
					"abort, compact, switch, rewind on a running member: next (default) acts at its next safe point, once its current tool calls finish and before its next model request; now interrupts it at once. rewind on a member that is compacting or has a compaction queued requires now. A stopped member ignores it.",
			}),
		),
		retire: Type.Optional(
			Type.Boolean({
				description: "abort (required): true also retires the member: it leaves the team for good, and its name is not reused. false only stops it.",
			}),
		),
		cwd: Type.Optional(Type.String({ description: "run: working directory. Default: the source member's cwd when from names a member, otherwise yours." })),
		args: Type.Optional(
			Type.Array(Type.String(), {
				description: "run: extra Pi CLI options, for example tools, extensions, skills, or MCP. Default: the source member's args when from names a member, otherwise none.",
			}),
		),
		waitMs: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: MAX_WAIT_MS,
				description: `run, status with name, compact, rewind with message and wake true (a queued rewind returns at once), switch with message: wait up to this long; 0 returns at once while the member keeps running. Default ${DEFAULT_WAIT_MS}.`,
			}),
		),
	},
	{ additionalProperties: false },
);

export interface SubagentParams {
	action: "run" | "status" | "abort" | "compact" | "switch" | "tree" | "rewind";
	name?: string;
	at?: string;
	from?: string;
	message?: string;
	instructions?: string;
	description?: string;
	model?: string;
	thinking?: string;
	retire?: boolean;
	wake?: boolean;
	when?: "now" | "next";
	cwd?: string;
	args?: string[];
	waitMs?: number;
}

export const subagentDescription = () =>
	[
		"Delegate work to a Pi subagent: a separate Pi process with its own session that loads tools, extensions, skills, and MCP servers like a normal Pi launch.",
		`run hires a named team member, announces it on the board, and starts it on message; its description is the role the team roster shows, at most ${DESCRIPTION_CHARS} characters (a longer one fails). With from, run forks a member's session (retired allowed) or "main" at the requested entry (default: the source's leaf, or before this call for "main"); a running member keeps running, and the fork gets its conversation as saved so far, without a reply still in progress. A member source defaults cwd and args to its own and model/thinking to those its session uses; "main" uses your cwd and model/thinking with no args unless overridden. The other actions name the member with name. status with name reports progress or the result; without name it lists subagents at once (to wait for whichever member finishes first, use team wait). abort stops a member's run or compaction, if any, and cancels a queued compaction or rewind; a member you aborted wakes only for your direct message, and its status says so. retire (required with abort): true also removes the member from the team, whether it runs or not; retire members you will not use again. A retired member's name is not reused, and status with its name still shows its last result.`,
		"A running member's safe point comes once its current tool calls finish, before its next model request, including when new messages would continue a finished turn. abort, compact, switch, and rewind act on a running member at its next safe point and return at once; when: now interrupts it at once instead, even in the middle of a tool call. A member waiting in team wait returns from it early to reach its safe point. While a compact or switch with when: now stops a member and starts its compaction or next run, while a rewind call runs, and while a fork copies a stopped member's conversation, abort, compact, switch, rewind, and run with from naming that member fail; status and tree still work.",
		"Two ways to give work: a fresh member with a self-contained message suits a different domain or a new task; a stopped member, compacted with instructions that keep what helps and then messaged, suits continuing its work, or similar work its earlier context helps with.",
		"compact compacts a member's context; instructions go to the compaction that runs as Pi's custom instructions, and how they shape the summary depends on that compaction. Pi compacts a running member by itself at its compact point, a Pi setting; status lines show ctx: the member's context tokens against that point, and a notice tells you each time a member passes another 10% of it. Compact a member yourself when it is past about 60% of its compact point and is about to take a new or unrelated task, or holds much that the next task does not need. A running member compacts at its next safe point and then continues its run, reading message if you give one; if its run ends first, it compacts afterwards as a stopped member does. A stopped member compacts at once: with message and wake true (the default), it then runs on message as if you sent it; with wake false, message is written word for word into its context after the summary, marked as yours, and the member stays stopped until something wakes it; use it for what the member's next task needs word for word, without starting that task. Without message or with wake false, a result you did not wait for arrives without starting a turn, unless your message could not be written. when: now stops a running member at once and compacts it as a stopped member.",
		"switch moves a member to another model or thinking level; it keeps its name, session, and context. A running member switches at its next safe point and continues its run; a member in a compaction run, and a stopped one, use the new settings from their next run, and a stopped member with message runs on them at once. With message, a busy member needs when: now, which stops it at once and runs it on message with the new settings in the same call. A new model starts without the prompt cache, so its next request pays full input price for the whole context; compact first when the context is large.",
		'tree shows a member\'s session tree with entry ids (works for retired members too): * marks the current branch and @ the leaf. rewind moves a member\'s session leaf to the requested entry (before a user or custom_message entry, or on any other entry) and appends a team move notice; its context use is unknown until its next reply, and direct messages held only on the abandoned branch become unread again. A running member rewinds at its next safe point: its run stops there, and the move applies once its process has exited, also if the run ends first; when: "now" stops it at once instead, and a member that is compacting or has a compaction queued requires it. With message and wake true (the default), the member runs from the rewound point; with wake false, message stays in the notice and the member keeps its stopped state and lock.',
		`run, status with name, compact, rewind with message and wake true unless queued, and switch with message wait up to waitMs (default ${DEFAULT_WAIT_MS}, max ${MAX_WAIT_MS}) and return the result if it finishes in time, otherwise its progress while it keeps running. To wait longer, call status again; each wait of up to ${MAX_WAIT_MS / 60_000} minutes keeps the prompt cache warm. Or end your turn: every result and message for you starts your next turn, and notices that start none arrive with it. When members changed since you last saw them, results end with a Team footer about it.`,
		"Members talk with you and each other through the team tool. A member starts with an empty conversation unless forked with from, so put the context it needs in message. A direct team message to a stopped member wakes it in its own session. A run woken by a member's message sends its final reply to that member, or to you when that member has stopped.",
		"args are Pi command-line options: read docs/cli.md in the Pi documentation listed in your system prompt, or run `pi --help`. Session, mode, model, provider, and thinking flags are set by this tool.",
		"Progress showing no active tool and an old last event suggests a stall. Subagents cannot delegate further and end with this session.",
	].join("\n\n");

/** A Pi model pattern split into the model and its `:level` thinking suffix, if any. */
export const withLevel = (pattern?: string) => {
	const suffix = pattern?.match(/^(.+):(off|minimal|low|medium|high|xhigh|max)$/);
	return suffix ? { model: suffix[1], thinking: suffix[2] } : { model: pattern, thinking: undefined };
};

/**
 * A member's launch args split at its model options, the `--model` and `--thinking` the extension writes after the session args;
 * `--thinking` beats a `:level` suffix, as in Pi.
 */
export function modelChoice(launchArgs: string[]) {
	let pattern: string | undefined;
	let thinking: string | undefined;
	let end = SESSION_ARGS;
	for (; launchArgs[end] === "--model" || launchArgs[end] === "--thinking"; end += 2) {
		if (launchArgs[end] === "--model") pattern = launchArgs[end + 1];
		else thinking = launchArgs[end + 1];
	}
	const model = withLevel(pattern);
	return { session: launchArgs.slice(0, SESSION_ARGS), args: launchArgs.slice(end), model: model.model, thinking: thinking ?? model.thinking };
}

/** `provider/id:level`, as a status header shows a model. */
export const modelLabel = (choice: { model?: string; thinking?: string }) => `${choice.model ?? "its session's model"}${choice.thinking ? `:${choice.thinking}` : ""}`;

/** Whether Pi options `args` keep `tool` from loading or being active in a child. */
export function removesTool(args: string[], tool: string) {
	const values = (names: string[]) =>
		args.flatMap((arg, i) => (names.includes(arg) ? [(args[i + 1] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)] : []));
	const matches = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(tool);
	const has = (...names: string[]) => args.some((arg) => names.includes(arg));
	// --no-extensions still loads explicit -e paths, which may include this extension.
	if (has("-ne", "--no-extensions") && !has("-e", "--extension")) return true;
	// The last --exclude-tools and the last --tools win.
	if (values(["-xt", "--exclude-tools"]).at(-1)?.some(matches)) return true;
	const noTools = has("-nt", "--no-tools");
	const tools = values(["-t", "--tools"]).at(-1);
	if (!tools) return noTools;
	if (tools.length && tools.every((entry) => /^[+-]/.test(entry))) {
		if (!noTools) return false;
		const edit = tools.findLast((entry) => entry.slice(1) === tool);
		return edit ? edit[0] === "-" : true;
	}
	return !tools.some(matches);
}
