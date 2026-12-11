/**
 * Wire contract between a subagent (child.ts) and its parent, plus shared protocol constants.
 * A child sends each request as an `input` dialog titled TAG with the JSON request in its placeholder;
 * the parent answers with the JSON reply as the dialog value.
 */

export const TAG = "pi-subagent/1";
/** Set in every subagent's environment. */
export const CHILD_ENV = "PI_SUBAGENT_CHILD";
/** Custom message type of team messages and of a member's preamble. */
export const TEAM_MESSAGE = "team-message";
/** Custom message type of the main agent's board digest and stuck-DM notices. */
export const TEAM_NOTICE = "team-notice";
export const SUBAGENT_RESULT = "subagent-result";
export const SUBAGENT_NOTICE = "subagent-notice";
/** Custom entry type marking what a tool call showed seen on the branch. */
export const SEEN_ENTRY = "team-seen";
export const MAIN = "main";
export const BOARD = "team";

export const DEFAULT_WAIT_MS = 30_000;
export const MAX_WAIT_MS = 240_000;
export const BODY_CHARS = 8_000;
export const TOPIC_CHARS = 2_000;
export const TITLE_CHARS = 100;
export const DESCRIPTION_CHARS = 100;
export const INSTRUCTIONS_CHARS = 8_000;
export const MAX_RESULT_CHARS = 16_000;

export type TeamAction = "send" | "history" | "wait" | "members" | "topic";

export interface TeamParams {
	action: TeamAction;
	title?: string;
	body?: string;
	to?: string | string[];
	mentions?: string[];
	replyTo?: number;
	with?: string;
	query?: string;
	before?: number;
	after?: number;
	order?: "newest" | "oldest";
	limit?: number;
	thread?: number;
	ms?: number;
}

/** One team message rendered for its recipient; a team notice has seq 0, and a member notice carries its `note` id. */
export interface Delivery {
	seq: number;
	from: string;
	text: string;
	note?: string;
}

export type Request =
	| { op: "start" }
	| { op: "inbox"; seen: number[]; notes: string[]; board?: number; boundary?: "turn" | "settle"; continuing?: "boundary" | "queued" }
	| { op: "wait"; seen: number[]; notes: string[]; ms: number; mark: string }
	| { op: "compacted" }
	| ({ op: "team"; mark: string } & TeamParams);

export type Reply =
	| {
			ok: true;
			text?: string;
			team?: string;
			preamble?: string;
			messages?: Delivery[];
			board?: number;
			covered?: number[];
			stop?: boolean;
			suppressBoundary?: boolean;
			keep?: string;
	  }
	| { error: string };

export type Details = Record<string, unknown> | undefined;
