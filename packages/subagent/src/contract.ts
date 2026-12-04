/** The `subagent` tool: starts an isolated child conversation in the background and returns immediately so the parent keeps working.
 * Children run without `subagent`, root-only delivery/artifact tools, or the parent's delivery instructions; viewers read them by `conversationId`. */

/** Arguments of the `subagent` tool. Several calls in one turn start independent children in parallel. */
export type SubagentArgs = {
  /** The child's whole brief, non-empty. The child sees none of the parent's conversation. */
  task: string;
};

/** Details recorded on the call as it runs, so a viewer can attach to the child's conversation. */
export type SubagentDetails = {
  /** The child conversation, owned by the background runner task. A rerun after a restart reuses it; aborting the run aborts it. */
  conversationId: string;
};
